// publish/epub.ts 单测(M3 Task 5):EPUB3 导出。
//
// 覆盖:
// - 包内**条目顺序**:mimetype 必须是第一个文件(本地文件头偏移 0、文件名紧跟其后),随后是
//   META-INF/container.xml → OEBPS/content.opf → OEBPS/nav.xhtml → 各章 → style.css;
// - mimetype 内容恰为 `application/epub+zip`(20 字节)且**压缩方法 0(STORED)**;
// - container / OPF / nav / 章节页**XML 良构**(自带极简 XML 扫描器:标签栈、属性引号、裸 `&`);
//   关键节点用正则断言(unique-identifier、properties="nav"、spine 顺序 = 章节序、nav 链接顺序);
// - XHTML 合规:正文里的 `<script>` 被转义成文本、中文书名/章节标题 UTF-8 无乱码、
//   每个文件都以 `<?xml version="1.0" encoding="utf-8"?>` 顶格开头;
// - 边界:空书(0 章)/ 单章 / 排除章节 / 重复导出幂等(同名覆盖 + 逐字节一致)/ 书名含非法字符;
// - 纯函数:`bookUuid` 确定性、`modifiedStamp` 秒精度 UTC、`xhtmlFragment` 幂等补正、`epubStyleCss` 派生。
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createBook, createChapter, saveChapter } from '../../domain/library'
import { STYLE_CSS } from '../exporter'
import { renderMarkdown } from '../markdown'
import {
  EPUB_CONTAINER_PATH,
  EPUB_MIMETYPE,
  EPUB_NAV_PATH,
  EPUB_OPF_PATH,
  EPUB_STYLE_PATH,
  bookIdentifier,
  bookUuid,
  buildEpubEntries,
  epubChapterPath,
  epubStyleCss,
  exportEpub,
  modifiedStamp,
  renderChapterXhtml,
  renderContainerXml,
  renderContentOpf,
  renderNavXhtml,
  xhtmlFragment
} from '../epub'
import { ZIP_METHOD_STORE, readZipEntries, readZipEntryData } from '../zip'

let root: string
let outDir: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'epub-root-'))
  outDir = await mkdtemp(join(tmpdir(), 'epub-out-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
  await rm(outDir, { recursive: true, force: true })
})

/** 固定时钟:本地 2026-09-05 12:34:56 → dcterms:modified 与 zip 时间同源(可复现)。 */
const NOW = new Date(2026, 8, 5, 12, 34, 56).getTime()
const 书名 = '测试书'

async function 建书(
  chapters: { title: string; body: string }[] = [],
  book: { title?: string; genre?: string; synopsis?: string } = {}
): Promise<string> {
  const meta = await createBook(root, {
    title: book.title ?? 书名,
    genre: book.genre ?? '奇幻',
    synopsis: book.synopsis ?? '雪原上的故事。'
  })
  for (const c of chapters) {
    const info = await createChapter(root, meta.id, c.title)
    await saveChapter(root, meta.id, info.id, c.body)
  }
  return meta.id
}

/** 解包:返回**包内顺序**的条目名与「条目名 → 数据」(读取器自带 CRC32 与长度校验)。 */
function 解包(buf: Uint8Array): { 顺序: string[]; 条目: Map<string, Buffer> } {
  const 顺序: string[] = []
  const 条目 = new Map<string, Buffer>()
  for (const e of readZipEntries(buf)) {
    顺序.push(e.name)
    条目.set(e.name, readZipEntryData(buf, e))
  }
  return { 顺序, 条目 }
}

const 文本 = (m: Map<string, Buffer>, name: string): string => m.get(name)!.toString('utf8')

// ---- 极简 XML 良构校验(测试用,不引依赖) -----------------------------------

/**
 * 扫描式 XML 检查:① 标签必须成对/自闭合;② 属性必须双引号;③ 文本节点不能有裸 `&`。
 * 我们的生成物里属性值经过 escapeHtml(`>` 已变 `&gt;`),故「下一个 `>`」一定是标签结尾。
 */
function parseXml(src: string): { root: string; 标签: string[] } {
  const stack: string[] = []
  const 标签: string[] = []
  const checkText = (text: string): void => {
    const bare = /&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.exec(text)
    if (bare !== null) throw new Error(`文本节点里有裸 &(${text.slice(0, 40)}…)`)
  }
  let i = 0
  while (i < src.length) {
    const lt = src.indexOf('<', i)
    if (lt < 0) {
      checkText(src.slice(i))
      break
    }
    checkText(src.slice(i, lt))
    if (src.startsWith('<?', lt)) {
      const end = src.indexOf('?>', lt)
      if (end < 0) throw new Error('XML 声明未闭合')
      i = end + 2
      continue
    }
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt)
      if (end < 0) throw new Error('注释未闭合')
      i = end + 3
      continue
    }
    if (src.startsWith('<!DOCTYPE', lt)) {
      const end = src.indexOf('>', lt)
      if (end < 0) throw new Error('DOCTYPE 未闭合')
      i = end + 1
      continue
    }
    const end = src.indexOf('>', lt)
    if (end < 0) throw new Error('标签未闭合')
    const inner = src.slice(lt + 1, end)
    if (inner.startsWith('/')) {
      const name = inner.slice(1).trim()
      const open = stack.pop()
      if (open !== name) throw new Error(`标签不匹配:期望 </${open}> 实得 </${name}>`)
      i = end + 1
      continue
    }
    const selfClosing = inner.endsWith('/')
    const body = selfClosing ? inner.slice(0, -1) : inner
    const name = /^([A-Za-z_:][\w:.-]*)/.exec(body)?.[1]
    if (name === undefined) throw new Error(`标签名非法:<${inner}>`)
    const rest = body.slice(name.length).replace(/\s+[\w:.-]+\s*=\s*"[^"]*"/g, '')
    if (rest.trim() !== '') throw new Error(`属性必须用双引号:<${inner}>`)
    if (!selfClosing) stack.push(name)
    标签.push(name)
    i = end + 1
  }
  if (stack.length > 0) throw new Error(`标签未闭合:${stack.join('、')}`)
  if (标签.length === 0) throw new Error('没有任何元素')
  return { root: 标签[0], 标签 }
}

/** 断言「文件以 XML 声明顶格开头 + XML 良构 + 根元素正确」。 */
function 断言良构(src: string, rootName: string): void {
  expect(src.startsWith('<?xml version="1.0" encoding="utf-8"?>')).toBe(true)
  expect(parseXml(src).root).toBe(rootName)
}

/** 从 OPF 里按出现顺序取出 spine 的 idref(= 章节序)。 */
function spineOrder(opf: string): string[] {
  return [...opf.matchAll(/<itemref idref="([^"]*)"\s*\/>/g)].map((m) => m[1])
}

/** 从 nav.xhtml 里按出现顺序取出链接目标(= 目录顺序)。 */
function navHrefs(nav: string): string[] {
  return [...nav.matchAll(/<a href="([^"]*)"/g)].map((m) => m[1])
}

const 三章 = [
  { title: '雪山之下', body: '天还没亮,风就从垭口翻了过来。\n\n他摸了摸怀里的**骨哨**。' },
  { title: '雪谷', body: '# 谷口\n\n石头上刻着一行字。\n\n<script>alert(1)</script>\n\nA & B < C' },
  { title: '雪线', body: '收尾。\n\n*轻轻地*,他把哨子放回原处。' }
]

// ---- 纯函数 -----------------------------------------------------------------

describe('bookUuid / bookIdentifier / modifiedStamp', () => {
  it('同一 bookId 恒定、不同 bookId 不同,且是 RFC 4122 形状(v5)', () => {
    const a = bookUuid('测试书')
    const b = bookUuid('测试书')
    const c = bookUuid('另一本')
    expect(a).toBe(b)
    expect(a).not.toBe(c)
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(bookIdentifier('测试书')).toBe(`urn:uuid:${a}`)
  })

  it('modifiedStamp:UTC、秒精度(去掉毫秒)、以 Z 结尾', () => {
    expect(modifiedStamp(Date.UTC(2026, 8, 5, 4, 34, 56, 789))).toBe('2026-09-05T04:34:56Z')
    expect(modifiedStamp(NOW)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
  })
})

describe('xhtmlFragment:对现有转换器输出是恒等,对非 XHTML 写法才补正', () => {
  const md = `# 小标题

第一段,含**粗体**与*斜体*与 \`code\`,
这一行与上一行之间是单换行(渲染成 br 空标签)。

> 引用一行

---

A & B < C,他"说"了'一句'。
`

  it('renderMarkdown 的输出已合法 → 补正后逐字符不变(幂等)', () => {
    const html = renderMarkdown(md)
    expect(html).toContain('<br />')
    expect(xhtmlFragment(html)).toBe(html)
    expect(xhtmlFragment(xhtmlFragment(html))).toBe(html)
  })

  it('空标签补自闭合、裸 & 补转义;已有实体不动', () => {
    expect(xhtmlFragment('<p>a<br>b</p>')).toBe('<p>a<br />b</p>')
    expect(xhtmlFragment('<p>a<hr></p>')).toBe('<p>a<hr /></p>')
    expect(xhtmlFragment('<p>A & B</p>')).toBe('<p>A &amp; B</p>')
    expect(xhtmlFragment('<p>A &amp; B &#39;x&#39;</p>')).toBe('<p>A &amp; B &#39;x&#39;</p>')
    expect(xhtmlFragment('<p>&lt;script&gt;</p>')).toBe('<p>&lt;script&gt;</p>')
  })
})

describe('epubStyleCss:从站点 CSS 派生,削掉分页阅读器不兼容的部分', () => {
  const css = epubStyleCss()

  it('没有 CSS 变量 / 媒体查询 / 外链(值已就地字面化)', () => {
    expect(css).not.toContain('var(')
    expect(css).not.toContain('@media')
    expect(css).not.toContain('url(')
    expect(css).not.toContain('@import')
    expect(css).not.toContain('http')
    // :root 里的颜色被替换成字面值(暗色主题整块随 @media 一起消失)
    expect(css).toContain('#241f1a')
    expect(css).not.toContain('#e8e4dd')
  })

  it('保留阅读排版口径(行高 / 段首缩进 / 引用 / 分隔线 / 行内代码)', () => {
    expect(css).toContain('line-height: 1.85')
    expect(css).toContain('text-indent: 2em')
    expect(css).toContain('.chapter-body blockquote')
    expect(css).toContain('.chapter-body hr')
    expect(css).toContain('.chapter-body code')
  })

  it('丢掉不兼容的声明,改用相对字号(不锁死 px,不覆盖阅读器主题)', () => {
    expect(css).not.toContain('text-size-adjust')
    expect(css).not.toContain('word-break: break-word')
    expect(css).toContain('font-size: 1em')
    expect(css).toContain('background: transparent')
    expect(css).not.toContain('font-size: 17px')
  })

  it('纯函数:同一输入两次派生结果一致;自定义 CSS 也能正确内联变量', () => {
    expect(epubStyleCss()).toBe(css)
    const custom = epubStyleCss(
      ':root {\n  --c: #123456;\n}\n\n@media screen and (min-width: 40em) {\n  body { color: var(--c); }\n}\n\np {\n  color: var(--c);\n}\n'
    )
    expect(custom).toContain('color: #123456')
    expect(custom).not.toContain('@media')
    expect(custom).not.toContain('var(')
    expect(epubStyleCss(STYLE_CSS)).toBe(css)
  })
})

// ---- 渲染层(纯函数) ---------------------------------------------------------

describe('渲染层:container / OPF / nav / 章节页', () => {
  it('container.xml 指向 OEBPS/content.opf,且 XML 良构', () => {
    const xml = renderContainerXml()
    断言良构(xml, 'container')
    expect(xml).toContain(
      '<rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml" />'
    )
  })

  it('OPF:metadata 四件套 + manifest(nav 带 properties) + spine 顺序 = 章节序', () => {
    const opf = renderContentOpf({
      title: '雪&原<纪>',
      language: 'zh',
      identifier: 'urn:uuid:00000000-0000-5000-8000-000000000000',
      modified: '2026-09-05T04:34:56Z',
      genre: '奇幻',
      synopsis: '雪原上的故事。',
      chapters: [
        { sortKey: '001', title: '甲' },
        { sortKey: '002', title: '乙' },
        { sortKey: '003', title: '丙' }
      ]
    })
    断言良构(opf, 'package')
    expect(opf).toContain('version="3.0"')
    expect(opf).toContain('unique-identifier="bookid"')
    expect(opf).toContain('<dc:title>雪&amp;原&lt;纪&gt;</dc:title>')
    expect(opf).toContain('<dc:language>zh</dc:language>')
    expect(opf).toContain('<dc:identifier id="bookid">urn:uuid:')
    expect(opf).toContain('<dc:subject>奇幻</dc:subject>')
    expect(opf).toContain('<dc:description>雪原上的故事。</dc:description>')
    expect(opf).toContain('<meta property="dcterms:modified"')
    expect(opf).toContain('2026-09-05T04:34:56Z')
    expect(opf).toContain(
      '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav" />'
    )
    expect(opf).toContain('<item id="style" href="style.css" media-type="text/css" />')
    expect(opf).toContain('href="chapters/003.xhtml"')
    expect(spineOrder(opf)).toEqual(['ch-001', 'ch-002', 'ch-003'])
    // 不发 NCX:EPUB3 里 nav 文档才是目录,spine 上不写弃用的 toc 属性
    expect(opf).not.toContain('toc.ncx')
    expect(opf).not.toContain('<spine toc=')
  })

  it('章节标题与书名里的标记一律转义(nav / OPF / 章节页)', () => {
    const nav = renderNavXhtml({
      bookTitle: '坏<script>书名',
      language: 'zh',
      chapters: [{ sortKey: '001', title: '<img onerror=x>', href: 'chapters/001.xhtml' }]
    })
    断言良构(nav, 'html')
    expect(nav).toContain('epub:type="toc"')
    expect(nav).not.toContain('<script>')
    expect(nav).not.toContain('<img')
    expect(nav).toContain('&lt;img onerror=x&gt;')
    expect(nav).toContain('&lt;script&gt;')
    expect(navHrefs(nav)).toEqual(['chapters/001.xhtml'])

    const chapter = renderChapterXhtml({
      bookTitle: '坏<script>书名',
      sortKey: '001',
      title: '<b>粗</b>',
      markdown: '正文 <script>alert(1)</script> & 结束',
      language: 'zh'
    })
    断言良构(chapter, 'html')
    expect(chapter).toContain('<!DOCTYPE html>')
    expect(chapter).toContain('xmlns="http://www.w3.org/1999/xhtml"')
    expect(chapter).toContain('<link rel="stylesheet" type="text/css" href="../style.css" />')
    expect(chapter).not.toContain('<script>')
    expect(chapter).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(chapter).toContain('&amp; 结束')
  })

  it('空书:nav 不留空 <ol>(给占位段落),OPF spine 为空但结构完整', () => {
    const nav = renderNavXhtml({ bookTitle: '空书', language: 'zh', chapters: [] })
    断言良构(nav, 'html')
    expect(nav).toContain('(本书暂无章节)')
    expect(nav).not.toContain('<ol>')
    expect(navHrefs(nav)).toEqual([])

    const opf = renderContentOpf({
      title: '空书',
      language: 'zh',
      identifier: 'urn:uuid:x',
      modified: '2026-09-05T04:34:56Z',
      chapters: []
    })
    断言良构(opf, 'package')
    expect(spineOrder(opf)).toEqual([])
  })

  it('章节页:空正文给占位段落(language 可覆盖)', () => {
    const chapter = renderChapterXhtml({
      bookTitle: '测试书',
      sortKey: '007',
      title: '',
      markdown: '   ',
      language: 'zh-Hans'
    })
    断言良构(chapter, 'html')
    expect(chapter).toContain('第 007 章 007')
    expect(chapter).toContain('(本章暂无正文)')
    expect(chapter).toContain('xml:lang="zh-Hans"')
  })
})

// ---- 端到端:导出与包结构 -----------------------------------------------------

describe('exportEpub:包结构与条目顺序', () => {
  it('mimetype 是第一个条目且 STORED;后续顺序 = container → OPF → nav → 各章 → CSS', async () => {
    const bookId = await 建书(三章)
    const res = await exportEpub(root, bookId, outDir, { now: () => NOW })
    expect(res.文件名).toBe('测试书.epub')
    expect(res.路径).toBe(join(outDir, res.文件名))
    expect(res.章节数).toBe(3)
    expect(res.字数).toBeGreaterThan(0)
    expect(res.标识).toBe(bookIdentifier(bookId))

    const buf = await readFile(res.路径)
    expect(res.字节数).toBe(buf.byteLength)
    expect(res.条目).toEqual([
      'mimetype',
      EPUB_CONTAINER_PATH,
      EPUB_OPF_PATH,
      EPUB_NAV_PATH,
      epubChapterPath('001'),
      epubChapterPath('002'),
      epubChapterPath('003'),
      EPUB_STYLE_PATH
    ])

    const { 顺序, 条目 } = 解包(buf)
    expect(顺序).toEqual(res.条目)

    // OCF 硬约束:mimetype 必须是**文件里的第一个**条目 —— 本地文件头偏移 0,文件名紧跟其后
    const entries = readZipEntries(buf)
    expect(entries[0].name).toBe('mimetype')
    expect(entries[0].offset).toBe(0)
    expect(buf.readUInt32LE(0)).toBe(0x04034b50)
    expect(buf.toString('utf8', 30, 38)).toBe('mimetype')
    // 且不压缩(方法 0),内容恰为 20 字节的 application/epub+zip
    expect(entries[0].method).toBe(ZIP_METHOD_STORE)
    expect(entries[0].compressedSize).toBe(20)
    expect(条目.get('mimetype')!.toString('utf8')).toBe(EPUB_MIMETYPE)
    expect(条目.get('mimetype')!.byteLength).toBe(20)

    // 其余条目同样声明 STORED(自研 ZIP 的口径;读取器逐条校验了 CRC 与长度)
    for (const e of entries) expect(e.method).toBe(ZIP_METHOD_STORE)
    expect(条目.has(EPUB_STYLE_PATH)).toBe(true)
  })

  it('container / OPF / nav / 章节页都良构:关键节点齐全', async () => {
    const bookId = await 建书(三章)
    const res = await exportEpub(root, bookId, outDir, { now: () => NOW })
    const { 条目 } = 解包(await readFile(res.路径))

    const container = 文本(条目, EPUB_CONTAINER_PATH)
    断言良构(container, 'container')
    expect(container).toContain('full-path="OEBPS/content.opf"')

    const opf = 文本(条目, EPUB_OPF_PATH)
    断言良构(opf, 'package')
    expect(opf).toContain(`<dc:title>${书名}</dc:title>`)
    expect(opf).toContain('<dc:language>zh</dc:language>')
    expect(opf).toContain(`<dc:identifier id="bookid">${bookIdentifier(bookId)}</dc:identifier>`)
    expect(opf).toContain('<dc:subject>奇幻</dc:subject>')
    expect(opf).toContain('properties="nav"')
    expect(spineOrder(opf)).toEqual(['ch-001', 'ch-002', 'ch-003'])

    const nav = 文本(条目, EPUB_NAV_PATH)
    断言良构(nav, 'html')
    expect(nav).toContain('epub:type="toc"')
    expect(navHrefs(nav)).toEqual([
      'chapters/001.xhtml',
      'chapters/002.xhtml',
      'chapters/003.xhtml'
    ])
    expect(nav).toContain('第 001 章 雪山之下')
    expect(nav).toContain('第 003 章 雪线')

    for (const key of ['001', '002', '003']) {
      const page = 文本(条目, epubChapterPath(key))
      断言良构(page, 'html')
      expect(page).toContain(`第 ${key} 章`)
    }
  })

  it('中文 UTF-8 无乱码:书名 / 章节标题 / 正文原样可读', async () => {
    const bookId = await 建书(三章)
    const res = await exportEpub(root, bookId, outDir, { now: () => NOW })
    const { 条目 } = 解包(await readFile(res.路径))
    expect(文本(条目, EPUB_OPF_PATH)).toContain(书名)
    const 第一章 = 文本(条目, epubChapterPath('001'))
    expect(第一章).toContain('第 001 章 雪山之下')
    expect(第一章).toContain('天还没亮,风就从垭口翻了过来。')
    expect(第一章).toContain('<strong>骨哨</strong>')
    expect(第一章).not.toContain('\uFFFD') // U+FFFD = 编码错误的替换字符
    expect(文本(条目, epubChapterPath('003'))).toContain('<em>轻轻地</em>')
  })

  it('正文里的 <script> 被转义成文本(XHTML 里不出现可执行脚本)', async () => {
    const bookId = await 建书(三章)
    const res = await exportEpub(root, bookId, outDir, { now: () => NOW })
    const { 条目 } = 解包(await readFile(res.路径))
    const 第二章 = 文本(条目, epubChapterPath('002'))
    expect(第二章).not.toContain('<script>')
    expect(第二章).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(第二章).toContain('A &amp; B &lt; C')
    // 整包任何条目都不含可执行脚本标签
    for (const [name, data] of 条目) {
      if (!name.endsWith('.xhtml')) continue
      expect(data.toString('utf8'), name).not.toContain('<script')
      expect(data.toString('utf8'), name).not.toContain('onerror=')
    }
  })

  it('章节页保留 markdown 的排版标签,且每个 XML 文件都顶格带声明', async () => {
    const bookId = await 建书([{ title: '排版', body: '# 标题\n\n> 引用\n\n---\n\n行内 `code`' }])
    const res = await exportEpub(root, bookId, outDir, { now: () => NOW })
    const { 条目 } = 解包(await readFile(res.路径))
    const page = 文本(条目, epubChapterPath('001'))
    expect(page).toContain('<h1>标题</h1>')
    expect(page).toContain('<blockquote>')
    expect(page).toContain('<hr />')
    expect(page).toContain('<code>code</code>')
    for (const name of [
      EPUB_CONTAINER_PATH,
      EPUB_OPF_PATH,
      EPUB_NAV_PATH,
      epubChapterPath('001')
    ]) {
      expect(文本(条目, name).startsWith('<?xml version="1.0" encoding="utf-8"?>')).toBe(true)
    }
  })

  it('style.css 源自站点排版且不含 CSS 变量 / 外链', async () => {
    const bookId = await 建书([{ title: '一章', body: '正文' }])
    const res = await exportEpub(root, bookId, outDir, { now: () => NOW })
    const { 条目 } = 解包(await readFile(res.路径))
    const css = 文本(条目, EPUB_STYLE_PATH)
    expect(css).toBe(epubStyleCss())
    expect(css).not.toContain('var(')
    expect(css).not.toContain('@media')
    expect(css).not.toContain('url(')
  })
})

describe('exportEpub:边界与幂等', () => {
  it('空书(0 章):结构文件齐全、包可解开、章节数为 0,不抛错', async () => {
    const bookId = await 建书([])
    const res = await exportEpub(root, bookId, outDir, { now: () => NOW })
    expect(res.章节数).toBe(0)
    expect(res.条目).toEqual([
      'mimetype',
      EPUB_CONTAINER_PATH,
      EPUB_OPF_PATH,
      EPUB_NAV_PATH,
      EPUB_STYLE_PATH
    ])
    const { 条目 } = 解包(await readFile(res.路径))
    expect(spineOrder(文本(条目, EPUB_OPF_PATH))).toEqual([])
    expect(文本(条目, EPUB_NAV_PATH)).toContain('(本书暂无章节)')
    断言良构(文本(条目, EPUB_NAV_PATH), 'html')
    断言良构(文本(条目, EPUB_CONTAINER_PATH), 'container')
  })

  it('单章:spine / nav 都只有一条,顺序自洽', async () => {
    const bookId = await 建书([{ title: '独章', body: '只有一章。' }])
    const res = await exportEpub(root, bookId, outDir, { now: () => NOW })
    expect(res.章节数).toBe(1)
    const { 条目 } = 解包(await readFile(res.路径))
    expect(spineOrder(文本(条目, EPUB_OPF_PATH))).toEqual(['ch-001'])
    expect(navHrefs(文本(条目, EPUB_NAV_PATH))).toEqual(['chapters/001.xhtml'])
  })

  it('排除章节:excludeSortKeys 生效,包内不再出现该章,spine 同步缩短', async () => {
    const bookId = await 建书(三章)
    const res = await exportEpub(root, bookId, outDir, { now: () => NOW, excludeSortKeys: ['002'] })
    expect(res.章节数).toBe(2)
    expect(res.条目).not.toContain(epubChapterPath('002'))
    const { 条目 } = 解包(await readFile(res.路径))
    expect(spineOrder(文本(条目, EPUB_OPF_PATH))).toEqual(['ch-001', 'ch-003'])
    expect(navHrefs(文本(条目, EPUB_NAV_PATH))).toEqual([
      'chapters/001.xhtml',
      'chapters/003.xhtml'
    ])
  })

  it('重复导出幂等:同名覆盖(只有一个 .epub),同一时钟下逐字节一致', async () => {
    const bookId = await 建书(三章)
    const 一 = await exportEpub(root, bookId, outDir, { now: () => NOW })
    const 二 = await exportEpub(root, bookId, outDir, { now: () => NOW })
    expect(二.文件名).toBe(一.文件名)
    expect(二.路径).toBe(一.路径)
    const 文件 = (await readdir(outDir)).filter((f) => f.endsWith('.epub'))
    expect(文件).toEqual(['测试书.epub'])
    const [a, b] = [await readFile(一.路径), await readFile(二.路径)]
    expect(a.equals(b)).toBe(true)

    // 时钟不同 → 时间戳字段随之改变(证明可复现性来自注入时钟,而不是碰巧)
    const 三 = await exportEpub(root, bookId, outDir, { now: () => NOW + 60_000 })
    expect((await readFile(三.路径)).equals(a)).toBe(false)
    expect(文本(解包(await readFile(三.路径)).条目, EPUB_OPF_PATH)).not.toBe(
      文本(解包(a).条目, EPUB_OPF_PATH)
    )
  })

  it('书名含 XML 特殊字符与 Windows 非法字符:正文转义、文件名消毒', async () => {
    const bookId = await 建书([{ title: '一章', body: '正文' }], { title: '雪&原<纪>:上' })
    const res = await exportEpub(root, bookId, outDir, { now: () => NOW })
    expect(res.文件名).toBe('雪&原_纪__上.epub')
    const { 条目 } = 解包(await readFile(res.路径))
    const opf = 文本(条目, EPUB_OPF_PATH)
    断言良构(opf, 'package')
    expect(opf).toContain('<dc:title>雪&amp;原&lt;纪&gt;:上</dc:title>')
    断言良构(文本(条目, epubChapterPath('001')), 'html')
  })

  it('书不存在 / 章节编号非法或重复 → 中文错误', async () => {
    await expect(exportEpub(root, '没有这本书', outDir, { now: () => NOW })).rejects.toThrow(
      /书不存在/
    )
    const bookId = await 建书([{ title: '正常章', body: '正文' }])
    await writeFile(join(root, bookId, '章节', '说明.md'), '手工文件', 'utf8')
    await expect(exportEpub(root, bookId, outDir, { now: () => NOW })).rejects.toThrow(
      /章节编号不是 3 位数字/
    )
    await rm(join(root, bookId, '章节', '说明.md'), { force: true })
    await writeFile(join(root, bookId, '章节', '001-甲.md'), 'A', 'utf8')
    await writeFile(join(root, bookId, '章节', '001-乙.md'), 'B', 'utf8')
    await expect(exportEpub(root, bookId, outDir, { now: () => NOW })).rejects.toThrow(
      /章节编号重复\(001\)/
    )
    expect(existsSync(join(outDir, '测试书.epub'))).toBe(false)
  })
})

describe('buildEpubEntries:纯组装(无文件系统)', () => {
  it('条目顺序固定且 mimetype 一定在第一个;语言可覆盖', () => {
    const built = buildEpubEntries({
      bookId: 'b1',
      title: '独立组装',
      language: 'zh-Hant',
      now: NOW,
      chapters: [{ sortKey: '001', title: '甲', markdown: '正文', wordCount: 2 }]
    })
    expect(built.条目[0]).toBe('mimetype')
    expect(built.条目).toEqual([
      'mimetype',
      EPUB_CONTAINER_PATH,
      EPUB_OPF_PATH,
      EPUB_NAV_PATH,
      epubChapterPath('001'),
      EPUB_STYLE_PATH
    ])
    const opf = built.entries.find((e) => e.name === EPUB_OPF_PATH)!.data.toString('utf8')
    expect(opf).toContain('<dc:language>zh-Hant</dc:language>')
    expect(built.标识).toBe(bookIdentifier('b1'))
  })
})
