// consistency.ts 单测(M2a Task 3):一致性检查服务(读正文+设定源 → 提示词 → chat → 归一 → 排序)。
//
// 覆盖:
// - 真临时书库 + fake chat 回 canned JSON → {ok:true,问题:[1 条 🟠/时间线]};plan.json 人物卡/
//   世界观/卷走向 与 meta 类型/梗概注入 user 提示词;无前章时不含【最近前章摘要】段;
// - M3 Task 1 ① 设定源并入档案:角色/世界观档案注入 user(【书中设定·角色与世界观档案】)、
//   档案与正文冲突可被查出(chat 收到档案原文并据此回问题)、档案同名人物卡被去重(不重复注入)、
//   空正文档案不触发去重、无档案时行为不变(回归);
// - chat 返回 ```json 围栏包裹 / 首坏后好的 JSON → 成功(剥围栏 + 重试一次);
// - 空问题数组 → {ok:true,问题:[]}(=无问题);
// - 坏 JSON 两次(含整表非法项)→ {ok:false,error:中文},chat 恰好调用 CONSISTENCY_ATTEMPTS 次;
//   chat 抛错 → {ok:false,error:中文} 不重试;
// - 空正文/无章节/非法 sortKey → {ok:false,error:'章节为空'|非法章节键},不调模型;
// - 乱序问题(🟡🔴🟠…)→ 返回按 🔴>🟠>🟡 排序;超过 10 条截断(低级别先丢);
// - 前章摘要注入:002 检查时最近前章 001 的 _plan/摘要/001.json 注入 user 提示词;
// - mock:// 全链路:chat 接 mockStream → ok 且恰 1 条 🟠/时间线;
// - 归一/提示词单元:白名单非法项丢弃、整表垃圾 → null(触发重试)、级别白名单收窄。
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { createBook, createChapter, saveChapter } from '../../domain/library'
import { createSetting, KIND_DIR } from '../../domain/settingstore'
import { DIRECTOR_CONSISTENCY_JSON, mockStream } from '../../ai/mock'
import type { ChatMsg, StreamOpts } from '../../ai/provider'
import { savePlan, saveSummary, type ChapterSummary, type PlanDoc } from '../../director/planfiles'
import { extractJson } from '../../director/parse'
import {
  buildConsistencyMessages,
  checkConsistency,
  CONSISTENCY_ATTEMPTS,
  CONSISTENCY_MAX_ISSUES,
  type CIssue,
  type ConsistencySources,
  normalizeIssue,
  normalizeIssueList,
  parseConsistencyText,
  sortIssues
} from '../consistency'
import { readAudit } from '../audit' // M2a Task 4:账本断言

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'consistency-'))
})

/** 与 mock 世界同背景的一章正文(具名人物 老吴/小满,含行程表述——时间线问题样本)。 */
const 正文 =
  '深夜,驾驶舱的灯暗了一盏。小满趴在货舱门上听了一阵,回头压着嗓子说:它在挪窝。老吴没有回头,盯着星图边缘那条慢慢成形的航线,半晌才说:到了暗区再拆箱。两人对视,谁都没有先开口。通讯台忽然亮了,一段没有署名的文字跳上屏幕,货舱里安静下来,仿佛整艘船都在替他们做决定。'

/** 空白设定源(测试"只注入存在的源"的基准)。 */
const EMPTY_SOURCES: ConsistencySources = {
  人物: [],
  世界观: '',
  卷走向: [],
  类型: '',
  梗概: '',
  档案: '',
  前章摘要: ''
}

/** canned 归一后的期望问题(mock 契约:恰 1 条、级别 🟠、类型 时间线)。 */
const CANNED_ISSUE = extractJson<{ 问题: unknown[] }>(DIRECTOR_CONSISTENCY_JSON)!
  .问题[0] as unknown as CIssue

/** 乱序五条(🟡→🔴→🟠→🔴→🟠),验证排序。 */
const MIXED_JSON = JSON.stringify({
  问题: [
    { 级别: '🟡', 类型: '文风', 章节依据: 'A1', 设定依据: 'S1', 说明: '称呼小瑕疵' },
    { 级别: '🔴', 类型: '事实', 章节依据: 'A2', 设定依据: 'S2', 说明: '与前章摘要直接矛盾' },
    { 级别: '🟠', 类型: '时间线', 章节依据: 'A3', 设定依据: 'S3', 说明: '行程天数可能冲突' },
    { 级别: '🔴', 类型: '设定', 章节依据: 'A4', 设定依据: 'S4', 说明: '世界观直接矛盾' },
    { 级别: '🟠', 类型: '人物', 章节依据: 'A5', 设定依据: 'S5', 说明: '称呼与性格可能不符' }
  ]
})

/** plan.json 夹具:人物卡 2 位 / 世界观 / 卷走向(含"多跑三天"时间信号)。 */
const PLAN_FIXTURE: PlanDoc = {
  题材: '星际公路片',
  卖点: ['师徒羁绊', '黑色幽默'],
  世界观:
    '太阳系边疆殖民地,老货运飞船跑短途线路,航道之外是无人监管的暗区,旧时代的信标与残骸漂浮其间。',
  人物: [
    { 姓名: '老吴', 定位: '主角船长', 性格: '嘴硬心软' },
    { 姓名: '小满', 定位: '徒弟', 性格: '机灵莽撞' }
  ],
  卷: [
    {
      标题: '第一卷:上路',
      走向: '接下神秘货单,师徒决定绕行暗区,要多跑三天查清货单来历',
      章数建议: 3
    }
  ]
}

/** 建一本含 001 章(正文自定;genre/synopsis 落 meta.json)的临时书;返回 bookId。 */
async function bookWithChapter(
  content: string = 正文,
  title = '一致性服务书',
  meta: { genre?: string; synopsis?: string } = {
    genre: '科幻',
    synopsis: '师徒在太阳系边疆跑货运,货箱里藏着一个不该存在的人。'
  }
): Promise<string> {
  const book = await createBook(root, { title, genre: meta.genre, synopsis: meta.synopsis })
  const ch = await createChapter(root, book.id, '第一章')
  await saveChapter(root, book.id, ch.id, content)
  return book.id
}

/** 依序回包的 fake chat;记录调用次数与最近一次收到的消息。 */
function fakeChat(...replies: string[]): {
  chat: (messages: ChatMsg[]) => Promise<string>
  calls: () => number
  lastMessages: () => ChatMsg[] | null
} {
  let n = 0
  let last: ChatMsg[] | null = null
  return {
    chat: (messages) => {
      last = messages
      const reply = replies[Math.min(n, replies.length - 1)]
      n++
      return Promise.resolve(reply)
    },
    calls: () => n,
    lastMessages: () => last
  }
}

/** 把 chat 接到 mockStream(模拟 mock:// provider 的逐帧流),返回完整文本。 */
async function mockChat(messages: ChatMsg[]): Promise<string> {
  const o: StreamOpts = { messages, baseUrl: 'mock://demo', apiKey: '', model: 'mock-model' }
  const r = await mockStream(o, () => undefined)
  return r.text
}

describe('checkConsistency:成功路径(fake canned → 归一 + 排序)', () => {
  it('真书库一章 + canned → ok:true 恰 1 条 🟠/时间线;plan/meta 注入 user 提示词', async () => {
    const bookId = await bookWithChapter()
    await savePlan(root, bookId, PLAN_FIXTURE)
    const { chat, lastMessages } = fakeChat(DIRECTOR_CONSISTENCY_JSON)

    const result = await checkConsistency({ root, bookId, sortKey: '001', chat })

    expect(result).toEqual({ ok: true, 问题: [CANNED_ISSUE] })
    const msgs = lastMessages()!
    expect(msgs).toHaveLength(2)
    expect(msgs[0].role).toBe('system')
    expect(msgs[0].content).toContain('一致性检查')
    const user = msgs[1].content
    expect(user).toContain(正文.trim())
    // 设定源注入:人物卡/世界观/卷走向/书籍类型/书籍梗概 各段到场
    expect(user).toContain('【人物卡】')
    expect(user).toContain('老吴:主角船长,嘴硬心软')
    expect(user).toContain('小满:徒弟,机灵莽撞')
    expect(user).toContain('【世界观】')
    expect(user).toContain('无人监管的暗区')
    expect(user).toContain('【卷走向】')
    expect(user).toContain('第一卷:上路')
    expect(user).toContain('要多跑三天查清货单来历')
    expect(user).toContain('【书籍类型】科幻')
    expect(user).toContain('【书籍梗概】')
    expect(user).toContain('货箱里藏着一个不该存在的人')
    // 本章为 001(无前章)→ 不注入【最近前章摘要】段
    expect(user).not.toContain('【最近前章摘要】')
  })

  it('chat 返回 ```json 围栏包裹 → 剥围栏后成功', async () => {
    const bookId = await bookWithChapter()
    const fenced = '```json\n' + DIRECTOR_CONSISTENCY_JSON + '\n```'
    const result = await checkConsistency({
      root,
      bookId,
      sortKey: '001',
      chat: fakeChat(fenced).chat
    })
    expect(result).toEqual({ ok: true, 问题: [CANNED_ISSUE] })
  })

  it('空问题数组 → ok:true 且 问题:[](无问题也是合法报告)', async () => {
    const bookId = await bookWithChapter()
    const result = await checkConsistency({
      root,
      bookId,
      sortKey: '001',
      chat: fakeChat(JSON.stringify({ 问题: [] })).chat
    })
    expect(result).toEqual({ ok: true, 问题: [] })
  })

  it('乱序问题 → 按级别排序返回(🔴>🟠>🟡;同级保序)', async () => {
    const bookId = await bookWithChapter()
    const { chat } = fakeChat(MIXED_JSON)
    const result = await checkConsistency({ root, bookId, sortKey: '001', chat })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.问题.map((i) => i.级别)).toEqual(['🔴', '🔴', '🟠', '🟠', '🟡'])
    expect(result.问题.map((i) => i.说明)).toEqual([
      '与前章摘要直接矛盾',
      '世界观直接矛盾',
      '行程天数可能冲突',
      '称呼与性格可能不符',
      '称呼小瑕疵'
    ])
  })

  it('问题超过 10 条 → 截断到 10(低级别 🟡 先被丢弃)', async () => {
    const bookId = await bookWithChapter()
    const many = {
      问题: [
        ...Array.from({ length: 5 }, (_, i) => ({
          级别: '🔴',
          类型: '事实',
          章节依据: `A${i}`,
          设定依据: `S${i}`,
          说明: `确认冲突${i}`
        })),
        ...Array.from({ length: 5 }, (_, i) => ({
          级别: '🟠',
          类型: '时间线',
          章节依据: `B${i}`,
          设定依据: `T${i}`,
          说明: `可能冲突${i}`
        })),
        { 级别: '🟡', 类型: '文风', 章节依据: 'C', 设定依据: 'U', 说明: '轻微存疑' }
      ]
    }
    const result = await checkConsistency({
      root,
      bookId,
      sortKey: '001',
      chat: fakeChat(JSON.stringify(many)).chat
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.问题).toHaveLength(CONSISTENCY_MAX_ISSUES)
    expect(result.问题.some((i) => i.级别 === '🟡')).toBe(false) // 唯一的 🟡 被截掉
  })

  it('前章摘要注入:检查 002 时最近前章(001)的 _plan/摘要/001.json 进入 user 提示词', async () => {
    const book = await createBook(root, { title: '前章摘要书' })
    await createChapter(root, book.id, '第一章') // 001
    const ch2 = await createChapter(root, book.id, '第二章') // 002
    await saveChapter(root, book.id, ch2.id, 正文)
    const prev: ChapterSummary = {
      sortKey: '001',
      摘要: '师徒接下神秘货单,决定绕行暗区,要多跑三天查清货单来历。',
      关键变化: ['小满发现货箱里有动静', '师徒决定绕行暗区'],
      出场人物: ['老吴', '小满'],
      情绪: '紧张'
    }
    await saveSummary(root, book.id, prev)
    const { chat, lastMessages } = fakeChat(DIRECTOR_CONSISTENCY_JSON)

    const result = await checkConsistency({ root, bookId: book.id, sortKey: '002', chat })

    expect(result.ok).toBe(true)
    const user = lastMessages()![1].content
    expect(user).toContain('【最近前章摘要】')
    expect(user).toContain('(第 001 章)师徒接下神秘货单,决定绕行暗区')
    expect(user).toContain('关键变化:小满发现货箱里有动静; 师徒决定绕行暗区')
    expect(user).toContain('出场人物:老吴、小满')
  })
})

// ---- M3 Task 1 ①:设定源并入角色/世界观档案(与 write/outline 同口径) ----
// 口径来自共享模块 director/settingSection(composeSettingSection + dedupePlanCharacters):
// 档案是权威设定源 → 整体注入 user;已有非空档案的人物 → 从 plan 人物卡剔除(同一人物只注入一处)。

describe('checkConsistency:设定源并入档案(M3 Task 1 ①)', () => {
  /** 与正文直接冲突的角色档案:正文说「到了暗区再拆箱」前老吴饮酒,档案写他滴酒不沾。 */
  const 老吴档案 =
    '# 老吴\n\n五十岁上下,左手虎口有一道旧伤。因伤起誓滴酒不沾,闻到酒味会沉默别过脸去。'
  /** 与 plan.json 世界观不同的档案口径:航道规则以档案为准。 */
  const 航道档案 = '暗区信标会主动改写船载星图坐标,故任何旧星图都不可信。'

  it('①档案与正文冲突能被查出:档案原文进入 user 提示词,chat 据此回问题并被归一保留', async () => {
    const bookId = await bookWithChapter()
    await savePlan(root, bookId, PLAN_FIXTURE)
    await createSetting(root, bookId, 'char', '老吴', 老吴档案)
    await createSetting(root, bookId, 'world', '航道规则', 航道档案)

    // 假 chat:先断言「档案原文确实进了提示词」,再照提示词里的档案原文回一条 🔴/人物 冲突
    const { chat, lastMessages } = fakeChat(
      JSON.stringify({
        问题: [
          {
            级别: '🔴',
            类型: '人物',
            章节依据: '本章:老吴在驾驶舱里给自己倒了一杯酒,仰头喝了',
            设定依据: '角色档案:老吴因伤起誓滴酒不沾,闻到酒味会沉默别过脸去',
            说明: '正文让老吴饮酒,与角色档案的滴酒不沾设定直接矛盾,建议改掉该动作或改写档案。'
          }
        ]
      })
    )
    let sawArchiveInPrompt = false
    const probingChat = (messages: ChatMsg[]): Promise<string> => {
      const user = messages[1].content
      sawArchiveInPrompt =
        user.includes('【书中设定·角色与世界观档案】') &&
        user.includes('滴酒不沾') &&
        user.includes('暗区信标会主动改写船载星图坐标')
      return chat(messages)
    }

    const result = await checkConsistency({ root, bookId, sortKey: '001', chat: probingChat })

    expect(sawArchiveInPrompt).toBe(true) // 档案文本确实注入(否则本用例无判别力)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.问题).toHaveLength(1)
    expect(result.问题[0].级别).toBe('🔴')
    expect(result.问题[0].类型).toBe('人物')
    expect(result.问题[0].设定依据).toContain('滴酒不沾')

    // 档案段紧随 plan 设定之后、正文之前(正文段头也被【任务】行引用 → 取最后一次出现)
    const user = lastMessages()![1].content
    expect(user).toContain('◆ 老吴')
    expect(user).toContain('◆ 航道规则')
    expect(user.indexOf('【书中设定·角色与世界观档案】')).toBeGreaterThan(
      user.indexOf('【卷走向】')
    )
    expect(user.lastIndexOf('【本章正文】')).toBeGreaterThan(
      user.indexOf('【书中设定·角色与世界观档案】')
    )
    // plan.json 的设定源仍在(档案是「并入」而非「替换」)
    expect(user).toContain('【世界观】')
    expect(user).toContain('无人监管的暗区')
  })

  it('②档案同名人物卡被去重:老吴只以档案形式注入一次,无档案的小满卡片原样保留', async () => {
    const bookId = await bookWithChapter()
    await savePlan(root, bookId, PLAN_FIXTURE) // plan 人物:老吴 / 小满
    await createSetting(root, bookId, 'char', '老吴', 老吴档案)
    const { chat, lastMessages } = fakeChat(DIRECTOR_CONSISTENCY_JSON)

    const result = await checkConsistency({ root, bookId, sortKey: '001', chat })

    expect(result.ok).toBe(true)
    const user = lastMessages()![1].content
    // 老吴:plan 人物卡那一行被剔除,只保留档案版(全文只在档案里出现一次)
    expect(user).not.toContain('老吴:主角船长,嘴硬心软')
    expect(user).toContain('◆ 老吴')
    expect(user.split('滴酒不沾').length - 1).toBe(1) // 档案正文只注入一次
    // 小满:没有档案 → 人物卡原样保留(去重不能误伤)
    expect(user).toContain('小满:徒弟,机灵莽撞')
  })

  it('②补充:正文为空的角色档案不触发去重(该人物卡保留,与 write/outline 口径一致)', async () => {
    const bookId = await bookWithChapter()
    await savePlan(root, bookId, PLAN_FIXTURE)
    await createSetting(root, bookId, 'char', '老吴', '   \n') // 全空白 = 不进注入
    const { chat, lastMessages } = fakeChat(DIRECTOR_CONSISTENCY_JSON)

    const result = await checkConsistency({ root, bookId, sortKey: '001', chat })

    expect(result.ok).toBe(true)
    const user = lastMessages()![1].content
    expect(user).toContain('老吴:主角船长,嘴硬心软') // 卡片仍在
    expect(user).not.toContain('◆ 老吴') // 空档案不进【书中设定】段
    expect(user).not.toContain('【书中设定·角色与世界观档案】')
  })

  it('③无档案时行为不变(回归):不注入档案段,两张人物卡都在,plan/meta 设定照旧', async () => {
    const bookId = await bookWithChapter()
    await savePlan(root, bookId, PLAN_FIXTURE)
    const { chat, lastMessages } = fakeChat(DIRECTOR_CONSISTENCY_JSON)

    const result = await checkConsistency({ root, bookId, sortKey: '001', chat })

    expect(result).toEqual({ ok: true, 问题: [CANNED_ISSUE] })
    const user = lastMessages()![1].content
    expect(user).not.toContain('【书中设定·角色与世界观档案】')
    expect(user).toContain('老吴:主角船长,嘴硬心软')
    expect(user).toContain('小满:徒弟,机灵莽撞')
    expect(user).toContain('【世界观】')
    expect(user).toContain('【书籍类型】科幻')
    expect(user).not.toContain('【最近前章摘要】')
  })

  it('档案读盘容错:档案目录异常(被同名文件占位)不影响检查(不抛错、照旧出报告)', async () => {
    const bookId = await bookWithChapter()
    await savePlan(root, bookId, PLAN_FIXTURE)
    // 用同名文件占位 角色/世界观的目录位 → listSettings 的 readdir 失败被容错为 []
    await writeFile(join(root, bookId, KIND_DIR.char), '占位文件', 'utf8')
    await writeFile(join(root, bookId, KIND_DIR.world), '占位文件', 'utf8')
    const { chat, lastMessages } = fakeChat(DIRECTOR_CONSISTENCY_JSON)

    const result = await checkConsistency({ root, bookId, sortKey: '001', chat })

    expect(result.ok).toBe(true)
    const user = lastMessages()![1].content
    expect(user).not.toContain('【书中设定·角色与世界观档案】') // 无可用档案 → 不渲染该段
    expect(user).toContain('老吴:主角船长,嘴硬心软') // 人物卡照旧(档案不可用 = 不去重)
  })
})

describe('checkConsistency:解析失败容错(重试一次,仍失败返回 ok:false 中文)', () => {
  it('首次坏 JSON、二次好 JSON → 重试一次成功(chat 恰好被调 2 次)', async () => {
    const bookId = await bookWithChapter()
    const f = fakeChat('这不是 JSON,只是一段碎语。', DIRECTOR_CONSISTENCY_JSON)
    const result = await checkConsistency({ root, bookId, sortKey: '001', chat: f.chat })
    expect(result).toEqual({ ok: true, 问题: [CANNED_ISSUE] })
    expect(f.calls()).toBe(2)
  })

  it('坏 JSON 两次 → {ok:false,error:中文「一致性检查解析失败」},chat 恰调 2 次', async () => {
    const bookId = await bookWithChapter()
    const f = fakeChat('全是废话。', '还是废话。')
    const result = await checkConsistency({ root, bookId, sortKey: '001', chat: f.chat })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toContain('一致性检查解析失败')
    expect(f.calls()).toBe(CONSISTENCY_ATTEMPTS)
  })

  it('问题数组整表非法项(级别/类型越白名单)→ 视作解析失败,重试一次后 ok:false', async () => {
    const bookId = await bookWithChapter()
    const garbage = JSON.stringify({
      问题: [
        { 级别: '💥', 类型: '设定', 章节依据: 'A', 设定依据: 'S', 说明: '级别非法' },
        { 级别: '🔴', 类型: '风格', 章节依据: 'A', 设定依据: 'S', 说明: '类型非法' }
      ]
    })
    const f = fakeChat(garbage, garbage)
    const result = await checkConsistency({ root, bookId, sortKey: '001', chat: f.chat })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toContain('一致性检查解析失败')
    expect(f.calls()).toBe(CONSISTENCY_ATTEMPTS)
  })

  it('chat 抛错(网络/超时)→ {ok:false,error:中文},不重试', async () => {
    const bookId = await bookWithChapter()
    let n = 0
    const chat = async (): Promise<string> => {
      n++
      throw new Error('AI 响应超时')
    }
    const result = await checkConsistency({ root, bookId, sortKey: '001', chat })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toContain('一致性检查失败')
    expect(result.error).toContain('AI 响应超时')
    expect(n).toBe(1) // 调用方错误立即收敛,不重复请求
  })
})

describe('checkConsistency:空正文/无章节/非法键(不调模型)', () => {
  it('sortKey 不存在章节 → {ok:false,error:章节为空},chat 零调用', async () => {
    const bookId = await bookWithChapter()
    const f = fakeChat(DIRECTOR_CONSISTENCY_JSON)
    const result = await checkConsistency({ root, bookId, sortKey: '042', chat: f.chat })
    expect(result).toEqual({ ok: false, error: '章节为空' })
    expect(f.calls()).toBe(0)
  })

  it('章节文件为空白(空串/纯空白)→ 章节为空,chat 零调用', async () => {
    for (const [i, content] of ['', ' \n\t '].entries()) {
      const bookId = await bookWithChapter(content, `空白一致性书${i}`)
      const f = fakeChat(DIRECTOR_CONSISTENCY_JSON)
      const result = await checkConsistency({ root, bookId, sortKey: '001', chat: f.chat })
      expect(result).toEqual({ ok: false, error: '章节为空' })
      expect(f.calls()).toBe(0)
    }
  })

  it('sortKey 非法(非三位数字)→ {ok:false,error:非法章节键},chat 零调用', async () => {
    const bookId = await bookWithChapter()
    const f = fakeChat(DIRECTOR_CONSISTENCY_JSON)
    const result = await checkConsistency({ root, bookId, sortKey: '../逃逸', chat: f.chat })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toContain('非法章节键')
    expect(f.calls()).toBe(0)
  })
})

describe('checkConsistency:mock:// 全链路(chat 接 mockStream)', () => {
  it('mock:// 驱动 → ok 且恰 1 条 🟠/时间线问题(证明 mock 可端到端出分级报告)', async () => {
    const bookId = await bookWithChapter()
    const result = await checkConsistency({ root, bookId, sortKey: '001', chat: mockChat })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.问题).toHaveLength(1)
    expect(result.问题[0].级别).toBe('🟠')
    expect(result.问题[0].类型).toBe('时间线')
    expect(result.问题[0].章节依据.trim()).not.toBe('')
    expect(result.问题[0].设定依据.trim()).not.toBe('')
    expect(result.问题[0].说明.trim()).not.toBe('')
    expect(result.问题[0]).toEqual(CANNED_ISSUE)
  })
})

describe('checkConsistency:AI 调用账本(M2a Task 4:audit 可选参数)', () => {
  it('mock:// 成功 → 账本一行 {consistency/一致性检查/mock/ok/chars>0}(单测内 mock:// 调用后账本出现对应行)', async () => {
    const bookId = await bookWithChapter()
    const auditFile = join(root, 'audit-consistency.jsonl')
    const result = await checkConsistency({
      root,
      bookId,
      sortKey: '001',
      chat: mockChat,
      audit: { file: auditFile, provider: 'mock' }
    })
    expect(result.ok).toBe(true)
    const e = (await readAudit(auditFile))[0]
    expect(e.场景).toBe('consistency')
    expect(e.动作).toBe('一致性检查')
    expect(e.provider).toBe('mock')
    expect(e.ok).toBe(true)
    expect(e.chars).toBe(DIRECTOR_CONSISTENCY_JSON.length)
    expect(e.error).toBeUndefined()
  })

  it('chat 抛错 → 结果 ok:false 中文,账本一行 ok=false(error 原样)', async () => {
    const bookId = await bookWithChapter()
    const auditFile = join(root, 'audit-consistency-err.jsonl')
    const result = await checkConsistency({
      root,
      bookId,
      sortKey: '001',
      chat: async () => {
        throw new Error('AI 响应超时')
      },
      audit: { file: auditFile, provider: 'mock' }
    })
    expect(result).toEqual({ ok: false, error: '一致性检查失败:AI 响应超时' })
    const e = (await readAudit(auditFile))[0]
    expect(e.ok).toBe(false)
    expect(e.error).toBe('AI 响应超时')
    expect(e.chars).toBe(0)
    expect(e.场景).toBe('consistency')
  })

  it('解析失败重试:每次 chat 尝试各记一行(ok 反映 chat 调用本身)', async () => {
    const bookId = await bookWithChapter()
    const auditFile = join(root, 'audit-consistency-retry.jsonl')
    const result = await checkConsistency({
      root,
      bookId,
      sortKey: '001',
      chat: async () => '这不是合格 JSON',
      audit: { file: auditFile, provider: 'mock' }
    })
    expect(result.ok).toBe(false)
    const entries = await readAudit(auditFile)
    expect(entries).toHaveLength(CONSISTENCY_ATTEMPTS) // 每尝试一行
    for (const e of entries) {
      expect(e.ok).toBe(true)
      expect(e.场景).toBe('consistency')
      expect(e.provider).toBe('mock')
    }
  })
})

describe('提示词与归一单元', () => {
  it('system 含阶段词『一致性检查』且不含章节摘要/导演阶段词;user 内嵌正文与输出 schema', () => {
    const msgs = buildConsistencyMessages(正文, EMPTY_SOURCES)
    const sys = msgs[0].content
    expect(sys).toContain('一致性检查')
    for (const hint of [
      '章节摘要',
      '题材方向提案',
      '整本可执行的全书规划',
      '滚动规划',
      '执行编剧',
      '质检总编'
    ]) {
      expect(sys).not.toContain(hint)
    }
    const user = msgs[1].content
    expect(user).toContain(正文.trim())
    expect(user).toContain('章节依据')
    expect(user).toContain('设定依据')
    expect(user).toContain('说明')
    expect(user).toContain('{"问题":')
    expect(user).toContain('最多 10 条')
    // 无任何设定源 → 只注入【本章正文】一段,不出现空源段
    expect(user).not.toContain('【人物卡】')
    expect(user).not.toContain('【世界观】')
    expect(user).not.toContain('【最近前章摘要】')
  })

  it('normalizeIssue:白名单外级别/类型、缺依据或空白 → null;合法项收窄', () => {
    expect(normalizeIssue(null)).toBeNull()
    expect(normalizeIssue('x')).toBeNull()
    expect(
      normalizeIssue({ 级别: '💣', 类型: '设定', 章节依据: 'A', 设定依据: 'S', 说明: 'x' })
    ).toBeNull()
    expect(
      normalizeIssue({ 级别: '🔴', 类型: '风格', 章节依据: 'A', 设定依据: 'S', 说明: 'x' })
    ).toBeNull()
    expect(
      normalizeIssue({ 级别: '🔴', 类型: '设定', 章节依据: ' ', 设定依据: 'S', 说明: 'x' })
    ).toBeNull()
    expect(
      normalizeIssue({ 级别: '🔴', 类型: '设定', 章节依据: 'A', 设定依据: 'S', 说明: 'x', 杂键: 1 })
    ).toEqual({ 级别: '🔴', 类型: '设定', 章节依据: 'A', 设定依据: 'S', 说明: 'x' })
    expect(
      normalizeIssue({ 级别: '🟡', 类型: '文风', 章节依据: ' A ', 设定依据: ' S ', 说明: ' x ' })
    ).toEqual({ 级别: '🟡', 类型: '文风', 章节依据: 'A', 设定依据: 'S', 说明: 'x' })
  })

  it('normalizeIssueList:非法项丢弃、整表垃圾 → null、空数组 → []', () => {
    const valid = { 级别: '🔴', 类型: '事实', 章节依据: 'A', 设定依据: 'S', 说明: 'x' }
    expect(normalizeIssueList([])).toEqual([])
    expect(normalizeIssueList('x')).toBeNull()
    expect(
      normalizeIssueList([
        valid,
        { 级别: '💥', 类型: '设定', 章节依据: 'A', 设定依据: 'S', 说明: 'x' }
      ])
    ).toEqual([{ 级别: '🔴', 类型: '事实', 章节依据: 'A', 设定依据: 'S', 说明: 'x' }])
    expect(
      normalizeIssueList([{ 级别: '💥', 类型: '设定', 章节依据: 'A', 设定依据: 'S', 说明: 'x' }])
    ).toBeNull()
  })

  it('parseConsistencyText:围栏/噪声文本可提取;缺 问题 键/纯文本/空串 → null', () => {
    expect(parseConsistencyText('```json\n' + DIRECTOR_CONSISTENCY_JSON + '\n```')).not.toBeNull()
    expect(parseConsistencyText('前言 ' + DIRECTOR_CONSISTENCY_JSON + ' 后记')).not.toBeNull()
    expect(parseConsistencyText(JSON.stringify({ 无问题键: 1 }))).toBeNull()
    expect(parseConsistencyText('没有 JSON 的纯文本')).toBeNull()
    expect(parseConsistencyText('')).toBeNull()
  })

  it('sortIssues:🔴>🟠>🟡 稳定排序,不动原数组', () => {
    const mk = (级别: CIssue['级别'], 说明: string): CIssue => ({
      级别,
      类型: '设定',
      章节依据: 'A',
      设定依据: 'S',
      说明
    })
    const input = [mk('🟠', 'b'), mk('🔴', 'a'), mk('🟡', 'c'), mk('🟠', 'd')]
    const out = sortIssues(input)
    expect(out.map((i) => i.级别)).toEqual(['🔴', '🟠', '🟠', '🟡'])
    expect(out.map((i) => i.说明)).toEqual(['a', 'b', 'd', 'c'])
    expect(input.map((i) => i.说明)).toEqual(['b', 'a', 'c', 'd']) // 原数组不变
  })
})
