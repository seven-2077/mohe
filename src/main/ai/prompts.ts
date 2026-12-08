// 动作提示词(中文)构建器:按 AI 动作(续写/扩写/润色/选中片段重写)拼装 {system, user} 两条消息。
//
// 约束(见计划 Global Constraints):
// - 纯 TS 逻辑,禁止 import Electron / node:*;只依赖共享类型 ChatMsg(来自 ./provider,单一事实来源,不在本文件重复声明)。
// - 中文界面与中文提示词。
//
// 设计说明:
// - system 与动作无关,只依赖作品上下文(共用同一构建函数 buildSystem):
//   角色定位 / 作品背景(书名·题材·全书梗概)/ 书中设定(角色与世界观)/ 前情摘要 / 总编偏好 /
//   风格档案(styleText 非空才出现)/ 反 AI 腔简则 / 事实保真 / 输出纪律。
//   约定:styleText 为空字符串时,system 中不出现「风格档案」字样,便于测试按有无分支断言。
// - user 按动作区分(buildUser 内 switch,穷尽 AiAction;未来新增动作漏分支会编译报错):
//   continue=从本章已写全文末尾续写约 500-900 字并留章尾钩子;expand=扩写选中片段(无 selection 则整章);
//   polish=整章润色保事实;rewrite=重写选中片段(selection 必填,缺失/空白直接抛 Error)。
// - WritingContext 语义:chapterText 为当前章已写全文;prevTail 为紧邻其前的上一章末尾衔接(首章无前文则为空串);
//   ctx.instruction(可选,用户附加说明)统一并入 user 末尾的【额外要求】段。
import type { ChatMsg } from './provider';

export type AiAction = 'continue' | 'expand' | 'polish' | 'rewrite';

export interface WritingContext {
  /** 书名 */
  bookTitle: string;
  /** 题材/类型,如「悬疑」「都市」「玄幻」 */
  genre: string;
  /** 全书梗概:核心设定、人物、主线方向 */
  synopsis: string;
  /** style.md 全文;空字符串表示未提供风格档案 */
  styleText: string;
  /** 上一章末尾衔接文字(前情锚点);首章或无前文时为空字符串 */
  prevTail: string;
  /** 当前章标题(通常已带序号前缀,如「第 3 章 雨夜来客」) */
  chapterTitle: string;
  /** 当前章已写正文全文(续写/润色以它为整体;expand/rewrite 以它为上下文) */
  chapterText: string;
  /** 选中片段:expand 优先扩写它;rewrite 必须提供它 */
  selection?: string;
  /** 用户附加说明(可选),并入 user 消息末尾 */
  instruction?: string;
  /** 本书角色与世界观设定档案(角色/*.md、世界观/*.md);未登记时省略 */
  settingsText?: string;
  /** 最近前章结构化摘要(_plan/摘要/*.json);无摘要时省略 */
  recentSummaries?: string;
  /** 总编偏好记录(_plan/偏好.md 末尾);为空时省略 */
  preferencesText?: string;
}

const NOT_EMPTY = (s: string | undefined): boolean => s !== undefined && s.trim() !== '';

/** 「《书名》·《章节名》」式章节头;两者皆空时回退为「当前章节」。 */
function chapterHeader(ctx: WritingContext): string {
  const name = [ctx.bookTitle, ctx.chapterTitle].filter(NOT_EMPTY).map((s) => `《${s.trim()}》`);
  return name.length > 0 ? `【章节】${name.join(' · ')}` : '【章节】当前章节';
}

/**
 * system 提示词:角色定位、作品背景(书名/题材/梗概)、书中设定、前情摘要、总编偏好、
 * 风格档案(有才出现)、反 AI 腔简则、事实保真、输出纪律。
 */
function buildSystem(ctx: WritingContext): string {
  const parts: string[] = [];

  parts.push(
    [
      '你是资深中文小说写作助手,擅长网络小说与出版级文学创作。',
      '你写出的文字要像真人作者的手笔:文笔流畅、细节丰满、节奏得当、情节连贯,可直接作为稿件正文使用。'
    ].join('\n')
  );

  const background: string[] = [];
  if (NOT_EMPTY(ctx.bookTitle)) background.push(`书名:${ctx.bookTitle.trim()}`);
  if (NOT_EMPTY(ctx.genre)) background.push(`题材:${ctx.genre.trim()}`);
  if (NOT_EMPTY(ctx.synopsis)) background.push(`全书梗概:${ctx.synopsis.trim()}`);
  if (background.length > 0) parts.push(`【作品背景】\n${background.join('\n')}`);

  if (NOT_EMPTY(ctx.settingsText)) {
    parts.push(
      [
        '【书中设定】',
        '以下为本书已登记的角色与世界观权威档案,人物称呼、性格、能力与世界规则必须严格遵守,不得冲突:',
        '',
        ctx.settingsText!.trim()
      ].join('\n')
    );
  }

  if (NOT_EMPTY(ctx.recentSummaries)) {
    parts.push(
      [
        '【前情摘要】',
        '以下为前几章已发生的关键剧情与出场人物,写作时须保持时间线与因果连贯:',
        '',
        ctx.recentSummaries!.trim()
      ].join('\n')
    );
  }

  if (NOT_EMPTY(ctx.preferencesText)) {
    parts.push(
      [
        '【总编偏好】',
        '以下为作者近期沉淀的写作偏好与审阅要求,请一并落实:',
        '',
        ctx.preferencesText!.trim()
      ].join('\n')
    );
  }

  // 风格档案分支:styleText 为空时整段不出现(约定:空时全文不含「风格档案」字样)。
  if (NOT_EMPTY(ctx.styleText)) {
    parts.push(
      [
        '【风格档案】',
        '严格遵循以下风格档案写作;当风格档案与通用写作规则冲突时,以风格档案为准。',
        '',
        ctx.styleText.trim()
      ].join('\n')
    );
  }

  parts.push(
    [
      '【反 AI 腔】写出的句子要像人写的,遵守以下简则:',
      '1. 禁用 AI 腔高频表达:不滥用「不禁」「竟然」「仿佛」「一股力量涌上心头」等感叹词与空泛抒情;',
      '2. 避免「不是 A,而是 B」式的机械对比句;',
      '3. 避免机械排比,以及「那一刻」「与此同时」「然而」等连接词的堆叠;',
      '4. 虚词克制:少用「地」「了」「着」「的」等虚词铺陈,多用具体动作、感官细节、对话与场景推进情绪。'
    ].join('\n')
  );

  parts.push(
    [
      '【事实保真】',
      '1. 不得新增与作品设定冲突的事实、人物或情节,一切内容须与既有设定和梗概方向一致;',
      '2. 扩写与改写不得改变既有情节事实、事件先后顺序与因果;',
      '3. 改写须完整保留原文事实链:谁做了什么、说了什么、结果如何,均不得丢失或篡改。'
    ].join('\n')
  );

  parts.push(
    [
      '【输出纪律】',
      '1. 只输出可直接入稿的小说正文,不加任何引言、开场白、总结、解释或「好的/以下是」类应答;',
      '2. 不使用 Markdown 标题、编号、列表等格式符号;',
      '3. 不要复述或重复用户已给出的原文,直接产出新的正文。'
    ].join('\n')
  );

  return parts.join('\n\n');
}

/** 可选的用户附加说明:并入 user 末尾的【额外要求】段。 */
function withInstruction(body: string, ctx: WritingContext): string {
  const instruction = ctx.instruction !== undefined ? ctx.instruction.trim() : '';
  return instruction !== '' ? `${body}\n\n【额外要求】\n${instruction}` : body;
}

function buildContinueUser(ctx: WritingContext): string {
  const parts: string[] = [
    '【任务】续写本章正文:从本章已写内容的落笔处接着往下写。',
    chapterHeader(ctx)
  ];

  if (NOT_EMPTY(ctx.prevTail)) {
    parts.push(`【前文衔接(上一章末尾)】\n${ctx.prevTail.trim()}`);
  }
  if (NOT_EMPTY(ctx.chapterText)) {
    parts.push(`【本章已写全文】(续写起点:本段末尾)\n${ctx.chapterText.trim()}`);
  }

  parts.push(
    [
      '【要求】',
      '1. 从上述正文的最后落笔处自然接续(本章尚无已写内容时,从上一章末尾之后起笔),续写约 500-900 字(中文);',
      '2. 保持既有人称、视角、语气与文风一致,情节自然向前推进,不原地打转;',
      '3. 在续写部分的结尾留下章尾钩子(悬念、转折或未解之事),使本章收束有力,并自然引出后续情节。'
    ].join('\n')
  );

  return parts.join('\n\n');
}

function buildExpandUser(ctx: WritingContext): string {
  const hasSelection = ctx.selection !== undefined && NOT_EMPTY(ctx.selection);
  const parts: string[] = [];

  if (hasSelection) {
    parts.push('【任务】扩写选中片段:补充细节,使它更丰满、更有画面感。', chapterHeader(ctx));
    parts.push(`【选中片段】(需要扩写的内容)\n${ctx.selection!.trim()}`);
    if (NOT_EMPTY(ctx.chapterText)) {
      parts.push(`【本章全文】(供衔接上下文参考,不要改写它)\n${ctx.chapterText.trim()}`);
    }
  } else {
    parts.push('【任务】扩写本章全文:补充细节,使整章更丰满、更有画面感。', chapterHeader(ctx));
    parts.push(`【本章全文】(需要扩写的内容)\n${ctx.chapterText.trim()}`);
  }

  parts.push(
    [
      '【要求】',
      hasSelection
        ? '1. 只扩写「选中片段」,并保持与片段前后文的衔接;'
        : '1. 对整章逐段扩写,使各段落之间衔接自然;',
      '2. 可增加感官描写、动作层次、心理活动、对话与氛围渲染等细节;',
      '3. 只加细节,不加新设定:不得新增人物、能力、物品或重大情节事件,不改变情节事实与事件先后顺序;',
      '4. 与原文风格、文气保持一致。',
      hasSelection ? '5. 只输出扩写后的「选中片段」正文,不要输出整章。' : '5. 输出扩写后的整章完整正文。'
    ].join('\n')
  );

  return parts.join('\n\n');
}

function buildPolishUser(ctx: WritingContext): string {
  return [
    '【任务】润色本章全文:逐句逐段打磨语言,使表达凝练自然、节奏顺畅。',
    chapterHeader(ctx),
    `【本章全文】(需要润色的内容)\n${ctx.chapterText.trim()}`,
    [
      '【要求】',
      '1. 对整章逐句逐段润色:去除冗余、修正语病、理顺句读与节奏,使表达更凝练自然;',
      '2. 不改情节与信息:不得增删事件、人物、设定或关键信息,完整保留原文事实链;',
      '3. 输出润色后的整章完整正文。'
    ].join('\n')
  ].join('\n\n');
}

function buildRewriteUser(ctx: WritingContext): string {
  const selection = ctx.selection !== undefined ? ctx.selection.trim() : '';
  if (selection === '') {
    throw new Error('rewrite 需要选中文本');
  }
  const parts: string[] = [
    '【任务】重写选中片段:在不改变情节事实的前提下,把这段文字写得更好。',
    chapterHeader(ctx)
  ];
  if (NOT_EMPTY(ctx.chapterText)) {
    parts.push(`【本章全文】(供衔接上下文参考,不要改写它)\n${ctx.chapterText.trim()}`);
  }
  parts.push(`【选中片段】(需要重写的内容)\n${selection}`);

  parts.push(
    [
      '【要求】',
      '1. 重写「选中片段」:表达、结构、节奏可按需重做,但开头与结尾须与前文后文顺畅衔接,不重复上下文里已有的句子;',
      '2. 保留原文事实链:人物、言行、事件与结果不变,只改写法;',
      '3. 只输出重写后的「选中片段」正文,不要输出整章。'
    ].join('\n')
  );

  return parts.join('\n\n');
}

/** 各动作专属 user 提示词;穷尽 switch,漏分支会触发编译期 never 检查。 */
function buildUser(action: AiAction, ctx: WritingContext): string {
  switch (action) {
    case 'continue':
      return withInstruction(buildContinueUser(ctx), ctx);
    case 'expand':
      return withInstruction(buildExpandUser(ctx), ctx);
    case 'polish':
      return withInstruction(buildPolishUser(ctx), ctx);
    case 'rewrite':
      return withInstruction(buildRewriteUser(ctx), ctx);
    default: {
      // 穷尽性守卫:所有 AiAction 已在上方覆盖;未来新增动作而未处理时,这里赋值报错。
      const exhaustive: never = action;
      return exhaustive;
    }
  }
}

/**
 * 按动作构建一条 system + 一条 user 消息。
 * - system 与动作无关;user 按动作区分。
 * - rewrite 必须提供 ctx.selection(缺失或全空白抛 Error('rewrite 需要选中文本'))。
 * - ctx.instruction 可选,自动并入 user 的【额外要求】。
 */
export function buildMessages(action: AiAction, ctx: WritingContext): ChatMsg[] {
  return [
    { role: 'system', content: buildSystem(ctx) },
    { role: 'user', content: buildUser(action, ctx) }
  ];
}
