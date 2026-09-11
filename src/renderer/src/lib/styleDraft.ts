// 风格草稿编辑态判定(M2b Task 4 评审修复):从 StyleDistillDialog 抽出的纯决策逻辑。
//
// 为什么抽出来:仓库 vitest 只覆盖 .test.ts(无 jsdom、无组件测试环境),这层判定又是本轮修复
// 的核心 —— 把「脏判定 + 按钮可用性」抽为纯函数即可直测(与 lib/confirm.mapConfirmKey 同法)。
//
// 语义(修复目标):
// - 「脏」= 编辑框内容与**已保存草稿**(打开时的读回值 / 最近一次保存成功值)逐字不一致,
//   **包含由非空整篇清空为空的场景**;
// - 旧实现 `draft !== saved && draft.trim() !== ''` 会把「整篇清空」判为不脏 → 【保存草稿】禁用、
//   关闭/放弃不弹确认 → 清空意图静默丢失(磁盘草稿仍是非空旧稿);
// - 空草稿是合法状态:UI 允许落盘空 style.draft.md(采纳端 adoptStyleDraft 会拒绝空/纯空白档案,
//   故空草稿不会污染 style.md),所以清空必须可保存、也必须按脏稿确认。

/**
 * 草稿是否有未保存改动(与已保存草稿不一致即脏,含由非空清空为空)。
 * @param draft 编辑框当前内容
 * @param saved 磁盘上的草稿内容(读回值 / 最近一次保存成功值)
 */
export function isDraftDirty(draft: string, saved: string): boolean {
  return draft !== saved
}

/**
 * 【保存草稿】是否可点:仅在有未保存改动时(含清空为空的改动;无改动时重复落盘无意义)。
 * @param locked 是否有进行中的操作(生成/保存/采纳 → 整表禁用)
 */
export function canSaveDraft(draft: string, saved: string, locked: boolean): boolean {
  return !locked && isDraftDirty(draft, saved)
}

/**
 * 【采纳为正式风格】是否可点:草稿为非空白文本(与 domain/stylefile.adoptStyleDraft 的
 * 「草稿为空」拒绝口径一致;空/纯空白草稿即便保存成功也不能采纳)。
 */
export function canAdoptDraft(draft: string, locked: boolean): boolean {
  return !locked && draft.trim() !== ''
}
