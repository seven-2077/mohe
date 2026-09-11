// 上下文包组装(优先级 + 预算裁剪):把「书 meta + style.md + 上一章末尾 + 当前章全文 + 用户指令/选中」拼成 WritingContext。
//
// 约束(见计划 Global Constraints):
// - 纯逻辑,禁 Electron;书库读写复用 domain(listChapters/readChapter/readBook)而不是另起炉灶重读目录结构。
// - WritingContext 类型与字段口径以 ./prompts 为单一来源(import type),本文件不重复声明第二份。
//
// 设计说明:
// - assembleContext(root, bookId, chapterId, opts):
//   meta.json(标题/类型/梗概)、style.md(不存在给空串)、当前章全文作 chapterText;
//   prevTail = chapters 按 sortKey 升序排列后紧邻其前的上一章正文末尾 ~PREV_TAIL_CHARS 字(首章无前文 → '')。
//   chapterTitle 与渲染层展示一致「sortKey + 空格 + 标题」(如 ContextPanel 的「002 第二章」),自带序号前缀。
// - 预算裁剪:trimByBudget 纯函数按 CONTEXT_PRIORITY_ORDER(高→低:指令/选中 > 当前章 > 前章尾 > 风格 > 梗概)
//   保序拼接,首个放不下的分段截断(保留其**尾部**——最接近续写点的文字),其后更低优先级分段丢弃。
//   书名/类型等书身份信息通常极短,始终整段携带、不入裁剪。
// - style.md 读文件:domain 目前不暴露风格档案读取函数(风格文件不属于 M0 领域 API),此处单点 readFile;
//   计划 Global Constraints 允许 src/main/ai 使用 node:fs/promises 与 node:path。
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { listChapters, readBook, readChapter } from '../domain/library';
import type { WritingContext } from './prompts';

/** 上下文包默认总预算(中文字符),见计划 Global Constraints:CONTEXT_BUDGET = 8000。 */
export const CONTEXT_BUDGET = 8000;

/** 上一章末尾纳入上下文的最大字符数(取上一章正文尾部 ~1500 字作前情锚点)。 */
export const PREV_TAIL_CHARS = 1500;

/**
 * 预算裁剪优先级(高→低):用户指令/选中片段 > 当前章全文 > 上一章末尾 > 风格档案 > 全书梗概,
 * 与计划 Task 4(设计 §6.2)「instruction/selection > 当前章 > 前章尾 > style > 梗概/类型」一致。
 */
export const CONTEXT_PRIORITY_ORDER: string[] = [
  'selection',
  'instruction',
  'chapterText',
  'prevTail',
  'styleText',
  'synopsis'
];

/** 参与预算裁剪的一个上下文分段:key 与 CONTEXT_PRIORITY_ORDER 对应。 */
export interface ContextPart {
  key: string;
  text: string;
}

export interface AssembleContextOptions {
  /** 编辑器选中片段(局部重写/扩写等);未选中时省略。 */
  selection?: string;
  /** 用户附加说明;可选。 */
  instruction?: string;
  /** 上下文总预算(中文字符),默认 CONTEXT_BUDGET。 */
  budgetChars?: number;
}

/**
 * 预算裁剪纯函数。
 * 按 order(高→低优先级)依次处理 parts 中出现过的分段:整段放得下就整段保留并扣减预算;
 * 首个放不下的分段截断(保留其**尾部**,即最接近续写点的文字)并把预算耗尽;
 * 其后更低优先级分段一律丢弃。空串分段不消耗预算;key 不在 order 中的分段视为不参与(丢弃)。
 * 返回与输入 parts 等长同序的文本数组(整段保留 / 截断 / 空串 = 被丢弃),调用方按下标对应回 key。
 */
export function trimByBudget(parts: ContextPart[], budget: number, order: string[]): string[] {
  const byKey = new Map<string, string>();
  for (const part of parts) {
    if (!byKey.has(part.key)) byKey.set(part.key, part.text);
  }
  const kept = new Map<string, string>();
  let rest = Math.max(0, budget);
  for (const key of order) {
    const text = byKey.get(key);
    if (text === undefined) continue; // 该 key 本次未提供任何分段
    if (text === '') {
      kept.set(key, '');
      continue;
    }
    if (rest <= 0) {
      kept.set(key, ''); // 预算已耗尽:丢弃
      continue;
    }
    if (text.length <= rest) {
      kept.set(key, text);
      rest -= text.length;
    } else {
      kept.set(key, text.slice(-rest)); // 放不下:保留尾部并耗尽预算
      rest = 0;
    }
  }
  return parts.map((part) => kept.get(part.key) ?? '');
}

/**
 * 组装当前章节的 AI 上下文包。
 * 前置条件:书与章节必须存在(分别抛「书不存在」「章节不存在」);若 prevTail 无来源则给空串。
 * 返回的 WritingContext 已按 opts.budgetChars(默认 CONTEXT_BUDGET)裁剪。
 */
export async function assembleContext(
  root: string,
  bookId: string,
  chapterId: string,
  opts: AssembleContextOptions = {}
): Promise<WritingContext> {
  const meta = await readBook(root, bookId);
  if (meta === null) throw new Error('书不存在');

  const chapters = await listChapters(root, bookId); // 已按 sortKey 升序
  const idx = chapters.findIndex((c) => c.id === chapterId);
  if (idx < 0) throw new Error('章节不存在');
  const current = chapters[idx];
  const prev = idx > 0 ? chapters[idx - 1] : null;

  const chapterText = await readChapter(root, bookId, current.id);

  // 前情锚点:紧邻其前的上一章正文末尾;首章或上一章为空时为空串。
  let prevTail = '';
  if (prev !== null) {
    const prevText = await readChapter(root, bookId, prev.id);
    prevTail = prevText.length > PREV_TAIL_CHARS ? prevText.slice(-PREV_TAIL_CHARS) : prevText;
  }

  // style.md:不存在(或读取失败)给空串,对应 WritingContext「空字符串 = 未提供风格档案」。
  let styleText = '';
  try {
    styleText = await readFile(join(root, bookId, 'style.md'), 'utf8');
  } catch {
    styleText = '';
  }

  // 预算裁剪:selection/instruction 为最高优先,常规预算下原样透传;超限时低优先内容先被丢弃。
  const segments: ContextPart[] = [
    { key: 'selection', text: opts.selection ?? '' },
    { key: 'instruction', text: opts.instruction ?? '' },
    { key: 'chapterText', text: chapterText },
    { key: 'prevTail', text: prevTail },
    { key: 'styleText', text: styleText },
    { key: 'synopsis', text: meta.synopsis }
  ];
  const trimmed = trimByBudget(segments, opts.budgetChars ?? CONTEXT_BUDGET, CONTEXT_PRIORITY_ORDER);
  const at = (key: string): string => {
    const i = segments.findIndex((s) => s.key === key);
    return i < 0 ? '' : trimmed[i];
  };

  const ctx: WritingContext = {
    bookTitle: meta.title,
    genre: meta.genre,
    synopsis: at('synopsis'),
    styleText: at('styleText'),
    prevTail: at('prevTail'),
    chapterTitle: `${current.sortKey} ${current.title}`,
    chapterText: at('chapterText')
  };
  // selection/instruction 为可选字段:调用方没给就保持 undefined(不出现空串占位)。
  if (opts.selection !== undefined) ctx.selection = at('selection');
  if (opts.instruction !== undefined) ctx.instruction = at('instruction');
  return ctx;
}
