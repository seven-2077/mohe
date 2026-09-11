import { mkdir, readFile, writeFile, readdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { BookMeta, ChapterInfo, SaveResult, SnapshotInfo } from '../../shared/types'

/**
 * 书内章节目录名(唯一来源):数据目录迁移的内容校验(src/main/userdata.ts)按它读章节文件清单,
 * 不再重抄一份字面量。
 */
export const CHAPTER_DIR_NAME = '章节'

export function sanitizeName(raw: string): string {
  const s = raw.trim().replace(/[\\/:*?"<>|]/g, '-')
  return s === '' ? '未命名' : s
}

/**
 * 书库根/书内**保留名**(M3 Task 1 ②):不得作为书名(= 书目录名),否则书目录会与系统旁路冲突。
 * - `_backup`:整书备份产物目录(M2b Task 5,与各书目录平级;见 quality/backup)——若书目录也叫
 *   `_backup`,备份 txt/json 与 `.state.json` 会落进该书,`listBooks` 又认它是书(书内有 meta.json),
 *   语义彻底混乱(见开发期内部记录 担忧 1);
 * - `_plan`:书内导演侧车目录名,保留以防「书目录 = _plan」这类误用与未来根级侧车;
 * - `_publish`:私密内容包输出目录(M3 Task 4,与 `_backup` 平级;同名会与内容包产物互相污染);
 * - `.search`:检索索引目录名(search.SEARCH_DIR_NAME;当前落 userData 下,保留以防未来迁到书库根)。
 * 大小写不敏感比较(Windows 文件系统大小写不敏感,`_Backup` 同样拦截)。
 */
export const RESERVED_BOOK_NAMES: readonly string[] = ['_backup', '_plan', '_publish', '.search']

/** 命中保留名时的统一中文文案(createBook / updateBookMeta 共用)。 */
export const RESERVED_BOOK_NAME_ERROR = '书名与系统保留目录冲突,请换一个'

/** 书名(经 sanitizeName 消毒后)是否命中系统保留名;createBook/updateBookMeta 的守卫复用。 */
export function isReservedBookName(raw: string): boolean {
  const name = sanitizeName(raw).toLowerCase()
  return RESERVED_BOOK_NAMES.some((r) => r.toLowerCase() === name)
}

export async function listBooks(root: string): Promise<BookMeta[]> {
  let dirs: string[] = []
  try {
    dirs = (await readdir(root, { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
  } catch {
    return []
  }
  const out: BookMeta[] = []
  for (const name of dirs) {
    try {
      const m = await readBook(root, name)
      if (m) out.push(m)
    } catch {
      /* 无 meta 的目录跳过 */
    }
  }
  return out
}
export async function readBook(root: string, id: string): Promise<BookMeta | null> {
  try {
    return JSON.parse(await readFile(join(root, id, 'meta.json'), 'utf8')) as BookMeta
  } catch {
    return null
  }
}
export async function createBook(
  root: string,
  input: { title: string; genre?: string; synopsis?: string }
): Promise<BookMeta> {
  // 保留名校验(M3 Task 1 ②):命中即抛中文,且在 mkdir 之前返回 → 不落任何目录
  if (isReservedBookName(input.title)) throw new Error(RESERVED_BOOK_NAME_ERROR)
  const dir = sanitizeName(input.title)
  if (await readBook(root, dir)) throw new Error('书名已存在')
  const now = new Date().toISOString()
  const meta: BookMeta = {
    id: dir,
    title: input.title.trim(),
    genre: input.genre ?? '',
    synopsis: input.synopsis ?? '',
    styleNote: '',
    publish: 'off',
    createdAt: now,
    updatedAt: now
  }
  await mkdir(join(root, dir), { recursive: true })
  await mkdir(join(root, dir, CHAPTER_DIR_NAME), { recursive: true })
  await writeFile(join(root, dir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8')
  await writeFile(join(root, dir, 'style.md'), '# 风格档案\n\n(留空使用通用文风)\n', 'utf8')
  return meta
}
export async function updateBookMeta(
  root: string,
  id: string,
  patch: Partial<Pick<BookMeta, 'title' | 'genre' | 'synopsis' | 'styleNote' | 'publish'>>
): Promise<BookMeta> {
  const meta = await readBook(root, id)
  if (!meta) throw new Error('书不存在')
  // 改书名不重命名目录(id 不变),但保留名仍拒(守住「书名不得为保留名」这一条不变式,
  // 避免将来给书改名/迁移时漏拦);文案与 createBook 一致(M3 Task 1 ②)
  if (patch.title !== undefined && isReservedBookName(patch.title)) {
    throw new Error(RESERVED_BOOK_NAME_ERROR)
  }
  const next: BookMeta = { ...meta, ...patch, id: meta.id, updatedAt: new Date().toISOString() }
  await writeFile(join(root, id, 'meta.json'), JSON.stringify(next, null, 2), 'utf8')
  return next
}
export async function deleteBook(root: string, id: string): Promise<void> {
  await rm(join(root, id), { recursive: true, force: true })
}
export function wordCount(md: string): number {
  const noWs = md.replace(/\s/g, '')
  return Array.from(noWs).length // 按"非空白字符数"统计(中文按字)
}
export async function listChapters(root: string, bookId: string): Promise<ChapterInfo[]> {
  const dir = join(root, bookId, CHAPTER_DIR_NAME)
  let files: string[] = []
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith('.md'))
  } catch {
    return []
  }
  const out: ChapterInfo[] = []
  for (const f of files) {
    const sortKey = f.slice(0, 3)
    const title = f.slice(4, -3)
    const s = await stat(join(dir, f))
    const content = await readChapter(root, bookId, f.slice(0, -3))
    out.push({
      id: f.slice(0, -3),
      title,
      sortKey,
      wordCount: wordCount(content),
      updatedAt: s.mtime.toISOString()
    })
  }
  return out.sort((a, b) => a.sortKey.localeCompare(b.sortKey))
}
export async function createChapter(
  root: string,
  bookId: string,
  title: string
): Promise<ChapterInfo> {
  const existing = await listChapters(root, bookId)
  // 编号 = 现有 sortKey 最大数字 + 1(删除中间章节后不产生重复前缀;原 length+1 会撞号)
  const maxKey = existing.reduce((max, c) => {
    const n = Number(c.sortKey)
    return Number.isNaN(n) ? max : Math.max(max, n)
  }, 0)
  const nextKey = String(maxKey + 1).padStart(3, '0')
  const id = `${nextKey}-${sanitizeName(title)}`
  await writeFile(join(root, bookId, CHAPTER_DIR_NAME, `${id}.md`), '', 'utf8')
  return {
    id,
    title: sanitizeName(title),
    sortKey: nextKey,
    wordCount: 0,
    updatedAt: new Date().toISOString()
  }
}
export async function readChapter(
  root: string,
  bookId: string,
  chapterId: string
): Promise<string> {
  return readFile(join(root, bookId, CHAPTER_DIR_NAME, `${chapterId}.md`), 'utf8')
}

const SNAP_DIR = '.snapshots'

async function lastSnapshotAt(
  root: string,
  bookId: string,
  chapterId: string
): Promise<number | null> {
  const dir = join(root, bookId, SNAP_DIR)
  try {
    const files = (await readdir(dir)).filter((f) => f.startsWith(chapterId + '-'))
    if (!files.length) return null
    const ts = files
      .map((f) => Number(f.slice(chapterId.length + 1, -3)))
      .filter((n) => !Number.isNaN(n))
    return ts.length ? Math.max(...ts) : null
  } catch {
    return null
  }
}

export async function saveChapter(
  root: string,
  bookId: string,
  chapterId: string,
  content: string,
  opts?: { now?: () => number; snapshotEveryMs?: number }
): Promise<SaveResult> {
  const now = opts?.now ?? Date.now
  const snapshotEveryMs = opts?.snapshotEveryMs ?? 600_000
  const file = join(root, bookId, CHAPTER_DIR_NAME, `${chapterId}.md`)
  let snapshotTaken = false
  const old = await readChapter(root, bookId, chapterId).catch(() => '')
  if (old.trim() !== '') {
    const last = await lastSnapshotAt(root, bookId, chapterId)
    if (last === null || now() - last >= snapshotEveryMs) {
      const snapDir = join(root, bookId, SNAP_DIR)
      await mkdir(snapDir, { recursive: true })
      await writeFile(join(snapDir, `${chapterId}-${now()}.md`), old, 'utf8')
      snapshotTaken = true
    }
  }
  await writeFile(file, content, 'utf8')
  return {
    ok: true,
    wordCount: wordCount(content),
    updatedAt: new Date(now()).toISOString(),
    snapshotTaken
  }
}

export async function listSnapshots(
  root: string,
  bookId: string,
  chapterId: string
): Promise<SnapshotInfo[]> {
  const dir = join(root, bookId, SNAP_DIR)
  try {
    const files = (await readdir(dir)).filter(
      (f) => f.startsWith(chapterId + '-') && f.endsWith('.md')
    )
    const out: SnapshotInfo[] = []
    for (const f of files) {
      const s = await stat(join(dir, f))
      out.push({
        name: f,
        at: new Date(Number(f.slice(chapterId.length + 1, -3))).toISOString(),
        bytes: s.size
      })
    }
    return out.sort((a, b) => a.name.localeCompare(b.name))
  } catch {
    return []
  }
}

export async function restoreSnapshot(
  root: string,
  bookId: string,
  chapterId: string,
  name: string
): Promise<string> {
  void chapterId // 签名契约保留 chapterId(调用方传参);快照名本身已含章节前缀
  return readFile(join(root, bookId, SNAP_DIR, name), 'utf8')
}

export async function forceSnapshot(
  root: string,
  bookId: string,
  chapterId: string
): Promise<SnapshotInfo | null> {
  // 采纳 AI 稿前调用:当前正文非空则无条件落一份快照;空正文返回 null(不产生文件)
  const content = await readChapter(root, bookId, chapterId).catch(() => null)
  if (content === null) throw new Error('章节不存在')
  if (content.trim() === '') return null
  const snapDir = join(root, bookId, SNAP_DIR)
  await mkdir(snapDir, { recursive: true })
  const ts = Date.now()
  const name = `${chapterId}-${ts}.md`
  await writeFile(join(snapDir, name), content, 'utf8')
  const s = await stat(join(snapDir, name))
  return { name, at: new Date(ts).toISOString(), bytes: s.size }
}

/**
 * 快照迁移:把 .snapshots/<旧chapterId>-<时间戳>.md 原地重命名为 <新chapterId>-<同时间戳>.md,
 * 保留历史快照不因改名成孤儿。匹配按「旧 id + '-'」前缀(时间戳保持原样),
 * 与 deleteChapter 的前缀清理口径一致;快照目录不存在/无匹配则跳过。
 */
async function migrateSnapshots(
  root: string,
  bookId: string,
  fromId: string,
  toId: string
): Promise<void> {
  const snapDir = join(root, bookId, SNAP_DIR)
  let files: string[] = []
  try {
    files = (await readdir(snapDir)).filter((f) => f.startsWith(fromId + '-'))
  } catch {
    return // 无快照目录则跳过
  }
  await Promise.all(
    files.map((f) =>
      rename(join(snapDir, f), join(snapDir, `${toId}-${f.slice(fromId.length + 1)}`))
    )
  )
}

export async function renameChapter(
  root: string,
  bookId: string,
  chapterId: string,
  newTitle: string
): Promise<ChapterInfo> {
  const sortKey = chapterId.slice(0, 3)
  const nextTitle = sanitizeName(newTitle)
  const nextId = `${sortKey}-${nextTitle}`
  if (nextId !== chapterId) {
    const from = join(root, bookId, CHAPTER_DIR_NAME, `${chapterId}.md`)
    const to = join(root, bookId, CHAPTER_DIR_NAME, `${nextId}.md`)
    await rename(from, to)
    // 仅当 id 变化(新标题与旧标题经 sanitize 后不同)才迁移快照;同名=无变化跳过
    await migrateSnapshots(root, bookId, chapterId, nextId)
  }
  return {
    id: nextId,
    title: nextTitle,
    sortKey,
    wordCount: wordCount(await readChapter(root, bookId, nextId)),
    updatedAt: new Date().toISOString()
  }
}

export async function deleteChapter(
  root: string,
  bookId: string,
  chapterId: string
): Promise<void> {
  await rm(join(root, bookId, CHAPTER_DIR_NAME, `${chapterId}.md`), { force: true })
  const snapDir = join(root, bookId, SNAP_DIR)
  try {
    const files = (await readdir(snapDir)).filter((f) => f.startsWith(chapterId + '-'))
    await Promise.all(files.map((f) => rm(join(snapDir, f), { force: true })))
  } catch {
    /* 无快照目录则跳过 */
  }
}
