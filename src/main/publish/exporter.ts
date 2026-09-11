// 只读站点导出器(M3 Task 2):把一本书导出成「纯 HTML + CSS」的可发布站点。
//
// 约束(见内部计划文档 Global Constraints / Task 2):
// - 纯 Node `fs`/`path` + 纯逻辑,**禁 Electron**;书库根 `root` 与输出目录 `outDir` 全部由调用方注入
//   (单测传临时书库与临时输出目录)→ 本模块可直接被 vitest 加载;
// - 产出(每次导出 = 一份**镜像**,见下「清理」):
//   `index.html`            书名 / 类型 / 简介 + 章节目录(按 sortKey 升序,链接到章节页)
//   `chapters/{sortKey}.html` 每章一页:章节标题 + 正文 HTML(+ 上一章/下一章/目录 导航)
//   `style.css`             纯排版样式(手机优先;系统字体栈、无 `url()`、无 `@import`)
//   **无脚本**(输出里不会出现 `<script`)、**无外链资源**(无 `http(s)://`、无 `src=`)。
// - 正文由 `markdown.ts` 的自研转换器渲染(**先 HTML 转义再识别标记**,见该文件头的安全论证);
// - **清理范围严格限定为「本工具生成物」**(镜像语义的收敛版,见 `pruneStaleChapterPages`):
//   ① `chapters/{3 位数字}.html` 里本次没导出的(上次遗留 / 已删章节 / 本次被排除)一律删除;
//   ② 上一次留下的 `manifest.json` 删除 —— 它描述的是**上一次**的站点结构,本次导出后即失效
//   (必须由 `manifest.buildManifest` 重新生成);③ `index.html` / `style.css` 由本次写盘覆盖。
//   **我方生成物之外的文件/目录一个都不动**(`.git/` 更是不碰、也不视为违规)。
// - **发布物白名单 = 严格允许清单**(规格要求;`auditExportDir` / `assertExportClean`,
//   旧版是「窄黑名单」,`.env`/`token.json`/`notes.txt`/`draft.markdown`/手写 `.html` 全都能溜过去):
//   只放行本工具会生成的产物 —— 顶层 `index.html` / `style.css` / `manifest.json` / 可选封面
//   `cover.(png|jpg|jpeg|webp)` / 可选 `*.epub`(M4 Task 2 ①)、以及 `chapters/{3 位数字}.html`;
//   `.git/` 整目录跳过(发布工作目录必需)。
//   **顶层 `*.epub` 自 M4 Task 2 评审 P2 起是"两段式"放行**:文件名形状对是**必要不充分**条件,
//   还必须**已登记在 `outDir/manifest.json` 的 `files`** 里(登记口径见 `readRegisteredRootFiles`)——
//   否则用户手放的任意 epub 会绕过「先看清单」被裸 `git add -A` 推上公开仓库(这正是评审 P2)。
//   其余任何文件与目录一律判**违规** → 抛**中文错误**并列出违规相对路径(publish 链路绝不上传原稿与私密文件);
//   内容层再扫一遍 `apiKey` 字样作为第二道防线。
//   `outDir` 指向书库本身(或书目录)这类误用、或目录里混着非本工具生成的文件时,校验在**写盘前**先拦下
//   (见 assertExportClean):既不会往误选目录里喷站点文件,也不会静默删掉别人的文件。
import type { Dirent } from 'node:fs'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { listChapters, readBook, readChapter, wordCount } from '../domain/library'
import { escapeHtml, renderMarkdown, unescapeHtml } from './markdown'

/** 站点首页文件名。 */
export const EXPORT_INDEX_FILE = 'index.html'
/** 站点样式文件名。 */
export const EXPORT_STYLE_FILE = 'style.css'
/** 章节页目录名。 */
export const EXPORT_CHAPTER_DIR = 'chapters'
/** 清单文件名(导出器只负责在导出时**清理过期的**它;生成见 `manifest.buildManifest`)。 */
export const EXPORT_MANIFEST_FILE = 'manifest.json'
/**
 * 清单生成器标识(**唯一字面量在这里**,`manifest.MANIFEST_GENERATOR` 同源 re-export ——
 * 与 `EXPORT_MANIFEST_FILE` / `MANIFEST_FILE` 同一模式,避免两处字面量漂移)。
 *
 * 为什么导出器需要知道它(M4 Task 2 评审 P2):顶层 epub 的放行判据是「已在 manifest.json 里登记」,
 * 而审计器要确认**那份清单确实是本工具写的**(否则随手一个 JSON 就能给自己发通行证)。
 * 放在本文件是为了避免 exporter ↔ manifest 的循环导入(manifest 已经单向依赖 exporter)。
 */
export const EXPORT_MANIFEST_GENERATOR = 'ai-writing-assistant'

/**
 * 这些**目录名**视为私密目录(大小写不敏感):曾经的窄黑名单只剩「错误文案」这一份用处 ——
 * 现在真正把关的是下面的严格允许清单,它们只是让报错原因更具体(而不再决定放不放行)。
 */
export const FORBIDDEN_DIR_NAMES: readonly string[] = ['.snapshots', '_plan']
/** 命中即标注「Markdown 原稿」的扩展名(同为文案用途:白名单本就不放行任何 `.md`)。 */
export const FORBIDDEN_FILE_EXTENSIONS: readonly string[] = ['.md']
/** 命中即标注「私有配置」的文件名(同为文案用途)。 */
export const FORBIDDEN_FILE_NAMES: readonly string[] = ['settings.json']
/** 文本扫描命中词(大小写不敏感):任何含 `apiKey` 字样的文件都不放行(私密配置/密钥片段)。 */
export const FORBIDDEN_TEXT_PATTERN = /apikey/i

// ---- 严格允许清单(发布物白名单的**唯一**判据,见 auditExportDir) --------------

/** 顶层放行的固定文件名(小写比较):本工具**只**生成这三个。 */
export const ALLOWED_ROOT_FILES: readonly string[] = [
  EXPORT_INDEX_FILE,
  EXPORT_STYLE_FILE,
  EXPORT_MANIFEST_FILE
]
/** 顶层可选封面(本工具当前不生成,但属于发布物白名单;小写比较)。 */
export const ALLOWED_COVER_PATTERN = /^cover\.(png|jpe?g|webp)$/
/**
 * 顶层 EPUB 的**文件名形状**(大小写不敏感):`{消毒书名}.epub`,`epub.ts` 的落盘口径。
 *
 * ⚠️ **这不是放行判据**(M4 Task 2 评审 P2 后):它只回答"长得像不像 epub",用于清单扫描等
 * 纯命名场合;真正的放行判据是「**已在 outDir/manifest.json 的 `files` 里登记**」
 * (见 `auditExportDir` 与 `EPUB_UNREGISTERED_REASON`)。
 *
 * 为什么当初放宽到 `*.epub`(历史口径,已作废):想区分"是不是我们生成的"就要解析整个 zip,
 * 成本收益不划算 —— 但代价是**用户手放的任意 epub 也一路通过白名单**:它由
 * `siteFileNamesOf(chapters)` 计算而来、**不进「先看清单」确认**,却会被 `commitAll`(裸 `add -A`)
 * 推上公开仓库。改为"以登记清单为准"后,这条静默通路关闭;代价 = 用户手放的 epub 会被中文拒绝
 * (要随站点分发 epub 需要它先在清单里登记,见 README「发布物白名单」)。
 */
export const ALLOWED_EPUB_PATTERN = /\.epub$/
/**
 * **未登记 epub** 的中文拒绝原因(M4 Task 2 评审 P2):审计、`assertExportClean` 错误文案与测试
 * 共用同一常量,避免三处字面量漂移。安全方向:读不到登记清单 = 一律按未登记拒绝。
 */
export const EPUB_UNREGISTERED_REASON = '该 epub 非本工具生成或未登记,请移出发布目录'
/**
 * 章节页文件名模式 —— **本工具实际会写出的唯一样式**(`chapterFileName` 恒等 + 下面的 3 位数字校验)。
 * 刻意收得比「`^\d{3}.*\.html$`」更紧:镜像清理只删匹配本模式的章节页,模式越松
 * 越容易把用户手放的文件(如 `001-notes.html`)当成陈旧产物**静默删掉** —— P1-2 要防的正是这个。
 */
export const CHAPTER_PAGE_PATTERN = /^\d{3}\.html$/
/** 合法章节编号(`domain/library` 的 sortKey 口径:文件名前 3 位,创建时为 `001` 起的三位数字)。 */
export const CHAPTER_SORT_KEY_PATTERN = /^\d{3}$/
/** 内容层文本扫描跳过的扩展名:二进制读成 utf8 没有意义(封面上线后不至于误报)。 */
export const BINARY_FILE_EXTENSIONS: readonly string[] = ['.png', '.jpg', '.jpeg', '.webp']
/**
 * 白名单校验**跳过**(既不判违规、也不参与清理)的目录名:仅 `.git`。
 * Task 3/4 的发布工作目录是一个 git 仓库(克隆/init),`.git/` 里成千上万的二进制对象
 * 既与发布内容无关,又把「导出后校验」拖成一次全仓扫描;它本身也不含本站点产物。
 * 其余一切顶层目录(含 `.snapshots` / `_plan` / `assets` 等)都不在白名单内 → 判违规。
 */
export const IGNORED_DIR_NAMES: readonly string[] = ['.git']
/** 文本扫描的单个文件大小上限(超出只做文件名校验,不读内容);默认 4 MiB。 */
export const DEFAULT_MAX_SCAN_BYTES = 4 * 1024 * 1024

/** 站点渲染所需的书籍元信息(结构上兼容 `shared/types` 的 `BookMeta`)。 */
export interface BookSiteMeta {
  title: string
  genre?: string
  synopsis?: string
}

/** 一个已导出的章节(供目录页/导航/清单共用)。 */
export interface ExportedChapter {
  sortKey: string
  title: string
  /** 相对 outDir 的章节页路径(POSIX 分隔符),如 `chapters/001.html` */
  file: string
  /** 相对章节页文件的同目录文件名,如 `002.html`(导航用) */
  pageName: string
  /** 已渲染的正文 HTML 片段 */
  bodyHtml: string
}

export interface ExportOptions {
  /**
   * 排除的章节 sortKey 列表(缺省 = 全量导出)。
   * 这是给 Task 4「发布前内容清单可勾选排除章节」留的口子;被排除的章节页会按镜像语义清理掉。
   */
  excludeSortKeys?: readonly string[]
}

/** `exportBook` 的返回契约(与 `BackupResult` 同风格:`文件` 为绝对路径,顺序 = 首页/各章/样式)。 */
export interface ExportResult {
  文件: string[]
  章节数: number
  字数: number
}

// ---- 命名(与 domain/library 的 sortKey 口径一致,另加一道防御性消毒) --------

/**
 * 章节页文件名主干:`chapters/{主干}.html`。
 * 正常 `sortKey` 是 `domain/library` 生成的 3 位数字(001/002…)且 `exportBook` 已按
 * `CHAPTER_SORT_KEY_PATTERN` 校验过,故实际是恒等映射 —— 页面名恒等于 `{3 位数字}.html`,
 * 与 `CHAPTER_PAGE_PATTERN`(允许清单/镜像清理的唯一口径)**天然自洽**。
 * 消毒只为「绕过 exportBook 直接调本函数」兜底(sortKey 理论上不可能含路径分隔符,
 * 这里仍统一按非法字符过滤,并把空主干回落为 `chapter`,避免出现 `chapters/.html` 这类空名)。
 */
export function chapterFileName(sortKey: string): string {
  const cleaned = sortKey
    .trim()
    .split('')
    .map((ch) => (isIllegalNameChar(ch) ? '-' : ch))
    .join('')
  return cleaned === '' ? 'chapter' : cleaned
}

/** 文件名非法字符:Windows 保留字符(`\ / : * ? " < > |`)+ 控制字符(把日志与清单都搞乱)。 */
function isIllegalNameChar(ch: string): boolean {
  return '\\/:*?"<>|'.includes(ch) || ch.charCodeAt(0) < 0x20
}

/** 书名展示用(`title` 为空时回落 `未命名`;章节正文/目录不依赖它)。 */
function displayBookTitle(title: string): string {
  const t = title.trim()
  return t === '' ? '未命名' : t
}

/** 章节标题文字:`第 001 章 雪山之下`(标题为空时回落 sortKey,口径同 quality/backup 的 txt 导出行)。 */
export function chapterHeading(sortKey: string, title: string): string {
  const t = title.trim()
  return `第 ${sortKey} 章 ${t === '' ? sortKey : t}`
}

// ---- 页面模板(纯函数;无脚本、无外链) --------------------------------------

const VIEWPORT = '<meta name="viewport" content="width=device-width, initial-scale=1" />'

/** 页面外壳:`<!DOCTYPE html>` + 固定 head(字符集/视口/标题/样式) + 调用方 body 片段。 */
function pageShell(opts: {
  title: string
  cssHref: string
  bodyClass: string
  extraHead?: string
  body: string
}): string {
  return [
    '<!DOCTYPE html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8" />',
    VIEWPORT,
    ...(opts.extraHead === undefined ? [] : [opts.extraHead]),
    `<title>${escapeHtml(opts.title)}</title>`,
    `<link rel="stylesheet" href="${opts.cssHref}" />`,
    '</head>',
    `<body class="${opts.bodyClass}">`,
    opts.body,
    '</body>',
    '</html>',
    ''
  ].join('\n')
}

/**
 * 渲染目录页:书名(+ 类型/简介)+ 章节目录列表(按传入顺序,即 sortKey 升序)。
 * 章节页链接为相对路径 `chapters/{主干}.html`;零章节时给一段「暂无章节」占位(不留空列表)。
 */
export function renderIndexPage(meta: BookSiteMeta, chapters: readonly ExportedChapter[]): string {
  const title = displayBookTitle(meta.title)
  const head: string[] = [
    '<header class="book-head">',
    `<h1 class="book-title">${escapeHtml(title)}</h1>`
  ]
  const genre = (meta.genre ?? '').trim()
  if (genre !== '') head.push(`<p class="book-genre">${escapeHtml(genre)}</p>`)
  const synopsis = (meta.synopsis ?? '').trim()
  if (synopsis !== '') head.push(`<p class="book-synopsis">${escapeHtml(synopsis)}</p>`)
  head.push('</header>')

  const toc: string[] = ['<nav class="toc">', '<h2 class="toc-title">目录</h2>']
  if (chapters.length === 0) {
    toc.push('<p class="toc-empty">(暂无章节)</p>')
  } else {
    toc.push('<ol class="toc-list">')
    for (const c of chapters) {
      toc.push(
        `<li class="toc-item"><a href="${escapeHtml(c.file)}">` +
          `${escapeHtml(chapterHeading(c.sortKey, c.title))}</a></li>`
      )
    }
    toc.push('</ol>')
  }
  toc.push('</nav>')

  const body = ['<main class="wrap">', ...head, ...toc, '</main>'].join('\n')
  return pageShell({ title, cssHref: EXPORT_STYLE_FILE, bodyClass: 'page-index', body })
}

export interface ChapterPageInput {
  /** 所属书名(仅用于 `<title>` 与页面语义,不参与清单) */
  bookTitle: string
  sortKey: string
  title: string
  /** 正文 HTML 片段(`markdown.renderMarkdown` 输出;空串 → 占位段落) */
  bodyHtml: string
  /** 同目录的上一章文件名(缺省 = 无上一章) */
  prevPage?: string | null
  /** 同目录的下一章文件名(缺省 = 无下一章) */
  nextPage?: string | null
}

/**
 * 渲染单章页:标题 + 正文。
 * head 里额外写两个 **meta 标签**(`chapter-sort-key` / `chapter-title`)——它们不是给人看的,
 * 而是 `manifest.buildManifest` 从 outDir 反查章节目录的**唯一**结构化来源
 * (manifest 只拿得到 outDir + 书籍元信息,拿不到书库;值经 escapeHtml 转义,读回时 unescapeHtml)。
 */
export function renderChapterPage(input: ChapterPageInput): string {
  const heading = chapterHeading(input.sortKey, input.title)
  const bookTitle = displayBookTitle(input.bookTitle)
  const extraHead = [
    `<meta name="chapter-sort-key" content="${escapeHtml(input.sortKey)}" />`,
    `<meta name="chapter-title" content="${escapeHtml(input.title)}" />`
  ].join('\n')
  const body = input.bodyHtml.trim()
  const bodyHtml = body === '' ? '<p class="chapter-empty">(本章暂无正文)</p>' : body

  const bottomNav: string[] = []
  if (input.prevPage != null && input.prevPage !== '') {
    bottomNav.push(`<a class="nav-prev" href="${escapeHtml(input.prevPage)}">← 上一章</a>`)
  }
  if (input.nextPage != null && input.nextPage !== '') {
    bottomNav.push(`<a class="nav-next" href="${escapeHtml(input.nextPage)}">下一章 →</a>`)
  }

  const parts = [
    '<main class="wrap">',
    `<nav class="chapter-nav chapter-nav-top"><a href="../${EXPORT_INDEX_FILE}">目录</a></nav>`,
    '<article class="chapter">',
    `<h1 class="chapter-title">${escapeHtml(heading)}</h1>`,
    '<div class="chapter-body">',
    bodyHtml,
    '</div>',
    '</article>'
  ]
  if (bottomNav.length > 0) {
    parts.push(`<nav class="chapter-nav chapter-nav-bottom">${bottomNav.join('')}</nav>`)
  }
  parts.push('</main>')

  return pageShell({
    title: `${heading} · ${bookTitle}`,
    cssHref: `../${EXPORT_STYLE_FILE}`,
    bodyClass: 'page-chapter',
    extraHead,
    body: parts.join('\n')
  })
}

/**
 * 章节页 meta 反查(写/读同源,见 `renderChapterPage`)。
 * 用「任意属性顺序」的宽松解析(手改过顺序的页面照样读得出来);两个 meta 都没有 → null
 * (调用方按「非本导出器生成的页面」回落文件名)。
 */
export function readChapterPageMeta(html: string): { sortKey: string; title: string } | null {
  let sortKey: string | null = null
  let title: string | null = null
  const tagRe = /<meta\b([^>]*)>/gi
  let tag: RegExpExecArray | null
  while ((tag = tagRe.exec(html)) !== null) {
    const attrs: Record<string, string> = {}
    const attrRe = /([a-zA-Z_:][\w:.-]*)\s*=\s*"([^"]*)"/g
    let attr: RegExpExecArray | null
    while ((attr = attrRe.exec(tag[1])) !== null) attrs[attr[1].toLowerCase()] = attr[2]
    const name = (attrs.name ?? '').toLowerCase()
    if (name === 'chapter-sort-key') sortKey = unescapeHtml(attrs.content ?? '')
    else if (name === 'chapter-title') title = unescapeHtml(attrs.content ?? '')
  }
  if (sortKey === null && title === null) return null
  return { sortKey: sortKey ?? '', title: title ?? '' }
}

// ---- 样式(纯排版,手机优先) ------------------------------------------------

/**
 * 站点样式:系统字体栈(无外链字体)、单列窄栏、行高 1.85、段首缩进、
 * 深浅色两套(`prefers-color-scheme`,不需要脚本)、打印时隐藏导航。
 * 零 `url()` / 零 `@import` / 零 `http(s)://` —— 与「不引入外链资源」同一条底线。
 */
export const STYLE_CSS = `:root {
  --bg: #fbf9f6;
  --fg: #241f1a;
  --muted: #7a6f63;
  --line: #e4ddd3;
  --link: #8a5a2b;
  --quote: #6b6257;
  --mark: rgba(127, 127, 127, 0.14);
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: #16151a;
    --fg: #e8e4dd;
    --muted: #9a9187;
    --line: #302d38;
    --link: #d8a76a;
    --quote: #b3a99c;
  }
}

*,
*::before,
*::after {
  box-sizing: border-box;
}

html {
  -webkit-text-size-adjust: 100%;
  text-size-adjust: 100%;
}

body {
  margin: 0;
  background: var(--bg);
  color: var(--fg);
  font-family: "Noto Serif SC", "Source Han Serif SC", "Songti SC", SimSun, Georgia, serif;
  font-size: 17px;
  line-height: 1.85;
  word-break: break-word;
  overflow-wrap: break-word;
}

.wrap {
  max-width: 40em;
  margin: 0 auto;
  padding: 1.5rem 1.15rem 4rem;
}

a {
  color: var(--link);
  text-decoration: none;
}

a:hover,
a:focus {
  text-decoration: underline;
}

.book-head {
  padding-bottom: 1.25rem;
  border-bottom: 1px solid var(--line);
  margin-bottom: 1.5rem;
}

.book-title {
  font-size: 1.6rem;
  line-height: 1.35;
  margin: 0 0 0.5rem;
}

.book-genre,
.book-synopsis {
  margin: 0.35rem 0 0;
  color: var(--muted);
  font-size: 0.95rem;
  white-space: pre-line;
}

.toc-title {
  margin: 0 0 0.75rem;
  color: var(--muted);
  font-size: 1.05rem;
  font-weight: 600;
  letter-spacing: 0.05em;
}

.toc-list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.toc-item {
  border-bottom: 1px solid var(--line);
}

.toc-item a {
  display: block;
  padding: 0.7rem 0.15rem;
}

.toc-empty {
  color: var(--muted);
}

.chapter-nav {
  display: flex;
  justify-content: space-between;
  gap: 1rem;
  color: var(--muted);
  font-size: 0.9rem;
}

.chapter-nav a {
  padding: 0.35rem 0;
}

.chapter-nav-top {
  justify-content: flex-start;
  margin-bottom: 0.5rem;
}

.chapter-title {
  margin: 0.5rem 0 1.25rem;
  font-size: 1.3rem;
  line-height: 1.45;
}

.chapter-body > p {
  margin: 0 0 1.05em;
  text-indent: 2em;
}

.chapter-body h1,
.chapter-body h2,
.chapter-body h3 {
  margin: 1.4em 0 0.6em;
  font-size: 1.1rem;
  line-height: 1.5;
}

.chapter-body blockquote {
  margin: 1.05em 0;
  padding: 0.25em 0 0.25em 1em;
  border-left: 3px solid var(--line);
  color: var(--quote);
}

.chapter-body blockquote p {
  margin: 0 0 0.5em;
  text-indent: 0;
}

.chapter-body hr {
  width: 40%;
  margin: 1.8em auto;
  border: 0;
  border-top: 1px solid var(--line);
}

.chapter-body code {
  padding: 0.1em 0.35em;
  border-radius: 3px;
  background: var(--mark);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.92em;
}

.chapter-empty {
  color: var(--muted);
}

@media (min-width: 40em) {
  body {
    font-size: 18px;
  }

  .wrap {
    padding-top: 2.5rem;
  }
}

@media print {
  .chapter-nav {
    display: none;
  }

  body {
    background: #fff;
    color: #000;
  }
}
`

// ---- 发布物白名单校验(严格允许清单) ---------------------------------------

/** 章节页文件名是否为本工具生成物(导出、清理、校验三处共用同一口径,杜绝口径漂移)。 */
export function isGeneratedChapterPageName(name: string): boolean {
  return CHAPTER_PAGE_PATTERN.test(name)
}

/** 顶层文件名**形状**是否在白名单内(`index.html` / `style.css` / `manifest.json` / 封面 / `*.epub`)。 */
export function isAllowedRootFileName(name: string): boolean {
  const lower = name.toLowerCase()
  return (
    ALLOWED_ROOT_FILES.includes(lower) ||
    ALLOWED_COVER_PATTERN.test(lower) ||
    ALLOWED_EPUB_PATTERN.test(lower)
  )
}

/** 顶层文件名是不是 EPUB(M4 Task 2 评审 P2:这一类有**额外的登记要求**,见 auditExportDir)。 */
export function isEpubFileName(name: string): boolean {
  return ALLOWED_EPUB_PATTERN.test(name.toLowerCase())
}

/**
 * 读 `outDir/manifest.json` 里**已登记**的顶层文件名(全小写;M4 Task 2 评审 P2)。
 *
 * 口径(全部朝"安全方向"收敛 —— 读不出登记 = 没有任何文件被登记):
 * - 文件不存在 / 读失败 → 空集合(**没有 manifest 时 epub 一律拒绝**);
 * - JSON 解析失败 / 不是对象 / `files` 不是数组 → 空集合(容忍坏清单,不让整个审计抛异常);
 * - `generator` 不是本工具(`EXPORT_MANIFEST_GENERATOR`)→ 空集合:只有**本工具写的**清单才算登记凭据;
 * - 只认**顶层**名字:条目里带路径分隔符的(如 `chapters/001.html`)只按整串登记,
 *   因此登记 `chapters/书.epub` **不会**顺带放行顶层的 `书.epub`;
 * - 大小写不敏感(与 Windows 文件系统的实际行为一致)。
 *
 * 残留边界(如实说明):清单是**本地文件**,用户把它手改成登记某本 epub 即可放行 —— 这属于
 * "用户显式声明该文件可发布"(与自己在弹窗里确认的语义一致),不在本闸门要防的**静默**通路内。
 */
async function readRegisteredRootFiles(outDir: string): Promise<Set<string>> {
  const raw = await readFile(join(outDir, EXPORT_MANIFEST_FILE), 'utf8').catch(() => null)
  if (raw === null) return new Set()
  const out = new Set<string>()
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return out
    const manifest = parsed as { generator?: unknown; files?: unknown }
    if (manifest.generator !== EXPORT_MANIFEST_GENERATOR) return out
    if (!Array.isArray(manifest.files)) return out
    for (const item of manifest.files) {
      if (typeof item !== 'object' || item === null) continue
      const name = (item as { file?: unknown }).file
      if (typeof name === 'string' && name !== '') out.add(name.toLowerCase())
    }
  } catch {
    return new Set() // 坏 JSON:按"没有任何登记"处理(审计本身不因清单损坏而失败)
  }
  return out
}

/** 违规项的**中文原因**(只影响报错文案,不影响判不判违规 —— 判据永远是「在不在允许清单里」)。 */
function violationReason(opts: { name: string; isDir: boolean; inChapters: boolean }): string {
  const lower = opts.name.toLowerCase()
  if (FORBIDDEN_DIR_NAMES.includes(lower)) return opts.isDir ? '私密目录' : '私密文件'
  if (opts.isDir) return '非本工具生成的目录'
  if (FORBIDDEN_FILE_EXTENSIONS.some((ext) => lower.endsWith(ext))) return 'Markdown 原稿'
  if (FORBIDDEN_FILE_NAMES.includes(lower)) return '私有配置'
  if (opts.inChapters && lower.endsWith('.html')) return '非本工具生成的章节页'
  if (lower.startsWith('.')) return '隐藏文件'
  return '非本工具生成的文件'
}

/**
 * 清理陈旧章节页(**镜像语义的收敛版**):只删 `chapters/` 下**匹配本工具生成模式**
 * (`CHAPTER_PAGE_PATTERN` = `{3 位数字}.html`)且不在本次产物集合里的页面。
 * 目录里其他任何东西一律不碰 —— 非本工具生成的文件早在写盘前就被 `assertExportClean` 拦下,
 * 根本走不到这里;真被并发塞进来也只「放行不删」,绝不静默删除别人的文件。
 */
async function pruneStaleChapterPages(dir: string, keep: ReadonlySet<string>): Promise<string[]> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const removed: string[] = []
  for (const entry of entries) {
    if (entry.isDirectory()) continue
    if (!isGeneratedChapterPageName(entry.name)) continue // 非我方命名:不删(白名单已判它违规)
    if (keep.has(entry.name)) continue
    await rm(join(dir, entry.name), { force: true })
    removed.push(entry.name)
  }
  return removed
}

/** `auditExportDir` / `assertExportClean` 的选项。 */
export interface ExportAuditOptions {
  /** 文本扫描的单个文件大小上限(缺省 4 MiB;单测用小值覆盖「超限跳过」分支)。 */
  maxScanBytes?: number
  /**
   * **登记在册**的顶层文件名(M4 Task 2 评审 P2;大小写不敏感)。
   * 缺省 = 读 `outDir/manifest.json`(见 `readRegisteredRootFiles`);
   * **仅供 `exportBook` 在删掉旧 `manifest.json` 之后自查时显式传回**(值必须取自同一目录、
   * 删之前读到的同一份清单)—— 其他调用点传它等于自行声明放行,不要这么做。
   */
  registeredFiles?: readonly string[]
}

/**
 * 白名单校验(**严格允许清单**):返回**违规项**(相对 outDir 的路径 + 中文原因);空数组 = 导出目录干净。
 * 口径:
 * - 顶层只放行 `index.html` / `style.css` / `manifest.json` / `cover.(png|jpg|jpeg|webp)` / `*.epub`
 *   (M4 Task 2 ①:EPUB 是本工具【导出 EPUB】的产物,可随站点一起分发);
 * - **顶层 epub 还要"已在登记清单里"**(M4 Task 2 评审 P2):形状对不算数 —— 文件名命中 `*.epub`
 *   但**未登记在 `outDir/manifest.json` 的 `files`** 时判违规(中文原因 `EPUB_UNREGISTERED_REASON`);
 *   无 manifest(或清单坏/非本工具生成)时**所有顶层 epub 一律拒绝**。判据见 `readRegisteredRootFiles`;
 * - `chapters/` 下只放行 `{3 位数字}.html`(本工具的章节页命名);`chapters/` 下的子目录一律违规;
 * - 其余顶层目录(除跳过项)一律违规,`.git` 整目录跳过(见 IGNORED_DIR_NAMES);
 * - 内容层(第二道):已放行的文本文件里出现 `apiKey` 字样同样判违规;
 *   单个文件超过 4 MiB 只做文件名校验不读内容;`.png/.jpg/.jpeg/.webp` 不做文本扫描。
 * 旧版是「窄黑名单」(只拦 `.md`/`.snapshots`/`_plan`/`settings.json`/含 `apiKey` 文本),
 * `.env`、`token.json`、`notes.txt`、`draft.markdown`、手写 `.html` 全部溜得过去 —— 现已改为允许清单。
 * @param opts.maxScanBytes 文本扫描上限(单测用小值覆盖「超限跳过」分支)
 * @param opts.registeredFiles 显式指定"登记在册"的顶层文件名(**仅供 `exportBook` 在删掉旧清单之后
 *   自查时传回**;其他调用点不要传,让审计器自己读 `outDir/manifest.json`)
 */
export async function auditExportDir(
  outDir: string,
  opts: ExportAuditOptions = {}
): Promise<string[]> {
  const limit = opts.maxScanBytes ?? DEFAULT_MAX_SCAN_BYTES
  const violations: string[] = []
  // M4 Task 2 评审 P2:顶层 epub 的放行凭据 = 登记清单。缺省读磁盘上的 manifest.json;
  // `exportBook` 在**删掉旧清单之后**自查时把同一份清单显式传回来(否则已登记的 epub 会被误拒)。
  const registered =
    opts.registeredFiles === undefined
      ? await readRegisteredRootFiles(outDir)
      : new Set(opts.registeredFiles.map((name) => name.toLowerCase()))

  /** 读目录;读不了(不存在/无权限)当空目录处理:没有内容就没有可泄漏的内容。 */
  const entriesOf = async (dir: string): Promise<Dirent[]> => {
    try {
      return await readdir(dir, { withFileTypes: true })
    } catch {
      return []
    }
  }

  /** 内容层(第二道):已放行的文本文件里出现 `apiKey` 字样照样判违规。 */
  const scanText = async (dir: string, name: string, rel: string): Promise<void> => {
    if (BINARY_FILE_EXTENSIONS.some((ext) => name.toLowerCase().endsWith(ext))) return
    const file = join(dir, name)
    if (limit > 0) {
      const size = await stat(file).then(
        (s) => s.size,
        () => null
      )
      if (size !== null && size > limit) return
    }
    const text = await readFile(file, 'utf8').catch(() => null)
    if (text !== null && FORBIDDEN_TEXT_PATTERN.test(text)) {
      violations.push(`${rel}(含 apiKey 文本)`)
    }
  }

  for (const entry of await entriesOf(outDir)) {
    const lower = entry.name.toLowerCase()
    if (entry.isDirectory()) {
      if (IGNORED_DIR_NAMES.includes(lower)) continue // .git:发布工作目录,跳过(不违规、也不清理)
      if (lower !== EXPORT_CHAPTER_DIR) {
        violations.push(
          `${entry.name}(${violationReason({ name: entry.name, isDir: true, inChapters: false })})`
        )
        continue
      }
      const chaptersDir = join(outDir, entry.name)
      for (const page of await entriesOf(chaptersDir)) {
        const rel = `${EXPORT_CHAPTER_DIR}/${page.name}`
        if (!page.isDirectory() && isGeneratedChapterPageName(page.name)) {
          await scanText(chaptersDir, page.name, rel)
          continue
        }
        violations.push(
          `${rel}(${violationReason({ name: page.name, isDir: page.isDirectory(), inChapters: true })})`
        )
      }
      continue
    }
    if (!isAllowedRootFileName(entry.name)) {
      violations.push(
        `${entry.name}(${violationReason({ name: entry.name, isDir: false, inChapters: false })})`
      )
      continue
    }
    // M4 Task 2 评审 P2:顶层 epub 的判据**不是文件名形状**,而是"已在登记清单里"(见本文件头与
    // ALLOWED_EPUB_PATTERN 注释)。未登记 → 中文拒绝(它不会出现在"先看清单"里,绝不能被
    // 裸 `git add -A` 顺手推上公开仓库)。
    if (isEpubFileName(entry.name) && !registered.has(lower)) {
      violations.push(`${entry.name}(${EPUB_UNREGISTERED_REASON})`)
      continue
    }
    await scanText(outDir, entry.name, entry.name)
  }

  return violations
}

/**
 * 断言导出目录可发布:命中严格允许清单之外的内容 → 抛**中文**错误并列出违规相对路径。
 * 调用点有三处:`exportBook` 写盘前(**尽早失败** —— 既不往误选的目录里喷站点文件,
 * 也不静默删除目录里已有的非本工具文件)、`exportBook` 写盘后(规格要求的完成后断言,
 * 该处必须把删掉旧清单前读到的登记名单显式传回,见 `ExportAuditOptions.registeredFiles`)、
 * 以及**发布链路的提交前**(`publishSite.publishPublic` ⓪/④,裸 `add -A` 的最后一道闸门)。
 */
export async function assertExportClean(
  outDir: string,
  opts: ExportAuditOptions = {}
): Promise<void> {
  const violations = await auditExportDir(outDir, opts)
  if (violations.length > 0) {
    throw new Error(
      `导出目录含非本工具生成的文件,请更换目录或清空后重试:${violations.join('、')};` +
        `本工具只生成 ${EXPORT_INDEX_FILE}、${EXPORT_CHAPTER_DIR}/001.html 这类章节页、` +
        `${EXPORT_STYLE_FILE}、${EXPORT_MANIFEST_FILE}、可选封面 cover.(png|jpg|jpeg|webp)` +
        `与可选 EPUB(*.epub,**仅限已登记在 ${EXPORT_MANIFEST_FILE} 里的本工具产物**)`
    )
  }
}

// ---- 导出入口 ---------------------------------------------------------------

/**
 * 导出一本书为只读站点。
 * 流程:读书 → 取章节(按 sortKey 升序)→ **写盘前先做允许清单校验**(outDir 里若有非本工具生成的
 * 文件则直接抛中文错误,一个字节都不写、也不删别人的文件)→ 渲染并落盘
 * (`style.css` / `index.html` / `chapters/{3 位数字}.html`)→ 清理**我方**陈旧产物
 * (上次遗留/被排除的章节页、过期 `manifest.json`)→ 写盘后再校验一次(规格要求的完成后断言)。
 * @returns { 文件:[index.html, ...各章, style.css](绝对路径), 章节数, 字数(非空白字符数,同全书口径) }
 * @throws 书不存在 / 章节编号重复(同一 sortKey 两个文件,写出来会互相覆盖 = 静默丢章)/
 *   章节编号不是 3 位数字(导出的页面名会过不了自己的允许清单)/ outDir 含非本工具生成的文件
 *   (含**未登记**的顶层 epub —— M4 Task 2 评审 P2)
 */
export async function exportBook(
  root: string,
  bookId: string,
  outDir: string,
  opts: ExportOptions = {}
): Promise<ExportResult> {
  const meta = await readBook(root, bookId)
  if (meta === null) throw new Error('书不存在')

  const all = await listChapters(root, bookId)
  const seen = new Map<string, string>()
  for (const c of all) {
    // 编号合法性:白名单只认 `chapters/{3 位数字}.html`(见 CHAPTER_PAGE_PATTERN)。编号不合法的章节
    // 会导出一个**自己都过不了校验**的页面名,还会被镜像清理当成陈旧产物 —— 所以在写盘前直接拒绝,
    // 并给出改法(手工塞进章节目录的怪名字文件是唯一可能触发的情况)。
    if (!CHAPTER_SORT_KEY_PATTERN.test(c.sortKey)) {
      throw new Error(
        `章节编号不是 3 位数字(${c.sortKey}):${c.id};` +
          '请把章节目录里的文件改成「001-标题.md」这样的名字后再导出'
      )
    }
    // 编号唯一性:章节页名 = `{sortKey}.html`,两个章节同 sortKey 必然互相覆盖(静默丢章)→ 直接拒绝
    const hit = seen.get(c.sortKey)
    if (hit !== undefined) {
      throw new Error(`章节编号重复(${c.sortKey}):${hit} 与 ${c.id},发布前请先改名区分`)
    }
    seen.set(c.sortKey, c.id)
  }

  const exclude = new Set(opts.excludeSortKeys ?? [])
  const chapters: ExportedChapter[] = []
  let words = 0
  for (const c of all) {
    if (exclude.has(c.sortKey)) continue
    // 单章读取失败(并发被删等)按空正文导出,不拖垮整次导出
    const md = await readChapter(root, bookId, c.id).catch(() => '')
    words += wordCount(md)
    const pageName = `${chapterFileName(c.sortKey)}.html`
    chapters.push({
      sortKey: c.sortKey,
      title: c.title,
      file: `${EXPORT_CHAPTER_DIR}/${pageName}`,
      pageName,
      bodyHtml: renderMarkdown(md)
    })
  }

  // 写盘前先验一次:outDir 若误选(如直接指到书库/书目录)、或目录里混着非本工具生成的文件
  // (手放的 about.html、notes.txt、.env…),这里就拦下 —— 既不喷站点文件,也不删别人的文件
  //
  // M4 Task 2 评审 P2:顶层 epub 的放行凭据是**旧 manifest.json**(登记清单)。下面第 ⑧ 步会把它
  // 删掉,故**先在这里取下来**,收尾自查时显式传回 —— 否则"已登记的 epub"会在自查里变成"未登记"
  // 而被误拒(把一次合法导出判成违规)。
  const 登记文件 = await readRegisteredRootFiles(outDir)
  await assertExportClean(outDir)

  const chaptersDir = join(outDir, EXPORT_CHAPTER_DIR)
  await mkdir(chaptersDir, { recursive: true })
  const styleFile = join(outDir, EXPORT_STYLE_FILE)
  const indexFile = join(outDir, EXPORT_INDEX_FILE)
  await writeFile(styleFile, STYLE_CSS, 'utf8')
  await writeFile(indexFile, renderIndexPage(meta, chapters), 'utf8')

  const chapterFiles: string[] = []
  for (let i = 0; i < chapters.length; i++) {
    const c = chapters[i]
    const file = join(chaptersDir, c.pageName)
    await writeFile(
      file,
      renderChapterPage({
        bookTitle: meta.title,
        sortKey: c.sortKey,
        title: c.title,
        bodyHtml: c.bodyHtml,
        prevPage: i > 0 ? chapters[i - 1].pageName : null,
        nextPage: i + 1 < chapters.length ? chapters[i + 1].pageName : null
      }),
      'utf8'
    )
    chapterFiles.push(file)
  }

  // 镜像语义(收敛版):本次没导出的**我方**章节页删掉(上次遗留 / 已删章节 / 本次被排除);
  // 目录里非本工具生成的东西一个都不动(它们早在写盘前就被上面的校验拦下了)
  await pruneStaleChapterPages(chaptersDir, new Set(chapters.map((c) => c.pageName)))
  // 过期的 manifest.json 一并清掉:它描述的是上一次的站点结构,留着会与本次导出物自相矛盾
  await rm(join(outDir, EXPORT_MANIFEST_FILE), { force: true })

  // 收尾自查:登记名单用**删清单之前**读到的那一份(见上面 登记文件 的说明)
  await assertExportClean(outDir, { registeredFiles: [...登记文件] })
  return {
    文件: [indexFile, ...chapterFiles, styleFile],
    章节数: chapters.length,
    字数: words
  }
}
