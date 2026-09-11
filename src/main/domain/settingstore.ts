// 角色/世界观设定文档服务(M2b Task 3):书库 `书/角色/<消毒名>.md`、`书/世界观/<消毒名>.md`
// 的纯文件 CRUD + 导演上下文注入的文本组装(纯函数,可单测)。
//
// 约束(见计划 Global Constraints / Task 3):
// - 纯 Node fs/path,禁 Electron;消毒语义复用 library.sanitizeName(文件名 = sanitize(名称));
// - 类别 kind:'char'|'world' 映射目录 角色/世界观(isSettingKind 守卫,越界抛中文);
// - 变更加写(create/update/remove)先校验书存在(meta.json)抛中文「书不存在」;list/read 容错
//   (目录/文件缺失 → [] / null,与 library.listBooks/readBook 同法);
// - 重名保护按「消毒后文件名」判重:create/rename 命中已存在文件抛中文「角色|世界观「x」已存在」;
//   remove 幂等(rm force,与 deleteChapter 同法);
// - 注入组装 composeSettingSection 为纯函数:按 名字序、跳过空正文文件、每类合计 ≤ 上限
//   (SETTING_KIND_MAX_CHARS = 1500 字,取前截断),供导演 write/outline 的 设定 段(见 director/engine)。
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readdir } from 'node:fs/promises'
import type { SettingInfo, SettingKind, SettingPatch } from '../../shared/types'
import { readBook, sanitizeName } from './library'

/** kind → 书内目录名(角色/世界观;与 createBook 预置目录语义一致,目录缺失即空)。 */
export const KIND_DIR: Record<SettingKind, string> = { char: '角色', world: '世界观' }

/** kind 中文展示名(错误文案与 UI 标签共用;world → 世界观)。 */
export const KIND_LABEL: Record<SettingKind, string> = { char: '角色', world: '世界观' }

/** 注入单类(角色/世界观)正文合计上限(中文字符):导演正文/章纲上下文只取各类前 ~1500 字。 */
export const SETTING_KIND_MAX_CHARS = 1500

/** 类别守卫:仅接受 'char' | 'world'(IPC/域边界统一校验,防目录穿越)。 */
export function isSettingKind(v: unknown): v is SettingKind {
  return v === 'char' || v === 'world'
}

/** 类别守卫失败时抛中文(供各入口复用)。 */
function assertKind(kind: unknown): asserts kind is SettingKind {
  if (!isSettingKind(kind)) throw new Error(`非法设定类型:${String(kind)}(可选 char/world)`)
}

function fileOf(root: string, bookId: string, kind: SettingKind, name: string): string {
  return join(root, bookId, KIND_DIR[kind], `${name}.md`)
}

async function existsFile(p: string): Promise<boolean> {
  try {
    await readFile(p)
    return true
  } catch {
    return false
  }
}

async function statIso(p: string): Promise<string> {
  const s = await stat(p)
  return s.mtime.toISOString()
}

/** 变更前校验书存在(create/update/remove 统一中文「书不存在」;list/read 走容错不在此列)。 */
async function requireBook(root: string, bookId: string): Promise<void> {
  if ((await readBook(root, bookId)) === null) throw new Error('书不存在')
}

/**
 * 列出某类设定(全部项,含正文与 mtime)。目录缺失/读失败 → [](容错,与 listBooks 同法);
 * 返回按名称升序(name.localeCompare,确定性;注入组装与面板列表共用同一顺序)。
 */
export async function listSettings(
  root: string,
  bookId: string,
  kind: unknown
): Promise<SettingInfo[]> {
  assertKind(kind)
  const dir = join(root, bookId, KIND_DIR[kind])
  let files: string[] = []
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith('.md'))
  } catch {
    return []
  }
  const out: SettingInfo[] = []
  for (const f of files) {
    const name = f.slice(0, -3)
    try {
      const [body, s] = await Promise.all([
        readFile(join(dir, f), 'utf8'),
        stat(join(dir, f)).then((x) => x.mtime.toISOString())
      ])
      out.push({ name, body, mtime: s })
    } catch {
      /* 单个文件并发被删/读失败:跳过该文件,不拖垮整表 */
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * 读取单个设定;文件缺失/读失败 → null(与 readBook 同法,调用方按「不存在」处理)。
 */
export async function readSetting(
  root: string,
  bookId: string,
  kind: unknown,
  name: string
): Promise<SettingInfo | null> {
  assertKind(kind)
  const file = fileOf(root, bookId, kind, sanitizeName(name))
  try {
    const [body, mtime] = await Promise.all([readFile(file, 'utf8'), statIso(file)])
    return { name: sanitizeName(name), body, mtime }
  } catch {
    return null
  }
}

/**
 * 新建设定:名称经 sanitizeName 消毒后即文件名(展示名同消毒名,与 createChapter 同语义);
 * 与既有文件同名抛中文。目录自动创建;返回含 mtime 的 SettingInfo。
 */
export async function createSetting(
  root: string,
  bookId: string,
  kind: unknown,
  rawName: string,
  body: string
): Promise<SettingInfo> {
  assertKind(kind)
  await requireBook(root, bookId)
  const name = sanitizeName(rawName)
  const file = fileOf(root, bookId, kind, name)
  if (await existsFile(file)) throw new Error(`${KIND_LABEL[kind]}「${name}」已存在`)
  await mkdir(join(root, bookId, KIND_DIR[kind]), { recursive: true })
  await writeFile(file, body, 'utf8')
  return { name, body, mtime: await statIso(file) }
}

/**
 * 改名/改正文(可只改其一;patch 全缺省 = 无操作,返回现状):
 * - 改名:新名经 sanitizeName 消毒;与旧名不同才 rename 文件;命中其它既有文件抛中文;
 * - 改正文:直接覆盖目标文件(改名与改正文同时发生时,写新文件);
 * 旧文件不存在抛中文「不存在」;返回新状态的 SettingInfo(正文/mtime 以落盘回读为准)。
 */
export async function updateSetting(
  root: string,
  bookId: string,
  kind: unknown,
  oldRawName: string,
  patch: SettingPatch = {}
): Promise<SettingInfo> {
  assertKind(kind)
  await requireBook(root, bookId)
  const oldName = sanitizeName(oldRawName)
  const label = KIND_LABEL[kind]
  const from = fileOf(root, bookId, kind, oldName)
  if (!(await existsFile(from))) throw new Error(`${label}「${oldName}」不存在`)
  const nextName = patch.name === undefined ? oldName : sanitizeName(patch.name)
  const to = fileOf(root, bookId, kind, nextName)
  if (nextName !== oldName) {
    if (await existsFile(to)) throw new Error(`${label}「${nextName}」已存在`)
    await rename(from, to)
  }
  if (patch.body !== undefined) {
    await writeFile(to, patch.body, 'utf8')
  }
  const [body, mtime] = await Promise.all([readFile(to, 'utf8'), statIso(to)])
  return { name: nextName, body, mtime }
}

/**
 * 删除设定(文件不存在也幂等成功,与 deleteChapter 同法;rm force)。
 */
export async function removeSetting(
  root: string,
  bookId: string,
  kind: unknown,
  rawName: string
): Promise<void> {
  assertKind(kind)
  await requireBook(root, bookId)
  await rm(fileOf(root, bookId, kind, sanitizeName(rawName)), { force: true })
}

// ---- 注入组装(纯函数:导演 write/outline 的 设定 段文本;详见 director/engine) -------------

/** 纯函数内部块:单类(角色/世界观)的文本;按名字序、跳过空正文、超出 kindMaxChars 取头截断。 */
function blockFor(label: string, items: readonly SettingInfo[], kindMaxChars: number): string {
  const useful = [...items]
    .filter((i) => i.body.trim() !== '')
    .sort((a, b) => a.name.localeCompare(b.name))
  if (useful.length === 0) return ''
  const head = `${label}\n`
  const body = useful.map((i) => `◆ ${i.name}\n${i.body.trim()}`).join('\n\n')
  const full = head + body
  return full.length > kindMaxChars ? full.slice(0, kindMaxChars) : full
}

/**
 * 组装导演上下文注入的「设定」段纯文本(角色 + 世界观,缺哪类不出现哪类):
 * - 顺序:按 名字序 稳定(listSettings 同序);
 * - 空正文文件跳过(无信息不进上下文,但仍在面板列表可见);
 * - 预算:每类合计 ≤ kindMaxChars(默认 SETTING_KIND_MAX_CHARS=1500,取前截断);
 * 返回 '' 表示该书没有任何可注入设定(调用方不渲染该段)。上限/截断语义可单测。
 */
export function composeSettingSection(
  chars: readonly SettingInfo[],
  worlds: readonly SettingInfo[],
  kindMaxChars: number = SETTING_KIND_MAX_CHARS
): string {
  const 角色 = blockFor('【角色】', chars, kindMaxChars)
  const 世界观 = blockFor('【世界观】', worlds, kindMaxChars)
  return [角色, 世界观].filter((s) => s !== '').join('\n\n')
}
