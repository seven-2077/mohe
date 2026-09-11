// 私密内容包(M3 Task 3):把一本书导出成**一个 zip**(只读站点 + 清单),给「私密」档发布用。
//
// 定位(见内部计划文档 Global Constraints):
// - 私密档 = 导出**内容包**(zip 或单文件 HTML),**不进公开仓库**;公开档才走站点 + manifest + git push;
// - 包里只有**发布物白名单**:`index.html` / `chapters/{3 位数字}.html` / `style.css` / `manifest.json`
//   (可选封面与可选 `*.epub` 在导出器白名单里 —— M4 Task 2 ① 起 EPUB 也在内,见 `isAllowedRootFileName`;
//   本模块的条目白名单**与它同源**,不另立一份口径;公开档那侧的"epub 需已在清单里登记"(评审 P2)
//   不影响本模块 —— 临时导出目录里放不进用户手放的 epub,且内容包是本地 zip、不进 git,见下方注释);**绝不含** `.md` 原稿 / `.snapshots` / `_plan` /
//   `settings.json` / API Key —— 复用 Task 2 的 `assertExportClean` 审计,并在打包前再逐条校验一次条目名;
// - 顺序约束(继承 Task 2 的硬约束):**先 `exportBook` 再 `buildManifest`** —— 导出会删掉旧的
//   `manifest.json`(它描述的是上一次的站点结构),清单必须在导出之后生成;
// - 纯逻辑:书库根 `root`、输出目录 `outDir`、时钟 `now` 全部注入,**禁 Electron**;零原生依赖
//   (`zip.ts` 自研最小 ZIP 写器,STORED + CRC32)。
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { listChapters, readBook, readChapter, wordCount } from '../domain/library'
import {
  EXPORT_CHAPTER_DIR,
  EXPORT_INDEX_FILE,
  EXPORT_MANIFEST_FILE,
  EXPORT_STYLE_FILE,
  STYLE_CSS,
  assertExportClean,
  chapterHeading,
  exportBook,
  isAllowedRootFileName,
  isGeneratedChapterPageName
} from './exporter'
import { escapeHtml, renderMarkdown } from './markdown'
import { buildManifest } from './manifest'
import { collectFiles, writeZip } from './zip'

/** 内容包文件名里的固定段(便于 Task 4/UI 与用户识别)。 */
export const PACK_NAME_SUFFIX = '内容包'
/** 单文件 HTML 变体的默认文件名后缀。 */
export const SINGLE_FILE_SUFFIX = '单文件'

// ---- 文件名消毒 -------------------------------------------------------------

const RESERVED_DEVICE_NAMES = [
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9'
]

/**
 * 把书名消毒成**文件名主干**:换掉 Windows 非法字符与控制字符,去掉结尾的 `.`/空格,
 * 避开设备名(CON/PRN/NUL…)与超长名;空结果回落 `未命名`。
 */
export function safeFileStem(raw: string, max = 60): string {
  let s = (raw ?? '')
    .trim()
    .replace(/[\\/:*?"<>|]/g, '_')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f]/g, '')
    .replace(/[. ]+$/, '')
  if (s === '') s = '未命名'
  if (RESERVED_DEVICE_NAMES.includes(s.toLowerCase())) s = `_${s}`
  return s.length > max ? s.slice(0, max) : s
}

/** `YYYYMMDD-HHmmss`(本地时间;文件名可排序、无冒号)。 */
export function timestampOf(ms: number): string {
  const d = new Date(ms)
  const p = (n: number, w = 2): string => String(n).padStart(w, '0')
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  )
}

/** 目标文件已存在时依次尝试 `-2`/`-3`…(绝不静默覆盖用户上一次的内容包)。 */
async function uniquePath(dir: string, fileName: string, limit = 99): Promise<string> {
  const stem = fileName.replace(/\.zip$/i, '')
  for (let i = 1; i <= limit; i++) {
    const candidate = join(dir, i === 1 ? fileName : `${stem}-${i}.zip`)
    const taken = await stat(candidate).then(
      () => true,
      () => false
    )
    if (!taken) return candidate
  }
  throw new Error(`输出目录里同名内容包太多:${fileName}`)
}

// ---- 条目收集(白名单,复用 Task 2 审计) -----------------------------------

/** 内容包允许的**唯一**条目集合:与 `exporter` 的发布物白名单同源(不允许任何其他路径)。
 * M4 Task 2 ①:导出器白名单新增顶层 `*.epub` 后,这一处**自动**同口径(EPUB 白名单的第 3 处)。
 *
 * M4 Task 2 评审 P2 之后的口径差别(如实说明):公开档的顶层 epub 还多一道**登记**要求
 * (必须已在 `manifest.json` 的 `files` 里 —— 见 exporter `auditExportDir`),而**本函数只看名字形状**。
 * 这不构成通路:内容包的打包目录是**每次新建的临时目录**(`exportBook` 只往里写我方产物,
 * 用户放不进任何 epub),且内容包是**本机 zip**、不进 git、不推送 —— 评审 P2 要堵的是
 * 「手放的 epub 被裸 `add -A` 推上公开仓库」,那条通路不经过这里。 */
export function isPackEntryNameAllowed(relName: string): boolean {
  const name = relName.replace(/\\/g, '/')
  const parts = name.split('/')
  if (parts.length === 1) return isAllowedRootFileName(name)
  if (parts.length === 2 && parts[0] === EXPORT_CHAPTER_DIR) {
    return isGeneratedChapterPageName(parts[1])
  }
  return false
}

/**
 * 收集要打进内容包的文件(相对路径 + 绝对路径,按条目名排序)。
 * 两道关:
 * ① `assertExportClean`(Task 2 审计)—— 目录里只要有白名单外的东西(含 `.md` 原稿、`.snapshots`、
 *    含 `apiKey` 文本的文件…)直接抛**中文**错误,一个字节都不打包;
 * ② 逐条复核名称白名单与 `.md` 后缀 —— 即使审计口径将来放宽,内容包这一侧也不会把原稿装进去。
 */
export async function collectPackEntries(dir: string): Promise<{ name: string; path: string }[]> {
  await assertExportClean(dir)
  const files = await collectFiles(dir)
  for (const f of files) {
    if (/\.(md|markdown|txt)$/i.test(f.name)) {
      throw new Error(`内容包含有原文稿文件,已拒绝打包:${f.name}`)
    }
    if (!isPackEntryNameAllowed(f.name)) {
      throw new Error(`内容包含有白名单外的文件,已拒绝打包:${f.name}`)
    }
  }
  return files
}

// ---- 私密内容包(zip) -------------------------------------------------------

export interface PrivatePackOptions {
  /** 时钟注入(缺省 `Date.now`):决定文件名时间戳、清单 version 与 zip 内条目时间 */
  now?: () => number
  /** 排除的章节 sortKey(透传给 `exportBook`) */
  excludeSortKeys?: readonly string[]
}

export interface PrivatePackResult {
  /** 生成的内容包绝对路径 */
  路径: string
  /** 文件名(`{书名}-内容包-{ts}.zip`) */
  文件名: string
  章节数: number
  字数: number
  字节数: number
  /** 包内条目名(相对根,已排序;供 UI 展示与测试断言) */
  条目: string[]
}

/**
 * 导出**私密内容包**:`exportBook` → 临时目录 → `buildManifest` → 打成 `{书名}-内容包-{ts}.zip`。
 * - 导出/清单都在系统临时目录完成(自动清理),`outDir` 只落一个 zip 文件;
 * - 同名文件**不覆盖**(自动加 `-2`);返回 `{ 路径, 文件名, 章节数, 字数, 字节数, 条目 }`;
 * - zip 条目时间与清单时钟同源(注入 `now` 时逐字节可复现);
 * - 章节编号重复 / 非 3 位数字 / 目录含非本工具产物等**中文错误原样透出**(来自 Task 2 导出器)。
 * @throws 书不存在 / 导出器的一切白名单与编号校验错误 / 输出目录不可写
 */
export async function exportPrivatePack(
  root: string,
  bookId: string,
  outDir: string,
  opts: PrivatePackOptions = {}
): Promise<PrivatePackResult> {
  const ms = (opts.now ?? Date.now)()
  const meta = await readBook(root, bookId)
  if (meta === null) throw new Error('书不存在')

  const temp = await mkdtemp(join(tmpdir(), 'ai-writing-pack-'))
  try {
    const exported = await exportBook(root, bookId, temp, {
      excludeSortKeys: opts.excludeSortKeys
    })
    // 顺序硬约束:exportBook 会删掉旧 manifest.json,清单必须在导出之后生成(见文件头)
    await buildManifest(
      temp,
      { bookId: meta.id, title: meta.title, genre: meta.genre, synopsis: meta.synopsis },
      { now: () => ms }
    )
    const files = await collectPackEntries(temp)
    const entries: { name: string; data: Buffer }[] = []
    for (const f of files) entries.push({ name: f.name, data: await readFile(f.path) })
    const buf = writeZip(entries, { mtime: new Date(ms), sort: true })

    await mkdir(outDir, { recursive: true })
    const fileName = `${safeFileStem(meta.title)}-${PACK_NAME_SUFFIX}-${timestampOf(ms)}.zip`
    const target = await uniquePath(outDir, fileName)
    await writeFile(target, buf)

    const 路径 = target
    return {
      路径,
      文件名: basename(路径),
      章节数: exported.章节数,
      字数: exported.字数,
      字节数: buf.byteLength,
      条目: files.map((f) => f.name)
    }
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

// ---- 单文件 HTML(可选变体) -------------------------------------------------

export interface SingleFileHtmlResult {
  html: string
  章节数: number
  字数: number
}

/**
 * 渲染**单文件 HTML**:目录 + 全部章节正文塞进一个文件(内联 CSS、无脚本、无外链),
 * 适合直接发给读者当私密传阅稿。
 * 转义口径(继承 Task 2 硬约束):书名 / 章节标题(sortKey 与 title 都是**原文**)一律经
 * `escapeHtml` 再插入,正文走 `renderMarkdown` 的「先转义再识别标记」转换器 —— 双保险防注入。
 */
export async function renderSingleFileHtml(
  root: string,
  bookId: string
): Promise<SingleFileHtmlResult> {
  const meta = await readBook(root, bookId)
  if (meta === null) throw new Error('书不存在')
  const all = await listChapters(root, bookId)
  const title = meta.title.trim() === '' ? '未命名' : meta.title.trim()

  const chapters: { sortKey: string; title: string; anchor: string; bodyHtml: string }[] = []
  let words = 0
  for (const c of all) {
    const md = await readChapter(root, bookId, c.id).catch(() => '')
    words += wordCount(md)
    chapters.push({
      sortKey: c.sortKey,
      title: c.title,
      anchor: `ch-${c.sortKey.replace(/[^0-9A-Za-z_-]/g, '-')}`,
      bodyHtml: renderMarkdown(md)
    })
  }

  const head: string[] = [`<h1 class="book-title">${escapeHtml(title)}</h1>`]
  const genre = (meta.genre ?? '').trim()
  if (genre !== '') head.push(`<p class="book-genre">${escapeHtml(genre)}</p>`)
  const synopsis = (meta.synopsis ?? '').trim()
  if (synopsis !== '') head.push(`<p class="book-synopsis">${escapeHtml(synopsis)}</p>`)

  const toc: string[] = ['<nav class="toc">', '<h2 class="toc-title">目录</h2>']
  if (chapters.length === 0) {
    toc.push('<p class="toc-empty">(暂无章节)</p>')
  } else {
    toc.push('<ol class="toc-list">')
    for (const c of chapters) {
      toc.push(
        `<li class="toc-item"><a href="#${escapeHtml(c.anchor)}">` +
          `${escapeHtml(chapterHeading(c.sortKey, c.title))}</a></li>`
      )
    }
    toc.push('</ol>')
  }
  toc.push('</nav>')

  const body: string[] = [
    '<main class="wrap">',
    '<header class="book-head">',
    ...head,
    '</header>',
    ...toc
  ]
  for (const c of chapters) {
    body.push(
      `<section class="chapter" id="${escapeHtml(c.anchor)}">`,
      `<h2 class="chapter-title">${escapeHtml(chapterHeading(c.sortKey, c.title))}</h2>`,
      '<div class="chapter-body">',
      c.bodyHtml.trim() === '' ? '<p class="chapter-empty">(本章暂无正文)</p>' : c.bodyHtml.trim(),
      '</div>',
      '<p class="chapter-back"><a href="#top">↑ 回到目录</a></p>',
      '</section>'
    )
  }
  body.push('</main>')

  const html = [
    '<!DOCTYPE html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    `<title>${escapeHtml(title)}</title>`,
    `<style>\n${STYLE_CSS}</style>`,
    '</head>',
    '<body class="page-single" id="top">',
    ...body,
    '</body>',
    '</html>',
    ''
  ].join('\n')

  return { html, 章节数: chapters.length, 字数: words }
}

/** 把单文件 HTML 写到 `outFile`(目录按需创建)。 */
export async function exportSingleFileHtml(
  root: string,
  bookId: string,
  outFile: string
): Promise<{ 路径: string; 章节数: number; 字数: number; 字节数: number }> {
  const { html, 章节数, 字数 } = await renderSingleFileHtml(root, bookId)
  await mkdir(dirname(outFile), { recursive: true })
  const buf = Buffer.from(html, 'utf8')
  await writeFile(outFile, buf)
  return { 路径: outFile, 章节数, 字数, 字节数: buf.byteLength }
}

/** 私密内容包里 `manifest.json` 的文件名(与导出器同一常量,供调用方断言/展示)。 */
export const PACK_MANIFEST_FILE = EXPORT_MANIFEST_FILE
/** 私密内容包里站点首页文件名(同上)。 */
export const PACK_INDEX_FILE = EXPORT_INDEX_FILE
/** 私密内容包里样式文件名(同上)。 */
export const PACK_STYLE_FILE = EXPORT_STYLE_FILE
/** 私密内容包里章节页目录名(同上)。 */
export const PACK_CHAPTER_DIR = EXPORT_CHAPTER_DIR
