// 导演状态机引擎(Task 4,核心编排):把「菜单提案 → 选题 → 全书规划 → 批准 → 逐章
// (章纲+正文+自审) → 总编审阅反馈」串成一条可断点续跑、可单测的流水线。
//
// 约束(计划 Global Constraints / Task 4 / Task 5):
// - 纯编排逻辑,禁 Electron;IO 全部注入(DirectorIO:libraryRoot/settingsFile/streamChat/now);
// - AI 回包统一经内部 chatText 收集全文(直连语义:T5 把 mock 分流放进 chatText);
//   chatText 读 settings 默认 provider(与 M1 runner 同规则:isDefault → 第一条),随后按
//   baseUrl 选引擎:mock:// → mockStream(内置导演 canned),否则 → 注入的 io.streamChat;
//   引擎直连时用 provider.chatOnce 便利助手(本文件不依赖它,chatOnce 属 provider 层);
// - 状态持久化:每次关键变更 saveState/plan.json;正文生成前若目标文件已有旧稿一律 forceSnapshot;
// - AI 返回解析失败(extractJson/normalize 得 null)自动重采样重试,最多 3 次,仍失败抛中文错误;
// - sortKey 白名单 ^[0-9]{3}$(防路径穿越);章纲保存前回填真实 sortKey,禁止 ''.json;
// - 前章资料:上一章存在则取正文末 ~600 字作衔接锚点;书首章为空;
// - 方向卡/归一:MenuCard 等契约类型单源化于 src/shared/types.ts(parse 归一以 parse.ts 为事实来源)。
//
// 简化取舍(裁决清单,与 M1.5 计划 Interface 的偏差均在报告注明):
// - review 语义=把 裁决/意见 追加进 偏好.md 并返回;「整章重写换一版」由 UI 再编排一次
//   planNextChapter+writeChapter(覆盖旧稿时 forceSnapshot 已兜底),引擎不改 state;
// - generatePlan 的「备选方案」尽力而为:主方案必达(重试≤3),备选再生成失败时降级为
//   候选=[](不阻塞主方案,调用方可据 候选.length 判断);
// - writeChapter 防重入+崩溃自愈(P1 修复):先 _plan/写锁.json 文件锁(陈旧锁 >10 分钟可抢占)
//   后判态;持锁时 state.step=writing 视为上次崩溃残留 → 复位 approved + 记偏好日志
//   ([恢复]…),否则进程在 saveState('writing') 后崩溃会让该章 writing 态永久拒写。
import { readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { loadSettings } from '../settings'
import {
  forceSnapshot,
  listChapters,
  readBook,
  readChapter,
  sanitizeName,
  saveChapter
} from '../domain/library'
// M2b Task 3:角色/世界观设定注入;M3 Task 1 ① 起组装与去重收敛到 director/settingSection
// (与 quality/consistency 共用同一实现,避免两处口径漂移)。
import {
  collectSettingInjection,
  dedupePlanCharacters,
  type SettingInjection
} from './settingSection'
import {
  appendPreference,
  clearPreferences as clearPreferencesFile,
  is写作档位,
  readChapterPlan,
  readMenu,
  readPlan,
  readPreferences,
  readState,
  readSummary,
  saveChapterPlan,
  saveMenu,
  savePlan,
  saveState,
  type ChapterPlan,
  type DirectorState,
  type PlanDoc,
  type 写作档位
} from './planfiles'
import { extractJson, normalizeChapterPlan, normalizeMenuCardList, normalizePlanDoc } from './parse'
import type { ChapterOutcome, DirectorStatus, MenuCard, ReviewInput } from '../../shared/types'
import { buildDirectorMessages, type DirectorInput, type DirectorPhase } from './prompts'
import { isMockUrl, mockStream } from '../ai/mock' // Task 5:mock:// 分流(内置导演 canned,零网络)
import type { ChatMsg, StreamOpts, streamChat, StreamResult } from '../ai/provider'
import { providerName, recordAudit } from '../quality/audit' // M2a Task 4:导演 AI 调用账本(chatText 收敛)
import { analyze as analyzeDeai } from '../quality/deai' // 确定性去 AI 味规则引擎接入自审闭环

/** 是否为用户主动取消(AbortSignal)。 */
function isAbortErr(err: unknown): boolean {
  return (
    typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError'
  )
}

/** 可索引对象守卫(AI JSON 由对象/数组构成,不含函数)。 */
function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null
}

/** 规范化 sortKey 白名单:仅三位数字(章节文件/章纲文件名前缀,防路径穿越)。 */
const SORT_KEY_RE = /^[0-9]{3}$/

/** 注入上一章正文末尾的最大字符数(前文衔接锚点)。 */
const PREV_TAIL_CHARS = 600
/** 偏好.md 注入上限:取末尾(最新反馈优先;全文无界增长,简单裁剪防超预算)。 */
const PREF_MAX_CHARS = 2000
/** style.md 注入上限:取开头(风格档案头部的总纲与规则通常最关键)。 */
const STYLE_MAX_CHARS = 3000
/** JSON 阶段(menu/plan/outline)重采样重试上限(裁决③)。 */
const MAX_PARSE_ATTEMPTS = 3
/** selfcheck JSON 每次重试上限(防坏 JSON 卡死;仍失败按「未通过」处理,不阻塞落盘)。 */
const SELFCHECK_RETRIES = 3
/** 本地确定性去 AI 味触发返修的分数阈值(≥35 为中高度模板腔,即便 LLM 自审放行也会强制带问题返修)。 */
export const DEAI_REPAIR_THRESHOLD = 35
/** 导演台滚动记忆窗口:拉取当前章之前最近 5 章结构化摘要注入大纲与正文。 */
const RECENT_SUMMARY_WINDOW = 5
/** 写锁文件(防跨进程/实例重入)。 */
const LOCK_NAME = '写锁.json'
/** 写锁过期阈值:超过则视为陈旧锁,允许抢占(崩溃遗留不永久卡死)。 */
const LOCK_STALE_MS = 10 * 60 * 1000

/**
 * 设定注入的同名去重策略已抽到 director/settingSection(M3 Task 1 ①,与一致性检查共用);
 * 此处 re-export 保持既有调用方/测试的 import 路径(`from '../engine'`)不变。
 */
export { dedupePlanCharacters } from './settingSection'

/** selfcheck 归一结果。 */
export interface SelfCheckResult {
  通过: boolean
  问题: string[]
  建议: string
}

export interface DirectorIO {
  libraryRoot: string
  settingsFile: string
  streamChat: typeof streamChat
  now?: () => number
  /** AI 调用账本文件路径(userData/ai-audit.jsonl);缺省不记账(单测零变化);mock:// 也记(provider='mock')。 */
  auditFile?: string
}

// director:write/review/status 的契约类型(ChapterOutcome/ReviewInput/DirectorStatus)与
// MenuCard 已单源化到 src/shared/types.ts;此处仅 re-export 保持旧 import 路径(见 ipc.ts)。
export type { ChapterOutcome, DirectorStatus, MenuCard, ReviewInput } from '../../shared/types'

/** selfcheck 载荷归一:必须给出布尔「通过」;问题/建议缺失时给默认。 */
function normalizeSelfCheck(v: unknown): SelfCheckResult | null {
  if (!isRecord(v)) return null
  if (typeof v['通过'] !== 'boolean') return null
  const 问题 = Array.isArray(v['问题']) ? v['问题'].filter((x) => typeof x === 'string') : []
  const 建议 = typeof v['建议'] === 'string' ? v['建议'] : ''
  return { 通过: v['通过'], 问题, 建议 }
}

/** 返修意见注入时问题条数上限(防长串问题把 prompt 撑爆)。 */
const MAX_ISSUE_LINES = 8
/** 单条问题字数上限,超出截断。 */
const MAX_ISSUE_LEN = 120

/**
 * 把一次自审结果格式成可注入 write 提示词的「返修意见」文本(带条数/长度 clamp)。
 * 解析失败(sc===null)时不冒充具体问题,只给通用约束;空问题+空建议时不编造内容。
 */
function formatSelfCheckIssues(sc: SelfCheckResult | null): string {
  if (sc === null) {
    return '上一稿自审未能解析出结构化问题,请重新严格对照章纲检查事实、节拍齐全度与语言,整体收紧一版。'
  }
  const issues = (sc.问题 ?? []).filter((x) => x.trim() !== '').slice(0, MAX_ISSUE_LINES)
  const lines: string[] = []
  if (issues.length > 0) {
    lines.push(`被指出的问题(按严重程度排序,已截断至前 ${MAX_ISSUE_LINES} 条):`)
    issues.forEach((x, i) => {
      const clipped = x.length > MAX_ISSUE_LEN ? x.slice(0, MAX_ISSUE_LEN) + '…' : x
      lines.push(`${i + 1}. ${clipped}`)
    })
  }
  const 建议 = (sc.建议 ?? '').trim()
  if (建议 !== '') lines.push(`最要紧的修改方向:${建议}`)
  return lines.join('\n')
}

/**
 * 导演状态机:实例持有 io(libraryRoot/settingsFile/streamChat/now),不持有内存态,
 * 一切进度以 _plan 侧车为准,故 new Director(同一 io)即可断点续跑。
 */
export class Director {
  private readonly io: DirectorIO

  constructor(io: DirectorIO) {
    this.io = io
  }

  // ---- 公开方法(与计划 Task 4 Interface 一致) ------------------------------

  /** 方向提案:读偏好(可空)→ menu 阶段 → 归一方向卡;书不存在抛中文。 */
  async proposeMenu(bookId: string, 输入?: string, signal?: AbortSignal): Promise<{ 卡: MenuCard[] }> {
    await this.requireBook(bookId)
    const 偏好 = await readPreferences(this.root, bookId) // 可空;menu 提示词当前不渲染,留作后续
    const 卡 = await this.chatJson(
      'menu',
      { 用户输入: 输入, 偏好: this.prefTail(偏好) },
      (v) => this.menuCardsOf(v),
      '方向提案',
      signal
    )
    return { 卡 }
  }

  /** 圈定方向卡:落盘 _plan/menu.json 并推进 state.step=menu。 */
  async chooseMenu(bookId: string, 卡: MenuCard): Promise<void> {
    await this.requireBook(bookId)
    if (typeof 卡?.题材 !== 'string' || 卡.题材.trim() === '') {
      throw new Error('方向卡无效:缺少题材')
    }
    await saveMenu(this.root, bookId, 卡)
    const st = await readState(this.root, bookId)
    await saveState(this.root, bookId, { ...st, step: 'menu' })
  }

  /** 读取已选定的方向卡(未选定返回 null)。 */
  async getMenu(bookId: string): Promise<MenuCard | null> {
    await this.requireBook(bookId)
    return readMenu(this.root, bookId)
  }

  /** 全书规划:主方案(重试≤3)+ 尽力备选一版;成功后 state.step=plan-review。 */
  async generatePlan(
    bookId: string,
    opts: { includeAlt?: boolean; signal?: AbortSignal } = {}
  ): Promise<{ plan: PlanDoc; 候选: PlanDoc[] }> {
    await this.requireBook(bookId)
    const chosen = await readMenu(this.root, bookId)
    if (chosen === null) throw new Error('尚未选定题材方向(请先调用 chooseMenu 圈定方向卡)')
    const 偏好 = await readPreferences(this.root, bookId)
    const input: DirectorInput = {
      用户输入: this.renderMenuChoice(chosen),
      偏好: this.prefTail(偏好)
    }
    const plan = await this.chatJson('plan', input, normalizePlanDoc, '全书规划', opts.signal)
    let 候选: PlanDoc[] = []
    if (opts.includeAlt !== false) {
      try {
        候选 = [await this.chatJson('plan', input, normalizePlanDoc, '备选方案', opts.signal)]
      } catch (err) {
        if (opts.signal?.aborted || isAbortErr(err)) throw new Error('已取消')
        候选 = [] // 备选尽力而为:主方案可用时不让备选失败阻塞流水线
      }
    }
    const st = await readState(this.root, bookId)
    await saveState(this.root, bookId, { ...st, step: 'plan-review' })
    return { plan, 候选 }
  }

  /** 批准规划:写 plan.json + state.step=approved(方向性人工裁决才落批准态)。 */
  async approvePlan(bookId: string, doc: PlanDoc): Promise<void> {
    await this.requireBook(bookId)
    await savePlan(this.root, bookId, doc)
    const st = await readState(this.root, bookId)
    await saveState(this.root, bookId, { ...st, step: 'approved' })
  }

  /** 读取已落盘的某章章纲(不存在返回 null;用于断点恢复与就地编辑)。 */
  async getChapterPlan(bookId: string, sortKey: string): Promise<ChapterPlan | null> {
    await this.requireBook(bookId)
    this.assertKey(sortKey)
    return readChapterPlan(this.root, bookId, sortKey)
  }

  /** 保存作者手动编辑后的章纲到 _plan/章纲/{sortKey}.json。 */
  async updateChapterPlan(bookId: string, sortKey: string, cp: ChapterPlan): Promise<ChapterPlan> {
    await this.requireBook(bookId)
    this.assertKey(sortKey)
    const next: ChapterPlan = { ...cp, sortKey }
    await saveChapterPlan(this.root, bookId, next)
    const st = await readState(this.root, bookId)
    if (st.step !== 'awaiting-review' || st.currentKey !== sortKey) {
      await saveState(this.root, bookId, { ...st, step: 'rolling', currentKey: sortKey })
    }
    return next
  }

  /** 滚动规划下一章:校验键 → 读 plan/偏好/前章末/风格 → outline → 回填键 → 存章纲。 */
  async planNextChapter(bookId: string, sortKey: string, signal?: AbortSignal): Promise<ChapterPlan> {
    await this.requireBook(bookId)
    this.assertKey(sortKey)
    // ② 状态机约束:章纲只能在全书规划已批准(plan.json 落盘)之后滚动,杜绝从菜单/规划态直接 next。
    // 此前各方法仅在用到时读 plan,读不到也只当"空规划"继续,等于状态不约束调用顺序。
    const plan = await readPlan(this.root, bookId)
    if (plan === null) {
      throw new Error('全书规划尚未批准(请先完成「规划审阅 → 批准启动」,再滚动章纲)')
    }
    const 偏好 = await readPreferences(this.root, bookId)
    const 前章末尾 = await this.prevTailOf(bookId, sortKey) // 上一章末衔接锚点;书首章为空
    const 前章摘要 = await this.recentSummariesOf(bookId, sortKey) // 最近前章结构化剧情时间线
    const 风格 = await this.styleOf(bookId)
    const 设定 = await this.settingsOf(bookId) // M2b Task 3:角色/世界观档案注入(角色文件优先去重人物卡)
    const planInjected = plan === null ? plan : dedupePlanCharacters(plan, new Set(设定.charNames))
    const cp = await this.chatJson(
      'outline',
      {
        plan: planInjected,
        偏好: this.prefTail(偏好),
        前章摘要: 前章摘要 || undefined,
        前章末尾,
        风格,
        设定: 设定.text,
        sortKey
      },
      normalizeChapterPlan,
      '章纲',
      signal
    )
    cp.sortKey = sortKey // 回填真实归档键(章纲 JSON 不含编号字段;禁止 ''.json)
    await saveChapterPlan(this.root, bookId, cp)
    const st = await readState(this.root, bookId)
    await saveState(this.root, bookId, { ...st, step: 'rolling', currentKey: sortKey })
    return cp
  }

  /**
   * 按章纲写正文:读章纲(无则抛)→ 先取写锁、后判 writing 态(崩溃遗留自愈)→ 组装 write
   * 消息(章纲/偏好/风格/前章末)→ 生成正文 → selfcheck(重试≤3):不通过自动重写 1 次 →
   * 若有旧稿先 forceSnapshot → saveChapter 落盘 → state.step=awaiting-review,currentKey=sortKey。
   *
   * 崩溃遗留自愈(P1 修复,评审发现):锁检查必须先于 writing 态检查。若进程在 saveState('writing')
   * 之后、释放锁之前崩溃,状态.json 会永久停在 writing;旧实现「先判 writing 态、后抢锁」令重启后
   * 的写入在抢锁前就被拒(陈旧锁抢占只对 step≠writing 生效),该章**永久拒写、无恢复路径**。新实现:
   * 先 acquireLock(新鲜锁被占 → 抛「正在生成中」拦截并发重入;锁缺失/陈旧 → 抢占成功),此刻若
   * state.step 仍为 writing,只可能是上次崩溃残留(并发写者会持有新鲜锁,早已在 acquireLock 抛错,
   * 不可能走到这里)→ 把 step 复位回 approved(最简单正确语义)并追加偏好日志一行
   * `[恢复] 中断的生成已复位 sortKey=xxx`,再继续正常流程。
   *
   * 锁释放保证(fix round 2):acquireLock 在 try 之外(抢锁失败 = 未持锁,不进 finally 以免误删他人
   * 新鲜锁),但持锁后的**读态也移入 try 首行**——readState 抛错(IO/解析)同样落入 finally 的
   * releaseLock,不会遗留「新鲜锁 10 分钟」式的锁泄漏;entry 声明在 try 外供 catch 回退定位。
   */
  async writeChapter(
    bookId: string,
    sortKey: string,
    externalRepair?: string,
    signal?: AbortSignal
  ): Promise<ChapterOutcome> {
    await this.requireBook(bookId)
    this.assertKey(sortKey)
    const cp = await readChapterPlan(this.root, bookId, sortKey)
    if (cp === null) {
      throw new Error(`先生成章纲:章节 ${sortKey} 的章纲不存在(请先调用 planNextChapter)`)
    }
    // 抢锁保持在 try 外:acquireLock 失败 = 未持有锁(正常并发在此被拦),绝不能进入 finally
    // 的 releaseLock 误删他人新鲜锁;只有持锁成功后的异常才交由 finally 释放(勿移入 try/finally)
    await this.acquireLock(bookId)
    let entry: DirectorState | null = null // 声明于 try 外:供 catch 回退定位(崩溃自愈分支会重赋)
    try {
      entry = await readState(this.root, bookId) // 读态放 try 首行:此处抛错(IO/解析)同样走 finally → 锁必被释放
      if (entry.step === 'writing') {
        // 崩溃残留自愈(见方法注释):复位 approved(保持 currentKey 便于追溯被中断章节),恢复事实写偏好日志
        await appendPreference(this.root, bookId, `[恢复] 中断的生成已复位 sortKey=${sortKey}`)
        await saveState(this.root, bookId, { ...entry, step: 'approved' })
        entry = await readState(this.root, bookId) // 回读复位结果(version/currentKey 以磁盘为准)
      }
      await saveState(this.root, bookId, { ...entry, step: 'writing', currentKey: sortKey })

      // 1) 目标章节定位 + 旧稿兜底快照(绝不静默覆盖未快照的旧稿)
      const chapterId = await this.resolveChapterId(bookId, sortKey, cp)

      // 2) 组装上下文(章纲/偏好尾/风格/前情摘要/前章末/角色与世界观设定)
      const 偏好 = this.prefTail(await readPreferences(this.root, bookId))
      const 风格 = await this.styleOf(bookId)
      const 前章摘要 = await this.recentSummariesOf(bookId, sortKey)
      const 前章末尾 = await this.prevTailOf(bookId, sortKey)
      const 设定 = (await this.settingsOf(bookId)).text // M2b Task 3:档案注入正文生成(正文不得与档案冲突)
      const writeInput: DirectorInput = {
        章纲: cp,
        偏好,
        风格,
        前章摘要: 前章摘要 || undefined,
        前章末尾,
        设定
      }

      // 外部返修意见(质检卡一致性问题回流):非空时首稿即"带问题修旧稿"——
      // 已有非空旧稿则一并注入【上一稿正文】,让模型在原稿上修订而非另起炉灶。
      const repair = (externalRepair ?? '').trim()
      if (repair !== '') {
        const existing = (await readChapter(this.root, bookId, chapterId).catch(() => '')).trim()
        if (existing !== '') writeInput.上一稿 = existing
        writeInput.返修意见 = repair
      }

      // 3) 生成正文 + 自审(自审不过带问题在原稿上再修一次;见 generateWithSelfCheck)
      const { 正文, sc } = await this.generateWithSelfCheck(cp, writeInput, repair, signal)

      // 4) 落盘(saveChapter 自带 10min 窗口快照,与上方 forceSnapshot 叠加无妨)
      const saved = await saveChapter(this.root, bookId, chapterId, 正文, {
        now: this.io.now ?? Date.now
      })
      const cur = await readState(this.root, bookId)
      await saveState(this.root, bookId, { ...cur, step: 'awaiting-review', currentKey: sortKey })
      return {
        ok: saved.ok,
        wordCount: saved.wordCount,
        selfCheckPass: sc !== null && sc.通过,
        issues: sc === null || sc.通过 ? [] : sc.问题
      }
    } catch (err) {
      // 中途失败:writing 态不得遗留(否则后续写会被防重入挡住);回退到本次进入前状态。
      // 崩溃残留场景下 entry 已被复位为 approved,故回退目标永不为 writing(不会再次卡死)。
      // entry === null 只发生在 try 首行 readState 抛错(读态未成,本次未改动过 state):此时若磁盘
      // 恰为 writing 属历史崩溃残留,由下一次 writeChapter 的自愈分支复位,这里仅保证错误上抛 + finally 清锁。
      const cur = await readState(this.root, bookId)
      if (cur.step === 'writing' && entry !== null) {
        const target = entry.step === 'writing' ? 'approved' : entry.step
        // 回退 step/currentKey,其余字段(reviewedKeys/档位/version)以磁盘 cur 为准原样保留
        await saveState(this.root, bookId, { ...cur, step: target, currentKey: entry.currentKey })
      }
      throw err
    } finally {
      await this.releaseLock(bookId)
    }
  }

  /**
   * 总编审阅(Task 8/9 幂等收口):
   * 裁决/意见追加进 偏好.md(后续章纲/正文自动注入),并把该章键记入状态 reviewedKeys
   * (reviewedKeys 单调追加、不删除——每章「审过一次即可」,重启续点时已审章直接解锁下一章,
   * 再次反馈属覆盖式追加,UI 以「已审(可再次反馈覆盖,将追加)」提示)。
   * 简化取舍:本方法不改 step/currentKey;「整章重写换一版」由 UI 再编排 planNextChapter+writeChapter
   * (覆盖旧稿时 writeChapter 的 forceSnapshot 已兜底)。
   */
  async review(bookId: string, sortKey: string, input: ReviewInput): Promise<void> {
    await this.requireBook(bookId)
    this.assertKey(sortKey)
    const note = (input.note ?? '').trim()
    const text = `【章节 ${sortKey} 审阅】裁决:${input.verdict}${note !== '' ? `;要求:${note}` : ''}`
    await appendPreference(this.root, bookId, text)
    const st = await readState(this.root, bookId)
    if (!st.reviewedKeys.includes(sortKey)) {
      await saveState(this.root, bookId, { ...st, reviewedKeys: [...st.reviewedKeys, sortKey] })
    }
  }

  /** 设置自动续写档位(Task 9):校验字面量后持久化进状态(重启续用)。 */
  async setGear(bookId: string, 档位: 写作档位): Promise<void> {
    await this.requireBook(bookId)
    if (!is写作档位(档位)) throw new Error(`非法档位:${String(档位)}(可选:每章/每卷/全自动)`)
    const st = await readState(this.root, bookId)
    await saveState(this.root, bookId, { ...st, 档位 })
  }

  /** 状态快照:state + plan(可空)+ 是否已批准 + 当前待审章节键(awaiting-review 时给出)。 */
  async status(bookId: string): Promise<DirectorStatus> {
    const step = await readState(this.root, bookId)
    const plan = await readPlan(this.root, bookId)
    return {
      step,
      plan,
      planApproved: plan !== null,
      awaitingKey: step.step === 'awaiting-review' ? step.currentKey : null
    }
  }

  /**
   * 偏好记录全文(导演台【偏好记录】查看用;文件缺失/尚未产生返回空串)。
   * 供 IPC director:preferences 透传,书不存在同样抛中文(与其他动作一致)。
   */
  async preferences(bookId: string): Promise<{ text: string }> {
    await this.requireBook(bookId)
    return { text: await readPreferences(this.root, bookId) }
  }

  /**
   * 清空偏好记录(IPC director:preferencesClear):写回空串并保留 偏好.md 文件
   * (比删除稳:后续 review/崩溃恢复 appendPreference 天然续行,无 ENOENT 竞态)。
   * 只清偏好,不动 reviewedKeys/step 等导演进度(已审记录与偏好解耦)。
   */
  async clearPreferences(bookId: string): Promise<void> {
    await this.requireBook(bookId)
    await clearPreferencesFile(this.root, bookId)
  }

  /** 时间源:io.now 注入优先(测试可控),否则真实时钟。 */
  private ts(): number {
    return this.io.now ? this.io.now() : Date.now()
  }

  // ---- 内部:IO 与上下文 -------------------------------------------------------

  private get root(): string {
    return this.io.libraryRoot
  }

  /** 书必须存在(meta.json);不存在抛中文。 */
  private async requireBook(bookId: string): Promise<void> {
    if ((await readBook(this.root, bookId)) === null) throw new Error('书不存在')
  }

  /** sortKey 白名单校验:仅 ^[0-9]{3}$(防路径穿越,三位数字键)。 */
  private assertKey(sortKey: string): void {
    if (!SORT_KEY_RE.test(sortKey)) {
      throw new Error(`非法章节键:${sortKey}(须为三位数字,如 001)`)
    }
  }

  /**
   * 统一的单次模型调用收集全文(引擎内部所有调用点都走这里 = 导演 AI 调用的唯一入口)。
   * 1) 读 settings 默认 provider(规则与 M1 runner 一致:isDefault → providers[0],都没有抛中文);
   * 2) 按 baseUrl 选引擎:isMockUrl → mockStream(内置导演 canned;仅 mock:// 生效),
   *    否则 → 注入的 io.streamChat(生产 = provider.streamChat,测试 = fake,行为不变);
   * 3) 错误(HTTP/流内 error/解析)原样上抛,由调用方(chatJson/generateBody/runSelfCheck)处置。
   * 4) M2a Task 4 账本:recordAudit 包住本次调用(重试/自审的每一次独立调用各记一行);
   *    动作由调用方按阶段给(方向提案/全书规划/章纲/正文生成/自审检查…),provider 记
   *    'mock'(mock://)或 baseUrl 的 host;io.auditFile 缺省则零行为变化。
   */
  private async chatText(messages: ChatMsg[], 动作: string, signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) throw new Error('已取消')
    const settings = await loadSettings(this.io.settingsFile)
    const p = settings.providers.find((x) => x.isDefault === true) ?? settings.providers[0] ?? null
    if (p === null) throw new Error('请先在设置中配置 AI 服务商')
    const o: StreamOpts = { messages, baseUrl: p.baseUrl, apiKey: p.apiKey, model: p.model }
    const engine: (
      opts: StreamOpts,
      deps: { onChunk: (text: string) => void; signal?: AbortSignal }
    ) => Promise<StreamResult> = isMockUrl(p.baseUrl)
      ? (opts, deps) => mockStream(opts, deps.onChunk, deps.signal)
      : (opts, deps) => this.io.streamChat(opts, deps)
    try {
      const r = await recordAudit(
        this.io.auditFile,
        { 场景: 'director', 动作, provider: providerName(p.baseUrl) },
        () => engine(o, { onChunk: () => undefined, signal })
      )
      return r.text
    } catch (err) {
      if (signal?.aborted || isAbortErr(err)) throw new Error('已取消')
      throw err
    }
  }

  /**
   * JSON 阶段统一驱动(裁决③):每轮重采样同一阶段(同一输入重建消息);
   * extractJson 得 null 或 normalize 得 null 视为失败;最多 3 次,仍失败抛中文错误。
   */
  private async chatJson<T>(
    phase: DirectorPhase,
    input: DirectorInput,
    normalize: (v: unknown) => T | null,
    label: string,
    signal?: AbortSignal
  ): Promise<T> {
    // 盲重试的根因:前几次重采样用完全相同的 messages,模型不知道上次输出哪里不对。
    // 第 2、3 次重试时把"上次返回未通过校验"作为一条 user 反馈追加到本轮消息末尾,
    // 让模型带着上一轮的失败信息重生成,收敛更快(④)。
    let lastFeedback: string | null = null
    for (let attempt = 1; attempt <= MAX_PARSE_ATTEMPTS; attempt++) {
      // 账本动作 = 阶段人话(label:方向提案/全书规划/备选方案/章纲);每次重采样 = 一次独立 AI 调用
      const messages = buildDirectorMessages(phase, input)
      if (lastFeedback !== null) {
        messages.push({ role: 'user', content: lastFeedback })
      }
      const text = await this.chatText(messages, label, signal)
      const parsed = extractJson<unknown>(text)
      if (parsed !== null) {
        const norm = normalize(parsed)
        if (norm !== null) return norm
        lastFeedback = `你上一次返回的 JSON 未能通过结构校验(缺必需字段或类型不符),请严格按要求的 JSON schema 重新输出一次,不要解释、不要多余文字。`
      } else {
        lastFeedback = `你上一次返回的内容不是合法 JSON(可能混入了 markdown 代码块围栏或前后缀文字),请只输出可被 JSON.parse 直接解析的纯 JSON 对象。`
      }
    }
    throw new Error(`AI 输出解析失败:${label}阶段重试 ${MAX_PARSE_ATTEMPTS} 次后仍无法获得合格结果`)
  }

  /** menu 载荷 → 方向卡列表;JSON 形状不对 / 归一后无合格卡 → null(触发重试)。 */
  private menuCardsOf(v: unknown): MenuCard[] | null {
    if (!isRecord(v) || !Array.isArray(v['方向'])) return null
    const cards = normalizeMenuCardList(v['方向'])
    return cards.length > 0 ? cards : null
  }

  /** 把圈定的方向卡渲染成 plan 阶段的「总编选定的方向」摘要文本。 */
  private renderMenuChoice(c: MenuCard): string {
    const parts: string[] = [`题材:${c.题材}`]
    if (c.卖点.length > 0) parts.push(`卖点:${c.卖点.join(';')}`)
    if (c.一句话.trim() !== '') parts.push(`一句话故事:${c.一句话}`)
    return parts.join('\n')
  }

  /** style.md 原文(缺失/空 → ''),注入上限取头部 STYLE_MAX_CHARS。 */
  private async styleOf(bookId: string): Promise<string> {
    try {
      const raw = (await readFile(join(this.root, bookId, 'style.md'), 'utf8')).trim()
      if (raw === '') return ''
      return raw.length > STYLE_MAX_CHARS ? raw.slice(0, STYLE_MAX_CHARS) : raw
    } catch {
      return ''
    }
  }

  /** 偏好.md 注入:取末尾 PREF_MAX_CHARS(最新反馈优先;简单裁剪防超预算)。 */
  private prefTail(偏好: string): string {
    return 偏好.length > PREF_MAX_CHARS ? 偏好.slice(-PREF_MAX_CHARS) : 偏好
  }

  /**
   * 角色/世界观设定注入(M2b Task 3;M3 Task 1 ① 起实现落在 director/settingSection,
   * 与 quality/consistency 共用同一组装点):listSettings 拉两类设定(容错:目录缺失 → [])
   * → composeSettingSection 纯函数按名字序、每类 ≤1500 字裁剪 → 注入文本;charNames = 档案正文
   * 非空(确实会注入)的角色名,供 outline 对 plan 人物卡做同名去重(dedupePlanCharacters)。
   * 空书返回 { text:'', charNames:[] }。
   */
  private async settingsOf(bookId: string): Promise<SettingInjection> {
    return collectSettingInjection(this.root, bookId)
  }

  /** 拉取当前章之前最近 N 章的结构化摘要(_plan/摘要/*.json),补齐长篇剧情记忆;无摘要返回 ''。 */
  private async recentSummariesOf(bookId: string, sortKey: string): Promise<string> {
    const prevKeys = (await listChapters(this.root, bookId))
      .filter((c) => c.sortKey < sortKey)
      .map((c) => c.sortKey)
      .slice(-RECENT_SUMMARY_WINDOW)
    if (prevKeys.length === 0) return ''
    const rows: string[] = []
    for (const key of prevKeys) {
      const s = await readSummary(this.root, bookId, key)
      if (s === null || s.摘要.trim() === '') continue
      const segs = [`第 ${key} 章:${s.摘要.trim()}`]
      if (s.关键变化.length > 0) segs.push(`关键变化:${s.关键变化.join('；')}`)
      if (s.出场人物.length > 0) segs.push(`出场:${s.出场人物.join('、')}`)
      rows.push(segs.join(' | '))
    }
    return rows.join('\n')
  }

  /** 上一章末尾(sortKey 严格小于目标的最大键);无前章/空正文 → ''。 */
  private async prevTailOf(bookId: string, sortKey: string): Promise<string> {
    let prevId: string | null = null
    for (const c of await listChapters(this.root, bookId)) {
      if (c.sortKey < sortKey) prevId = c.id // chapters 已按 sortKey 升序:保留最后一个较小者
    }
    if (prevId === null) return ''
    const text = await readChapter(this.root, bookId, prevId)
    return text.length > PREV_TAIL_CHARS ? text.slice(-PREV_TAIL_CHARS) : text
  }

  /**
   * 定位目标章节文件 id:该 sortKey 已有章节(章节/<sortKey>-*.md)则复用其 id(标题不动,
   * 改名是总编的事);没有则按章纲首个标题候选命名(无合格候选回落「第N章」)。
   * 已有旧稿(非空)先 forceSnapshot,绝不静默覆盖。
   */
  private async resolveChapterId(
    bookId: string,
    sortKey: string,
    cp: ChapterPlan
  ): Promise<string> {
    for (const c of await listChapters(this.root, bookId)) {
      if (c.sortKey === sortKey) {
        const oldText = await readChapter(this.root, bookId, c.id).catch(() => '')
        if (oldText.trim() !== '') {
          await forceSnapshot(this.root, bookId, c.id) // 采纳 AI 稿前的强制快照(兜底)
        }
        return c.id
      }
    }
    const title = cp.标题候选.find((t) => t.trim() !== '')?.trim()
    const fallback = `第${Number(sortKey)}章`
    return `${sortKey}-${sanitizeName(title ?? fallback)}`
  }

  /** 生成一章正文(空结果视为生成失败,抛中文,由上层回退 writing 态)。 */
  private async generateBody(writeInput: DirectorInput, signal?: AbortSignal): Promise<string> {
    const text = (
      await this.chatText(buildDirectorMessages('write', writeInput), '正文生成', signal)
    ).trim()
    if (text === '') throw new Error('正文生成结果为空,请重试')
    return text
  }

  /**
   * 正文生成 + 自审闭环(③ 从 writeChapter 抽出):
   * 首稿 → 自审(重试≤3);不通过(或无法解析)则把"外部返修意见 + 自审问题"合并,
   * 带上【上一稿正文】在原稿上针对性修订一次。externalRepair(质检一致性问题)非空时,
   * 自审重写不得把它丢掉——两类问题并列喂给模型。返回最终正文与自审结论。
   */
  private async generateWithSelfCheck(
    cp: ChapterPlan,
    writeInput: DirectorInput,
    externalRepair: string,
    signal?: AbortSignal
  ): Promise<{ 正文: string; sc: SelfCheckResult | null }> {
    let 正文 = await this.generateBody(writeInput, signal)
    let sc = await this.runSelfCheck(cp, 正文, signal)
    // 确定性去 AI 味双引擎护栏(零额外 token):本地规则引擎命中高分 AI 腔时强制并入自审问题触发返修。
    const deai = analyzeDeai(正文)
    const deaiIssues =
      deai.score >= DEAI_REPAIR_THRESHOLD
        ? deai.hits
            .slice(0, 4)
            .map((h) => `去 AI 味规则命中(${h.rule} ×${h.count}${h.sample ? `，如「${h.sample}」` : ''})`)
        : []
    const needRepair = sc === null || !sc.通过 || deaiIssues.length > 0
    if (needRepair) {
      const mergedSc: SelfCheckResult | null =
        sc === null
          ? deaiIssues.length > 0
            ? { 通过: false, 问题: deaiIssues, 建议: '清除上述模板化 AI 表达,改用具体动作与感官细节重写。' }
            : null
          : {
              通过: false,
              问题: [...sc.问题, ...deaiIssues],
              建议:
                sc.建议.trim() !== ''
                  ? sc.建议
                  : '清除上述 AI 腔与模板表达,用具体场景与对话推进情节。'
            }
      const selfIssues = formatSelfCheckIssues(mergedSc)
      // 外部返修意见(一致性问题)与自审/去AI味问题并列:先外部、后自审,模型两拨都看得到。
      const 返修意见 =
        externalRepair !== '' && selfIssues !== ''
          ? `【外部检查指出的问题】\n${externalRepair}\n\n【自审指出的问题】\n${selfIssues}`
          : externalRepair !== ''
            ? externalRepair
            : selfIssues
      正文 = await this.generateBody({ ...writeInput, 返修意见, 上一稿: 正文 }, signal)
      // 省 token:重写后不再第二次自审(最多一次返修);首稿问题并入 sc 报告给人看。
      sc = {
        通过: false,
        问题: mergedSc?.问题 ?? ['首次自审无法解析'],
        建议: mergedSc?.建议 ?? ''
      }
    }
    return { 正文, sc }
  }

  /** selfcheck:对照章纲审正文;JSON 无法解析时重采样重试(≤3),仍失败返回 null。 */
  private async runSelfCheck(cp: ChapterPlan, 正文: string, signal?: AbortSignal): Promise<SelfCheckResult | null> {
    for (let attempt = 1; attempt <= SELFCHECK_RETRIES; attempt++) {
      const messages = buildDirectorMessages('selfcheck', { 章纲: cp })
      messages.push({ role: 'user', content: 正文 }) // 待审正文由调用方追加为末条 user
      const parsed = extractJson<unknown>(await this.chatText(messages, '自审检查', signal))
      if (parsed !== null) {
        const r = normalizeSelfCheck(parsed)
        if (r !== null) return r
      }
    }
    return null
  }

  // ---- 内部:写锁(跨进程防重入) -------------------------------------------------

  private lockPath(bookId: string): string {
    return join(this.root, bookId, '_plan', LOCK_NAME)
  }

  /** 获取写锁:'wx' 独占建文件;已存在且未陈旧 → 抛「正在生成中」;陈旧锁抢占后重试。 */
  private async acquireLock(bookId: string): Promise<void> {
    const p = this.lockPath(bookId)
    try {
      await writeFile(p, JSON.stringify({ at: this.ts() }), { flag: 'wx' })
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'EEXIST') throw err
    }
    // 锁已存在:判陈旧
    let stale = false
    try {
      const body = JSON.parse(await readFile(p, 'utf8')) as { at?: unknown }
      const at = typeof body.at === 'number' ? body.at : NaN
      stale = Number.isNaN(at) || this.ts() - at > LOCK_STALE_MS
    } catch {
      stale = true // 读不到内容视为陈旧
    }
    if (!stale) throw new Error('章节正在生成中,请稍后重试(写锁存在)')
    await unlink(p).catch(() => undefined)
    await this.acquireLock(bookId) // 抢占后重试(极端并发下递归深度 ≤2)
  }

  /** 释放写锁(不存在/删除失败都容忍)。 */
  private async releaseLock(bookId: string): Promise<void> {
    await unlink(this.lockPath(bookId)).catch(() => undefined)
  }
}
