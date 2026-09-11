// M2b 书库全文检索旁路索引(Task 2 实现;Task 1 骨架占位被整体替换)。
//
// 选型(实测取证见内部决策记录):
//   Electron 主进程内置 Node 22.22.1 → node:sqlite(DatabaseSync)可用,FTS5 已编译;
//   中文检索用 FTS5 trigram tokenizer(≥3 字符子串命中 + BM25 rank),
//   查询词 <3 字符(中文 1–2 字)走 LIKE 兜底;零新增原生依赖。
//
// 约束(见内部计划文档 Global Constraints / Task 2):
//   - TS strict;本模块为纯逻辑,不 import Electron(不持有 app/userData);
//     索引库路径 dbPath 与书库根 root 全部由调用方(主进程 ipc.ts / index.ts)注入;
//   - 索引是派生数据,落 userData/.search/(不入书库、不随书库 md 移动),随时可整库重建;
//   - 只索引章节正文 + 标题(扫 <书>/章节/*.md;.snapshots/、_plan/ 与无 meta.json 的目录天然不入);
//   - node:sqlite 是实验性 API:sqlite 访问全部收敛在本文件(单文件可整体替换为
//     better-sqlite3 而不动 search 调用方契约)。
//
// 签名说明:Task 2 按实施指示(「rebuildIndex(dbPath, root) / indexBook(dbPath, root, bookId) /
// searchIndex(dbPath, query, {limit})」)定稿 —— 与 Task 1 骨架的占位签名(root 在前、分组返回
// SearchResult)不同:dbPath 是每个操作的落点、root 只是数据源;searchIndex 只读库本身,
// 不需要 root;返回改为扁平 SearchResult[](书/章字段随行回填,UI 自行分组),见报告说明。
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SearchQueryOptions, SearchResult } from '../../shared/types'
import { listBooks, listChapters, readBook, readChapter } from '../domain/library'

/** userData 下的索引目录名(派生数据,与书库目录平级)。 */
export const SEARCH_DIR_NAME = '.search'
/** 索引 sqlite 文件名(单文件库)。 */
export const INDEX_DB_FILE = 'index.sqlite'
/**
 * FTS5 trigram 查询最短有效长度(按 Unicode 字符计,非字节)。
 * 查询词去空白后 < 此值(如中文 1–2 字)→ trigram 静默无命中,需 LIKE 兜底。
 */
export const TRIGRAM_MIN_QUERY_LEN = 3
/** LIKE 兜底的开关(书库章节总量级小,1–2 字/含特殊字符查询可接受全扫)。 */
export const LIKE_FALLBACK = true
/** search:query 默认命中数上限。 */
export const SEARCH_DEFAULT_LIMIT = 30
/** search:query 命中数上限钳制。 */
export const SEARCH_MAX_LIMIT = 100
/** 命中片段取命中位置前后各 ~N 字符(中文按字计)。 */
export const SNIPPET_WINDOW = 30
/** 无命中位置时(如仅标题命中)回退展示正文开头的字符数。 */
export const SNIPPET_HEAD = 60

/**
 * 索引库结构版本号(meta.schema_version)。索引是派生数据:版本不匹配时直接
 * drop 全部业务表重建(无损),为未来迁移留出口 —— 单文件替换即可升级 schema。
 */
const SCHEMA_VERSION = 1

/** LIKE 模式里的转义符:用户输入里的 %/_ 与其自身都以 '!' 前缀转义(避免用反斜杠引 SQL 转义歧义)。 */
const LIKE_ESCAPE = '!'

/** rebuild / indexBook 的统计(供 IPC 日志与未来 UI 展示)。 */
export interface RebuildStats {
  /** 扫描到的书数(rebuild = 书库实际书数;indexBook = 0/1) */
  books: number
  /** 入索引的章节数(rebuild = 全库;indexBook = 该书) */
  chapters: number
  /** 实际写入的索引库路径 */
  dbPath: string
}

/** 计算索引库文件路径:userData/.search/index.sqlite。 */
export function indexDbPath(userDataDir: string): string {
  return join(userDataDir, SEARCH_DIR_NAME, INDEX_DB_FILE)
}

// ---------------------------------------------------------------------------
// 查询归一 / 转义
// ---------------------------------------------------------------------------

/** 去掉嵌入 NUL(会破坏 SQLite 文本;不用正则字面量,过 no-control-regex)。 */
function stripNul(text: string): string {
  return text.split('\u0000').join('')
}

/**
 * 查询归一:去所有空白(含换行/全角空格)与 NUL。
 * 决策文档 §3.2「去空白后 <3 字符走 LIKE」口径:空白对中文子串检索无意义,
 * 「少年 剑客」按「少年剑客」检索(原样子串语义,两分支一致)。
 */
export function normalizeQuery(query: string): string {
  return stripNul(query).replace(/\s+/g, '')
}

/**
 * 该归一后查询是否可安全走 FTS5 MATCH:
 * - 长度 ≥ TRIGRAM_MIN_QUERY_LEN(trigram 最短 token 为 3 字符,短语低于此必然空结果);
 * - 字符全部属于 trigram 可成 token 的 CJK 汉字 / 基本拉丁字母数字。
 * 其余(标点、引号、emoji、空格已被去、CJK 扩展区等)→ LIKE 兜底:保证「特殊字符查询
 * 不崩」且不因 tokenizer 丢弃标点而假性无结果(如「少年!」在正文里出现时应能命中)。
 * MATCH 字面量永远以参数 + 双引号短语形式构造,不做语法拼接,杜绝 SQL/FTS 注入。
 */
export function isFtsQuerySafe(normalized: string): boolean {
  if (Array.from(normalized).length < TRIGRAM_MIN_QUERY_LEN) return false
  return /^[0-9A-Za-z\u4e00-\u9fff\u3400-\u4dbf\uF900-\uFAFF]+$/.test(normalized)
}

/** LIKE 模式转义:模式里出现 % / _ / 转义符自身 → 以 '!' 前缀转义(配合 ESCAPE '!')。 */
function escapeLikePattern(text: string): string {
  return text.replace(/[%_!]/g, (c) => `${LIKE_ESCAPE}${c}`)
}

// ---------------------------------------------------------------------------
// 片段
// ---------------------------------------------------------------------------

/** 取正文中「首次命中位置 ± SNIPPET_WINDOW」的纯文本片段(无高亮标记,UI 端负责加亮)。 */
export function snippetOf(body: string, needle: string, windowSize = SNIPPET_WINDOW): string {
  const hay = stripNul(body)
  let idx = hay.indexOf(needle)
  if (idx === -1) {
    // trigram 默认大小写不敏感(LIKE 亦然):拉丁大小写差异时按小写再找一次
    const lower = hay.toLowerCase()
    idx = lower.indexOf(needle.toLowerCase())
  }
  let raw: string
  if (idx === -1) {
    // 仅标题命中(或正文无该词):回退展示正文开头(新章节/短章直接给全文)
    raw = hay.slice(0, SNIPPET_HEAD)
  } else {
    const start = Math.max(0, idx - windowSize)
    const end = Math.min(hay.length, idx + needle.length + windowSize)
    raw = hay.slice(start, end)
  }
  return raw.replace(/\s+/g, ' ').trim()
}

// ---------------------------------------------------------------------------
// 库连接 / schema
// ---------------------------------------------------------------------------

/** chapters 行(与 chapters_fts 同 rowid;搜索两分支统一经它回填书/章字段与正文)。 */
interface ChapterRow {
  book_id: string
  book_title: string
  sort_key: string
  title: string
  body: string
}

function createTables(db: DatabaseSync): void {
  db.exec('CREATE TABLE IF NOT EXISTS books (id TEXT PRIMARY KEY, title TEXT NOT NULL)')
  db.exec(
    `CREATE TABLE IF NOT EXISTS chapters (
       rowid INTEGER PRIMARY KEY,
       book_id TEXT NOT NULL,
       sort_key TEXT NOT NULL,
       title TEXT NOT NULL,
       body TEXT NOT NULL,
       UNIQUE(book_id, sort_key)
     )`
  )
  db.exec(
    `CREATE VIRTUAL TABLE IF NOT EXISTS chapters_fts USING fts5(title, body, tokenize='trigram')`
  )
}

function dropTables(db: DatabaseSync): void {
  db.exec('DROP TABLE IF EXISTS chapters_fts')
  db.exec('DROP TABLE IF EXISTS chapters')
  db.exec('DROP TABLE IF EXISTS books')
}

/** 打开(必要时新建)索引库:先 ensure 目录,再按 schema_version 建表/重建。 */
function openDb(dbPath: string): DatabaseSync {
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as
    { value?: unknown } | undefined
  const version =
    row !== undefined && row !== null && typeof row.value === 'string' ? Number(row.value) : 0
  if (version !== SCHEMA_VERSION) {
    // 版本不匹配/全新库:派生数据直接重建(旧文件若为更早版本残留,一并清除)
    dropTables(db)
    createTables(db)
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(
      'schema_version',
      String(SCHEMA_VERSION)
    )
  } else {
    // 版本一致但表缺失(极端半写状态)→ 补建;数据由重建/增量路径保证
    createTables(db)
  }
  return db
}

/** 写索引前的文本清洗:去掉会破坏 SQLite 文本的 NUL。 */
function clean(text: string): string {
  return stripNul(text)
}

function clampLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return SEARCH_DEFAULT_LIMIT
  return Math.min(Math.max(Math.floor(limit), 1), SEARCH_MAX_LIMIT)
}

// ---------------------------------------------------------------------------
// 全量重建 / 单书增量
// ---------------------------------------------------------------------------

/**
 * 全量重建:扫描书库 root 下全部书(有 meta.json 的目录)的全部章节(章节/*.md,
 * 与 listChapters 口径一致),重写 dbPath 指向的 sqlite 库(事务内整库替换)。
 * 重建/增量都以「遍历书库文件」为唯一事实来源,不信任索引自述状态。
 */
export async function rebuildIndex(dbPath: string, root: string): Promise<RebuildStats> {
  const db = openDb(dbPath)
  try {
    const books = await listBooks(root)
    db.exec('BEGIN')
    try {
      db.exec('DELETE FROM chapters_fts')
      db.exec('DELETE FROM chapters')
      db.exec('DELETE FROM books')
      const insBook = db.prepare('INSERT INTO books (id, title) VALUES (?, ?)')
      const insChapter = db.prepare(
        'INSERT INTO chapters (book_id, sort_key, title, body) VALUES (?, ?, ?, ?)'
      )
      const insFts = db.prepare('INSERT INTO chapters_fts (rowid, title, body) VALUES (?, ?, ?)')
      let chapters = 0
      for (const book of books) {
        insBook.run(book.id, clean(book.title))
        const chs = await listChapters(root, book.id)
        for (const ch of chs) {
          // 单章读取失败不阻断整库重建:标题仍可检索,正文留空待下次重建/增量修正
          const body = clean(await readChapter(root, book.id, ch.id).catch(() => ''))
          const title = clean(ch.title)
          const r = insChapter.run(book.id, ch.sortKey, title, body)
          insFts.run(Number(r.lastInsertRowid), title, body)
          chapters += 1
        }
      }
      db.exec('COMMIT')
      return { books: books.length, chapters, dbPath }
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  } finally {
    db.close()
  }
}

/**
 * 单书增量:删除该书全部章节行后按当前文件重建(不做脏判断 —— 代价是重扫该书,
 * 换取「索引永远与文件一致」的简单性;计划允许,见报告说明)。书目录不存在/无 meta
 * 时只清残留行(书已被删的兜底)。
 */
export async function indexBook(
  dbPath: string,
  root: string,
  bookId: string
): Promise<RebuildStats> {
  const db = openDb(dbPath)
  try {
    const meta = await readBook(root, bookId)
    db.exec('BEGIN')
    try {
      // 先删 FTS 再删 chapters:fts5 删除行时需要正文行仍在(外部内容表的删除语义)
      db.prepare(
        'DELETE FROM chapters_fts WHERE rowid IN (SELECT rowid FROM chapters WHERE book_id = ?)'
      ).run(bookId)
      db.prepare('DELETE FROM chapters WHERE book_id = ?').run(bookId)
      db.prepare('DELETE FROM books WHERE id = ?').run(bookId)
      let chapters = 0
      if (meta !== null) {
        db.prepare('INSERT INTO books (id, title) VALUES (?, ?)').run(bookId, clean(meta.title))
        const insChapter = db.prepare(
          'INSERT INTO chapters (book_id, sort_key, title, body) VALUES (?, ?, ?, ?)'
        )
        const insFts = db.prepare('INSERT INTO chapters_fts (rowid, title, body) VALUES (?, ?, ?)')
        const chs = await listChapters(root, bookId)
        for (const ch of chs) {
          const body = clean(await readChapter(root, bookId, ch.id).catch(() => ''))
          const title = clean(ch.title)
          const r = insChapter.run(bookId, ch.sortKey, title, body)
          insFts.run(Number(r.lastInsertRowid), title, body)
          chapters += 1
        }
      }
      db.exec('COMMIT')
      return { books: meta !== null ? 1 : 0, chapters, dbPath }
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  } finally {
    db.close()
  }
}

// ---------------------------------------------------------------------------
// 查询
// ---------------------------------------------------------------------------

/** 命中行映射 → SearchResult(片段在 TS 侧从正文裁切,不依赖 fts5 snippet 的三元组怪癖)。 */
function toResults(rows: ChapterRow[], norm: string): SearchResult[] {
  return rows.map((r) => ({
    bookId: r.book_id,
    bookTitle: r.book_title,
    sortKey: r.sort_key,
    chapterTitle: r.title,
    snippet: snippetOf(r.body, norm)
  }))
}

/**
 * 按 query 检索整库(跨书;结果扁平按 章节 返回):
 * - 归一后 ≥3 字符且字符安全(纯 CJK/字母数字)→ FTS5 MATCH(双引号短语参数,子串语义),
 *   按 bm25(rank)排序(排序键加书/章作稳定 tiebreak);
 * - 其余(1–2 字 / 含特殊字符)→ title|body LIKE(参数化 + ESCAPE,无拼接)。
 * limit 为命中数上限,默认 30,钳制 [1,100]。
 */
export function searchIndex(
  dbPath: string,
  query: string,
  opts?: SearchQueryOptions
): SearchResult[] {
  const norm = normalizeQuery(typeof query === 'string' ? query : '')
  if (norm === '') return []
  const limit = clampLimit(opts?.limit)
  const db = openDb(dbPath)
  try {
    if (isFtsQuerySafe(norm)) {
      const rows = db
        .prepare(
          `SELECT c.book_id, c.sort_key, c.title, c.body, b.title AS book_title
             FROM chapters_fts
             JOIN chapters c ON c.rowid = chapters_fts.rowid
             JOIN books b ON b.id = c.book_id
            WHERE chapters_fts MATCH ?
            ORDER BY bm25(chapters_fts), c.book_id, c.sort_key
            LIMIT ?`
        )
        .all(`"${norm}"`, limit) as unknown as ChapterRow[]
      return toResults(rows, norm)
    }
    const pattern = `%${escapeLikePattern(norm)}%`
    const rows = db
      .prepare(
        `SELECT c.book_id, c.sort_key, c.title, c.body, b.title AS book_title
           FROM chapters c
           JOIN books b ON b.id = c.book_id
          WHERE c.title LIKE ? ESCAPE '!' OR c.body LIKE ? ESCAPE '!'
          ORDER BY c.book_id, c.sort_key
          LIMIT ?`
      )
      .all(pattern, pattern, limit) as unknown as ChapterRow[]
    return toResults(rows, norm)
  } finally {
    db.close()
  }
}
