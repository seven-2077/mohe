// 导演阶段中文提示词构建器:按导演阶段(menu/plan/rolling/outline/write/selfcheck)
// 拼装 [system, user] 两条消息。
//
// 约束(见计划 Global Constraints 与 Task 2):
// - 纯 TS 逻辑,禁止 import Electron / node:*;消息类型 ChatMsg 复用 ../ai/provider(单一事实来源,不重复声明);
// - PlanDoc / ChapterPlan 类型复用 ./planfiles(import type,勿重定义);
// - 中文界面与中文提示词;TS strict。
//
// 设计说明:
// - system 由共用工厂 buildSystem 按阶段产出:身份(总编署长/编剧)、反 AI 腔质量观、事实保真
//   为各阶段共用文本,输出纪律按阶段区分(menu/plan/outline/selfcheck 必须纯 JSON;write 仅输出正文);
// - user 由每阶段专属工厂产出(buildUser 内穷尽 switch;rolling 与 outline 同一行为);
// - 输入字段缺省即不渲染对应段落:plan 为 null/undefined 不渲染「全书规划」,
//   偏好为空白不渲染「总编偏好」,前章摘要/前章末尾未提供不渲染相应段落;
// - sortKey 只用来向模型交代「本章是全书第几章」,产出章纲的 JSON 不含任何编号字段(调用方保存时补填);
// - selfcheck 的待审正文不内嵌在返回消息里:由调用方决定是否在返回的 user 之后追加一条正文 user;
// - style.md 原文经 input.风格(可选)注入:write/outline 阶段提供非空 风格 时渲染【风格档案】段,
//   文风以它为准;未提供则不渲染(调用方只读 style.md,缺失/空白即不传);
// - 角色/世界观设定经 input.设定(可选)注入(M2b Task 3):write/outline 阶段提供非空时渲染
//   【书中设定】段,人物/世界规则以档案为准;未提供(该书无设定文件)则不渲染。
import type { ChatMsg } from '../ai/provider'
import type { ChapterPlan, PlanDoc } from './planfiles'

export type { ChatMsg } from '../ai/provider'

export type DirectorPhase = 'menu' | 'plan' | 'rolling' | 'outline' | 'write' | 'selfcheck'

export interface DirectorInput {
  /** 用户输入:menu 为总编的方向碎想/约束;plan 为总编选定的方向卡 */
  用户输入?: string
  /** 已批准的全书规划(menu/plan 阶段通常为空) */
  plan?: PlanDoc | null
  /** 偏好.md 全文(readPreferences 返回值);空白不渲染 */
  偏好?: string
  /** 前章摘要(可选) */
  前章摘要?: string
  /** 前章末尾衔接文字,约 500 字(可选) */
  前章末尾?: string
  /** style.md 风格档案原文(Task 4 扩展);write/outline 阶段提供非空时渲染【风格档案】段,未提供不渲染 */
  风格?: string
  /** 角色/世界观设定注入文本(M2b Task 3,engine.settingsOf 组装):写正文/章纲时以档案为准;空白不渲染 */
  设定?: string
  /** 本章章纲(outline 之前的滚动结果;write/selfcheck 的对照基准) */
  章纲?: ChapterPlan | null
  /** 本章归档键(仅用于交代章序,不入提示词字段结构) */
  sortKey?: string
  /** 上一稿正文(仅 write 返修时注入:作为修订底稿,模型在它上面改,不要另起炉灶) */
  上一稿?: string
  /** 返修意见:首稿自审/一致性报告/人工反馈汇总成的问题清单;首稿为空不渲染 */
  返修意见?: string
}

const NOT_EMPTY = (s: string | undefined): boolean => s !== undefined && s.trim() !== ''

/** 非空对象守卫(plan / 章纲共用):undefined 与 null 均视为缺省。 */
const hasDoc = <T>(v: T | null | undefined): v is T => v !== undefined && v !== null

/** 有效阶段:rolling 并入 outline。 */
type EffectivePhase = Exclude<DirectorPhase, 'rolling'>

function effectivePhase(phase: DirectorPhase): EffectivePhase {
  return phase === 'rolling' ? 'outline' : phase
}

/** 各阶段「当前任务」一句。 */
const DUTY: Record<EffectivePhase, string> = {
  menu: '【当前任务】站在一部新书的起点,为总编做题材方向提案。',
  plan: '【当前任务】把总编圈定的方向扩展为整本可执行的全书规划。',
  outline:
    '【当前任务】滚动规划:结合全书计划与既有进度,决定下一章把主线推到哪一步,并产出可直接执行的章纲。',
  write: '【当前任务】作为执行编剧,严格按章纲写出一章可直接入稿的正文。',
  selfcheck:
    '【当前任务】作为质检总编,在入稿前对照章纲对刚完成的章节做一次冷静、不留情的自审,给出通过或不通过的裁决。'
}

/** 输出纪律:JSON 阶段要求纯 JSON 且给字段结构;write 要求仅正文。 */
function outputDiscipline(phase: EffectivePhase): string {
  if (phase === 'write') {
    return [
      '【输出纪律】',
      '只输出本章正文,仅输出正文:开头不加任何前言、标题、介绍或「好的/以下是」类应答,结尾不加总结、注释或下章预告;',
      '不使用 Markdown 标题、编号、列表等格式符号;不要复述章纲原文。'
    ].join('\n')
  }
  return [
    '【输出纪律】',
    '本阶段只输出一个纯 JSON 对象,除此之外不输出任何前言、解释、总结、正文或 Markdown 排版;',
    '字段名与层级严格按下一条 user 消息的【产出要求】执行,不得增删;',
    '允许用 ```json 代码围栏包裹(解析时会自动剥除围栏)。'
  ].join('\n')
}

/**
 * system 提示词(共用工厂):身份与当前任务、写作质量观(反 AI 腔)、事实保真、输出纪律。
 * 除「当前任务」与「输出纪律」外,各阶段文本一致。
 */
function buildSystem(phase: DirectorPhase): string {
  const eff = effectivePhase(phase)
  return [
    [
      '【身份】',
      '你是资深网络文学出版级团队的 AI 总编署长兼金牌编剧:既是挑剔的读者,也是能落笔的生产者;',
      '你的产出要有网文的钩子密度,也要有出版级的完成度。',
      DUTY[eff]
    ].join('\n'),
    [
      '【写作质量观(反 AI 腔简则)】',
      '你的文字必须像人写的,守住这些底线:',
      '1. 禁 AI 腔高频表达与空泛抒情:不滥用「不禁」「竟然」「仿佛」「一股力量涌上心头」等;',
      '2. 禁「不是 A,而是 B」式机械对比句,也禁机械排比;',
      '3. 虚词克制:少堆「地、了、着、的」,用具体动作、感官细节、对话与场景推进情绪;',
      '4. 情绪靠情节与细节显影,不靠感叹号与形容词轰炸。'
    ].join('\n'),
    [
      '【事实保真】',
      '1. 不得与已批准的全书规划冲突:题材、世界观规则、人物身份与关系、卷走向必须保持一致;',
      '2. 涉及前文情节时,事件先后、人物在场状态、说过的话与结果,不得与已写章节冲突;',
      '3. 可新增细节与过渡,不可篡改既定事实;人名、地名、关键名词全程一致。'
    ].join('\n'),
    outputDiscipline(eff)
  ].join('\n\n')
}

/** 全书规划摘要:outline 阶段注入用。 */
function renderPlanSummary(p: PlanDoc): string {
  const lines: string[] = [`题材:${p.题材}`]
  if (p.卖点.length > 0) lines.push(`卖点:${p.卖点.join(';')}`)
  lines.push(`世界观:${p.世界观}`)
  if (p.人物.length > 0) {
    lines.push(`人物:${p.人物.map((c) => `${c.姓名}——${c.定位},性格${c.性格}`).join(';')}`)
  }
  if (p.卷.length > 0) {
    lines.push('卷走向:')
    p.卷.forEach((v, i) => lines.push(`${i + 1}.《${v.标题}》:${v.走向}(建议 ${v.章数建议} 章)`))
  }
  return lines.join('\n')
}

/** 章纲全文:write/selfcheck 阶段注入用。 */
function renderChapterPlanText(p: ChapterPlan): string {
  const lines: string[] = [`目的:${p.目的}`, `开头钩子:${p.开头钩子}`]
  p.节拍.forEach((b, i) => {
    lines.push(`节拍${i + 1}.目标:${b.目标};障碍:${b.障碍};悬念:${b.悬念}`)
  })
  lines.push(
    `情绪:${p.情绪}`,
    `章末钩子:${p.章末钩子}`,
    `预计字数:${p.预计字数}`,
    `标题候选:${p.标题候选.join(' / ')}`
  )
  return lines.join('\n')
}

/** 由 sortKey 推导「全书第几章」定位语;非纯数字键返回 null(不渲染)。 */
function chapterOrdinalText(sortKey?: string): string | null {
  const raw = sortKey?.trim() ?? ''
  if (!/^\d+$/.test(raw)) return null
  const num = parseInt(raw, 10)
  const note =
    num === 1
      ? '(开局章:没有前文可承接,第一段就要入戏,并让主角与核心钩子在开篇立起来)'
      : '(衔接章:承接前一章结尾,把主线推到本章应到的位置)'
  return `【本章定位】全书第 ${num} 章${note}。`
}

/** 由「总编反馈」渲染【总编偏好】段。 */
function preferenceSection(偏好?: string): string | null {
  return NOT_EMPTY(偏好)
    ? `【总编偏好】(总编最近的反馈,后续章纲与正文必须逐条落实)\n${偏好!.trim()}`
    : null
}

/** 由 style.md 原文渲染【风格档案】段(outline/write 阶段注入;文风以它为准)。 */
function styleSection(风格?: string): string | null {
  return NOT_EMPTY(风格)
    ? `【风格档案】(书中 style.md 风格档案原文,文风以它为准,务必延续其笔调)\n${风格!.trim()}`
    : null
}

/** 由 角色/世界观 设定文本渲染【书中设定】段(M2b Task 3;outline/write 阶段注入,人物与规则以此为据)。 */
function settingSection(设定?: string): string | null {
  return NOT_EMPTY(设定)
    ? `【书中设定】(本书登记的角色与世界观档案:人物性格/身世/能力、世界规则与势力格局均以档案为准,正文不得与其冲突;档案未列出的内容可自行补充,但不得与档案矛盾)\n${设定!.trim()}`
    : null
}

/** 上一稿正文段(write 返修时注入:以此为底修订)。 */
function previousDraftSection(上一稿?: string): string | null {
  return NOT_EMPTY(上一稿)
    ? `【上一稿正文】(这是你刚写的初稿,作为修订底稿:保留其中正确的部分,只改正文中被指出的问题,不要整章推倒重写;最终输出完整修订后的全章正文)\n${上一稿!.trim()}`
    : null
}

/** 返修意见段(write 返修时注入:逐条列出上一稿被指出的问题)。 */
function revisionNoteSection(返修意见?: string): string | null {
  return NOT_EMPTY(返修意见)
    ? `【返修意见】(对照上一稿,逐条改正;下列问题是自审/检查给出的,不得重犯)\n${返修意见!.trim()}`
    : null
}

// ---- 各阶段 user 工厂 -------------------------------------------------------

function buildMenuUser(input: DirectorInput): string {
  const parts: string[] = [
    '【任务】为一本全新的书做方向提案:给总编 3-5 个值得下注、彼此不雷同的题材方向。'
  ]
  if (NOT_EMPTY(input.用户输入)) {
    parts.push(
      `【总编的方向提示】(它是引子不是天花板:吸收其气质与约束,在其上发散)\n${input.用户输入!.trim()}`
    )
  } else {
    parts.push('【起点】目前没有任何既定方向:请从零发散,让各方向卡在题材、气质、卖点上拉开差异。')
  }
  parts.push(
    [
      '【产出要求】',
      '1. 给出 3-5 张方向卡,题材、气质、卖点彼此不雷同;',
      '2. 每张方向卡固定三个字段:',
      '   题材:类型加一句话核心设定;',
      '   卖点:一句最抓人的差异化理由,不写「爽」「好看」这类空话;',
      '   一句话故事感:谁、在什么处境下、想做成什么,一句话让人想点开;',
      '3. 只输出如下结构的纯 JSON(字段名原样):',
      '{"方向":[{"题材":"……","卖点":"……","一句话故事感":"……"}]}',
      '4. 「方向」数组恰为 3-5 个元素。'
    ].join('\n')
  )
  return parts.join('\n\n')
}

function buildPlanUser(input: DirectorInput): string {
  const parts: string[] = [
    '【任务】把总编圈定的方向发展成整本可执行的全书规划:世界观自洽、人物立得住、卷与卷递进成势。'
  ]
  if (NOT_EMPTY(input.用户输入)) {
    parts.push(`【总编选定的方向】(规划必须以它为锚点,不得偷换题材)\n${input.用户输入!.trim()}`)
  }
  parts.push(
    [
      '【产出要求】',
      '按下面结构输出一个纯 JSON 对象(字段名与层级原样,不得增减字段):',
      '{',
      '  "题材": "……",',
      '  "卖点": ["……", "……"],',
      '  "世界观": "……",',
      '  "人物": [',
      '    { "姓名": "……", "定位": "……", "性格": "……" }',
      '  ],',
      '  "卷": [',
      '    { "标题": "……", "走向": "……", "章数建议": 5 }',
      '  ]',
      '}',
      '约束:',
      '1. 人物 2-5 位:主角定位必须清晰,配角各司其职,性格可辨识;',
      '2. 卷 3-8 卷:每卷「走向」写清起点、终点、关键转折与卷末悬念,卷与卷之间因果递进,不做平铺目录;',
      '3. 卖点 2-4 条,与题材咬合,写清读者为什么追下去;',
      '4. 世界观 200-400 字:说清时代舞台、运行规则(超自然力量/职业体系/社会结构)与整体氛围。'
    ].join('\n')
  )
  return parts.join('\n\n')
}

function buildOutlineUser(input: DirectorInput): string {
  const parts: string[] = [
    '【任务】滚动规划下一章:结合全书计划与已有进度,决定本章把主线推到什么位置,并产出可直接执行的章纲。'
  ]
  const ordinal = chapterOrdinalText(input.sortKey)
  if (ordinal !== null) parts.push(ordinal)
  if (hasDoc(input.plan)) {
    parts.push(`【全书规划(已批准,不得违背)】\n${renderPlanSummary(input.plan)}`)
  }
  const pref = preferenceSection(input.偏好)
  if (pref !== null) parts.push(pref)
  const style = styleSection(input.风格)
  if (style !== null) parts.push(style)
  const setting = settingSection(input.设定)
  if (setting !== null) parts.push(setting)
  if (NOT_EMPTY(input.前章摘要)) {
    parts.push(`【前章摘要】(上一章实际发生了什么,本章由此接续)\n${input.前章摘要!.trim()}`)
  }
  if (NOT_EMPTY(input.前章末尾)) {
    parts.push(`【前章末尾】(上一章结尾原文,衔接与语感的锚点)\n${input.前章末尾!.trim()}`)
  }
  parts.push(
    [
      '【产出要求】',
      '1. 明确本章目的:承接前章结尾(开局章则直接立住主角与核心钩子),把主线推到本卷走向允许的新位置;',
      '2. 章纲含 2-4 个节拍,每拍是一段完整的「目标—障碍—悬念」推进,节拍之间因果递进,不注水;',
      '3. 章末钩子必须具体可感(悬念/危机/反转/新线索),让读者想翻页,同时为下一章预埋展开点——',
      '   下一章的目标由此自然生长,不需要单独输出字段;',
      '4. 情绪:一句话标定本章情绪基调与走向,正文须按它收放;',
      '5. 预计字数按全书节奏落在 1500-2500 之间;',
      '6. 给出恰好 3 个标题候选,彼此有差异,各自点中本章真正的戏眼。',
      '只输出如下结构的纯 JSON(字段名与层级原样,不得增减字段):',
      '{',
      '  "目的": "……",',
      '  "开头钩子": "……",',
      '  "节拍": [',
      '    { "目标": "……", "障碍": "……", "悬念": "……" }',
      '  ],',
      '  "情绪": "……",',
      '  "章末钩子": "……",',
      '  "预计字数": 2000,',
      '  "标题候选": ["……", "……", "……"]',
      '}',
      '归档编号由系统在保存时自动补填:JSON 内不要输出任何编号或键名字段。'
    ].join('\n')
  )
  return parts.join('\n\n')
}

function buildWriteUser(input: DirectorInput): string {
  const parts: string[] = ['【任务】按本章章纲写出可直接入稿的正文,每个节拍都必须落笔。']
  if (hasDoc(input.章纲)) {
    parts.push(`【本章章纲】(严格照此执行)\n${renderChapterPlanText(input.章纲)}`)
  }
  const pref = preferenceSection(input.偏好)
  if (pref !== null) parts.push(pref)
  const style = styleSection(input.风格)
  if (style !== null) parts.push(style)
  const setting = settingSection(input.设定)
  if (setting !== null) parts.push(setting)
  if (NOT_EMPTY(input.前章摘要)) {
    parts.push(
      `【前情摘要】(前几章已发生的关键剧情与出场人物,写作须保持时间线与因果连贯)\n${input.前章摘要!.trim()}`
    )
  }
  if (NOT_EMPTY(input.前章末尾)) {
    parts.push(
      `【前文衔接(上一章末尾)】正文从它的最后一句之后接续,人物状态与现场事实不得与它冲突。\n${input.前章末尾!.trim()}`
    )
  }
  // 返修时:上一稿正文与返修意见相邻,放在写作要求之前(强约束离输出更近,遵守度更高)
  const draft = previousDraftSection(input.上一稿)
  if (draft !== null) parts.push(draft)
  const note = revisionNoteSection(input.返修意见)
  if (note !== null) parts.push(note)
  parts.push(
    [
      '【写作要求】',
      '1. 严格按章纲节拍顺序落笔:每个节拍都要写足再进下一拍,不许跳拍、合并、自删或另起情节;',
      '2. 正文 1500-2500 字,尽量贴近章纲「预计字数」;内容密度优先,宁可精炼不留水词;',
      '3. 开头承接前章末尾(开局章则直接开局),结尾落在「章末钩子」上,让读者想翻下一章;',
      '4. 情绪按章纲「情绪」收放;文风与全书既有笔调一脉相承,若书中备有风格档案,以风格档案为准;',
      '5. 只输出正文本身,仅输出正文:无前言、无标题、无编号、无注释、无「以下是」类语句;',
      '6. 若给出【上一稿正文】与【返修意见】,以上一稿为底、逐条修正意见中的问题,保留原稿正确部分,输出完整修订后的全章(不要只输出改动片段)。'
    ].join('\n')
  )
  return parts.join('\n\n')
}

function buildSelfcheckUser(input: DirectorInput): string {
  const parts: string[] = [
    '【任务】对刚写成的本章正文做出版前自审:对照章纲逐条核对,给出可否入稿的裁决。'
  ]
  if (hasDoc(input.章纲)) {
    parts.push(`【本章章纲】(自审的对照基准)\n${renderChapterPlanText(input.章纲)}`)
  }
  parts.push(
    '【待审正文】紧随其后由总编在最后一条消息中给出;请只针对那条正文下判断(若未提供,则在「问题」中说明缺正文,并写明需要补什么)。'
  )
  parts.push(
    [
      '【自审要求】逐项核对:',
      '1. 事实与人物:是否与章纲及此前的规划、前情一致(姓名、身份、状态、事件先后、设定),有无未铺垫就登场的新设定;',
      '2. 结构:章纲每个节拍是否都落到了正文,章末钩子是否真的收在结尾;',
      '3. 语言:是否犯反 AI 腔毛病——「不禁」「竟然」「一股力量涌上心头」式套话、「不是 A,而是 B」式机械句、机械排比、虚词堆叠;',
      '4. 体量:是否达到 1500-2500 字,节奏是否撑得起出版级阅读。',
      '只输出如下结构的纯 JSON(唯一输出,不得输出其他文字):',
      '{"通过": false, "问题": ["……"], "建议": "……"}',
      '「通过」为 true 表示可直接入稿;为 false 时「问题」至少写 1 条并按严重程度排序,「建议」只给一条最要紧的修改方向。'
    ].join('\n')
  )
  return parts.join('\n\n')
}

/** 各阶段专属 user 工厂;穷尽 switch,漏分支会触发编译期 never 检查。rolling 并入 outline。 */
function buildUser(phase: DirectorPhase, input: DirectorInput): string {
  switch (phase) {
    case 'menu':
      return buildMenuUser(input)
    case 'plan':
      return buildPlanUser(input)
    case 'rolling':
    case 'outline':
      return buildOutlineUser(input)
    case 'write':
      return buildWriteUser(input)
    case 'selfcheck':
      return buildSelfcheckUser(input)
    default: {
      // 穷尽性守卫:所有阶段已在上方覆盖;未来新增阶段而未处理时,这里赋值报错。
      const exhaustive: never = phase
      return exhaustive
    }
  }
}

/**
 * 按导演阶段构建 [system, user] 消息。
 * - menu:方向提案(3-5 张方向卡);plan:全书规划;rolling/outline:章纲(滚动规划);
 * - write:正文;selfcheck:对照章纲自审。
 * - 输入字段缺省时对应段落不渲染;章纲/偏好/前章资料见各字段注释。
 */
export function buildDirectorMessages(phase: DirectorPhase, input: DirectorInput = {}): ChatMsg[] {
  return [
    { role: 'system', content: buildSystem(phase) },
    { role: 'user', content: buildUser(phase, input) }
  ]
}
