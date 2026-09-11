// prompts.ts 单测:导演阶段中文提示词构建器。
// 覆盖:
// - 各阶段均返回 [system, user] 两条消息,roles 正确;
// - system 公共约束:身份(总编署长/编剧)、反 AI 腔质量观、事实保真;
// - 输出纪律:menu/plan/outline/rolling/selfcheck 含「纯 JSON」,write 不含「JSON」而含「仅输出正文」;
// - user 按阶段:menu 方向卡(3-5)、plan 全书规划结构、outline 章纲结构(节拍 2-4/章末钩子/标题候选 3,
//   sortKey 只作章序定位、提示词不含 sortKey 键)、write 章纲+偏好+前文、selfcheck 通过/问题/建议;
// - 缺省分支:plan 为空不渲染「全书规划」、偏好空白不渲染「总编偏好」、无前章资料不渲染前章段落;
// - rolling 与 outline 行为一致;类型均 import 自 planfiles/prompts(复用,不重定义)。
import { describe, expect, it } from 'vitest'
import { buildDirectorMessages } from '../prompts'
import type { ChapterPlan, PlanDoc } from '../planfiles'
import type { ChatMsg, DirectorInput, DirectorPhase } from '../prompts'

const ALL_PHASES: DirectorPhase[] = ['menu', 'plan', 'rolling', 'outline', 'write', 'selfcheck']
const JSON_PHASES: DirectorPhase[] = ['menu', 'plan', 'rolling', 'outline', 'selfcheck']

const planDoc: PlanDoc = {
  题材: '星际公路片',
  卖点: ['师徒羁绊', '黑色幽默', '旧飞船美学'],
  世界观: '太阳系边疆殖民地,老货运飞船跑短途线路,航道外是无人监管的暗区',
  人物: [
    { 姓名: '老吴', 定位: '主角船长', 性格: '嘴硬心软' },
    { 姓名: '小满', 定位: '徒弟', 性格: '机灵莽撞' },
    { 姓名: '阿曼达', 定位: '边境站管理员', 性格: '公事公办' }
  ],
  卷: [
    { 标题: '第一卷:上路', 走向: '老吴接下神秘货运单,货箱秘密初显', 章数建议: 3 },
    { 标题: '第二卷:边境', 走向: '遭遇沙盗,师徒交心,阿曼达身份反转', 章数建议: 4 },
    { 标题: '第三卷:暗区', 走向: '深入无人监管航道,货主真面目揭开', 章数建议: 3 }
  ]
}

const chapterPlan: ChapterPlan = {
  sortKey: '002',
  目的: '小满发现货箱里的动静,师徒决定先不声张',
  开头钩子: '深夜,货箱在货舱里发出一声闷响',
  节拍: [
    { 目标: '小满去货舱查看', 障碍: '老吴不许他多管闲事', 悬念: '货箱上出现了不属于本船的刮痕' },
    {
      目标: '老吴发现货箱被人动过手脚',
      障碍: '边境站要例行检查',
      悬念: '阿曼达在检查单上多看了一眼'
    },
    { 目标: '师徒决定绕行暗区', 障碍: '燃料只够直航', 悬念: '通讯器里传来一段倒数的杂音' }
  ],
  情绪: '紧张里透着荒诞',
  章末钩子: '驾驶舱屏幕上跳出一行不存在的航线坐标',
  预计字数: 2000,
  标题候选: ['货箱在动', '不存在的航线', '闷响']
}

const PREF = '师徒互动多一点,冲突前移,少用解释性旁白。'
const PREV_TAIL = '老吴把烟头按灭在仪表台上,说了一句没头没尾的话,转身走进货舱。'
const PREV_SUMMARY = '师徒接下神秘货运单,货箱半夜发出异响,两人决定先不声张。'
const 方向提示 = '想写太空货运题材,有师徒搭档,带一点荒诞感。'

/** 消息拆成 {system, user}。 */
function contentsOf(
  phase: DirectorPhase,
  input: DirectorInput = {}
): { system: string; user: string } {
  const messages: ChatMsg[] = buildDirectorMessages(phase, input)
  expect(messages).toHaveLength(2)
  expect(messages[0].role).toBe('system')
  expect(messages[1].role).toBe('user')
  return { system: messages[0].content, user: messages[1].content }
}

const userOf = (phase: DirectorPhase, input: DirectorInput = {}): string =>
  contentsOf(phase, input).user
const systemOf = (phase: DirectorPhase): string => contentsOf(phase).system

describe('buildDirectorMessages:消息形状', () => {
  it('六个阶段均返回 [system, user] 两条消息且内容非空', () => {
    for (const phase of ALL_PHASES) {
      const messages = buildDirectorMessages(phase, {})
      expect(messages).toHaveLength(2)
      expect(messages[0].role).toBe('system')
      expect(messages[1].role).toBe('user')
      expect(messages[0].content.length).toBeGreaterThan(0)
      expect(messages[1].content.length).toBeGreaterThan(0)
    }
  })

  it('rolling 与 outline 在相同输入下消息完全一致(并入)', () => {
    const input: DirectorInput = {
      plan: planDoc,
      偏好: PREF,
      前章摘要: PREV_SUMMARY,
      前章末尾: PREV_TAIL,
      sortKey: '003'
    }
    expect(buildDirectorMessages('rolling', input)).toEqual(buildDirectorMessages('outline', input))
  })
})

describe('buildDirectorMessages:system 公共约束', () => {
  it('各阶段 system 均含身份设定(总编署长/编剧,面向网文出版级)', () => {
    for (const phase of ALL_PHASES) {
      const system = systemOf(phase)
      expect(system).toContain('总编署长')
      expect(system).toContain('网文')
      expect(system).toContain('出版级')
    }
  })

  it('各阶段 system 均含反 AI 腔简则与事实保真关键句', () => {
    for (const phase of ALL_PHASES) {
      const system = systemOf(phase)
      expect(system).toContain('一股力量涌上心头')
      expect(system).toContain('不是 A,而是 B')
      expect(system).toContain('机械排比')
      expect(system).toContain('虚词克制')
      expect(system).toContain('事实保真')
      expect(system).toContain('全书规划')
    }
  })

  it('menu/plan/outline/rolling/selfcheck 的 system 含「纯 JSON」输出纪律', () => {
    for (const phase of JSON_PHASES) {
      expect(systemOf(phase)).toContain('纯 JSON')
    }
  })

  it('write 的 system 不含「JSON」而含「仅输出正文」与不使用 Markdown', () => {
    const system = systemOf('write')
    expect(system).not.toContain('JSON')
    expect(system).not.toContain('纯 JSON')
    expect(system).toContain('仅输出正文')
    expect(system).toContain('不使用 Markdown')
  })
})

describe('menu:方向提案', () => {
  it('user 要求 3-5 张方向卡并给出 {题材,卖点,一句话故事感} 结构', () => {
    const user = userOf('menu')
    expect(user).toContain('3-5')
    expect(user).toContain('题材')
    expect(user).toContain('卖点')
    expect(user).toContain('一句话故事感')
    expect(user).toContain('纯 JSON')
    expect(user).toContain('"方向"')
  })

  it('提供用户输入时并入【总编的方向提示】;未提供时不渲染该段', () => {
    const withInput = userOf('menu', { 用户输入: 方向提示 })
    expect(withInput).toContain('【总编的方向提示】')
    expect(withInput).toContain(方向提示)

    const without = userOf('menu')
    expect(without).not.toContain('【总编的方向提示】')
    expect(without).not.toContain(方向提示)
  })
})

describe('plan:全书规划', () => {
  it('user 给出 PlanDoc 字段结构(世界观/人物 2-5/卷 3-8 走向)', () => {
    const user = userOf('plan', { 用户输入: 方向提示 })
    expect(user).toContain('纯 JSON')
    expect(user).toContain('"题材"')
    expect(user).toContain('"卖点"')
    expect(user).toContain('"世界观"')
    expect(user).toContain('"人物"')
    expect(user).toContain('"姓名"')
    expect(user).toContain('"定位"')
    expect(user).toContain('"性格"')
    expect(user).toContain('"卷"')
    expect(user).toContain('"标题"')
    expect(user).toContain('"走向"')
    expect(user).toContain('"章数建议"')
    expect(user).toContain('2-5')
    expect(user).toContain('3-8')
  })

  it('提供菜单选择时并入【总编选定的方向】;未提供时不渲染', () => {
    const withDirection = userOf('plan', { 用户输入: 方向提示 })
    expect(withDirection).toContain('【总编选定的方向】')
    expect(withDirection).toContain(方向提示)

    const without = userOf('plan')
    expect(without).not.toContain('【总编选定的方向】')
  })
})

describe('outline:章纲', () => {
  const full: DirectorInput = {
    plan: planDoc,
    偏好: PREF,
    前章摘要: PREV_SUMMARY,
    前章末尾: PREV_TAIL,
    sortKey: '002'
  }

  it('注入 plan 摘要、偏好、前章摘要与前章末尾', () => {
    const user = userOf('outline', full)
    expect(user).toContain('【全书规划(已批准,不得违背)】')
    expect(user).toContain('星际公路片')
    expect(user).toContain('老吴')
    expect(user).toContain('阿曼达')
    expect(user).toContain('第一卷:上路')
    expect(user).toContain('【总编偏好】')
    expect(user).toContain(PREF)
    expect(user).toContain('【前章摘要】')
    expect(user).toContain(PREV_SUMMARY)
    expect(user).toContain('【前章末尾】')
    expect(user).toContain(PREV_TAIL)
  })

  it('要求产出 ChapterPlan:节拍 2-4、章末钩子、标题候选 3,结构含目标/障碍/悬念', () => {
    const user = userOf('outline', full)
    expect(user).toContain('纯 JSON')
    expect(user).toContain('2-4')
    expect(user).toContain('节拍')
    expect(user).toContain('章末钩子')
    expect(user).toContain('标题候选')
    expect(user).toContain('恰好 3 个')
    expect(user).toContain('"目的"')
    expect(user).toContain('"开头钩子"')
    expect(user).toContain('"目标"')
    expect(user).toContain('"障碍"')
    expect(user).toContain('"悬念"')
    expect(user).toContain('"情绪"')
    expect(user).toContain('"预计字数"')
    // sortKey 不入提示词:不出现键名,也不要求模型输出编号字段
    expect(user).not.toContain('sortKey')
  })

  it('sortKey 只用于交代章序(全书第 N 章);缺省或非数字键不渲染', () => {
    expect(userOf('outline', { ...full, sortKey: '001' })).toContain('全书第 1 章')
    expect(userOf('outline', { ...full, sortKey: '012' })).toContain('全书第 12 章')
    expect(userOf('outline', { ...full, sortKey: undefined })).not.toContain('全书第')
    expect(userOf('outline', { ...full, sortKey: 'abc' })).not.toContain('全书第')
  })

  it('plan 为空时整段【全书规划】不渲染;偏好空白时不渲染【总编偏好】', () => {
    const user = userOf('outline', { plan: null, 偏好: '   ' })
    expect(user).not.toContain('【全书规划')
    expect(user).not.toContain('总编偏好')
    expect(user).not.toContain(PREF)
  })

  it('无任何前章资料时不渲染前章段落(开局书场景)', () => {
    const user = userOf('outline', { plan: planDoc, sortKey: '001' })
    expect(user).not.toContain('【前章摘要】')
    expect(user).not.toContain('【前章末尾】')
  })

  it('只提供前章摘要时仅渲染摘要段;只提供前章末尾时仅渲染末尾段', () => {
    const onlySummary = userOf('outline', { plan: planDoc, 前章摘要: PREV_SUMMARY })
    expect(onlySummary).toContain('【前章摘要】')
    expect(onlySummary).toContain(PREV_SUMMARY)
    expect(onlySummary).not.toContain('【前章末尾】')

    const onlyTail = userOf('outline', { plan: planDoc, 前章末尾: PREV_TAIL })
    expect(onlyTail).not.toContain('【前章摘要】')
    expect(onlyTail).toContain('【前章末尾】')
    expect(onlyTail).toContain(PREV_TAIL)
  })
})

describe('write:正文', () => {
  const full: DirectorInput = { 章纲: chapterPlan, 偏好: PREF, 前章末尾: PREV_TAIL }

  it('注入章纲全文、偏好与前文衔接,要求 1500-2500 字且严格按节拍', () => {
    const user = userOf('write', full)
    expect(user).toContain('【本章章纲】')
    expect(user).toContain(chapterPlan.目的)
    expect(user).toContain('节拍1')
    expect(user).toContain(chapterPlan.节拍[0].目标)
    expect(user).toContain(chapterPlan.章末钩子)
    expect(user).toContain('【总编偏好】')
    expect(user).toContain(PREF)
    expect(user).toContain('【前文衔接(上一章末尾)】')
    expect(user).toContain(PREV_TAIL)
    expect(user).toContain('1500-2500')
    expect(user).toContain('严格按章纲节拍')
  })

  it('write 消息不含「JSON」字样,而含「仅输出正文」输出纪律', () => {
    const { system, user } = contentsOf('write', full)
    expect(system + '\n' + user).not.toContain('JSON')
    expect(system).toContain('仅输出正文')
  })

  it('偏好空白时不渲染【总编偏好】;无前章末尾时不渲染【前文衔接】;章纲为空不渲染【本章章纲】', () => {
    const noPref = userOf('write', { 章纲: chapterPlan, 前章末尾: PREV_TAIL })
    expect(noPref).not.toContain('【总编偏好】')

    const noTail = userOf('write', { 章纲: chapterPlan, 偏好: PREF })
    expect(noTail).not.toContain('【前文衔接(上一章末尾)】')

    const noOutline = userOf('write', { 偏好: PREF, 前章末尾: PREV_TAIL })
    expect(noOutline).not.toContain('【本章章纲】')
    expect(noOutline).not.toContain(chapterPlan.目的)
  })
})

describe('selfcheck:自审', () => {
  it('user 注入章纲并要求输出 {通过,问题,建议} 结构', () => {
    const user = userOf('selfcheck', { 章纲: chapterPlan })
    expect(user).toContain('【本章章纲】')
    expect(user).toContain(chapterPlan.目的)
    expect(user).toContain('【自审要求】')
    expect(user).toContain('纯 JSON')
    expect(user).toContain('通过')
    expect(user).toContain('问题')
    expect(user).toContain('建议')
    expect(user).toContain('false')
  })

  it('章纲为空时不渲染【本章章纲】,但自审要求仍在', () => {
    const user = userOf('selfcheck', { 章纲: null })
    expect(user).not.toContain('【本章章纲】')
    expect(user).toContain('【待审正文】')
    expect(user).toContain('通过')
  })
})

describe('风格档案(style.md 原文,Task 4 扩展 input.风格)', () => {
  const STYLE = '冷峻克制的短句;少形容词;对话与动作推进;场景白描不抒情。'
  const STYLE_HEADER = '【风格档案】'

  it('write 提供非空 风格 时渲染【风格档案】段并含 style.md 原文', () => {
    const user = userOf('write', { 章纲: chapterPlan, 风格: STYLE })
    expect(user).toContain(STYLE_HEADER)
    expect(user).toContain(STYLE)
    expect(user.indexOf(STYLE_HEADER)).toBeLessThan(user.indexOf('【写作要求】'))
  })

  it('outline 提供非空 风格 时同样渲染【风格档案】段', () => {
    const user = userOf('outline', { plan: planDoc, 风格: STYLE, sortKey: '002' })
    expect(user).toContain(STYLE_HEADER)
    expect(user).toContain(STYLE)
  })

  it('rolling 与 outline 在相同输入(含 风格)下消息仍完全一致', () => {
    const input: DirectorInput = { plan: planDoc, 风格: STYLE, sortKey: '002' }
    expect(buildDirectorMessages('rolling', input)).toEqual(buildDirectorMessages('outline', input))
  })

  it('未提供或空白 风格 时不渲染【风格档案】段(write/outline)', () => {
    expect(userOf('write', { 章纲: chapterPlan })).not.toContain(STYLE_HEADER)
    expect(userOf('write', { 章纲: chapterPlan, 风格: '   ' })).not.toContain(STYLE_HEADER)
    expect(userOf('outline', { plan: planDoc })).not.toContain(STYLE_HEADER)
    expect(userOf('outline', { plan: planDoc, 风格: '' })).not.toContain(STYLE_HEADER)
  })

  it('menu/plan/selfcheck 阶段提供 风格 也不渲染(风格只作用于成文相关阶段)', () => {
    const forEach = (phase: DirectorPhase): string => userOf(phase, { 风格: STYLE })
    expect(forEach('menu')).not.toContain(STYLE_HEADER)
    expect(forEach('plan')).not.toContain(STYLE_HEADER)
    expect(forEach('selfcheck')).not.toContain(STYLE_HEADER)
  })
})
