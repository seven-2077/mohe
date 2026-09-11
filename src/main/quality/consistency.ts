// 一致性检查服务(M2a Task 3):读本章正文 + 已定稿设定源 → 中文提示词(要求纯 JSON)→
// 经注入 chat 取全文 → extractJson/CIssue 归一(级别/类型白名单,非法项丢弃)→ 按级别排序
// (🔴 > 🟠 > 🟡)→ 返回分级问题报告。只出报告不改稿:本模块零写盘(不写正文、不写任何侧车)。
//
// 约束(见内部计划文档 Global Constraints / Task 3;
//       设定源扩展见内部计划文档 Task 1 ①):
// - 纯 TS、禁 Electron;文件 IO 只读且全容错:plan.json(_plan/plan.json)经 planfiles.readPlan、
//   meta.json 经 domain/library.readBook、角色/世界观档案经 director/settingSection
//   (listSettings → composeSettingSection)、最近前章摘要经 planfiles.readSummary —— 文件缺失/
//   坏 JSON/读失败一律按「该设定源不存在」处理(不注入对应提示词段,不抛错);
// - 设定源口径与 write/outline 同源(M3 Task 1 ①):档案(角色/世界观)是权威设定源,经共享模块
//   director/settingSection 的 collectSettingInjection 组装(composeSettingSection:名字序、
//   跳过空正文、每类 ≤1500 字),并用同一模块的 dedupePlanCharacters 把「已有非空档案」的人物
//   从 plan 人物卡里剔除 —— 同一人物只注入一处(档案版),避免两处口径漂移与重复注入;
// - AI 通道为注入 chat((messages) => Promise<string>),mock:// 由调用方把 chat 接到 mockStream
//   (mock 按 system 结构锚点命中一致性阶段回 canned JSON);本文件不 import ai/provider 运行时,
//   只 type-import ChatMsg(与 summary.ts / director/prompts 同法);
// - 容错:本章空正文(该 sortKey 无章节、读失败或正文全空白)→ {ok:false,error:'章节为空'},
//   不调模型;AI 输出无法归一为合格问题列表时重采样重试一次,仍失败 → {ok:false,error:中文};
//   chat 抛错(网络/超时/取消)一律收敛为 {ok:false,error:中文},不向上抛;
// - CIssue 收窄:级别 ∈ {🔴🟠🟡}、类型 ∈ {设定 人物 时间线 事实 文风} 白名单,非法项丢弃;
//   问题数 ≤ CONSISTENCY_MAX_ISSUES(10,与提示词契约一致,排序后截断保「级别优先」);
//   问题列表空数组 = 无问题(合法结果);sortKey 白名单 ^[0-9]{3}$(防路径穿越,同 engine 口径)。
import type { ChatMsg } from '../ai/provider'
import { listChapters, readBook, readChapter } from '../domain/library'
import { readPlan, readSummary, type PlanDoc } from '../director/planfiles'
import { collectSettingInjection, dedupePlanCharacters } from '../director/settingSection'
import { extractJson } from '../director/parse'
import { recordAudit } from './audit' // M2a Task 4:一致性检查 AI 调用账本(每尝试一行)
import {
  ISSUE_LEVELS,
  ISSUE_TYPES,
  type CIssue,
  type CIssue级别,
  type CIssue类型,
  type ConsistencyResult
} from '../../shared/types'
// M2a Task 7:跨 IPC DTO(CIssue 家族/ConsistencyResult)上提 shared/types —— preload/渲染层
// 与 IPC 边界同形;此处 type-only import 并 re-export(白名单常量 ISSUE_LEVELS/ISSUE_TYPES 亦
// re-export),保持既有 `from '../quality/consistency'` 调用方路径不变(与 audit.ts 同法)。
export type { CIssue, CIssue级别, CIssue类型, ConsistencyResult } from '../../shared/types'
export { ISSUE_LEVELS, ISSUE_TYPES } from '../../shared/types'

/** AI 输出解析失败时的重采样次数(含首次;即坏输出共允许重试一次)。 */
export const CONSISTENCY_ATTEMPTS = 2

/** 单次报告问题数上限(提示词契约 ≤10;超量截断保级别优先,宁缺毋滥)。 */
export const CONSISTENCY_MAX_ISSUES = 10

/** 章节键白名单:仅三位数字(与 engine SORT_KEY_RE / summary.ts 同口径)。 */
const SORT_KEY_RE = /^[0-9]{3}$/

/** 可索引对象守卫(AI JSON 由对象/数组构成,不含函数)。 */
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null

/** 必填文本:仅接受非空白字符串;缺失/非 string/全空白 → null。 */
function requiredText(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v : null
}

/** 必填文本并去首尾空白(依据类字段、设定行统一 trim 再入提示词/报告)。 */
function requiredTrim(v: unknown): string | null {
  const t = requiredText(v)
  return t === null ? null : t.trim()
}

// ---- CIssue 域类型与白名单 ------------------------------------------------
// CIssue/CIssue级别/CIssue类型/ConsistencyResult 与白名单常量 ISSUE_LEVELS/ISSUE_TYPES
// 自 M2a Task 7 起单源 shared/types.ts(顶部 type-import + re-export);本文件保留守卫与排序。

const isIssueLevel = (v: unknown): v is CIssue级别 =>
  typeof v === 'string' && (ISSUE_LEVELS as readonly string[]).includes(v)
const isIssueType = (v: unknown): v is CIssue类型 =>
  typeof v === 'string' && (ISSUE_TYPES as readonly string[]).includes(v)

/** 级别展示排序权重(值越小越靠前):🔴(0) > 🟠(1) > 🟡(2)。 */
const LEVEL_RANK: Record<CIssue级别, number> = { '🔴': 0, '🟠': 1, '🟡': 2 }

// ---- 设定源收集(只读容错:任一源缺失/坏 JSON/读失败 → 视为不存在) --------------

/** 设定源集合(空值/空数组 = 该源不存在,构建提示词时跳过对应段)。 */
export interface ConsistencySources {
  /**
   * 人物卡:『姓名:定位,性格』(plan.json 人物,一行一位);
   * M3 Task 1 ① 起:已有非空角色档案的人物会被 dedupePlanCharacters 剔除(同一人物只在档案处注入一次)。
   */
  人物: string[]
  /** 世界观(plan.json 世界观全文) */
  世界观: string
  /** 卷走向:『标题:走向』(plan.json 卷,一行一卷) */
  卷走向: string[]
  /** 书籍类型(meta.json genre) */
  类型: string
  /** 书籍梗概(meta.json synopsis) */
  梗概: string
  /**
   * 角色/世界观档案注入文本(M3 Task 1 ①;与 write/outline 同口径 —— 共享模块
   * director/settingSection.collectSettingInjection → composeSettingSection:
   * 按名字序、跳过空正文、每类 ≤1500 字,形如『【角色】\n◆ 姓名\n正文』);无档案 → ''(不渲染该段)。
   */
  档案: string
  /** 最近前章(sortKey 前驱)结构化摘要文本(不存在则 '') */
  前章摘要: string
}

/**
 * plan.json 结果 → PlanDoc 形状的**宽松投影**(缺失字段给默认值、形状不符项留空),
 * 供共享纯函数 dedupePlanCharacters 做同名去重;投影后仍按本模块原有的「姓名/定位/性格必填」
 * 校验逐条过滤 —— 故对畸形 plan.json 的行为与 M2a 原实现完全一致(只多一层去重)。
 * readPlan 已容错(缺失/坏 JSON → null),此处再兜一层对象守卫。
 */
function asPlanDoc(v: unknown): PlanDoc {
  const rec = isRecord(v) ? v : {}
  const strs = (x: unknown): string[] =>
    Array.isArray(x) ? x.filter((e): e is string => typeof e === 'string') : []
  const recs = (x: unknown): Record<string, unknown>[] =>
    Array.isArray(x) ? x.filter(isRecord) : []
  return {
    题材: typeof rec.题材 === 'string' ? rec.题材 : '',
    卖点: strs(rec.卖点),
    世界观: typeof rec.世界观 === 'string' ? rec.世界观 : '',
    人物: recs(rec.人物).map((c) => ({
      姓名: typeof c.姓名 === 'string' ? c.姓名 : '',
      定位: typeof c.定位 === 'string' ? c.定位 : '',
      性格: typeof c.性格 === 'string' ? c.性格 : ''
    })),
    卷: recs(rec.卷).map((x) => ({
      标题: typeof x.标题 === 'string' ? x.标题 : '',
      走向: typeof x.走向 === 'string' ? x.走向 : '',
      章数建议: typeof x.章数建议 === 'number' ? x.章数建议 : 0
    }))
  }
}

/**
 * 从 plan.json 收人物卡/世界观/卷走向;缺失/坏 JSON/形状不符 → 全空(不注入)。
 * @param charNames 已有非空角色档案的人物名(来自 collectSettingInjection)——命中者从人物卡剔除
 *                  (口径与 write/outline 的 dedupePlanCharacters 完全一致,同一人物不重复注入)。
 */
async function collectPlanSources(
  root: string,
  bookId: string,
  charNames: ReadonlySet<string>
): Promise<{
  人物: string[]
  世界观: string
  卷走向: string[]
}> {
  const raw = await readPlan(root, bookId) // loadJson 容错:缺失/坏 JSON → null
  if (!isRecord(raw)) return { 人物: [], 世界观: '', 卷走向: [] }
  const plan = dedupePlanCharacters(asPlanDoc(raw), charNames)
  const 人物: string[] = []
  for (const c of plan.人物) {
    const 姓名 = requiredTrim(c.姓名)
    const 定位 = requiredTrim(c.定位)
    const 性格 = requiredTrim(c.性格)
    if (姓名 === null || 定位 === null || 性格 === null) continue
    人物.push(`${姓名}:${定位},${性格}`)
  }
  const 卷走向: string[] = []
  for (const v of plan.卷) {
    const 标题 = requiredTrim(v.标题)
    const 走向 = requiredTrim(v.走向)
    if (标题 === null || 走向 === null) continue
    卷走向.push(`${标题}:${走向}`)
  }
  return { 人物, 世界观: requiredTrim(plan.世界观) ?? '', 卷走向 }
}

/** 从 meta.json 收类型/梗概;缺失/坏 JSON → 空串(不注入)。 */
async function collectMetaSources(
  root: string,
  bookId: string
): Promise<{
  类型: string
  梗概: string
}> {
  const meta = await readBook(root, bookId) // 缺失/坏 JSON → null
  if (!isRecord(meta)) return { 类型: '', 梗概: '' }
  return {
    类型: requiredTrim(meta.genre) ?? '',
    梗概: requiredTrim(meta.synopsis) ?? ''
  }
}

/** 结构化摘要 → 提示词内的一段落文本(供后续章节对照"已定稿事实")。 */
function formatSummaryText(s: {
  sortKey: string
  摘要: string
  关键变化: string[]
  出场人物: string[]
}): string {
  const parts = [`(第 ${s.sortKey} 章)${s.摘要}`]
  if (s.关键变化.length > 0) parts.push(`关键变化:${s.关键变化.join('; ')}`)
  if (s.出场人物.length > 0) parts.push(`出场人物:${s.出场人物.join('、')}`)
  return parts.join('\n')
}

/** 本章正文与最近前章摘要;该 sortKey 在章节列表中不存在 → null(与 summary 同语义,视为空章)。 */
async function gatherChapterOf(
  root: string,
  bookId: string,
  sortKey: string
): Promise<{ 正文: string; 前章摘要: string } | null> {
  const chapters = await listChapters(root, bookId) // 按 sortKey 升序;目录缺失 → []
  const idx = chapters.findIndex((c) => c.sortKey === sortKey)
  if (idx === -1) return null
  const 正文 = await readChapter(root, bookId, chapters[idx].id).catch(() => '')
  let 前章摘要 = ''
  if (idx > 0) {
    const prev = await readSummary(root, bookId, chapters[idx - 1].sortKey)
    if (prev !== null) 前章摘要 = formatSummaryText(prev)
  }
  return { 正文, 前章摘要 }
}

// ---- 提示词 ---------------------------------------------------------------

/**
 * 构建一致性检查的 [system, user] 消息。
 * system 的身份块必须含阶段词『一致性检查』(mock:// 按 **system 首块(身份块)** 的结构锚点探测回
 * canned;被注入的 style.md 等用户文本只会落在 system 中后段或 user,结构性不参与判定)。
 * user 内嵌【人物卡】【世界观】【卷走向】【书中设定·角色与世界观档案】【书籍类型】【书籍梗概】
 * 【最近前章摘要】(仅注入存在的源)与【本章正文】;判定纪律要求只对照给定设定与已定稿事实、
 * 区分确认/可能冲突、类型与级别走白名单、≤10 条、不臆造,并以档案(权威设定源)为准。
 */
export function buildConsistencyMessages(正文: string, src: ConsistencySources): ChatMsg[] {
  const system = [
    '【身份】你是资深网文编辑部的一致性检查助手:只对照给定的已定稿设定与已定稿事实诊断本章,输出分级问题报告;只出报告,不改稿。',
    '【当前任务】对本章做一致性检查:识别本章与设定资料(全书规划设定、角色/世界观档案)、与前章已定稿摘要之间在 时间线、人物(性格/称呼/能力)、已发生事实、世界观设定、文风 上的冲突。',
    '【输出纪律】只输出一个纯 JSON 对象,除此之外不输出任何前言、解释、正文或 Markdown 排版;允许用 ```json 围栏包裹(解析时会自动剥除)。'
  ].join('\n\n')
  const user = [
    '【任务】对照下列给出的设定与摘要段落:人物卡、世界观、卷走向(来自全书规划)、角色与世界观档案(书中设定;若本书登记了档案,人物性格/身世/能力与世界规则一律以档案为准)、书籍类型、书籍梗概,以及最近前章摘要(若本章为第一章或前章尚未生成摘要,则该段不存在)——一律以实际列出的段落为准,未列出的设定视作不存在;再对照【本章正文】,做一致性检查并输出分级问题报告。',
    '【判定纪律】',
    '1. 只对照「给定设定」与「已定稿事实」:设定只以下方列出段落为准,事实只以最近前章摘要与本章正文为准;不得臆造、不得引入资料之外的设定;',
    '2. 档案优先:同一人物同时出现在「人物卡」与「书中设定·角色与世界观档案」两段时以档案为准;已有档案的人物不会再以人物卡形式重复给出(系统已按同名去重),报告不得因两处描述不同而记冲突;',
    '3. 区分强度,只报真问题:与设定/摘要直接矛盾的确认冲突 → 级别 🔴;表述含糊、与设定走向/暗示不符的可能冲突 → 级别 🟠;称呼、语气等轻微存疑 → 级别 🟡;',
    '4. 类型只能取下列之一:设定 / 人物 / 时间线 / 事实 / 文风,每条取最贴切的一个;',
    '5. 每条问题必须给全三处依据:章节依据(引用本章正文原句或情节)、设定依据(引用所对照的设定/摘要原文)、说明(一句话讲清冲突点与建议核对方向);',
    '6. 最多 10 条,宁缺毋滥;没有问题就输出空数组。',
    '只输出如下结构的纯 JSON,字段名与层级原样、不得增减,不得输出 JSON 之外的任何文字:',
    '{"问题":[{"级别":"🔴","类型":"设定","章节依据":"……","设定依据":"……","说明":"……"}]}'
  ]
  const sections: string[] = []
  if (src.人物.length > 0) sections.push(`【人物卡】\n${src.人物.join('\n')}`)
  if (src.世界观 !== '') sections.push(`【世界观】\n${src.世界观}`)
  if (src.卷走向.length > 0) sections.push(`【卷走向】\n${src.卷走向.join('\n')}`)
  if (src.档案 !== '') sections.push(`【书中设定·角色与世界观档案】\n${src.档案}`)
  if (src.类型 !== '') sections.push(`【书籍类型】${src.类型}`)
  if (src.梗概 !== '') sections.push(`【书籍梗概】\n${src.梗概}`)
  if (src.前章摘要 !== '') sections.push(`【最近前章摘要】\n${src.前章摘要}`)
  sections.push(`【本章正文】\n${正文.trim()}`)
  return [
    { role: 'system', content: system },
    { role: 'user', content: [...user, ...sections].join('\n') }
  ]
}

// ---- 归一 ----------------------------------------------------------------

/** 单项问题收窄:级别/类型走白名单、三处依据必填非空;任一不合格 → null(该项丢弃)。 */
export function normalizeIssue(item: unknown): CIssue | null {
  if (!isRecord(item)) return null
  const 级别 = item.级别
  const 类型 = item.类型
  if (!isIssueLevel(级别) || !isIssueType(类型)) return null
  const 章节依据 = requiredTrim(item.章节依据)
  if (章节依据 === null) return null
  const 设定依据 = requiredTrim(item.设定依据)
  if (设定依据 === null) return null
  const 说明 = requiredTrim(item.说明)
  if (说明 === null) return null
  return { 级别, 类型, 章节依据, 设定依据, 说明 }
}

/**
 * 问题列表归一:必须为数组;逐项收窄、非法项丢弃;合法项全无且存在非法项(整表垃圾)
 * → null(触发重试,避免把模型误输出吞成「无问题」);空数组 = 无问题,返回 []。
 */
export function normalizeIssueList(v: unknown): CIssue[] | null {
  if (!Array.isArray(v)) return null
  const kept: CIssue[] = []
  let sawInvalid = false
  for (const item of v) {
    const issue = normalizeIssue(item)
    if (issue === null) {
      sawInvalid = true
      continue
    }
    kept.push(issue)
  }
  if (kept.length === 0 && sawInvalid) return null
  return kept
}

/** 从脏文本提问题列表:extractJson + normalizeIssueList;任一环节失败返回 null(触发重试)。 */
export function parseConsistencyText(raw: string): CIssue[] | null {
  const parsed = extractJson<unknown>(raw)
  if (parsed === null || !isRecord(parsed)) return null
  return normalizeIssueList(parsed.问题)
}

/** 按级别降序稳定排序(🔴 > 🟠 > 🟡;同级保持原相对顺序,不动原数组)。 */
export function sortIssues(issues: readonly CIssue[]): CIssue[] {
  return [...issues].sort((a, b) => LEVEL_RANK[a.级别] - LEVEL_RANK[b.级别])
}

// ---- 主入口 ---------------------------------------------------------------

export interface ConsistencyCheckInput {
  root: string
  bookId: string
  sortKey: string
  /** AI 通道:接收 [system, user] 消息并返回完整文本(mock:// 与真实 provider 皆可注入)。 */
  chat: (messages: ChatMsg[]) => Promise<string>
  /**
   * M2a Task 4 账本(可选):提供 { file, provider } 时,本服务内的每次 chat 调用
   * (含解析失败重试的每一次)都写一行账本(场景='consistency',动作='一致性检查')。
   * provider 由调用方给出:接 mock:// 通道传 'mock',真实通道传 baseUrl 宿主。缺省不记账。
   */
  audit?: { file: string; provider: string }
}

/**
 * 对一章做一致性检查并返回分级问题报告(只出报告,不改稿、零写盘)。
 * @returns ok:true 携带按级别排序(🔴>🟠>🟡)的问题列表(空数组=无问题),条数 ≤ 10;
 *          ok:false 携带中文错误:空正文/无章节 → '章节为空'(不调模型)、
 *          非法 sortKey、AI 输出重试后仍无法解析、chat 抛错 等(容错不崩)。
 */
export async function checkConsistency(input: ConsistencyCheckInput): Promise<ConsistencyResult> {
  const { root, bookId, sortKey, chat, audit } = input
  if (!SORT_KEY_RE.test(sortKey)) {
    return { ok: false, error: `非法章节键:${sortKey}(须为三位数字,如 001)` }
  }
  let gathered: { 正文: string; 前章摘要: string } | null
  try {
    gathered = await gatherChapterOf(root, bookId, sortKey)
  } catch {
    return { ok: false, error: '一致性检查失败:读取章节资料出错' }
  }
  if (gathered === null || gathered.正文.trim() === '') {
    return { ok: false, error: '章节为空' } // 该 sortKey 无章节/正文空白:不调模型
  }
  // 设定源组装(M3 Task 1 ①):先读档案(权威源,同时给出需去重的角色名),再以同名去重口径读 plan
  const 档案 = await collectSettingInjection(root, bookId)
  const [plan, meta] = await Promise.all([
    collectPlanSources(root, bookId, new Set(档案.charNames)),
    collectMetaSources(root, bookId)
  ])
  const messages = buildConsistencyMessages(gathered.正文, {
    人物: plan.人物,
    世界观: plan.世界观,
    卷走向: plan.卷走向,
    类型: meta.类型,
    梗概: meta.梗概,
    档案: 档案.text,
    前章摘要: gathered.前章摘要
  })

  let issues: CIssue[] | null = null
  for (let attempt = 1; attempt <= CONSISTENCY_ATTEMPTS; attempt++) {
    let raw: string
    try {
      // chat 自身抛错(网络/超时/取消)收敛为中文错误,不上抛;有账本时每次尝试记一行
      raw = await (audit === undefined
        ? chat(messages)
        : recordAudit(
            audit.file,
            { 场景: 'consistency', 动作: '一致性检查', provider: audit.provider },
            () => chat(messages)
          ))
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      return { ok: false, error: `一致性检查失败:${detail}` }
    }
    issues = parseConsistencyText(raw)
    if (issues !== null) break
  }
  if (issues === null) {
    return {
      ok: false,
      error: `一致性检查解析失败:AI 输出无法解析为合格问题列表(已重试 ${CONSISTENCY_ATTEMPTS} 次)`
    }
  }
  // 级别降序后截断到上限(超量丢低级别项,保 🔴 优先)
  const sorted = sortIssues(issues).slice(0, CONSISTENCY_MAX_ISSUES)
  return { ok: true, 问题: sorted }
}
