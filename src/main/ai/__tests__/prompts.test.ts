// prompts.ts 单测:动作提示词(中文)构建器。
// 覆盖:
// - 四动作均返回 [system, user] 两条消息且 roles 正确;
// - system 关键内容:角色定位/梗概/反 AI 腔/事实保真/输出纪律;styleText 有无两分支(空时不出现「风格档案」);
// - user 动作关键词(续写/扩写/润色/重写)与续写的字数要求;
// - rewrite 缺 selection 抛 Error('rewrite 需要选中文本');
// - instruction 可选并入 user。
import { describe, expect, it } from 'vitest';
import { buildMessages } from '../prompts';
import type { AiAction, WritingContext } from '../prompts';

const STYLE_TEXT = [
  '文风克制冷峻,多用短句与环境白描;',
  '对话精简,人物情绪通过动作与物件传递,少用直白心理剖析。'
].join('\n');

const FULL_SYNOPSIS =
  '民国沪上,法医沈砚之因一桩雨夜悬案结识巡捕房探长陆沉,两人在追查连环案的过程中发现案件与沈砚之失踪多年的父亲有关。';

function ctx(over: Partial<WritingContext> = {}): WritingContext {
  return {
    bookTitle: '雾都夜行',
    genre: '悬疑',
    synopsis: FULL_SYNOPSIS,
    styleText: STYLE_TEXT,
    prevTail: '陆沉在巷口掐灭烟头,说了一句没头没尾的话,转身消失在雨里。',
    chapterTitle: '第 3 章 雨夜来客',
    chapterText:
      '雨下到后半夜才歇。沈砚之推开停尸房的门,冷气扑面,他不自觉地拢了拢白大褂的领口,目光落在台面上那具刚送来的尸体上。',
    selection: '他不自觉地拢了拢白大褂的领口,目光落在台面上那具刚送来的尸体上。',
    ...over
  };
}

/** system 内容(四动作共用同一 system)。 */
function systemOf(action: AiAction, c: WritingContext = ctx()): string {
  const messages = buildMessages(action, c);
  expect(messages[0]!.role).toBe('system');
  return messages[0]!.content;
}

/** user 内容。 */
function userOf(action: AiAction, c: WritingContext = ctx()): string {
  const messages = buildMessages(action, c);
  expect(messages[1]!.role).toBe('user');
  return messages[1]!.content;
}

describe('buildMessages:消息形状与 roles', () => {
  it('四个动作均返回长度 2 的消息,roles 依次为 system / user', () => {
    const actions: AiAction[] = ['continue', 'expand', 'polish', 'rewrite'];
    for (const action of actions) {
      const messages = buildMessages(action, ctx({ selection: '需要重写的片段。' }));
      expect(messages).toHaveLength(2);
      expect(messages[0]!.role).toBe('system');
      expect(messages[1]!.role).toBe('user');
      expect(messages[0]!.content.length).toBeGreaterThan(0);
      expect(messages[1]!.content.length).toBeGreaterThan(0);
    }
  });

  it('四个动作的 system 完全一致(与动作无关)', () => {
    const systemTexts = (['continue', 'expand', 'polish', 'rewrite'] as AiAction[]).map((action) =>
      systemOf(action, ctx({ selection: '需要重写的片段。' }))
    );
    for (const text of systemTexts) expect(text).toBe(systemTexts[0]);
  });
});

describe('buildMessages:system 提示词', () => {
  it('含角色定位、作品梗概/类型、反 AI 腔简则、事实保真与输出纪律关键句', () => {
    const system = systemOf('continue');
    expect(system).toContain('中文小说写作助手');
    expect(system).toContain('悬疑');
    expect(system).toContain(FULL_SYNOPSIS);
    expect(system).toContain('一股力量涌上心头');
    expect(system).toContain('机械排比');
    expect(system).toContain('事实保真');
    expect(system).toContain('只输出可直接入稿的小说正文');
    expect(system).toContain('Markdown');
  });

  it('styleText 非空时含「风格档案」段落,并声明风格档案优先于通用规则', () => {
    const system = systemOf('polish');
    expect(system).toContain('【风格档案】');
    expect(system).toContain('当风格档案与通用写作规则冲突时,以风格档案为准');
    expect(system).toContain(STYLE_TEXT);
  });

  it('styleText 为空字符串时,system 不含「风格档案」字样(无该分支)', () => {
    const system = systemOf('expand', ctx({ styleText: '' }));
    expect(system).not.toContain('风格档案');
    // 其余公共段落仍在
    expect(system).toContain('事实保真');
    expect(system).toContain('输出纪律');
  });
});

describe('buildMessages:user 提示词按动作区分', () => {
  it('continue:含「续写」关键词与 500-900 字要求,并给出本章全文与末尾衔接', () => {
    const user = userOf('continue');
    expect(user).toContain('续写');
    expect(user).toContain('500-900');
    expect(user).toContain('字');
    expect(user).toContain('章尾钩子');
    expect(user).toContain(ctx().chapterText);
    expect(user).toContain(ctx().prevTail);
  });

  it('expand:给 selection 时扩写「选中片段」;未给 selection 时扩写整章', () => {
    const withSelection = userOf('expand');
    expect(withSelection).toContain('扩写');
    expect(withSelection).toContain('选中片段');
    expect(withSelection).toContain(ctx().selection ?? '');
    expect(withSelection).toContain('不加新设定');

    const wholeChapter = userOf('expand', ctx({ selection: undefined }));
    expect(wholeChapter).toContain('扩写');
    expect(wholeChapter).toContain('整章');
    expect(wholeChapter).toContain(ctx().chapterText);
    expect(wholeChapter).not.toContain('选中片段');
  });

  it('polish:含「润色」关键词,要求整章润色且不改情节与信息', () => {
    const user = userOf('polish');
    expect(user).toContain('润色');
    expect(user).toContain('整章');
    expect(user).toContain('不改情节与信息');
    expect(user).toContain(ctx().chapterText);
  });

  it('rewrite:含「重写」关键词与选中片段;缺 selection 时抛 Error', () => {
    const user = userOf('rewrite');
    expect(user).toContain('重写');
    expect(user).toContain('选中片段');
    expect(user).toContain(ctx().selection ?? '');

    expect(() => buildMessages('rewrite', ctx({ selection: undefined }))).toThrow(
      'rewrite 需要选中文本'
    );
    expect(() => buildMessages('rewrite', ctx({ selection: '   ' }))).toThrow(
      'rewrite 需要选中文本'
    );
    expect(() => buildMessages('rewrite', ctx({ selection: '' }))).toThrow('rewrite 需要选中文本');
  });

  it('instruction 可选并入 user 的【额外要求】段;不提供时不出现', () => {
    const extra = '结尾要悲凉一些,多写雨声。';
    const user = userOf('continue', ctx({ instruction: extra }));
    expect(user).toContain('【额外要求】');
    expect(user).toContain(extra);

    const plain = userOf('polish', ctx({ instruction: '  ' }));
    expect(plain).not.toContain('【额外要求】');
  });
});
