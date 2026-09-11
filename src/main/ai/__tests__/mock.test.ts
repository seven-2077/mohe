// mock.ts 单测:mock:// 假流式(mockStream / isMockUrl / MOCK_TEXT 样文)。
//
// 覆盖(对应计划 Task 9):
// - isMockUrl:mock:// 前缀判断(真/假样本);
// - 样文选择:从 messages 末条 user 的【任务】行按动作关键词探测(续写/扩写/润色/重写),
//   使用 prompts.buildMessages 产出的「真实」user 提示词驱动(与 runner 路径一致),断言各动作回各自样文;
//   未知提示词回落续写样文;
// - 样文质量:四篇样文均「数百字」(≥250 字符)且互不相同;
// - 流式帧:一次输出分 3-5 帧经 onChunk 逐帧回调,帧非空、拼接即完整文本、finishReason='stop';
// - abort:已 abort 的 signal 直接抛 AbortError 且不回调;流中 abort(首帧回调内触发)→ AbortError、
//   已发帧保留、后续不再产出(与 provider 网络流的取消语义一致)。
import { describe, expect, it, vi } from 'vitest'
import {
  DIRECTOR_CANNED,
  DIRECTOR_CONSISTENCY_JSON,
  DIRECTOR_DISTILL_JSON,
  DIRECTOR_SUMMARY_JSON,
  DISTILL_SYSTEM_PREFIX,
  isMockUrl,
  MOCK_TEXT,
  mockStream,
  mockVariants
} from '../mock'
import type { MockAction } from '../mock'
import { buildMessages } from '../prompts'
import type { WritingContext } from '../prompts'
import { buildDirectorMessages } from '../../director/prompts'
import type { DirectorInput, DirectorPhase } from '../../director/prompts'
import type { ChapterPlan, PlanDoc } from '../../director/planfiles'
import type { StreamOpts } from '../provider'
import { buildSummaryMessages } from '../../quality/summary'
import { buildConsistencyMessages } from '../../quality/consistency'
import {
  buildDistillMessages,
  computeStats,
  parseDistillText,
  toStyleDraft
} from '../../quality/distill'
import type { ConsistencySources } from '../../quality/consistency'

/** 最小上下文:不含正文/风格,仅让 buildMessages 能产出该动作的 user 提示词。 */
function ctxOf(over: Partial<WritingContext> = {}): WritingContext {
  return {
    bookTitle: '',
    genre: '',
    synopsis: '',
    styleText: '',
    prevTail: '',
    chapterTitle: '',
    chapterText: '',
    ...over
  }
}

/** 用真实动作提示词跑一次 mockStream,返回完整文本与逐帧回调。 */
async function runMock(
  action: MockAction,
  over: Partial<WritingContext> = {}
): Promise<{ text: string; chunks: string[] }> {
  const ctx = ctxOf(over)
  const messages = buildMessages(action, ctx)
  const chunks: string[] = []
  const o: StreamOpts = { messages, baseUrl: 'mock://demo', apiKey: '', model: 'mock-model' }
  const res = await mockStream(o, (t) => chunks.push(t))
  return { text: res.text, chunks }
}

describe('isMockUrl', () => {
  it('mock:// 前缀(含空主机/路径/查询)判定为真', () => {
    expect(isMockUrl('mock://demo')).toBe(true)
    expect(isMockUrl('mock://')).toBe(true)
    expect(isMockUrl('mock://local/demo?x=1')).toBe(true)
  })

  it('http(s) 及其它非 mock 协议判定为假', () => {
    expect(isMockUrl('https://api.deepseek.com')).toBe(false)
    expect(isMockUrl('http://localhost:11434/v1')).toBe(false)
    expect(isMockUrl('file:///tmp')).toBe(false)
    expect(isMockUrl('')).toBe(false)
  })
})

describe('mockStream:样文选择(按动作关键词,驱动真实 buildMessages 提示词)', () => {
  it('续写提示词 → 续写样文(含章尾钩子,数百字)', async () => {
    const { text, chunks } = await runMock('continue', {
      chapterTitle: '第一章',
      chapterText: '雨夜,沈砚之撑伞走过长街。'
    })
    expect(text).toBe(MOCK_TEXT.continue)
    expect(text.length).toBeGreaterThanOrEqual(250)
    // 章尾钩子感:以完整句收束,且全篇含悬念类收尾表述(见 MOCK_TEXT.continue 设计)
    expect(/[。！？…]$/.test(text)).toBe(true)
    expect(chunks.length).toBeGreaterThanOrEqual(3)
  })

  it('扩写提示词 → 扩写样文(不同于续写)', async () => {
    const { text } = await runMock('expand', { chapterText: '他立在雨里。' })
    expect(text).toBe(MOCK_TEXT.expand)
    expect(text).not.toBe(MOCK_TEXT.continue)
  })

  it('润色提示词 → 润色样文', async () => {
    const { text } = await runMock('polish', { chapterText: '句子写得冗长,需要打磨。' })
    expect(text).toBe(MOCK_TEXT.polish)
  })

  it('重写提示词(带选中片段)→ 重写样文', async () => {
    const { text } = await runMock('rewrite', {
      selection: '这段文字需要重写。',
      chapterText: '前后文衔接。'
    })
    expect(text).toBe(MOCK_TEXT.rewrite)
  })

  it('提示词不含任何动作关键词 → 回落续写样文(不抛错)', async () => {
    const o: StreamOpts = {
      messages: [{ role: 'user', content: '请随便写点什么' }],
      baseUrl: 'mock://demo',
      apiKey: '',
      model: 'mock-model'
    }
    const res = await mockStream(o, () => undefined)
    expect(res.text).toBe(MOCK_TEXT.continue)
  })
})

describe('mockStream:样文质量', () => {
  it('四篇样文互不相同且均达数百字(≥250)', () => {
    const texts = [MOCK_TEXT.continue, MOCK_TEXT.expand, MOCK_TEXT.polish, MOCK_TEXT.rewrite]
    expect(new Set(texts).size).toBe(4)
    for (const t of texts) {
      expect(t.length).toBeGreaterThanOrEqual(250)
      expect(t.length).toBeLessThanOrEqual(700)
      expect(t.trim().length).toBe(t.length) // 无首尾空白
    }
  })
})

describe('mockStream:流式帧与取消', () => {
  it('输出分 3-5 帧逐帧回调;帧非空、拼接即完整文本;返回 finishReason=stop', async () => {
    const { text, chunks } = await runMock('continue', { chapterText: '正文。' })
    expect(chunks.length).toBeGreaterThanOrEqual(3)
    expect(chunks.length).toBeLessThanOrEqual(5)
    for (const c of chunks) expect(c.length).toBeGreaterThan(0)
    expect(chunks.join('')).toBe(text)
    expect(text).toBe(MOCK_TEXT.continue)
  })

  it('signal 已 abort:直接抛 AbortError,onChunk 一次都不回调', async () => {
    const c = new AbortController()
    c.abort()
    const onChunk = vi.fn()
    const o: StreamOpts = {
      messages: [{ role: 'user', content: '续写' }],
      baseUrl: 'mock://demo',
      apiKey: '',
      model: 'mock-model'
    }
    await expect(mockStream(o, onChunk, c.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(onChunk).not.toHaveBeenCalled()
  })

  it('流中 abort(首帧回调内触发):抛 AbortError,已产出的帧保留、后续不再产出', async () => {
    const c = new AbortController()
    const chunks: string[] = []
    const o: StreamOpts = {
      messages: [{ role: 'user', content: '续写' }],
      baseUrl: 'mock://demo',
      apiKey: '',
      model: 'mock-model'
    }
    const p = mockStream(
      o,
      (t) => {
        chunks.push(t)
        c.abort() // 首帧一到即取消,模拟用户点停止
      },
      c.signal
    )
    await expect(p).rejects.toMatchObject({ name: 'AbortError' })
    expect(chunks.length).toBe(1) // 只产出了第一帧
    expect(chunks[0].length).toBeGreaterThan(0)
  })
})

// ---- M1.5 Task 5:导演阶段 canned(经真实 buildDirectorMessages 驱动,与引擎同路径) ----
// mockStream 识别末条 system 的导演阶段词 → 回 canned;M1 动作路径不受影响(由既有用例守卫)。

const PLAN_FIXTURE: PlanDoc = {
  题材: '星际公路片',
  卖点: ['师徒羁绊'],
  世界观: '太阳系边疆殖民地,旧货运飞船跑短途线路。',
  人物: [{ 姓名: '老吴', 定位: '主角船长', 性格: '嘴硬心软' }],
  卷: [{ 标题: '第一卷:上路', 走向: '接下神秘货单', 章数建议: 2 }]
}

const CHAPTER_FIXTURE: ChapterPlan = {
  sortKey: '001',
  目的: '查清货箱来历',
  开头钩子: '深夜传来一声闷响',
  节拍: [{ 目标: '查看货舱', 障碍: '老吴不许', 悬念: '箱壁有发光的编号' }],
  情绪: '紧张',
  章末钩子: '倒计数停在零',
  预计字数: 2000,
  标题候选: ['货箱在动']
}

function jsonOf(text: string): Record<string, unknown> {
  return JSON.parse(text) as Record<string, unknown>
}

function arrOf(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? (v as unknown[]).map((x) => x as Record<string, unknown>) : []
}

/** 用真实导演提示词跑一次 mockStream(与引擎 chatText 完全同构),返回完整文本与逐帧回调。 */
async function runDirector(
  phase: DirectorPhase,
  input: DirectorInput = {}
): Promise<{ text: string; chunks: string[] }> {
  const messages = buildDirectorMessages(phase, input)
  const chunks: string[] = []
  const o: StreamOpts = { messages, baseUrl: 'mock://demo', apiKey: '', model: 'mock-model' }
  const res = await mockStream(o, (t) => chunks.push(t))
  return { text: res.text, chunks }
}

describe('mockStream:导演阶段 canned(M1.5 Task 5,按末条 system 阶段词)', () => {
  it('menu → 2 张方向卡 JSON(题材/卖点[]/一句话),恰 2 帧且拼接即全文', async () => {
    const { text, chunks } = await runDirector('menu', { 用户输入: '想写太空货运题材,有师徒搭档' })
    expect(text).toBe(DIRECTOR_CANNED.menu)
    expect(chunks).toHaveLength(2) // JSON 阶段适度分帧(2 帧)
    expect(chunks.join('')).toBe(text)
    const cards = arrOf(jsonOf(text)['方向'])
    expect(cards).toHaveLength(2)
    for (const c of cards) {
      expect(typeof c['题材']).toBe('string')
      expect(c['题材']).not.toBe('')
      expect(Array.isArray(c['卖点'])).toBe(true)
      expect(typeof c['一句话']).toBe('string')
      expect(c['一句话']).not.toBe('')
    }
  })

  it('plan → PlanDoc JSON(1 卷 / 2 人物,字段对齐 planfiles.PlanDoc)', async () => {
    const { text } = await runDirector('plan', { 用户输入: '题材:星际公路片;师徒搭档' })
    expect(text).toBe(DIRECTOR_CANNED.plan)
    const json = jsonOf(text)
    expect(typeof json['题材']).toBe('string')
    expect(arrOf(json['卖点']).length).toBeGreaterThan(0)
    expect(typeof json['世界观']).toBe('string')
    const 人物 = arrOf(json['人物'])
    expect(人物).toHaveLength(2)
    for (const c of 人物) {
      expect(typeof c['姓名']).toBe('string')
      expect(typeof c['定位']).toBe('string')
      expect(typeof c['性格']).toBe('string')
    }
    const 卷 = arrOf(json['卷'])
    expect(卷).toHaveLength(1)
    expect(typeof 卷[0]['标题']).toBe('string')
    expect(typeof 卷[0]['走向']).toBe('string')
    expect(typeof 卷[0]['章数建议']).toBe('number')
  })

  it('outline → ChapterPlan JSON(节拍 2 / 标题候选 3,含目的/开头钩子/情绪/章末钩子)', async () => {
    const { text } = await runDirector('outline', { plan: PLAN_FIXTURE, sortKey: '001' })
    expect(text).toBe(DIRECTOR_CANNED.outline)
    const json = jsonOf(text)
    for (const key of ['目的', '开头钩子', '情绪', '章末钩子']) {
      expect(typeof json[key]).toBe('string')
      expect(json[key]).not.toBe('')
    }
    const 节拍 = arrOf(json['节拍'])
    expect(节拍).toHaveLength(2)
    for (const b of 节拍) {
      expect(typeof b['目标']).toBe('string')
      expect(typeof b['障碍']).toBe('string')
      expect(typeof b['悬念']).toBe('string')
    }
    expect(typeof json['预计字数']).toBe('number')
    const 标题候选 = arrOf(json['标题候选']).map((t) => t as unknown as string)
    expect(标题候选).toHaveLength(3)
    for (const t of 标题候选) expect(t.trim()).not.toBe('')
  })

  it('rolling 并入 outline(同一 system 阶段词)→ 同样命中 outline canned', async () => {
    const { text } = await runDirector('rolling', { plan: PLAN_FIXTURE, sortKey: '001' })
    expect(text).toBe(DIRECTOR_CANNED.outline)
  })

  it('write → 一段 200-300 字正文(仅正文,无 JSON/无 Markdown 标题),3-5 帧拼接即全文', async () => {
    const { text, chunks } = await runDirector('write', { 章纲: CHAPTER_FIXTURE })
    expect(text).toBe(DIRECTOR_CANNED.write)
    expect(text.trim()).toBe(text) // 无首尾空白
    expect(text.length).toBeGreaterThanOrEqual(200)
    expect(text.length).toBeLessThanOrEqual(300)
    expect(chunks.join('')).toBe(text)
    expect(chunks.length).toBeGreaterThanOrEqual(3)
    expect(text.startsWith('{')).toBe(false) // 非 JSON
    expect(/^#/m.test(text)).toBe(false) // 无 Markdown 标题
  })

  it('selfcheck(正文由调用方追加为末条 user)→ {通过:true,问题:[],建议:""},恰 2 帧', async () => {
    const messages = buildDirectorMessages('selfcheck', { 章纲: CHAPTER_FIXTURE })
    messages.push({ role: 'user', content: '一段待审正文。' })
    const chunks: string[] = []
    const o: StreamOpts = { messages, baseUrl: 'mock://demo', apiKey: '', model: 'mock-model' }
    const res = await mockStream(o, (t) => chunks.push(t))
    expect(res.text).toBe(DIRECTOR_CANNED.selfcheck)
    expect(chunks).toHaveLength(2)
    expect(chunks.join('')).toBe(res.text)
    const json = jsonOf(res.text)
    expect(json['通过']).toBe(true)
    expect(json['问题']).toEqual([])
    expect(json['建议']).toBe('')
  })

  it('JSON 四阶段(menu/plan/outline/selfcheck)分帧拼接与原文完全一致(可整体 parse)', async () => {
    const menu = await runDirector('menu', {})
    const plan = await runDirector('plan', { 用户输入: 'x' })
    const outline = await runDirector('outline', { plan: PLAN_FIXTURE, sortKey: '001' })
    const messages = buildDirectorMessages('selfcheck', { 章纲: CHAPTER_FIXTURE })
    messages.push({ role: 'user', content: '正文。' })
    const chunks: string[] = []
    const o: StreamOpts = { messages, baseUrl: 'mock://demo', apiKey: '', model: 'mock-model' }
    const selfcheck = await mockStream(o, (t) => chunks.push(t))
    for (const [label, r] of [
      ['menu', menu],
      ['plan', plan],
      ['outline', outline],
      ['selfcheck', { text: selfcheck.text, chunks }]
    ] as const) {
      expect(r.chunks.join(''), label).toBe(r.text)
      expect(() => JSON.parse(r.text), label).not.toThrow() // 分帧不破坏 JSON
    }
  })
})

// ---- M2a Task 2:章节摘要 canned(经 quality/summary 的真实提示词驱动) ----
// mockStream 识别 summary system 的「章节摘要」阶段词 → 回 canned 摘要 JSON;
// 与导演 JSON 阶段同走恰 2 帧契约(quality/summary 提示词不含任何导演阶段词,互不误判)。

describe('mockStream:章节摘要 canned(M2a Task 2,按 quality/summary 提示词)', () => {
  const 正文 =
    '深夜,小满趴在货舱门上听了一阵,回头压着嗓子说:它在挪窝。老吴把烟掐灭,说了句:到了暗区再拆箱。通讯台忽然亮了,一段没有署名的文字跳上屏幕:别拆,里面睡着的,是你们要找的人。'

  it('summary → ChapterSummary 结构 JSON(摘要≤300字/关键变化[]/出场人物[]/情绪),恰 2 帧且拼接即全文', async () => {
    const messages = buildSummaryMessages(正文)
    const chunks: string[] = []
    const o: StreamOpts = { messages, baseUrl: 'mock://demo', apiKey: '', model: 'mock-model' }
    const res = await mockStream(o, (t) => chunks.push(t))
    expect(res.text).toBe(DIRECTOR_SUMMARY_JSON)
    expect(chunks).toHaveLength(2) // JSON 阶段适度分帧(2 帧)
    expect(chunks.join('')).toBe(res.text)
    const json = jsonOf(res.text)
    expect(typeof json['摘要']).toBe('string')
    expect(Array.from(json['摘要'] as string).length).toBeGreaterThan(0)
    expect(Array.from(json['摘要'] as string).length).toBeLessThanOrEqual(300) // ≤300 字契约
    const 关键变化 = arrOf(json['关键变化']).map((t) => t as unknown as string)
    expect(关键变化.length).toBeGreaterThanOrEqual(1)
    for (const c of 关键变化) expect(c.trim()).not.toBe('')
    const 出场人物 = arrOf(json['出场人物']).map((t) => t as unknown as string)
    expect(出场人物.length).toBeGreaterThanOrEqual(1)
    for (const p of 出场人物) expect(p.trim()).not.toBe('')
    expect(typeof json['情绪']).toBe('string')
    expect((json['情绪'] as string).trim()).not.toBe('')
  })

  it('摘要 system 不含任何导演阶段词,导演提示词不含「章节摘要」——两套阶段互不误判', async () => {
    const sys = buildSummaryMessages(正文)[0].content
    for (const hint of [
      '质检总编',
      '执行编剧',
      '滚动规划',
      '整本可执行的全书规划',
      '题材方向提案'
    ]) {
      expect(sys).not.toContain(hint)
    }
    for (const phase of ['menu', 'plan', 'outline', 'write', 'selfcheck'] as const) {
      const msgs = buildDirectorMessages(phase, {})
      const lastSys = [...msgs].reverse().find((m) => m.role === 'system')
      expect(lastSys !== undefined && lastSys.content).not.toContain('章节摘要')
    }
  })
})

// ---- M2a Task 3:一致性检查 canned(经 quality/consistency 的真实提示词驱动) ----
// mockStream 识别 consistency system 的「一致性检查」阶段词 → 回 canned 分级问题 JSON;
// 与导演/章节摘要 JSON 阶段同走恰 2 帧契约(一致性提示词不含任何导演/摘要阶段词,互不误判)。

describe('mockStream:一致性检查 canned(M2a Task 3,按 quality/consistency 提示词)', () => {
  const 正文 =
    '深夜,驾驶舱的灯暗了一盏。小满趴在货舱门上听了一阵,回头压着嗓子说:它在挪窝。老吴没有回头,盯着星图边缘那条慢慢成形的航线,半晌才说:到了暗区再拆箱。通讯台忽然亮了,一段没有署名的文字跳上屏幕。'
  /** 无任何设定源的调用方视角(仅本章正文;测试只需 system 阶段词命中 canned)。 */
  const emptySources = (): ConsistencySources => ({
    人物: [],
    世界观: '',
    卷走向: [],
    类型: '',
    梗概: '',
    档案: '',
    前章摘要: ''
  })

  it('consistency → 恰 1 条 🟠/时间线 问题的 JSON(级别/类型/三处依据齐全),恰 2 帧且拼接即全文', async () => {
    const messages = buildConsistencyMessages(正文, emptySources())
    const chunks: string[] = []
    const o: StreamOpts = { messages, baseUrl: 'mock://demo', apiKey: '', model: 'mock-model' }
    const res = await mockStream(o, (t) => chunks.push(t))
    expect(res.text).toBe(DIRECTOR_CONSISTENCY_JSON)
    expect(chunks).toHaveLength(2) // JSON 阶段适度分帧(2 帧)
    expect(chunks.join('')).toBe(res.text)
    const json = jsonOf(res.text)
    const 问题 = arrOf(json['问题'])
    expect(问题).toHaveLength(1) // canned 契约:恰 1 条
    const issue = 问题[0]
    expect(issue['级别']).toBe('🟠') // 分级:🟠
    expect(issue['类型']).toBe('时间线')
    for (const key of ['章节依据', '设定依据', '说明']) {
      expect(typeof issue[key]).toBe('string')
      expect((issue[key] as string).trim()).not.toBe('')
    }
  })

  it('一致性 system 不含章节摘要/导演阶段词;摘要与导演提示词不含『一致性检查』——互不误判', async () => {
    const sys = buildConsistencyMessages(正文, emptySources())[0].content
    for (const hint of [
      '章节摘要',
      '质检总编',
      '执行编剧',
      '滚动规划',
      '整本可执行的全书规划',
      '题材方向提案'
    ]) {
      expect(sys).not.toContain(hint)
    }
    const sumSys = buildSummaryMessages(正文)[0].content
    expect(sumSys).not.toContain('一致性检查')
    for (const phase of ['menu', 'plan', 'outline', 'write', 'selfcheck'] as const) {
      const msgs = buildDirectorMessages(phase, {})
      const lastSys = [...msgs].reverse().find((m) => m.role === 'system')
      expect(lastSys !== undefined && lastSys.content).not.toContain('一致性检查')
    }
  })
})

// ---- M2c Task 4:write 正文按上下文差异化(mockVariants) ----
// mock 拿不到 sortKey,识别信号取末条 user 文本中的章次/版本上下文段:续章→【前文衔接】,
// 换版/有反馈→【总编偏好】。style.md 默认档案对每章恒在(createBook 落盘),不属章次/版本信号,
// 不触发差异化 —— 引擎 cold-start 冒烟(engine.test)依赖此不变式;既有 write 用例亦已断言
// 无信号请求回基准 canned。本节断言:带信号 → 可区分、幂等、仍是干净纯文本。

/** 前文衔接样本 A(上一章停在舱门口)。 */
const TAIL_DOCK =
  '舱门在身后合拢,走廊的灯一盏接一盏暗下去。老吴走在前面,脚步声被铁地板吞没,只有腰间的钥匙串偶尔碰出轻响。他停在三号舱门前,抬手敲了两下,没有人应,门却自己开了一条缝。'
/** 前文衔接样本 B(与 A 明显不同:上一章停在雨夜旧居)。 */
const TAIL_RAIN =
  '那晚的雨没有再下,潮气却迟迟不退。窗台上那盆兰花的叶尖凝着一滴水珠,天快亮时它落了下来,打湿了台面上一角旧纸。有人把它记得这么清楚,不是没有原因的。'

/** 取 write 阶段消息的末条 user 文本(mockVariants 的输入)。 */
function writeUserText(over: DirectorInput = {}): string {
  const messages = buildDirectorMessages('write', { 章纲: CHAPTER_FIXTURE, ...over })
  const last = [...messages].reverse().find((m) => m.role === 'user')
  if (last === undefined) throw new Error('write 消息缺少 user')
  return last.content
}

describe('mockVariants:write 正文差异化(M2c Task 4)', () => {
  it('仅注入风格档案(无前文衔接/偏好)→ 仍回基准 canned(引擎 cold-start 冒烟不变式)', async () => {
    const withDefaultStyle = await runDirector('write', {
      章纲: CHAPTER_FIXTURE,
      风格: '# 风格档案\n\n(留空使用通用文风)\n' // createBook 落盘的默认 style.md 原文
    })
    expect(withDefaultStyle.text).toBe(DIRECTOR_CANNED.write)
  })

  it('同 user 文本 → 结果稳定(纯函数幂等 + mockStream 两次输出一致)', async () => {
    const input = { 章纲: CHAPTER_FIXTURE, 前章末尾: TAIL_DOCK }
    const a = await runDirector('write', input)
    const b = await runDirector('write', input)
    expect(b.text).toBe(a.text)
    const userText = writeUserText({ 前章末尾: TAIL_DOCK })
    expect(mockVariants(userText)).toBe(mockVariants(userText))
    expect(mockVariants(userText)).toBe(a.text) // mockStream 走的正是同一条变体路径
  })

  it('带上下文(续章前文衔接)的请求 → 与冷启动基准 canned 不同,且两段不同衔接输出不同', async () => {
    const dock = await runDirector('write', { 章纲: CHAPTER_FIXTURE, 前章末尾: TAIL_DOCK })
    const rain = await runDirector('write', { 章纲: CHAPTER_FIXTURE, 前章末尾: TAIL_RAIN })
    expect(dock.text).not.toBe(DIRECTOR_CANNED.write) // 续章不再是固定 canned
    expect(rain.text).not.toBe(DIRECTOR_CANNED.write)
    expect(dock.text).not.toBe(rain.text) // 衔接内容不同 → 正文可区分
  })

  it('不同换版反馈(偏好不同)→ write 输出不同(换版在 mock 下可内容区分)', async () => {
    const prefA = await runDirector('write', {
      章纲: CHAPTER_FIXTURE,
      偏好: '节奏加快,对话写得更密'
    })
    const prefB = await runDirector('write', {
      章纲: CHAPTER_FIXTURE,
      偏好: '少堆形容词,多用动作推进'
    })
    expect(prefA.text).not.toBe(DIRECTOR_CANNED.write)
    expect(prefB.text).not.toBe(prefA.text)
  })

  it('变体正文为自然纯文本:长度>100、非 JSON、无首尾空白、无「第n版/版本」等元标记', async () => {
    const texts = [
      DIRECTOR_CANNED.write,
      (await runDirector('write', { 章纲: CHAPTER_FIXTURE, 前章末尾: TAIL_DOCK })).text,
      (await runDirector('write', { 章纲: CHAPTER_FIXTURE, 偏好: '节奏加快' })).text
    ]
    for (const t of texts) {
      expect(t.length).toBeGreaterThan(100)
      expect(t.trim()).toBe(t)
      expect(t.startsWith('{')).toBe(false) // 非 JSON
      expect(/^#/m.test(t)).toBe(false) // 无 Markdown 标题
      expect(t).not.toMatch(/(?:第\s*\d+\s*版|版本|第\s*\d+\s*次生成|canned|mock|占位)/)
    }
  })

  it('变体正文仍走 3-5 帧契约:逐帧回调、拼接即全文', async () => {
    const { text, chunks } = await runDirector('write', {
      章纲: CHAPTER_FIXTURE,
      前章末尾: TAIL_DOCK
    })
    expect(chunks.length).toBeGreaterThanOrEqual(3)
    expect(chunks.length).toBeLessThanOrEqual(5)
    for (const c of chunks) expect(c.length).toBeGreaterThan(0)
    expect(chunks.join('')).toBe(text)
  })
})

// ---- M2b Task 4:风格蒸馏 canned(经 quality/distill 的真实提示词驱动) ----
// mockStream 识别 distill system(身份块以身份行开头)→ 回 canned 风格要点 JSON;
// 与导演/摘要/一致性阶段互不误判:阶段锚点只在各自提示词的**身份块**内匹配(M3 Task 1 ④)。
//
// M3 Task 1 ④ 后阶段判定的完整契约(锚点表、身份块口径、结构免疫与判别性用例)见
// ai/__tests__/phaseAnchor.test.ts;本节保留 distill 侧的原始用例(前缀锚点 + 注入位置说明)。
//
// 「污染档案」用例的判别力取决于 style.md 原文被注入的**位置**(评审修复,原表述有误):
// - M1 写作路径(ai/prompts.buildSystem)注入 **system** → mock 只看末条 system,该例有判别力
//   (判定退化为纯 includes('风格蒸馏') 时必红);
// - 导演路径(director/prompts.styleSection → buildWriteUser/buildOutlineUser)注入 **user** →
//   mock 的阶段判定天然看不到它,该例**结构性不适用**(旧实现下同样为绿),只作「注入任意档案
//   不破坏导演 canned」的结构回归,不作为前缀锚点的判别性证据。

/** 用真实蒸馏提示词跑一次 mockStream,返回完整文本与逐帧回调。 */
async function runDistill(样本: string): Promise<{ text: string; chunks: string[] }> {
  const messages = buildDistillMessages(样本)
  const chunks: string[] = []
  const o: StreamOpts = { messages, baseUrl: 'mock://demo', apiKey: '', model: 'mock-model' }
  const res = await mockStream(o, (t) => chunks.push(t))
  return { text: res.text, chunks }
}

describe('mockStream:风格蒸馏 canned(M2b Task 4,按 quality/distill 提示词)', () => {
  const 样本 =
    '夜航灯一闪一闪地报着警,老吴没有去看。\n「到了暗区再拆箱。」\n小满的手悬在关闭键上方,迟迟没有按下去。'
  /** 供「摘要/一致性提示词不含蒸馏阶段词」用例复用的一章正文。 */
  const 蒸馏正文 =
    '深夜,驾驶舱的灯暗了一盏。小满趴在货舱门上听了一阵,回头压着嗓子说:它在挪窝。老吴没有回头,盯着星图边缘那条慢慢成形的航线。'
  /** 无任何设定源(仅验 system 阶段词,不看注入内容)。 */
  const emptySources = (): ConsistencySources => ({
    人物: [],
    世界观: '',
    卷走向: [],
    类型: '',
    梗概: '',
    档案: '',
    前章摘要: ''
  })

  it('distill → 风格要点结构 JSON(文风要点四字段 + 偏好 + 不适配点),恰 2 帧且拼接即全文', async () => {
    const { text, chunks } = await runDistill(样本)
    expect(text).toBe(DIRECTOR_DISTILL_JSON)
    expect(chunks).toHaveLength(2) // JSON 阶段适度分帧(2 帧)
    expect(chunks.join('')).toBe(text)
  })

  it('canned 与 distill 归一契约结构对齐 → normalizeDistillNote 直接成功(可直接组装草稿)', async () => {
    const { text } = await runDistill(样本)
    const note = parseDistillText(text)
    expect(note).not.toBeNull()
    expect(note!.文风要点.句式.trim()).not.toBe('')
    expect(note!.文风要点.用词.trim()).not.toBe('')
    expect(note!.文风要点.氛围.trim()).not.toBe('')
    expect(note!.文风要点.禁忌.length).toBeGreaterThan(0)
    expect(note!.示例改写偏好.trim()).not.toBe('')
    expect(Array.isArray(note!.不适配点)).toBe(true)
    // 可供 toStyleDraft 组装出含两段的草稿
    const draft = toStyleDraft(computeStats(样本), note!)
    expect(draft).toContain('## 文风要点')
    expect(draft).toContain('## 统计参考')
  })

  it('distill 提示词的 system 以 DISTILL_SYSTEM_PREFIX 开头(前缀锚点契约,改词即测试红)', () => {
    const sys = buildDistillMessages(样本)[0].content
    expect(sys.startsWith(DISTILL_SYSTEM_PREFIX)).toBe(true)
    expect(DISTILL_SYSTEM_PREFIX.startsWith('【身份】')).toBe(true)
    expect(DISTILL_SYSTEM_PREFIX).toContain('风格分析')
    expect(sys).toContain('风格蒸馏')
  })

  it('互不误判:distill system 不含任何导演/摘要/一致性阶段词', () => {
    const sys = buildDistillMessages(样本)[0].content
    for (const hint of [
      '质检总编',
      '执行编剧',
      '滚动规划',
      '整本可执行的全书规划',
      '题材方向提案',
      '章节摘要',
      '一致性检查'
    ]) {
      expect(sys).not.toContain(hint)
    }
  })

  it('判别性:M1 续写把含「风格蒸馏」的 style.md 注入 system 后,仍回动作样文(不被误判为蒸馏阶段)', async () => {
    // 采纳后的 style.md 由用户自由编辑,可能含任意字样(含阶段词);ai/prompts.buildSystem 把档案
    // 注入 **system** 的【风格档案】段,而 mock 的阶段判定正是读末条 system —— 若判定退化为
    // 纯 includes('风格蒸馏'),这里会回蒸馏 canned JSON 而非正文(旧实现下必红)。
    const 污染档案 = '# 风格档案\n\n> 本档案由「风格蒸馏」生成。\n\n- **句式**:短句为主。\n'
    const ctx = ctxOf({
      chapterTitle: '第一章',
      chapterText: '雨夜,沈砚之撑伞走过长街。',
      styleText: 污染档案
    })
    const messages = buildMessages('continue', ctx)
    const sys = [...messages].reverse().find((m) => m.role === 'system')
    // 判别力前提:污染文本确实落在末条 system 里(否则本用例同样无判别力)
    expect(sys?.content).toContain('本档案由「风格蒸馏」生成')

    const chunks: string[] = []
    const o: StreamOpts = { messages, baseUrl: 'mock://demo', apiKey: '', model: 'mock-model' }
    const res = await mockStream(o, (t) => chunks.push(t))
    expect(res.text).toBe(MOCK_TEXT.continue)
    expect(res.text.startsWith('{')).toBe(false)

    // 与 runner 同路径(buildMessages + mockStream)的封装再验一次,避免组装方式差异掩盖问题
    const viaRunMock = await runMock('continue', {
      chapterTitle: '第一章',
      chapterText: '雨夜,沈砚之撑伞走过长街。',
      styleText: 污染档案
    })
    expect(viaRunMock.text).toBe(MOCK_TEXT.continue)
  })

  it('结构性不适用(评审校正):导演把档案注入 user,mock 阶段判定看不到 → 各阶段 canned 不受影响', async () => {
    const 污染档案 = '# 风格档案\n\n(留空使用通用文风)\n\n> 由「风格蒸馏」生成。\n'
    // 判别力说明:director/prompts 的【风格档案】段由 styleSection 渲染进 **user**
    // (buildWriteUser / buildOutlineUser),system 出自 buildSystem、不含 style.md 原文;
    // mock 的阶段判定只读末条 system → 本用例在旧的纯 includes 实现下同样为绿。
    // 故它只作「注入任意档案不破坏导演 write/outline canned」的结构回归(判别性证据见上一例)。
    const writeMessages = buildDirectorMessages('write', { 章纲: CHAPTER_FIXTURE, 风格: 污染档案 })
    const outlineMessages = buildDirectorMessages('outline', {
      plan: PLAN_FIXTURE,
      sortKey: '001',
      风格: 污染档案
    })
    const lastMsg = (
      msgs: ReturnType<typeof buildDirectorMessages>,
      role: 'user' | 'system'
    ): string => [...msgs].reverse().find((m) => m.role === role)?.content ?? ''
    expect(lastMsg(writeMessages, 'user')).toContain('由「风格蒸馏」生成') // 注入位置 = user
    expect(lastMsg(outlineMessages, 'user')).toContain('由「风格蒸馏」生成')
    expect(lastMsg(writeMessages, 'system')).not.toContain('风格蒸馏') // 末条 system 与 style.md 无关
    expect(lastMsg(outlineMessages, 'system')).not.toContain('风格蒸馏')

    const write = await runDirector('write', { 章纲: CHAPTER_FIXTURE, 风格: 污染档案 })
    expect(write.text).toBe(DIRECTOR_CANNED.write)
    const outline = await runDirector('outline', {
      plan: PLAN_FIXTURE,
      sortKey: '001',
      风格: 污染档案
    })
    expect(outline.text).toBe(DIRECTOR_CANNED.outline)
  })

  it('互不误判:摘要/一致性提示词不含「风格蒸馏」', () => {
    expect(buildSummaryMessages(蒸馏正文)[0].content).not.toContain('风格蒸馏')
    expect(buildConsistencyMessages(蒸馏正文, emptySources())[0].content).not.toContain('风格蒸馏')
  })
})
