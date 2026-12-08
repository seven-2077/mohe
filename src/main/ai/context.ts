// 上下文包组装(优先级 + 预算裁剪):把「书 meta + 设定档案 + 前章摘要 + 总编偏好 + style.md + 上一章末尾 + 当前章全文 + 用户指令/选中」拼成 WritingContext。
//
// 约束(见计划 Global Constraints):
// - 纯逻辑,禁 Electron;书库读写复用 domain(listChapters/readChapter/readBook)与 director/settingSection、planfiles。
// - WritingContext 类型与字段口径以 ./prompts 为单一来源(import type),本文件不重复声明第二份。
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { listChapters, readBook, readChapter } from '../domain/library';
import { collectSettingInjection } from '../director/settingSection';
import { readPreferences, readSummary } from '../director/planfiles';
import type { WritingContext } from './prompts';

/** 上下文包默认总预算(中文字符),见计划 Global Constraints:CONTEXT_BUDGET = 8000。 */
export const CONTEXT_BUDGET = 8000;

/** 上一章末尾纳入上下文的最大字符数(取上一章正文尾部 ~1500 字作前情锚点)。 */
export const PREV_TAIL_CHARS = 1500;

/** 前情摘要窗口:默认取最近 3 章已落盘的结构化摘要。 */
export const RECENT_SUMMARIES_COUNT = 3;

/** 偏好记录注入上限(取最新末尾)。 */
const PREF_TAIL_CHARS = 600;

/**
 * 预算裁剪优先级(高→低):
 * 用户指令/选中片段 > 当前章全文 > 上一章末尾 > 书中设定 > 前情摘要 > 风格档案 > 总编偏好 > 全书梗概。
 */
export const CONTEXT_PRIORITY_ORDER: string[] = [
  'selection',
  'instruction',
  'chapterText',
  'prevTail',
  'settingsText',
  'recentSummaries',
  'styleText',
  'preferencesText',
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
    if (text === undefined) continue;
    if (text === '') {
      kept.set(key, '');
      continue;
    }
    if (rest <= 0) {
      kept.set(key, '');
      continue;
    }
    if (text.length <= rest) {
      kept.set(key, text);
      rest -= text.length;
    } else {
      kept.set(key, text.slice(-rest));
      rest = 0;
    }
  }
  return parts.map((part) => kept.get(part.key) ?? '');
}

/** 读取当前章之前最近 N 章的结构化摘要并格式化为时间线文本;无摘要时返回空串。 */
async function collectRecentSummaries(
  root: string,
  bookId: string,
  prevSortKeys: string[],
  maxCount = RECENT_SUMMARIES_COUNT
): Promise<string> {
  if (prevSortKeys.length === 0) return '';
  const windowKeys = prevSortKeys.slice(-maxCount);
  const rows: string[] = [];
  for (const key of windowKeys) {
    const s = await readSummary(root, bookId, key);
    if (s === null || s.摘要.trim() === '') continue;
    const parts = [`第 ${key} 章:${s.摘要.trim()}`];
    if (s.关键变化.length > 0) parts.push(`关键变化:${s.关键变化.join('；')}`);
    if (s.出场人物.length > 0) parts.push(`出场:${s.出场人物.join('、')}`);
    rows.push(parts.join(' | '));
  }
  return rows.join('\n');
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
  const prevSortKeys = chapters.slice(0, idx).map((c) => c.sortKey);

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

  // 长程记忆补齐:角色/世界观档案 + 最近前章摘要 + 总编偏好(均为容错读取,空则不占预算、不污染旧契约)。
  const [settingInj, recentSummariesRaw, prefRaw] = await Promise.all([
    collectSettingInjection(root, bookId).catch(() => ({ text: '', charNames: [] })),
    collectRecentSummaries(root, bookId, prevSortKeys).catch(() => ''),
    readPreferences(root, bookId).catch(() => '')
  ]);
  const preferencesTrimmed =
    prefRaw.trim().length > PREF_TAIL_CHARS
      ? prefRaw.trim().slice(-PREF_TAIL_CHARS)
      : prefRaw.trim();

  // 预算裁剪:selection/instruction 为最高优先,常规预算下原样透传;超限时低优先内容先被丢弃。
  const segments: ContextPart[] = [
    { key: 'selection', text: opts.selection ?? '' },
    { key: 'instruction', text: opts.instruction ?? '' },
    { key: 'chapterText', text: chapterText },
    { key: 'prevTail', text: prevTail },
    { key: 'settingsText', text: settingInj.text },
    { key: 'recentSummaries', text: recentSummariesRaw },
    { key: 'styleText', text: styleText },
    { key: 'preferencesText', text: preferencesTrimmed },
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
  // 可选字段仅非空时挂载,保持无设定/无摘要场景下对象形状与旧单测严格一致。
  if (opts.selection !== undefined) ctx.selection = at('selection');
  if (opts.instruction !== undefined) ctx.instruction = at('instruction');
  const settingsOut = at('settingsText').trim();
  if (settingsOut !== '') ctx.settingsText = settingsOut;
  const summariesOut = at('recentSummaries').trim();
  if (summariesOut !== '') ctx.recentSummaries = summariesOut;
  const prefsOut = at('preferencesText').trim();
  if (prefsOut !== '') ctx.preferencesText = prefsOut;
  return ctx;
}
