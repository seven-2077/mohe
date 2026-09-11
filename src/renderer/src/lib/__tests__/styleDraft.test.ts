// lib/styleDraft 单测(M2b Task 4 评审修复:UI 清空草稿无法落盘)。
//
// 覆盖:
// - isDraftDirty:与已保存草稿不一致即脏(含**由非空整篇清空为空**、仅增删空白、仅改一字);
//   完全一致(含「空 == 空」)→ 不脏;
// - canSaveDraft:脏即可点(含清空后为空),不脏或 locked → 不可点;
// - canAdoptDraft:仅非空白草稿可点(空/纯空白/纯换行 → 不可点,与 adoptStyleDraft 口径一致)。
import { describe, expect, it } from 'vitest'
import { canAdoptDraft, canSaveDraft, isDraftDirty } from '../styleDraft'

const DRAFT = '# 风格档案\n\n- **句式**:短句为主。\n'

describe('styleDraft:脏判定(评审修复:清空也算脏)', () => {
  it('由非空整篇清空为空 → 脏(旧实现 `draft.trim() !== ""` 判为不脏 → 清空意图丢失)', () => {
    expect(isDraftDirty('', DRAFT)).toBe(true)
    expect(isDraftDirty('   \n\n', DRAFT)).toBe(true) // 全空白同样是「已清空」的编辑
  })

  it('完全一致 → 不脏(含空 == 空:无草稿或已落盘空草稿,无可保存内容)', () => {
    expect(isDraftDirty(DRAFT, DRAFT)).toBe(false)
    expect(isDraftDirty('', '')).toBe(false)
  })

  it('常规编辑(改字/增删空白/换行)→ 脏(逐字比较,不做 trim 归一)', () => {
    expect(isDraftDirty(`${DRAFT}补充一行`, DRAFT)).toBe(true)
    expect(isDraftDirty(DRAFT.trim(), DRAFT)).toBe(true)
    expect(isDraftDirty(`${DRAFT}\n`, DRAFT)).toBe(true)
  })

  it('清空后再写回原文 → 不脏(与磁盘内容一致,无需保存)', () => {
    expect(isDraftDirty(DRAFT, DRAFT)).toBe(false)
  })
})

describe('styleDraft:按钮可用性', () => {
  it('【保存草稿】:清空后为空仍可点(落盘空 draft);无改动不可点', () => {
    expect(canSaveDraft('', DRAFT, false)).toBe(true) // 关键用例:空草稿仍可保存
    expect(canSaveDraft('改过', DRAFT, false)).toBe(true)
    expect(canSaveDraft(DRAFT, DRAFT, false)).toBe(false)
    expect(canSaveDraft('', '', false)).toBe(false) // 磁盘本来就没有内容,重复写空无意义
    expect(canSaveDraft('改过', DRAFT, true)).toBe(false) // 有进行中的操作 → 禁用
  })

  it('【采纳为正式风格】:仅非空白草稿可点(空/纯空白不可点,与 stylefile 拒绝口径一致)', () => {
    expect(canAdoptDraft(DRAFT, false)).toBe(true)
    expect(canAdoptDraft('', false)).toBe(false)
    expect(canAdoptDraft('  \n\t ', false)).toBe(false)
    expect(canAdoptDraft(DRAFT, true)).toBe(false)
  })
})
