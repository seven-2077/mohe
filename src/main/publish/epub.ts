// EPUB3 导出(M3 Task 5):把一本书打成标准 EPUB3 包(**零新增依赖**)。
//
// 容器三层(OCF 规定,顺序**不是**装饰):
//   mimetype                       → 固定 20 字节 `application/epub+zip`,**首条目且 STORED(不压缩)**
//   META-INF/container.xml         → 指向 OPF 的 rootfile
//   OEBPS/content.opf              → EPUB3 package(metadata / manifest / spine)
//   OEBPS/nav.xhtml                → EPUB3 导航目录(manifest 里 properties="nav")
//   OEBPS/chapters/{sortKey}.xhtml → 各章正文(spine 顺序 = 章节序)
//   OEBPS/style.css                → 阅读排版(由站点 CSS 派生,见 epubStyleCss)
//
// 复用与取舍:
// 1) 容器复用 Task 3 的自研 ZIP(`zip.ts`):它以 `sort:false` 支持**保持条目顺序**,默认 STORED
//    —— 恰好满足 OCF 对 mimetype 的两条硬约束(第一个文件、不压缩),因此**不需要**给 zip.ts 加
//    DEFLATE 分支(那会改动既有读取器「只支持 STORED」的契约与其破坏性测试)。
//    代价:整包不压缩(同类成品通常小 3 倍左右),见报告「担忧」。
// 2) 复用 Task 2 的自研 Markdown → HTML 转换器(`markdown.ts`)。它的输出**本来就是 XHTML 合法**的:
//    空元素自带斜杠(`<br />` / `<hr />`)、属性一律双引号、实体只用 XML 预定义的那 5 个
//    (`&amp; &lt; &gt; &quot; &#39;`)。EPUB 层仍然再叠一层**幂等**的补正(`xhtmlFragment`),
//    作为「将来有人改转换器」时的纵深防御:补正对现有输出**零改动**(有测试证明)。
// 3) 站点样式(`exporter.STYLE_CSS`)不直接塞进 EPUB:CSS 变量、`prefers-color-scheme`、
//    宽度/打印媒体查询与固定 px 字号在分页阅读器上要么无效、要么反过来覆盖用户清空的主题设置。
//    `epubStyleCss` 以**程序化派生**(而非抄一份)保留排版(行高 / 段首缩进 / 引用 / 分隔线),
//    并显式削掉不兼容部分,避免两处手工漂移。
//
// 标识与可复现性:dc:identifier = 由 bookId 派生的**确定性 UUID**(同一本书每次导出一致),
// dcterms:modified 与 zip 条目时间同源(注入时钟)→ 同一本书同一时刻重复导出**逐字节一致**,
// 且目标文件同名覆盖(EPUB 是可从书稿随时重建的派生物,不做 `-2` 堆积)。
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { listChapters, readBook, readChapter, wordCount } from '../domain/library'
import { CHAPTER_SORT_KEY_PATTERN, STYLE_CSS, chapterHeading } from './exporter'
import { escapeHtml, renderMarkdown } from './markdown'
import { safeFileStem } from './privatePack'
import { writeZip } from './zip'

/** OCF 规定的 mimetype 内容(**固定 20 字节**,末尾没有换行)。 */
export const EPUB_MIMETYPE = 'application/epub+zip'
export const EPUB_CONTAINER_PATH = 'META-INF/container.xml'
export const EPUB_OPF_PATH = 'OEBPS/content.opf'
export const EPUB_NAV_PATH = 'OEBPS/nav.xhtml'
export const EPUB_STYLE_PATH = 'OEBPS/style.css'
/** 章节正文所在的包内目录(`OEBPS/chapters/{sortKey}.xhtml`)。 */
export const EPUB_CHAPTER_DIR = 'OEBPS/chapters'
/** OPF 里 dc:identifier 的 id(unique-identifier 指向它)。 */
export const EPUB_IDENTIFIER_ID = 'bookid'
/** 缺省语言(中文书;可由 opts.language 覆盖)。 */
export const EPUB_DEFAULT_LANGUAGE = 'zh'
/** XML 声明(每个 XML/XHTML 文件都必须顶格第一行,前面不能有空行 —— 否则解析器直接报错)。 */
const XML_DECLARATION = '<?xml version="1.0" encoding="utf-8"?>'
/**
 * XHTML 内容文档的 HTML5 doctype:XML 语法下 `<!DOCTYPE html>`(无外部子集)合法、不触发任何取网,
 * 主流阅读器与校验器都按「标准模式」解析;缺了它老阅读器可能退回怪异模式。
 * 只加在**内容文档**(nav / 章节页)上;OPF 与 container.xml 是 plist XML,不带 doctype。
 */
const HTML5_DOCTYPE = '<!DOCTYPE html>'

/** 一个待写入包的条目(顺序 = 写入顺序 = 包内顺序)。 */
export interface EpubEntry {
  name: string
  data: Buffer
}

/** 一个待渲染的章节(已读出的正文 Markdown 与字数)。 */
export interface EpubChapter {
  sortKey: string
  title: string
  /** 原始 Markdown(转 XHTML 在渲染层完成) */
  markdown: string
  wordCount: number
}

export interface EpubOptions {
  /** 时钟注入(缺省 `Date.now`):决定 dcterms:modified 与 zip 条目时间 */
  now?: () => number
  /** 排除的章节 sortKey(与导出器/发布清单同口径) */
  excludeSortKeys?: readonly string[]
  /** dc:language(缺省 `zh`) */
  language?: string
}

/** `exportEpub` 的返回契约(计划要求 `{ 路径, 章节数 }`,这里补上 UI 要展示的规模信息)。 */
export interface EpubResult {
  /** 生成的 .epub 绝对路径(同名覆盖) */
  路径: string
  文件名: string
  章节数: number
  字数: number
  字节数: number
  /** 包内条目名(**写入顺序**:mimetype 一定在第一个) */
  条目: string[]
  /** OPF 里的 dc:identifier(urn:uuid:…,由 bookId 确定性派生) */
  标识: string
}

// ---- 标识与时间 --------------------------------------------------------------

/**
 * 由 bookId 派生**确定性 UUID**(RFC 4122 变体 + 版本位按 v5 形态)。
 * 不引 uuid 依赖,也不用随机数 —— 随机会让「重复导出逐字节一致」永远做不到,
 * 而一本书的 dc:identifier 本来就该在多次导出之间保持稳定(阅读器据此认作同一本书)。
 */
export function bookUuid(bookId: string): string {
  const digest = createHash('sha256').update(`ai-writing-assistant:book:${bookId}`, 'utf8').digest()
  const bytes = Buffer.from(digest.subarray(0, 16))
  bytes[6] = (bytes[6] & 0x0f) | 0x50 // 版本 5(名字空间哈希,形态一致)
  bytes[8] = (bytes[8] & 0x3f) | 0x80 // RFC 4122 变体
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** dc:identifier 取值(`urn:uuid:…`)。 */
export function bookIdentifier(bookId: string): string {
  return `urn:uuid:${bookUuid(bookId)}`
}

/**
 * dcterms:modified 的规范形式 `CCYY-MM-DDThh:mm:ssZ`(**UTC、秒精度**)。
 * 毫秒必须去掉:OPF 的这个字段要求「必须与规范形状一致」,带 `.123` 会被校验器判为非法。
 */
export function modifiedStamp(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

// ---- XHTML 补正(纵深防御) ---------------------------------------------------

/** XHTML 空元素(`markdown.ts` 已按 `<br />` 输出;这里兜住手工/将来改动引入的写法)。 */
const VOID_TAGS: readonly string[] = ['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input']
/** XML 预定义实体 + 数字字符引用 —— 除此之外的 `&` 都是非法裸写。 */
const LEGAL_ENTITY_RE = /&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/

/**
 * 把 `&` 不在合法实体里的写法补成 `&amp;`(XHTML 里裸 `&` 是**致命错误**,解析直接中断)。
 * 只补不合法的那部分,已经是 `&amp;` / `&#39;` 的原样保留(对现有转换器输出是恒等变换)。
 */
function escapeBareAmpersands(html: string): string {
  let out = ''
  let i = 0
  while (i < html.length) {
    const amp = html.indexOf('&', i)
    if (amp < 0) {
      out += html.slice(i)
      break
    }
    out += html.slice(i, amp)
    const rest = html.slice(amp)
    const legal = LEGAL_ENTITY_RE.exec(rest)
    if (legal !== null && legal.index === 0) {
      out += legal[0]
      i = amp + legal[0].length
    } else {
      out += '&amp;'
      i = amp + 1
    }
  }
  return out
}

/** 非空元素一律自闭合(`<br>` → `<br />`;已自闭合的不会被二次改动,属性空白归一)。 */
function closeVoidTags(html: string): string {
  let out = html
  for (const tag of VOID_TAGS) {
    out = out.replace(new RegExp(`<${tag}(\\s[^>]*?)?>`, 'gi'), (_m, attrs: string | undefined) => {
      const a = (attrs ?? '').replace(/\/\s*$/, '').trim()
      return a === '' ? `<${tag} />` : `<${tag} ${a} />`
    })
  }
  return out
}

/**
 * XHTML 片段补正(幂等):空元素自闭合 + 裸 `&` 补转义。
 * 入参是 `renderMarkdown` 的产物时是**恒等变换**(测试 `xhtmlFragment(renderMarkdown(md)) ===
 * renderMarkdown(md)` 守着这一点),所以它是安全网而不是「顺手改正文」。
 */
export function xhtmlFragment(html: string): string {
  return escapeBareAmpersands(closeVoidTags(html))
}

// ---- 各文件的渲染(纯函数) --------------------------------------------------

/** `META-INF/container.xml`:唯一职责是指出 OPF 在哪(OCF 规定路径固定)。 */
export function renderContainerXml(): string {
  return [
    XML_DECLARATION,
    '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">',
    '  <rootfiles>',
    `    <rootfile full-path="${EPUB_OPF_PATH}" media-type="application/oebps-package+xml" />`,
    '  </rootfiles>',
    '</container>',
    ''
  ].join('\n')
}

/** XHTML 页头(字符集 / 视口 / 标题 / 样式表链接)。 */
function xhtmlHead(title: string, cssHref: string): string[] {
  return [
    '<head>',
    '  <meta charset="utf-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
    `  <title>${escapeHtml(title)}</title>`,
    `  <link rel="stylesheet" type="text/css" href="${cssHref}" />`,
    '</head>'
  ]
}

/** 单章 XHTML 正文页(`OEBPS/chapters/{sortKey}.xhtml`)。 */
export function renderChapterXhtml(input: {
  bookTitle: string
  sortKey: string
  title: string
  /** 正文 Markdown(本函数内转 XHTML 片段) */
  markdown: string
  language: string
}): string {
  const heading = chapterHeading(input.sortKey, input.title)
  const body = xhtmlFragment(renderMarkdown(input.markdown)).trim()
  const lang = escapeHtml(input.language)
  return [
    XML_DECLARATION,
    HTML5_DOCTYPE,
    `<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="${lang}" lang="${lang}">`,
    ...xhtmlHead(`${heading} · ${displayTitle(input.bookTitle)}`, '../style.css'),
    '<body class="page-chapter">',
    '  <section class="chapter">',
    `    <h1 class="chapter-title">${escapeHtml(heading)}</h1>`,
    '    <div class="chapter-body">',
    ...(body === ''
      ? ['      <p class="chapter-empty">(本章暂无正文)</p>']
      : body.split('\n').map((l) => `      ${l}`)),
    '    </div>',
    '  </section>',
    '</body>',
    '</html>',
    ''
  ].join('\n')
}

/**
 * 导航目录(`OEBPS/nav.xhtml`)。
 * EPUB3 要求:manifest 里带 `properties="nav"` 的 XHTML 文档,内含一个 `epub:type="toc"` 的 `<nav>`
 * 与**至少一个** `<li>`(空 `<ol>` 过不了内容模型)。零章书没有可链接的正文文档,
 * 这里给一段 `<p>` 占位而不是留一个空的 `<ol>`(见 `exportEpub` 的空书口径)。
 */
export function renderNavXhtml(input: {
  bookTitle: string
  language: string
  chapters: readonly { sortKey: string; title: string; href: string }[]
}): string {
  const lang = escapeHtml(input.language)
  const toc: string[] = []
  if (input.chapters.length === 0) {
    toc.push('      <p class="nav-empty">(本书暂无章节)</p>')
  } else {
    toc.push('      <ol>')
    for (const c of input.chapters) {
      toc.push(
        `        <li><a href="${escapeHtml(c.href)}">` +
          `${escapeHtml(chapterHeading(c.sortKey, c.title))}</a></li>`
      )
    }
    toc.push('      </ol>')
  }
  return [
    XML_DECLARATION,
    HTML5_DOCTYPE,
    `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"` +
      ` xml:lang="${lang}" lang="${lang}">`,
    ...xhtmlHead('目录', 'style.css'),
    '<body class="page-nav">',
    `  <nav epub:type="toc" id="toc">`,
    '    <h1 class="nav-title">目录</h1>',
    ...toc,
    '  </nav>',
    `  <p class="nav-book">${escapeHtml(displayTitle(input.bookTitle))}</p>`,
    '</body>',
    '</html>',
    ''
  ].join('\n')
}

/**
 * EPUB3 package(`OEBPS/content.opf`):
 * metadata 必备四件套 dc:title / dc:language / dc:identifier / dcterms:modified,
 * manifest 列 nav(properties="nav") + css + 各章,spine 按**章节序**列 itemref。
 * 不发 NCX:EPUB3 里 NCX 只为兼容 EPUB2 阅读器而存在(3.3 已弃用),nav 文档才是规范要求的目录;
 * 因此 spine 上也不写 `toc` 属性(带它反而会被新校验器判为弃用)。
 */
export function renderContentOpf(input: {
  title: string
  language: string
  identifier: string
  modified: string
  genre?: string
  synopsis?: string
  chapters: readonly { sortKey: string; title: string }[]
}): string {
  const lang = escapeHtml(input.language)
  const meta: string[] = [
    `    <dc:title>${escapeHtml(displayTitle(input.title))}</dc:title>`,
    `    <dc:language>${lang}</dc:language>`,
    `    <dc:identifier id="${EPUB_IDENTIFIER_ID}">${escapeHtml(input.identifier)}</dc:identifier>`
  ]
  const genre = (input.genre ?? '').trim()
  if (genre !== '') meta.push(`    <dc:subject>${escapeHtml(genre)}</dc:subject>`)
  const synopsis = (input.synopsis ?? '').trim()
  if (synopsis !== '') meta.push(`    <dc:description>${escapeHtml(synopsis)}</dc:description>`)
  meta.push(
    `    <meta property="dcterms:modified" xmlns:dcterms="http://purl.org/dc/terms/">` +
      `${escapeHtml(input.modified)}</meta>`
  )

  const manifest: string[] = [
    '    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav" />',
    '    <item id="style" href="style.css" media-type="text/css" />'
  ]
  for (const c of input.chapters) {
    manifest.push(
      `    <item id="ch-${escapeHtml(c.sortKey)}" href="chapters/${escapeHtml(c.sortKey)}.xhtml"` +
        ' media-type="application/xhtml+xml" />'
    )
  }

  const spine = input.chapters.map((c) => `    <itemref idref="ch-${escapeHtml(c.sortKey)}" />`)

  return [
    XML_DECLARATION,
    `<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="${EPUB_IDENTIFIER_ID}" xml:lang="${lang}">`,
    '  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">',
    ...meta,
    '  </metadata>',
    '  <manifest>',
    ...manifest,
    '  </manifest>',
    '  <spine>',
    ...spine,
    '  </spine>',
    '</package>',
    ''
  ].join('\n')
}

// ---- 样式派生(站点 CSS → EPUB CSS) ---------------------------------------

/**
 * 分页阅读器上无效 / 会反过来覆盖用户主题的设置(整条声明丢弃,而不是留一个 var() 悬空引用):
 * - `text-size-adjust` / `word-break: break-word`:非标准或不兼容;
 * - `font-size: …px`:**锁死绝对字号**是最该剔除的一条 —— 阅读器的字号设置必须能生效,
 *   根字号改由下面的 EPUB 覆盖块用 `1em` 接管(rem/em 的相对字号保留)。
 */
const DROPPED_DECLARATIONS: readonly RegExp[] = [
  /text-size-adjust\s*:/i,
  /word-break\s*:\s*break-word/i,
  /font-size\s*:\s*[\d.]+px/i
]

/** 收集 `@media … { … }` 块的下标区间(brace 计数;CSS 里 `{}` 不会出现在字符串/注释中,够用)。 */
function mediaBlockRanges(css: string): [number, number][] {
  const ranges: [number, number][] = []
  const re = /@media[^{]*\{/g
  let m: RegExpExecArray | null
  while ((m = re.exec(css)) !== null) {
    let depth = 1
    let i = m.index + m[0].length
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth++
      else if (css[i] === '}') depth--
      i++
    }
    ranges.push([m.index, i])
    re.lastIndex = i
  }
  return ranges
}

/** 从 `:root` 块里取出 CSS 变量表(`--name: value;`),供 `var(--name)` 就地替换。 */
function cssVariables(css: string): Map<string, string> {
  const vars = new Map<string, string>()
  const root = /:root\s*\{([^}]*)\}/.exec(css)
  if (root === null) return vars
  const re = /(--[\w-]+)\s*:\s*([^;]+);/g
  let m: RegExpExecArray | null
  while ((m = re.exec(root[1])) !== null) vars.set(m[1], m[2].trim())
  return vars
}

/**
 * 站点 CSS → EPUB CSS(**派生**,不是第二份手写样式):
 * ① 删掉所有 `@media` 块(暗色主题 / 宽度断点 / 打印样式在分页阅读器上无效,留着只会制造
 *    「作者以为设了暗色」的错觉);
 * ② 把 `var(--x)` 就地替换成 `:root` 里的字面值(EPUB 阅读器对 CSS 变量的支持参差不齐,
 *    留 var() 会让主体颜色整条失效);
 * ③ 丢弃 `text-size-adjust` / `word-break: break-word` 之类不兼容或非标准声明;
 * ④ 追加 EPUB 专属覆盖:根字号用相对单位(不锁死 px,尊重阅读器字号设置)、去掉窄栏与内边距
 *    (分页阅读器自己管版心)。
 * 剩余排版口径(行高 1.85、段首缩进 2em、引用块、分隔线、行内代码)与站点**同源**,不会漂移。
 */
export function epubStyleCss(siteCss: string = STYLE_CSS): string {
  let css = siteCss
  // 先剔 @media(倒序删除,避免下标失效),再从剩下的 :root 取变量表
  for (const [start, end] of mediaBlockRanges(css).reverse())
    css = css.slice(0, start) + css.slice(end)
  const vars = cssVariables(css)
  css = css.replace(
    /var\((--[\w-]+)(?:\s*,[^)]*)?\)/g,
    (whole, name: string) => vars.get(name) ?? whole
  )
  css = css
    .split('\n')
    .filter((line) => !DROPPED_DECLARATIONS.some((re) => re.test(line)))
    .join('\n')

  return (
    css.trimEnd() +
    `

/* ---- EPUB 专属覆盖(分页阅读器) ---- */
html {
  font-size: 100%;
}

body {
  /* 不锁死 px 字号:阅读器的「字号」设置要能生效 */
  font-size: 1em;
  /* 阅读器自己管版心与背景;这里不设 background,避免覆盖用户的主题 */
  background: transparent;
}

.wrap {
  max-width: none;
  margin: 0;
  padding: 0;
}

.nav-title {
  font-size: 1.3em;
  margin: 0 0 0.75em;
}

.nav-empty,
.nav-book {
  color: #7a6f63;
}
`
  )
}

// ---- 打包 -------------------------------------------------------------------

function displayTitle(raw: string): string {
  const t = (raw ?? '').trim()
  return t === '' ? '未命名' : t
}

/** 章节正文页的包内路径。 */
export function epubChapterPath(sortKey: string): string {
  return `${EPUB_CHAPTER_DIR}/${sortKey}.xhtml`
}

export interface BuildEpubInput {
  bookId: string
  title: string
  genre?: string
  synopsis?: string
  language: string
  /** 导出时刻(ms):dcterms:modified 与 zip 条目时间同源 */
  now: number
  chapters: readonly EpubChapter[]
}

/**
 * 组装 EPUB 的**全部条目**(纯函数,不碰文件系统 —— 便于单测与复用)。
 * 顺序即包内顺序:`mimetype` 必须第一个(OCF),其余按 container → OPF → nav → 各章 → CSS。
 * 返回的 Buffer 用 `sort:false` 写入,故与这里的数组顺序完全一致。
 */
export function buildEpubEntries(input: BuildEpubInput): {
  entries: EpubEntry[]
  标识: string
  条目: string[]
} {
  const language = input.language.trim() === '' ? EPUB_DEFAULT_LANGUAGE : input.language.trim()
  const identifier = bookIdentifier(input.bookId)
  const navItems = input.chapters.map((c) => ({
    sortKey: c.sortKey,
    title: c.title,
    href: `chapters/${c.sortKey}.xhtml`
  }))

  const entries: EpubEntry[] = [
    { name: 'mimetype', data: Buffer.from(EPUB_MIMETYPE, 'utf8') },
    { name: EPUB_CONTAINER_PATH, data: Buffer.from(renderContainerXml(), 'utf8') },
    {
      name: EPUB_OPF_PATH,
      data: Buffer.from(
        renderContentOpf({
          title: input.title,
          language,
          identifier,
          modified: modifiedStamp(input.now),
          genre: input.genre,
          synopsis: input.synopsis,
          chapters: input.chapters
        }),
        'utf8'
      )
    },
    {
      name: EPUB_NAV_PATH,
      data: Buffer.from(
        renderNavXhtml({ bookTitle: input.title, language, chapters: navItems }),
        'utf8'
      )
    }
  ]

  for (const c of input.chapters) {
    entries.push({
      name: epubChapterPath(c.sortKey),
      data: Buffer.from(
        renderChapterXhtml({
          bookTitle: input.title,
          sortKey: c.sortKey,
          title: c.title,
          markdown: c.markdown,
          language
        }),
        'utf8'
      )
    })
  }

  entries.push({ name: EPUB_STYLE_PATH, data: Buffer.from(epubStyleCss(), 'utf8') })
  return { entries, 标识: identifier, 条目: entries.map((e) => e.name) }
}

// ---- 导出入口 --------------------------------------------------------------

/**
 * 导出 EPUB3:`exportEpub(root, bookId, outDir, opts?) → { 路径, 章节数, … }`。
 * - 落盘 = `{outDir}/{书名}.epub`,**同名覆盖**(EPUB 是派生物;重复导出逐字节一致,不堆 `-2`);
 * - 不改书稿、不读 settings:`readBook` + `listChapters` + `readChapter` 三件套,与站点导出同源口径;
 * - 章节编号仍按导出器的白名单(3 位数字)与唯一性校验拦截(否则包内路径会互相覆盖);
 * - 错误一律中文原样抛出(书不存在 / 编号非法 / 编号重复 / 目录不可写)。
 * @throws 书不存在 / 章节编号非法或重复 / outDir 不可写
 */
export async function exportEpub(
  root: string,
  bookId: string,
  outDir: string,
  opts: EpubOptions = {}
): Promise<EpubResult> {
  const meta = await readBook(root, bookId)
  if (meta === null) throw new Error('书不存在')

  const all = await listChapters(root, bookId)
  const seen = new Set<string>()
  for (const c of all) {
    if (!CHAPTER_SORT_KEY_PATTERN.test(c.sortKey)) {
      throw new Error(
        `章节编号不是 3 位数字(${c.sortKey}):${c.id};` +
          '请把章节目录里的文件改成「001-标题.md」这样的名字后再导出'
      )
    }
    if (seen.has(c.sortKey)) throw new Error(`章节编号重复(${c.sortKey}),EPUB 导出前请先改名区分`)
    seen.add(c.sortKey)
  }

  const exclude = new Set(opts.excludeSortKeys ?? [])
  const chapters: EpubChapter[] = []
  let words = 0
  for (const c of all) {
    if (exclude.has(c.sortKey)) continue
    const markdown = await readChapter(root, bookId, c.id).catch(() => '')
    const n = wordCount(markdown)
    words += n
    chapters.push({ sortKey: c.sortKey, title: c.title, markdown, wordCount: n })
  }

  const now = (opts.now ?? Date.now)()
  const built = buildEpubEntries({
    bookId: meta.id,
    title: meta.title,
    genre: meta.genre,
    synopsis: meta.synopsis,
    language: opts.language ?? EPUB_DEFAULT_LANGUAGE,
    now,
    chapters
  })

  // 顺序硬约束:mimetype 必须是包内第一个条目 → `sort:false`(默认按名排序会把 META-INF/... 排到前面)
  const buf = writeZip(built.entries, { mtime: new Date(now), sort: false })

  await mkdir(outDir, { recursive: true })
  const 文件名 = `${safeFileStem(meta.title)}.epub`
  const 路径 = join(outDir, 文件名)
  await writeFile(路径, buf)

  return {
    路径,
    文件名,
    章节数: chapters.length,
    字数: words,
    字节数: buf.byteLength,
    条目: built.条目,
    标识: built.标识
  }
}
