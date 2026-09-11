// 风格档案文件服务(M2b Task 4):书内 style.draft.md 的读写,与「采纳 = 备份 + 覆盖 style.md」。
//
// 约束(见计划 Global Constraints / Task 4):
// - 纯 Node fs/path,禁 Electron(与 domain/library · settingstore 同法;main 侧 IPC 调用);
// - 文件布局(书根即 bookId 目录,createBook 已预置 style.md):
//   草稿 = `书根/style.draft.md`(蒸馏生成、人工编辑;不参与 AI 上下文注入);
//   正式 = `书根/style.md`(AI 续写/导演注入的写作依据,context.ts 按此路径读);
//   备份 = 采纳时把旧 style.md 复制为 `书根/style.md.bak-{毫秒时间戳}`(ts 可注入以便测试);
// - 采纳语义(计划 Task 4):只允许「草稿 → 正式」,AI 生成的要点不直接落 style.md,
//   必须经人工【采纳为正式风格】;覆盖前自动备份旧档案(保留可恢复路径);
// - 变更类操作(写草稿/采纳)先校验书存在(meta.json),抛中文「书不存在」(同 settingstore);
//   读取(草稿)容错:文件缺失/书不存在 → null(与 readSetting 同法,调用方按「无草稿」处理);
// - 写草稿入参类型守卫(评审修复):非字符串抛中文「草稿内容无效」并**不动**磁盘 —— 旧实现在 IPC
//   层回落 '' 会把草稿静默清空;空串仍是合法输入(UI 显式清空草稿 = 落盘空草稿)。
import { copyFile, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readBook } from './library'

/** 正式风格档案文件名(书根;AI 上下文按此读取,见 ai/context.ts)。 */
export const STYLE_FILE = 'style.md'
/** 风格蒸馏草稿文件名(书根;采纳前不进入任何 AI 上下文)。 */
export const STYLE_DRAFT_FILE = 'style.draft.md'
/** 采纳时的备份前缀:旧 style.md 复制为 `<STYLE_FILE>.bak-{毫秒时间戳}`。 */
export const STYLE_BAK_PREFIX = `${STYLE_FILE}.bak-`

/** 草稿文件路径(bookId 根 = join(root, bookId);公开供测试与 IPC 校验)。 */
export function styleDraftPath(root: string, bookId: string): string {
  return join(root, bookId, STYLE_DRAFT_FILE)
}

function stylePath(root: string, bookId: string): string {
  return join(root, bookId, STYLE_FILE)
}

/** 变更前校验书存在(写草稿/采纳统一中文「书不存在」;读取走容错不在此列)。 */
async function requireBook(root: string, bookId: string): Promise<void> {
  if ((await readBook(root, bookId)) === null) throw new Error('书不存在')
}

/**
 * 读取风格蒸馏草稿全文;文件缺失/书不存在/读失败 → null(与 readSetting 同法)。
 */
export async function readStyleDraft(root: string, bookId: string): Promise<string | null> {
  try {
    return await readFile(styleDraftPath(root, bookId), 'utf8')
  } catch {
    return null
  }
}

/**
 * 草稿内容类型守卫(评审修复):非字符串 → 抛中文「草稿内容无效」。
 * 动机:IPC(`style:saveDraft`)的参数在运行时可以是任意值,旧实现回落 `''` 会把草稿**静默清空**
 * (渲染层参数错传 = 用户草稿丢失),故此处保留第二道守卫,使「拒绝非文本、不写空」这一不变式
 * 在可直接单测的 domain 层成立(ipc.ts 因顶层 import electron 无法直测)。
 * 注意:空串/空白是**合法**输入(UI 显式清空编辑框后保存 = 落盘空草稿),此处只拦类型。
 */
function assertDraftText(text: unknown): asserts text is string {
  if (typeof text !== 'string') {
    throw new Error('草稿内容无效:草稿内容必须是文本')
  }
}

/**
 * 覆写风格蒸馏草稿(全文替换,不追加);书不存在抛中文「书不存在」。内容可为空串(UI 显式清空草稿后
 * 保存即落盘空草稿),但采纳前会校验非空白。UTF-8 写入。
 * @throws 非字符串入参抛「草稿内容无效」(绝不静默写空)
 */
export async function writeStyleDraft(root: string, bookId: string, text: string): Promise<void> {
  assertDraftText(text)
  await requireBook(root, bookId)
  await writeFile(styleDraftPath(root, bookId), text, 'utf8')
}

export interface AdoptStyleDraftResult {
  ok: true
  /** 采纳前的旧 style.md 是否已备份(书从无 style.md 起步时 null);备份名 style.md.bak-{ts} */
  backup: string | null
}

/**
 * 采纳草稿为正式风格档案:先校验草稿存在且非空白,再把旧 style.md(存在则)备份为
 * style.md.bak-{ts},最后以草稿全文覆盖 style.md。
 * @param opts.now 备份时间戳注入(单测固定用;缺省 Date.now)
 * @throws 草稿缺失/空白抛中文「风格草稿不存在/为空」;书不存在抛「书不存在」。
 */
export async function adoptStyleDraft(
  root: string,
  bookId: string,
  opts: { now?: () => number } = {}
): Promise<AdoptStyleDraftResult> {
  await requireBook(root, bookId)
  const draft = await readStyleDraft(root, bookId)
  if (draft === null) {
    throw new Error('风格草稿不存在:请先在「风格蒸馏」中生成草稿')
  }
  if (draft.trim() === '') {
    throw new Error('风格草稿为空:没有可采纳的内容,请先编辑草稿')
  }
  const style = stylePath(root, bookId)
  let backup: string | null = null
  const old = await readFile(style, 'utf8').catch(() => null)
  if (old !== null) {
    const ts = String((opts.now ?? Date.now)())
    const bak = `${style}.bak-${ts}`
    // copyFile 默认覆盖既有同名备份(同毫秒重采纳时保留最新旧稿,不因 EEXIST 失败)
    await copyFile(style, bak)
    backup = `${STYLE_FILE}.bak-${ts}`
  }
  await writeFile(style, draft, 'utf8')
  return { ok: true, backup }
}
