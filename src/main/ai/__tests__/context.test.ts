// context.ts 单测:上下文包组装(优先级 + 预算裁剪)。
// 覆盖:
// - trimByBudget 纯函数:预算充足全保留 / 按 order 保序保留、首个放不下的分段截断(保尾部)、
//   更低优先级丢弃 / 预算 0 或负全丢弃 / 空分段不占预算 / key 不在 order 中视为丢弃 / order 决定优先级;
// - assembleContext 集成(临时书库 + domain API):prevTail 来自上一章末尾且长度受控、
//   首章无前文 prevTail 为空串、meta/style.md/当前章全文/selection/instruction 口径、
//   style.md 缺失给空串、预算裁剪作用于组装结果、书/章不存在抛中文错误。
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { createBook, createChapter, saveChapter } from '../../domain/library';
import { assembleContext, CONTEXT_BUDGET, PREV_TAIL_CHARS, trimByBudget } from '../context';
import type { WritingContext } from '../prompts';
import { createSetting } from '../../domain/settingstore';
import { appendPreference, saveSummary } from '../../director/planfiles';
import { buildMessages } from '../prompts';


const FULL_SYNOPSIS =
  '民国沪上,法医沈砚之因一桩雨夜悬案结识巡捕房探长陆沉,两人在追查连环案的过程中发现案件与沈砚之失踪多年的父亲有关。';

/** 每本用例书一个独立临时书库,避免互相干扰。 */
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ctx-'));
});

/** 建两章书:第一章正文长(>1500 字,供前章尾截取),第二章正文短。 */
async function makeTwoChapterBook(): Promise<{
  root: string;
  bookId: string;
  c1Id: string;
  c2Id: string;
  c1Body: string;
  c2Body: string;
}> {
  const book = await createBook(root, {
    title: '雾都夜行',
    genre: '悬疑',
    synopsis: FULL_SYNOPSIS
  });
  const c1 = await createChapter(root, book.id, '第一章');
  const c2 = await createChapter(root, book.id, '第二章');
  const c1Body = `${'第一章正文,雨下个不停。'.repeat(300)}沈砚之吹灭了灯。`;
  const c2Body = '第二章:雾散日出,他推门走进巡捕房。';
  await saveChapter(root, book.id, c1.id, c1Body);
  await saveChapter(root, book.id, c2.id, c2Body);
  return { root, bookId: book.id, c1Id: c1.id, c2Id: c2.id, c1Body, c2Body };
}

/** 组装默认走 8000 字预算;小内容不应触发任何裁剪(用于整对象口径对照)。 */
function fullCtx(over: Partial<WritingContext> = {}): WritingContext {
  return {
    bookTitle: '雾都夜行',
    genre: '悬疑',
    synopsis: FULL_SYNOPSIS,
    styleText: '风格档案内容。',
    prevTail: '上一章末尾。',
    chapterTitle: '002 第二章',
    chapterText: '当前章正文。',
    ...over
  };
}

describe('trimByBudget:纯函数(优先级保序 + 预算裁剪)', () => {
  it('预算充足时所有分段原样保留(输出与 parts 等长同序,空串分段保持空串)', () => {
    const parts = [
      { key: 'instruction', text: '要求' },
      { key: 'chapterText', text: 'abc' },
      { key: 'prevTail', text: '' },
      { key: 'styleText', text: 'style' },
      { key: 'synopsis', text: '梗概' }
    ];
    const order = ['selection', 'instruction', 'chapterText', 'prevTail', 'styleText', 'synopsis'];
    const out = trimByBudget(parts, 1000, order);
    expect(out).toEqual(['要求', 'abc', '', 'style', '梗概']);
  });

  it('恰好放满预算:更低优先级分段丢弃,不挤占已保留内容', () => {
    const parts = [
      { key: 'chapterText', text: 'c'.repeat(400) },
      { key: 'styleText', text: 's'.repeat(100) },
      { key: 'synopsis', text: 'p'.repeat(50) }
    ];
    const out = trimByBudget(parts, 500, ['chapterText', 'styleText', 'synopsis']);
    expect(out).toEqual(['c'.repeat(400), 's'.repeat(100), '']);
  });

  it('首个放不下的分段截断(保留其尾部),其后更低优先级分段全部丢弃', () => {
    const parts = [
      { key: 'chapterText', text: 'c'.repeat(400) },
      { key: 'styleText', text: 's'.repeat(100) },
      { key: 'synopsis', text: 'p'.repeat(50) }
    ];
    const out = trimByBudget(parts, 450, ['chapterText', 'styleText', 'synopsis']);
    expect(out).toEqual(['c'.repeat(400), 's'.repeat(50), '']);
  });

  it('单分段远超预算:只保留其尾部,输出恰好等于剩余预算', () => {
    const parts = [{ key: 'chapterText', text: 'x'.repeat(3000) }];
    const out = trimByBudget(parts, 1000, ['chapterText']);
    expect(out).toEqual(['x'.repeat(1000)]);
  });

  it('order 决定优先级(与 parts 传入顺序无关):高优先的先保住', () => {
    const parts = [
      { key: 'chapterText', text: 'c'.repeat(100) },
      { key: 'synopsis', text: 's'.repeat(50) }
    ];
    const out = trimByBudget(parts, 120, ['synopsis', 'chapterText']);
    expect(out).toEqual(['c'.repeat(70), 's'.repeat(50)]);
  });

  it('预算 0 或负数:非空分段全部丢弃', () => {
    const parts = [{ key: 'chapterText', text: 'abc' }];
    expect(trimByBudget(parts, 0, ['chapterText'])).toEqual(['']);
    expect(trimByBudget(parts, -5, ['chapterText'])).toEqual(['']);
  });

  it('key 不在 order 中:不参与裁剪,直接丢弃;空分段不占预算,其后分段仍可保留', () => {
    const parts = [
      { key: 'unknown', text: 'zzz' },
      { key: 'prevTail', text: '' },
      { key: 'synopsis', text: '梗概内容' }
    ];
    const out = trimByBudget(parts, 10, ['prevTail', 'synopsis']);
    expect(out).toEqual(['', '', '梗概内容']);
  });
});

describe('assembleContext:集成(临时书库)', () => {
  it('meta 字段透传、prevTail 取上一章末尾且长度受控、当前章全文作 chapterText', async () => {
    const { root: libRoot, bookId, c2Id, c1Body, c2Body } = await makeTwoChapterBook();
    await writeFile(join(libRoot, bookId, 'style.md'), '克制冷峻,多用短句。', 'utf8');

    const ctx = await assembleContext(libRoot, bookId, c2Id);

    expect(ctx.bookTitle).toBe('雾都夜行');
    expect(ctx.genre).toBe('悬疑');
    expect(ctx.synopsis).toBe(FULL_SYNOPSIS);
    expect(ctx.styleText).toBe('克制冷峻,多用短句。');
    // prevTail:上一章(第一章)正文的最后 1500 字(正文长于 1500 时截尾)
    expect(c1Body.length).toBeGreaterThan(PREV_TAIL_CHARS);
    expect(ctx.prevTail).toBe(c1Body.slice(-PREV_TAIL_CHARS));
    expect(ctx.prevTail.length).toBe(PREV_TAIL_CHARS);
    expect(ctx.prevTail.endsWith('沈砚之吹灭了灯。')).toBe(true);
    // chapterTitle 与渲染层一致:「sortKey + 空格 + 标题」(如 ContextPanel 展示「002 第二章」)
    expect(ctx.chapterTitle).toBe('002 第二章');
    expect(ctx.chapterText).toBe(c2Body);
    expect(ctx.selection).toBeUndefined();
    expect(ctx.instruction).toBeUndefined();
  });

  it('首章无上一章:prevTail 为空串,其余字段照常组装', async () => {
    const { root: libRoot, bookId, c1Id, c1Body } = await makeTwoChapterBook();
    const ctx = await assembleContext(libRoot, bookId, c1Id);
    expect(ctx.prevTail).toBe('');
    expect(ctx.chapterText).toBe(c1Body);
    expect(ctx.chapterTitle).toBe('001 第一章');
    expect(ctx.bookTitle).toBe('雾都夜行');
  });

  it('style.md 不存在时 styleText 为空串', async () => {
    const { root: libRoot, bookId, c1Id } = await makeTwoChapterBook();
    await rm(join(libRoot, bookId, 'style.md'), { force: true });
    const ctx = await assembleContext(libRoot, bookId, c1Id);
    expect(ctx.styleText).toBe('');
  });

  it('selection/instruction 透传;不提供时字段保持 undefined', async () => {
    const { root: libRoot, bookId, c1Id } = await makeTwoChapterBook();
    const withOpts = await assembleContext(libRoot, bookId, c1Id, {
      selection: '沈砚之吹灭了灯。',
      instruction: '结尾再冷峻一些。'
    });
    expect(withOpts.selection).toBe('沈砚之吹灭了灯。');
    expect(withOpts.instruction).toBe('结尾再冷峻一些。');
    expect(withOpts.chapterText).toContain('沈砚之吹灭了灯。');

    const plain = await assembleContext(libRoot, bookId, c1Id);
    expect(plain.selection).toBeUndefined();
    expect(plain.instruction).toBeUndefined();
  });

  it('默认预算为 CONTEXT_BUDGET(8000);预算裁剪作用于组装结果(低优先先被截断/丢弃)', async () => {
    expect(CONTEXT_BUDGET).toBe(8000);
    const { root: libRoot, bookId, c2Id, c1Body } = await makeTwoChapterBook();
    // 第二章正文 5100 字;预算 5500 → 正文整段保留,剩 400 给前章尾(截断保尾部),
    // style / 梗概(更低优先级)整个丢弃;类型属书身份信息,不入预算裁剪
    const bigBody = '风从谷口灌进来,他紧了紧大衣领口。'.repeat(300); // 17*300 = 5100
    await saveChapter(libRoot, bookId, c2Id, bigBody);
    await writeFile(join(libRoot, bookId, 'style.md'), '风格档案原文。', 'utf8');

    const ctx = await assembleContext(libRoot, bookId, c2Id, { budgetChars: 5500 });

    expect(ctx.chapterText).toBe(bigBody); // 当前章最高优先,整段保留
    // 前章尾:先截上一章末 1500 字,再按剩余预算(5500-5100=400)截断保留其尾部
    expect(ctx.prevTail.length).toBe(400);
    expect(ctx.prevTail).toBe(c1Body.slice(-400));
    expect(ctx.styleText).toBe(''); // 更低优先级被丢弃
    expect(ctx.synopsis).toBe('');
    expect(ctx.genre).toBe('悬疑');
  });

  it('书不存在 / 章节不存在抛中文错误', async () => {
    const { root: libRoot, bookId, c1Id } = await makeTwoChapterBook();
    await expect(assembleContext(libRoot, '不存在的书', c1Id)).rejects.toThrow('书不存在');
    await expect(assembleContext(libRoot, bookId, '999-不存在的章')).rejects.toThrow('章节不存在');
  });

  it('内容未超预算时整对象与 WritingContext 口径一致(全字段透传)', async () => {
    const { root: libRoot, bookId, c2Id, c1Body, c2Body } = await makeTwoChapterBook();
    const ctx = await assembleContext(libRoot, bookId, c2Id);
    const expected = fullCtx({
      prevTail: c1Body.slice(-PREV_TAIL_CHARS),
      chapterText: c2Body,
      styleText: '# 风格档案\n\n(留空使用通用文风)\n' // createBook 落盘的默认风格档案
    });
    expect(ctx).toEqual(expected);
  });

  it('长程记忆注入:存在角色/世界观档案、前章摘要与偏好时自动并入 WritingContext 与系统提示词', async () => {
    const { root: libRoot, bookId, c2Id } = await makeTwoChapterBook();
    await createSetting(libRoot, bookId, 'char', '沈砚之', '法医,冷静克制,习惯用左手握解剖刀。');
    await createSetting(libRoot, bookId, 'world', '巡捕房', '法租界巡捕房,雨夜常有钟楼报时。');
    await saveSummary(libRoot, bookId, {
      sortKey: '001',
      摘要: '沈砚之在雨夜接到神秘来电,发现死者袖口有钟表徽记。',
      关键变化: ['发现钟表徽记线索'],
      出场人物: ['沈砚之', '陆沉'],
      情绪: '冷峻悬疑'
    });
    await appendPreference(libRoot, bookId, '多用短句白描,少写心理独白');

    const ctx = await assembleContext(libRoot, bookId, c2Id);
    expect(ctx.settingsText).toContain('沈砚之');
    expect(ctx.settingsText).toContain('巡捕房');
    expect(ctx.recentSummaries).toContain('发现钟表徽记线索');
    expect(ctx.preferencesText).toContain('多用短句白描');

    const msgs = buildMessages('continue', ctx);
    expect(msgs[0]!.content).toContain('【书中设定】');
    expect(msgs[0]!.content).toContain('【前情摘要】');
    expect(msgs[0]!.content).toContain('【总编偏好】');
  });
});
