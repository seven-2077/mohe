// 整书备份服务(M2b Task 5):把一本书导出为「人读 txt + 机读 json」两份快照,落到书库根
// `_backup/`(或调用方指定目录),并支持「写作提交后的节流自动备份」。
//
// 约束(见内部计划文档 Global Constraints / Task 5):
// - 纯 Node fs/path,禁 Electron;书库根 root、目标目录、时钟(now)全部由调用方注入
//   (主进程 ipc.ts 传 DEFAULT_LIBRARY_DIR();单测传临时书库与固定时钟);
// - 默认目标 = `<root>/_backup/`:它是**书库根的旁路目录,不是书目录**。书库列表
//   (domain/library.listBooks)只认「目录内存在 meta.json」的书;`_backup/` 里只有备份文件与
//   状态文件(无 meta.json),故不会被当成一本书出现;全文索引(indexer.rebuildIndex/indexBook)
//   取书的唯一入口也是 listBooks → `_backup/` 天然不入索引。此不变式有单测锁死(见
//   quality/__tests__/backup.test.ts「不污染 listBooks」)。
// - 产出两个文件(同名不同扩展名,便于成对识别):
//   `{书名}-备份-{YYYYMMDD-HHmmss}.txt`  分章标题 + 正文按章节顺序拼接(给人看/给别的软件导入)
//   `{书名}-备份-{YYYYMMDD-HHmmss}.json` 结构化:{meta, style, 设定{角色,世界观}, 章节[{sortKey,
//                                        title, 正文, 摘要}], plan, 生成时间}(给机器读/后续可恢复)
// - 同名避让(修正评审 P2「文案失实」):时间戳只到秒,同一秒内连点两次会得到同一个文件名。
//   落盘前先探测 `{base}.txt` / `{base}.json` 是否已存在,占用则依次尝试 `{base}-2`、`{base}-3` …
//   (`uniqueBackupBase`)→ **旧备份永不被覆盖**,UI 文案按此写实。
// - 轮转(保留最近 N 份):`_backup/` 只增不减会无限堆积,故每次备份成功后按文件名时间戳排序,
//   每本书只保留最近 `KEEP_BACKUPS`(20)份(一对 txt/json 算一份),更旧的整对删除;不匹配备份
//   命名的手放文件/状态文件一律不碰。轮转失败只 console.warn(清理动作不该让成功的备份报失败)。
// - 内容缺失全容错:无 style.md / 无 角色·世界观 / 无摘要 / 无 _plan/plan.json / 一本书都没有章节
//   → 照常导出(对应字段为 null / 空数组),绝不抛「缺文件」类错误;唯一会抛的是「书不存在」;
// - 自动备份节流:状态**集中**落 `<root>/_backup/.state.json`(按 bookId 记上次备份时刻与路径;
//   放书库根而非书内,是为「一处查看、删书不残留状态」)。`runAutoBackupIfDue` 在节流窗口内
//   直接 skipped(不写任何文件);状态与备份的「读-判-写」整体经 per-root 队列串行化 ——
//   章节保存与导演写章几乎同时触发时既不互相覆盖状态,也不会在同一窗口内重复备份;
// - 备份只读章节/设定/风格文件、只写 `_backup/`(不改任何章节文件)→ 与检索脏标记路径
//   (ipc.ts 的 markSearchBookDirty)完全独立,互不影响。
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { BackupChapter, BackupDocument, BackupResult, BackupStatus } from '../../shared/types'
import { listChapters, readBook, readChapter, sanitizeName, wordCount } from '../domain/library'
import { listSettings } from '../domain/settingstore'
import { STYLE_FILE } from '../domain/stylefile'
import { readPlan, readSummary } from '../director/planfiles'

/** 默认备份目录名(书库根下的旁路目录;见文件头「不是书目录」说明)。 */
export const BACKUP_DIR_NAME = '_backup'
/** 状态文件名(集中记录各书上次备份时刻/路径,位于默认备份目录内)。 */
export const BACKUP_STATE_FILE = '.state.json'
/** 状态文件结构版本(未来迁移出口;读到未知版本按「无状态」处理,只影响节流判定)。 */
export const BACKUP_STATE_VERSION = 1
/** 自动备份默认节流(分钟):窗口内重复触发直接跳过。 */
export const DEFAULT_THROTTLE_MINUTES = 5
/** 轮转保留份数:同一书、同一备份目录内最多保留最近 N 份(一份 = 同名 txt+json 两个文件)。 */
export const KEEP_BACKUPS = 20

// ---- 路径与命名 -------------------------------------------------------------

/** 备份目标目录:显式 目标目录(非空白)优先,否则书库根下 `_backup/`(绝对路径)。 */
export function backupDirOf(root: string, 目标目录?: string): string {
  const custom = typeof 目标目录 === 'string' ? 目标目录.trim() : ''
  return custom !== '' ? custom : join(root, BACKUP_DIR_NAME)
}

/** 状态文件路径:`<书库根>/_backup/.state.json`(始终在书库根,不受自定义目标目录影响)。 */
export function backupStatePath(root: string): string {
  return join(root, BACKUP_DIR_NAME, BACKUP_STATE_FILE)
}

/** 本地时间戳:`YYYYMMDD-HHmmss`(文件名用;取本机时区,便于人工按时间识别备份)。 */
export function stampOf(ms: number): string {
  const d = new Date(ms)
  const p = (n: number): string => String(n).padStart(2, '0')
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  )
}

/** 备份文件名主干:`{消毒书名}-备份-{YYYYMMDD-HHmmss}`(txt/json 共用;书名消毒防非法字符)。 */
export function backupFileBase(title: string, ms: number): string {
  return `${sanitizeName(title)}-备份-${stampOf(ms)}`
}

/** 备份文件名主干的正则:书名段(贪婪 → 取最后一个 `-备份-` 之前)+ 时间戳 + 可选避让序号。 */
const BACKUP_STEM_RE = /^(.*)-备份-(\d{8}-\d{6})(?:-(\d+))?$/

/** 避让序号的尝试上限(同一秒内已有 999 份时回落毫秒后缀,纯防御,正常永远走不到)。 */
const BASE_TRY_LIMIT = 999

/**
 * 同名避让:探测 `{base}.txt` / `{base}.json` 是否已存在,占用则依次尝试 `{base}-2`、`{base}-3` …
 * (目录不存在视为全空;只读目录一次,不逐名 stat)。
 * 时间戳只精确到秒 → 同一秒内连点两次也能拿到两个不同文件名,**旧备份不被覆盖**。
 * @returns 可安全落盘的主干(绝不与既有文件同名)
 */
export async function uniqueBackupBase(目录: string, base: string): Promise<string> {
  const 已存在 = new Set(await readdir(目录).catch(() => [] as string[]))
  for (let n = 1; n <= BASE_TRY_LIMIT; n++) {
    const candidate = n === 1 ? base : `${base}-${n}`
    if (!已存在.has(`${candidate}.txt`) && !已存在.has(`${candidate}.json`)) return candidate
  }
  return `${base}-${Date.now()}`
}

/** 备份文件名主干解析结果(`-备份-` 命名互逆;不匹配者返回 null,用于把无关文件排除在轮转外)。 */
interface ParsedStem {
  书: string
  时间戳: string
  序号: number
}

function parseBackupStem(stem: string): ParsedStem | null {
  const m = BACKUP_STEM_RE.exec(stem)
  if (m === null) return null
  return { 书: m[1], 时间戳: m[2], 序号: m[3] === undefined ? 1 : Number(m[3]) }
}

/**
 * 轮转:`_backup/` 只增不减会无限堆积 → 按文件名时间戳把每本书**只保留最近 keep 份**
 * (缺省 KEEP_BACKUPS = 20;一份 = 同名 txt + json,按主干成对删除,绝不拆散半对)。
 * 分组口径 = 主干里最后一个 `-备份-` 之前的书名段 → 按书各自轮转,一本书的堆积不会挤掉别的书的备份。
 * 不匹配备份命名的手放文件(如说明.md)与隐藏状态文件一律不动。
 * @returns 已删除的文件名(升序;供测试与日志)
 */
export async function pruneBackups(目录: string, keep: number = KEEP_BACKUPS): Promise<string[]> {
  const 上限 = Number.isFinite(keep) && keep >= 1 ? Math.floor(keep) : KEEP_BACKUPS
  const names = await readdir(目录).catch(() => [] as string[])
  // 主干 → { 书, 时间戳, 序号, 实际文件名[] }(txt/json 一并收集,保证整对处理)
  const stems = new Map<string, ParsedStem & { 名: string[] }>()
  for (const name of names) {
    const stem = name.replace(/\.(?:txt|json)$/, '')
    if (stem === name) continue // 非 txt/json(状态文件、说明文件等)不参与轮转
    const parsed = parseBackupStem(stem)
    if (parsed === null) continue
    const hit = stems.get(stem)
    if (hit === undefined) stems.set(stem, { ...parsed, 名: [name] })
    else hit.名.push(name)
  }
  const byBook = new Map<string, (ParsedStem & { 名: string[] })[]>()
  for (const s of stems.values()) {
    const list = byBook.get(s.书) ?? []
    list.push(s)
    byBook.set(s.书, list)
  }
  const 删除: string[] = []
  for (const list of byBook.values()) {
    // 新 → 旧:时间戳定长字符串的字典序即时间序;同秒再按避让序号(序号大的更新)
    list.sort((a, b) => (a.时间戳 === b.时间戳 ? b.序号 - a.序号 : a.时间戳 < b.时间戳 ? 1 : -1))
    for (const old of list.slice(上限)) {
      for (const name of old.名) {
        await rm(join(目录, name), { force: true })
        删除.push(name)
      }
    }
  }
  return 删除.sort()
}

// ---- 内容采集(纯读取,缺什么容错什么) ------------------------------------

/**
 * 采集一本书的备份内容(唯一读盘入口;只读不写):
 * - meta:meta.json 缺失 → 抛中文「书不存在」(与 domain/settingstore 同文案);
 * - 章节:listChapters(按 sortKey 升序)→ 逐章读正文 + 读 _plan/摘要/{sortKey}.json(无 → null);
 * - style:书根 style.md 全文(缺失/读失败 → null);
 * - 设定:角色/世界观目录全部项(目录缺失 → [],listSettings 自带容错);
 * - plan:_plan/plan.json(缺失/坏 JSON → null)。
 * @param opts.now 生成时间戳注入(单测固定用;缺省 Date.now)
 */
export async function buildBackupDocument(
  root: string,
  bookId: string,
  opts: { now?: () => number } = {}
): Promise<BackupDocument> {
  const meta = await readBook(root, bookId)
  if (meta === null) throw new Error('书不存在')
  const 章节: BackupChapter[] = []
  for (const c of await listChapters(root, bookId)) {
    // 单章读取失败(并发被删等)按空正文备份,不拖垮整份备份
    const 正文 = await readChapter(root, bookId, c.id).catch(() => '')
    const 摘要 = await readSummary(root, bookId, c.sortKey)
    章节.push({ sortKey: c.sortKey, title: c.title, 正文, 摘要 })
  }
  const [style, 角色, 世界观, plan] = await Promise.all([
    readFile(join(root, bookId, STYLE_FILE), 'utf8').catch(() => null),
    listSettings(root, bookId, 'char'),
    listSettings(root, bookId, 'world'),
    readPlan(root, bookId)
  ])
  return {
    meta,
    style,
    设定: { 角色, 世界观 },
    章节,
    plan,
    生成时间: new Date((opts.now ?? Date.now)()).toISOString()
  }
}

/** 全书字数:各章「非空白字符数」之和(与清单/章节列表同一口径 library.wordCount)。 */
export function countWordsOf(doc: BackupDocument): number {
  return doc.章节.reduce((sum, c) => sum + wordCount(c.正文), 0)
}

// ---- 渲染(纯函数:txt / json 文本;可单测) -------------------------------

/**
 * 渲染人读 txt:书名(+ 类型/梗概/导出时间)→ 各章「—— 第 001 章 标题 ——」+ 正文,按章节顺序拼接。
 * 章节标题缺失(空标题文件)时回落 sortKey;空正文章只留标题(不伪造正文)。
 */
export function buildBackupTxt(doc: BackupDocument): string {
  const head: string[] = [`《${doc.meta.title || doc.meta.id}》`]
  if (doc.meta.genre.trim() !== '') head.push(`类型:${doc.meta.genre.trim()}`)
  if (doc.meta.synopsis.trim() !== '') head.push(`梗概:${doc.meta.synopsis.trim()}`)
  head.push(`导出时间:${doc.生成时间}`)
  const body = doc.章节.map((c) => {
    const title = c.title.trim() === '' ? c.sortKey : c.title.trim()
    const text = c.正文.trim()
    return text === ''
      ? `—— 第 ${c.sortKey} 章 ${title} ——`
      : `—— 第 ${c.sortKey} 章 ${title} ——\n\n${text}`
  })
  return `${[head.join('\n'), ...body].join('\n\n')}\n`
}

/** 渲染机读 json:结构化全量(2 空格缩进;结尾补换行,便于 diff/尾部读取)。 */
export function buildBackupJson(doc: BackupDocument): string {
  return `${JSON.stringify(doc, null, 2)}\n`
}

// ---- 备份落盘 ---------------------------------------------------------------

export interface BackupOptions {
  /** 目标目录(绝对/相对皆可);缺省书库根 `_backup/` */
  目标目录?: string
  /** 时钟注入(单测固定文件名与 生成时间;缺省 Date.now) */
  now?: () => number
}

/**
 * 导出整书为 txt + json 两个文件(只落文件,不碰节流状态 —— 手动入口 runBackup 才记状态)。
 * 同名避让:目标主干被占用时追加 `-2`/`-3`(同一秒内连点不覆盖旧备份);
 * 落盘成功后按 `KEEP_BACKUPS` 轮转(只保留最近 N 份;失败只 console.warn,不影响本次结果)。
 * @returns { 目录, 文件:[txt, json](绝对路径), 章节数, 字数 }
 * @throws 书不存在时抛中文「书不存在」(此时不建目录、不落任何文件)
 */
export async function backupBook(
  root: string,
  bookId: string,
  opts: BackupOptions = {}
): Promise<BackupResult> {
  const ms = (opts.now ?? Date.now)()
  // 先采集内容(书不存在会在此抛出,不产生空 _backup 目录),再落盘
  const doc = await buildBackupDocument(root, bookId, { now: () => ms })
  const 目录 = backupDirOf(root, opts.目标目录)
  await mkdir(目录, { recursive: true })
  // 时间戳只到秒 → 同秒重复备份时避让出 -2/-3,旧备份原样保留
  const base = await uniqueBackupBase(目录, backupFileBase(doc.meta.title, ms))
  const txt = join(目录, `${base}.txt`)
  const json = join(目录, `${base}.json`)
  await writeFile(txt, buildBackupTxt(doc), 'utf8')
  await writeFile(json, buildBackupJson(doc), 'utf8')
  // 轮转在「本次备份成功」之后:失败只记日志,不让一次已成功的备份对外报失败
  try {
    await pruneBackups(目录)
  } catch (err) {
    console.warn('[backup] 旧备份轮转失败(已忽略):', err)
  }
  return { 目录, 文件: [txt, json], 章节数: doc.章节.length, 字数: countWordsOf(doc) }
}

// ---- 节流状态(_backup/.state.json) ----------------------------------------

interface BackupStateEntry {
  /** 上次备份时刻(毫秒;节流判定用) */
  at: number
  /** 上次备份时间(ISO;展示用) */
  时间: string
  /** 上次备份目录 */
  目录: string
  /** 上次备份的 txt/json 文件路径 */
  文件: string[]
}

interface BackupStateFile {
  version: number
  书: Record<string, BackupStateEntry>
}

function emptyState(): BackupStateFile {
  return { version: BACKUP_STATE_VERSION, 书: {} }
}

/** 单条状态守卫:形状不合格(旧版/手改坏)按「无此书记录」处理,只影响节流不影响备份本身。 */
function isEntry(v: unknown): v is BackupStateEntry {
  if (typeof v !== 'object' || v === null) return false
  const e = v as Record<string, unknown>
  return (
    typeof e.at === 'number' &&
    Number.isFinite(e.at) &&
    typeof e.时间 === 'string' &&
    typeof e.目录 === 'string' &&
    Array.isArray(e.文件) &&
    e.文件.every((f) => typeof f === 'string')
  )
}

/** 读状态:文件缺失/坏 JSON/版本不符/单条形状不合格 → 逐级回落(节流退化为「总是可备份」)。 */
async function readStateFile(file: string): Promise<BackupStateFile> {
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch {
    return emptyState()
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    return emptyState()
  }
  if (typeof parsed !== 'object' || parsed === null) return emptyState()
  const obj = parsed as Record<string, unknown>
  if (obj.version !== BACKUP_STATE_VERSION) return emptyState()
  const 源 = obj.书
  if (typeof 源 !== 'object' || 源 === null) return emptyState()
  const out = emptyState()
  for (const [id, entry] of Object.entries(源 as Record<string, unknown>)) {
    if (isEntry(entry)) out.书[id] = entry
  }
  return out
}

/**
 * 写入某书的上次备份记录(读-改-写;必须已在队列内调用)。
 * 状态文件本身写失败**不上抛**:备份文件已成功落盘,状态只是节流依据,
 * 不该因状态不可写而让一次成功的备份对外报失败(失败仅退化为下次可再备份)。
 */
async function writeStateEntry(
  file: string,
  bookId: string,
  r: BackupResult,
  at: number
): Promise<void> {
  try {
    const state = await readStateFile(file)
    state.书[bookId] = { at, 时间: new Date(at).toISOString(), 目录: r.目录, 文件: r.文件 }
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  } catch {
    /* 状态写失败吞掉:备份已成功,仅节流判定退化为下次可备份 */
  }
}

// per-root 串行队列:同一书库根的「读状态 → 判节流 → 备份 → 写状态」整体串行,不同根互不阻塞。
// 与 director/planfiles 的 per-book 偏好队列、quality/audit 的 per-path 队列同法;队列元素吞错续行。
const stateQueues = new Map<string, Promise<void>>()

function enqueueState<T>(root: string, task: () => Promise<T>): Promise<T> {
  const prev = stateQueues.get(root) ?? Promise.resolve()
  const run = prev.catch(() => undefined).then(task)
  stateQueues.set(
    root,
    run.then(
      () => undefined,
      () => undefined
    )
  ) // 队列只记「已排完」,错误交由调用方各自的 run 观察
  return run
}

function throttleMsOf(节流分钟?: number): number {
  const m = typeof 节流分钟 === 'number' && Number.isFinite(节流分钟) ? 节流分钟 : NaN
  return Number.isNaN(m) || m < 0 ? DEFAULT_THROTTLE_MINUTES * 60_000 : m * 60_000
}

/** 节流分钟数的归一(展示用):非法/负数 → 默认 5;0 = 不节流(每次都备份)。 */
function minutesOf(节流分钟?: number): number {
  return throttleMsOf(节流分钟) / 60_000
}

// ---- 手动 / 自动入口 --------------------------------------------------------

/**
 * 手动备份:导出整书并记录「上次备份时间/路径」到 `_backup/.state.json`(UI「立即备份」走此入口;
 * 记录状态使随后的自动触发在节流窗口内直接跳过 —— 刚手动备过不必立刻再备一份)。
 * @throws 书不存在抛中文「书不存在」
 */
export async function runBackup(
  root: string,
  bookId: string,
  opts: BackupOptions = {}
): Promise<BackupResult> {
  return enqueueState(root, async () => {
    const at = (opts.now ?? Date.now)()
    const r = await backupBook(root, bookId, { 目标目录: opts.目标目录, now: () => at })
    await writeStateEntry(backupStatePath(root), bookId, r, at)
    return r
  })
}

/**
 * 自动备份(节流):距上次备份不足 节流分钟(缺省 5,0 = 不节流)→ 直接跳过、不写任何文件;
 * 其余情况执行一次整书备份并更新状态。判定与备份整体在 per-root 队列内(并发触发不会重复备份)。
 * 系统时钟回拨(at < 上次备份时刻)按「已到期」处理:否则负差值恒小于节流窗口,备份会被长期跳过。
 * 返回 { skipped:true, 上次备份时间/路径 } 或 { skipped:false, 结果 }。
 * @throws 书不存在抛中文「书不存在」(调用方(IPC 钩子)负责吞掉,不打断写作路径)
 */
export type AutoBackupOutcome =
  | { skipped: true; 上次备份时间: string; 上次备份路径: string | null }
  | { skipped: false; 结果: BackupResult }

export async function runAutoBackupIfDue(
  root: string,
  bookId: string,
  opts: { 节流分钟?: number; now?: () => number } = {}
): Promise<AutoBackupOutcome> {
  const throttleMs = throttleMsOf(opts.节流分钟)
  return enqueueState(root, async () => {
    const at = (opts.now ?? Date.now)()
    const entry = (await readStateFile(backupStatePath(root))).书[bookId]
    // 未到期(跳过)的三个必要条件:有记录、时钟未回拨(at >= entry.at)、仍在节流窗口内。
    // 时钟回拨(系统时间被改早)会让 at - entry.at 为负 → 若只判差值,备份会被长期跳过,故显式要求 at >= entry.at。
    if (entry !== undefined && at >= entry.at && at - entry.at < throttleMs) {
      return { skipped: true, 上次备份时间: entry.时间, 上次备份路径: entry.文件[0] ?? null }
    }
    const r = await backupBook(root, bookId, { now: () => at })
    await writeStateEntry(backupStatePath(root), bookId, r, at)
    return { skipped: false, 结果: r }
  })
}

/**
 * 备份状态(UI 展示「上次备份时间/路径」与本次将写入的目录、节流口径):
 * 无记录 → 三个「上次」字段为 null;状态文件坏/缺失同样回落 null(不抛,UI 只需展示)。
 */
export async function readBackupStatus(
  root: string,
  bookId: string,
  opts: { 目标目录?: string; 节流分钟?: number } = {}
): Promise<BackupStatus> {
  const entry = (await readStateFile(backupStatePath(root))).书[bookId]
  return {
    上次备份时间: entry?.时间 ?? null,
    上次备份路径: entry?.文件[0] ?? null,
    上次备份目录: entry?.目录 ?? null,
    目录: backupDirOf(root, opts.目标目录),
    节流分钟: minutesOf(opts.节流分钟)
  }
}
