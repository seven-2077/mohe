// publish/exporter.ts 单测(M3 Task 2):只读站点导出(index.html / chapters/*.html / style.css)。
//
// 覆盖:
// - 结构:`index.html`(书名/类型/简介 + 章节目录,链接到 `chapters/{sortKey}.html`)、每章一页
//   (章节标题 + 正文 HTML + 上一章/下一章/目录 导航)、`style.css`;返回 { 文件(绝对路径,顺序
//   = 首页/各章/样式), 章节数, 字数 };
// - 章节顺序:目录链接与返回的文件顺序均按 sortKey 升序(001 → 002 → 003);
// - **转义/XSS**:正文含 `<script>alert(1)</script>` 与 `&`/`<`、书名/简介含 `<b>`/`&` → 全部转义,
//   输出里没有真的标签;
// - **无脚本 / 无外链**:所有输出文件里不出现 `<script`、`http(s)://`、`src=`、`javascript:`、
//   `@import`、`url(`;
// - 空书(0 章)与单章边界(无上一章/下一章);
// - **重复导出幂等**:二次导出的文件清单与每个文件的字节完全一致;已删章节 / 被排除章节的旧页面
//   被清理(镜像语义),过期 `manifest.json` 一并清掉;
// - **白名单硬校验(严格允许清单)**:书内的 `.snapshots`/`_plan`/`settings.json`/`.md`/私密笔记一个都不进导出目录;
//   outDir 预置的非本工具文件(`.env` / `token.json` / `notes.txt` / `draft.markdown` / 手写 `.html` /
//   `.snapshots`(同名文件)/ `_plan`(文件)/ 含 `apiKey` 文本 / 私有配置 )→ 抛中文错误**且不写任何站点文件**、
//   也不删除别人的文件;合法产物目录(+ `.git/` + 可选封面)通过;
// - **镜像清理范围收敛**:只删 `chapters/{3 位数字}.html` 里本次没导出的(陈旧章节页);
//   目录里含 `about.html` / `notes.txt` 这类非我方文件时**拒绝导出**,原文件内容与 mtime 原样保留;
// - **顶层 epub 的"两段式"放行**(M4 Task 2 评审 P2):文件名形状(`*.epub`)只是必要条件,
//   放行判据是「**已登记在 `manifest.json` 的 `files` 里**」—— 无清单 / 清单未登记它 / 清单坏 /
//   清单非本工具生成 / 只登记了嵌套同名路径 → 一律中文拒绝(且不删用户文件、不写站点产物);
//   已登记的 epub 放行,且**导出会删掉旧清单**这一步不能把它误判成未登记(登记名单跨删除传回);
// - 书不存在 / 章节编号重复(sortKey 撞号)/ 章节编号不是 3 位数字 → 中文错误。
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createBook,
  createChapter,
  deleteChapter,
  readChapter,
  renameChapter,
  saveChapter,
  wordCount
} from '../../domain/library'
import {
  CHAPTER_PAGE_PATTERN,
  EPUB_UNREGISTERED_REASON,
  EXPORT_CHAPTER_DIR,
  EXPORT_INDEX_FILE,
  EXPORT_MANIFEST_FILE,
  EXPORT_MANIFEST_GENERATOR,
  EXPORT_STYLE_FILE,
  auditExportDir,
  chapterFileName,
  exportBook,
  isAllowedRootFileName,
  isGeneratedChapterPageName,
  readChapterPageMeta,
  renderChapterPage
} from '../exporter'
import { buildManifest } from '../manifest'

let root: string
let outDir: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'publish-root-'))
  outDir = await mkdtemp(join(tmpdir(), 'publish-site-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
  await rm(outDir, { recursive: true, force: true })
})

const 书名 = '测试书'
const 类型 = '奇幻'
const 简介 = '雪原上的故事。'

/** 建一本书并写入给定章节(返回书 id)。 */
async function 建书(
  chapters: { title: string; body: string }[] = [],
  book: { title?: string; genre?: string; synopsis?: string } = {}
): Promise<string> {
  const meta = await createBook(root, {
    title: book.title ?? 书名,
    genre: book.genre ?? 类型,
    synopsis: book.synopsis ?? 简介
  })
  for (const c of chapters) {
    const info = await createChapter(root, meta.id, c.title)
    await saveChapter(root, meta.id, info.id, c.body)
  }
  return meta.id
}

async function 读文件(...parts: string[]): Promise<string> {
  return readFile(join(...parts), 'utf8')
}

/** 递归列出目录下所有文件的相对路径(POSIX 分隔符,升序)。 */
async function 列文件(dir: string, rel = ''): Promise<string[]> {
  const out: string[] = []
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const e of entries) {
    const r = rel === '' ? e.name : `${rel}/${e.name}`
    if (e.isDirectory()) out.push(...(await 列文件(join(dir, e.name), r)))
    else out.push(r)
  }
  return out.sort()
}

/** 读回导出目录里全部文件的文本内容(相对路径 → 文本)。 */
async function 读全部(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const rel of await 列文件(dir)) out[rel] = await readFile(join(dir, rel), 'utf8')
  return out
}

/** 三章夹具:正文覆盖 段落/标题/加粗/引用/分隔线。 */
const 三章 = [
  { title: '雪山之下', body: '第一段。\n\n第二段。' },
  { title: '雪谷', body: '# 小节\n\n**重点**与*轻点*。\n\n> 引用一句。' },
  { title: '雪线', body: '收尾。' }
]

describe('exportBook:结构、顺序与统计', () => {
  it('生成 index/style/每章一页,返回 { 文件, 章节数, 字数 }', async () => {
    const bookId = await 建书(三章)
    const r = await exportBook(root, bookId, outDir)
    expect(r.章节数).toBe(3)
    expect(r.字数).toBe(wordCount(三章[0].body) + wordCount(三章[1].body) + wordCount(三章[2].body))
    expect(r.文件).toEqual([
      join(outDir, EXPORT_INDEX_FILE),
      join(outDir, EXPORT_CHAPTER_DIR, '001.html'),
      join(outDir, EXPORT_CHAPTER_DIR, '002.html'),
      join(outDir, EXPORT_CHAPTER_DIR, '003.html'),
      join(outDir, EXPORT_STYLE_FILE)
    ])
    expect(await 列文件(outDir)).toEqual([
      'chapters/001.html',
      'chapters/002.html',
      'chapters/003.html',
      'index.html',
      'style.css'
    ])
  })

  it('index.html:书名 / 类型 / 简介 + 按序目录(链接到 chapters/{sortKey}.html)', async () => {
    const bookId = await 建书(三章)
    await exportBook(root, bookId, outDir)
    const html = await 读文件(outDir, EXPORT_INDEX_FILE)
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true)
    expect(html).toContain('<title>测试书</title>')
    expect(html).toContain('<h1 class="book-title">测试书</h1>')
    expect(html).toContain('<p class="book-genre">奇幻</p>')
    expect(html).toContain('<p class="book-synopsis">雪原上的故事。</p>')
    expect(html).toContain(`<link rel="stylesheet" href="${EXPORT_STYLE_FILE}" />`)
    // 章节顺序 = sortKey 升序
    const hrefs = [...html.matchAll(/<a href="(chapters\/\d+\.html)">([^<]*)<\/a>/g)].map((m) => [
      m[1],
      m[2]
    ])
    expect(hrefs).toEqual([
      ['chapters/001.html', '第 001 章 雪山之下'],
      ['chapters/002.html', '第 002 章 雪谷'],
      ['chapters/003.html', '第 003 章 雪线']
    ])
  })

  it('章节页:标题 + 正文 HTML + 上一章/下一章/目录 导航', async () => {
    const bookId = await 建书(三章)
    await exportBook(root, bookId, outDir)
    const first = await 读文件(outDir, EXPORT_CHAPTER_DIR, '001.html')
    expect(first).toContain('<h1 class="chapter-title">第 001 章 雪山之下</h1>')
    expect(first).toContain('<p>第一段。</p>\n<p>第二段。</p>')
    expect(first).toContain('<a href="../index.html">目录</a>')
    expect(first).toContain(`<link rel="stylesheet" href="../${EXPORT_STYLE_FILE}" />`)
    expect(first).not.toContain('上一章') // 首章无上一章
    expect(first).toContain('href="002.html">下一章')

    const second = await 读文件(outDir, EXPORT_CHAPTER_DIR, '002.html')
    expect(second).toContain('<h1>小节</h1>')
    expect(second).toContain('<strong>重点</strong>与<em>轻点</em>。')
    expect(second).toContain('<blockquote><p>引用一句。</p></blockquote>')
    expect(second).toContain('href="001.html">← 上一章')
    expect(second).toContain('href="003.html">下一章 →')

    const third = await 读文件(outDir, EXPORT_CHAPTER_DIR, '003.html')
    expect(third).toContain('href="002.html">← 上一章')
    expect(third).not.toContain('下一章')
  })

  it('style.css 是独立文件,纯排版:无 url()/无 @import/无外链', async () => {
    const bookId = await 建书(三章)
    await exportBook(root, bookId, outDir)
    const css = await 读文件(outDir, EXPORT_STYLE_FILE)
    expect(css).toContain('@media (prefers-color-scheme: dark)')
    expect(css).toContain('prefers-color-scheme') // 深浅色只靠媒体查询,不靠脚本
    expect(css).toContain('line-height: 1.85')
    expect(css).not.toMatch(/url\(/)
    expect(css).not.toMatch(/@import/)
    expect(css).not.toMatch(/https?:\/\//)
  })
})

describe('exportBook:转义与 XSS', () => {
  it('正文里的 <script>alert(1)</script> 与 & / < 被转义', async () => {
    const bookId = await 建书([{ title: '注入', body: '<script>alert(1)</script>\n\nA & B < C' }])
    await exportBook(root, bookId, outDir)
    const html = await 读文件(outDir, EXPORT_CHAPTER_DIR, '001.html')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).toContain('A &amp; B &lt; C')
    expect(html).not.toContain('<script')
  })

  it('书名/简介/章节标题里的 < > & " 一律转义', async () => {
    const meta = await createBook(root, {
      title: '雪原<script>&"',
      genre: 'A<B',
      synopsis: '简介 & <b>粗</b>'
    })
    const info = await createChapter(root, meta.id, '甲&乙')
    await saveChapter(root, meta.id, info.id, '正文')

    await exportBook(root, meta.id, outDir)
    const index = await 读文件(outDir, EXPORT_INDEX_FILE)
    expect(index).not.toContain('<script')
    expect(index).not.toContain('<b>')
    expect(index).toContain('雪原&lt;script&gt;&amp;&quot;')
    expect(index).toContain('A&lt;B')
    expect(index).toContain('简介 &amp; &lt;b&gt;粗&lt;/b&gt;')

    const page = await 读文件(outDir, EXPORT_CHAPTER_DIR, '001.html')
    expect(page).toContain('第 001 章 甲&amp;乙')
    // 标题 meta 与正文同源转义,页面里没有可执行的原始标签
    expect(page).not.toContain('<b>')
  })

  it('章节页 meta 往返:标题含 & < " \' 时无损(写读同源)', () => {
    const title = `甲&乙<丙>"丁"'戊'`
    const html = renderChapterPage({
      bookTitle: '测试书',
      sortKey: '001',
      title,
      bodyHtml: ''
    })
    expect(html).not.toContain('<丙>')
    expect(html).toContain('(本章暂无正文)')
    expect(readChapterPageMeta(html)).toEqual({ sortKey: '001', title })
  })
})

describe('exportBook:无脚本、无外链', () => {
  it('所有输出文件都不含 <script / http(s):// / src= / javascript: / @import / url(', async () => {
    const bookId = await 建书(三章)
    await exportBook(root, bookId, outDir)
    const files = await 读全部(outDir)
    expect(Object.keys(files).length).toBe(5)
    for (const [rel, text] of Object.entries(files)) {
      expect(text, rel).not.toMatch(/<script/i)
      expect(text, rel).not.toMatch(/https?:\/\//i)
      expect(text, rel).not.toMatch(/\ssrc\s*=/i)
      expect(text, rel).not.toMatch(/javascript:/i)
      expect(text, rel).not.toMatch(/@import/i)
      expect(text, rel).not.toMatch(/url\(/i)
    }
  })
})

describe('exportBook:边界(空书 / 单章 / 书名重复章节号)', () => {
  it('空书:0 章 0 字,只出 index + style,目录显示占位', async () => {
    const bookId = await 建书([])
    const r = await exportBook(root, bookId, outDir)
    expect(r.章节数).toBe(0)
    expect(r.字数).toBe(0)
    expect(r.文件).toEqual([join(outDir, EXPORT_INDEX_FILE), join(outDir, EXPORT_STYLE_FILE)])
    expect(await 列文件(outDir)).toEqual(['index.html', 'style.css'])
    expect(await 读文件(outDir, EXPORT_INDEX_FILE)).toContain('(暂无章节)')
    expect(await readdir(join(outDir, EXPORT_CHAPTER_DIR))).toEqual([])
  })

  it('单章:有目录/无上一章也无下一章', async () => {
    const bookId = await 建书([{ title: '独章', body: '只有一章。' }])
    const r = await exportBook(root, bookId, outDir)
    expect(r.章节数).toBe(1)
    const html = await 读文件(outDir, EXPORT_CHAPTER_DIR, '001.html')
    expect(html).toContain('第 001 章 独章')
    expect(html).not.toContain('上一章')
    expect(html).not.toContain('下一章')
    expect(html).toContain('<a href="../index.html">目录</a>')
  })

  it('同一 sortKey 两个章节文件 → 抛中文错误(拒绝静默丢章)', async () => {
    const bookId = await 建书([])
    await writeFile(join(root, bookId, '章节', '001-甲.md'), 'A', 'utf8')
    await writeFile(join(root, bookId, '章节', '001-乙.md'), 'B', 'utf8')
    await expect(exportBook(root, bookId, outDir)).rejects.toThrow(/章节编号重复\(001\)/)
  })

  it('章节编号不是 3 位数字 → 抛中文错误(否则导出物自己就过不了允许清单)', async () => {
    const bookId = await 建书([{ title: '正常章', body: '正文' }])
    // 手工塞进章节目录的怪名字文件:sortKey = 文件名前 3 字符 = `说明.`
    await writeFile(join(root, bookId, '章节', '说明.md'), '手工文件', 'utf8')
    await expect(exportBook(root, bookId, outDir)).rejects.toThrow(/章节编号不是 3 位数字/)
    // 写盘前就被拦下:导出目录里一个站点文件都没有
    expect(await 列文件(outDir)).toEqual([])
  })

  it('书不存在 → 抛中文「书不存在」,不建任何文件', async () => {
    await expect(exportBook(root, '不存在的书', outDir)).rejects.toThrow('书不存在')
    expect(await 列文件(outDir)).toEqual([])
  })

  it('chapterFileName:常规 sortKey 恒等,怪名字兜底消毒', () => {
    expect(chapterFileName('001')).toBe('001')
    expect(chapterFileName('a:b')).toBe('a-b')
    expect(chapterFileName('')).toBe('chapter')
  })
})

describe('exportBook:幂等与陈旧产物清理(镜像语义)', () => {
  it('二次导出:文件清单与每个文件内容逐字节一致', async () => {
    const bookId = await 建书(三章)
    const first = await exportBook(root, bookId, outDir)
    const 快照1 = await 读全部(outDir)
    const second = await exportBook(root, bookId, outDir)
    const 快照2 = await 读全部(outDir)
    expect(second).toEqual(first)
    expect(快照2).toEqual(快照1)
  })

  it('删掉中间章后重导:旧章节页被清理,目录不再引用', async () => {
    const bookId = await 建书(三章)
    await exportBook(root, bookId, outDir)
    const chapters = await readdir(join(root, bookId, '章节'))
    const 第二章 = chapters.find((f) => f.startsWith('002'))
    if (第二章 === undefined) throw new Error('夹具异常:章节目录里没有 002 开头的文件')
    await deleteChapter(root, bookId, 第二章.slice(0, -3))

    const r = await exportBook(root, bookId, outDir)
    expect(r.章节数).toBe(2)
    expect(existsSync(join(outDir, EXPORT_CHAPTER_DIR, '002.html'))).toBe(false)
    expect(await 列文件(outDir)).toEqual([
      'chapters/001.html',
      'chapters/003.html',
      'index.html',
      'style.css'
    ])
    expect(await 读文件(outDir, EXPORT_INDEX_FILE)).not.toContain('chapters/002.html')
  })

  it('改名(同 sortKey)→ 页面同名覆盖,目录文字更新,不留残页', async () => {
    const bookId = await 建书([{ title: '旧名', body: '正文' }])
    await exportBook(root, bookId, outDir)
    const chapters = await readdir(join(root, bookId, '章节'))
    await renameChapter(root, bookId, chapters[0].slice(0, -3), '新名')

    await exportBook(root, bookId, outDir)
    expect(await 列文件(outDir)).toEqual(['chapters/001.html', 'index.html', 'style.css'])
    expect(await 读文件(outDir, EXPORT_INDEX_FILE)).toContain('第 001 章 新名')
  })

  it('excludeSortKeys:被排除章节不导出,且清掉上一轮的页面;全量重导后回来', async () => {
    const bookId = await 建书(三章)
    await exportBook(root, bookId, outDir)

    const r = await exportBook(root, bookId, outDir, { excludeSortKeys: ['002'] })
    expect(r.章节数).toBe(2)
    expect(await 列文件(outDir)).toEqual([
      'chapters/001.html',
      'chapters/003.html',
      'index.html',
      'style.css'
    ])

    const back = await exportBook(root, bookId, outDir)
    expect(back.章节数).toBe(3)
    expect(existsSync(join(outDir, EXPORT_CHAPTER_DIR, '002.html'))).toBe(true)
  })

  it('上次留下的 manifest.json 在重导时被清掉(它描述的是上一次的站点,不能代表本次)', async () => {
    const bookId = await 建书(三章)
    await exportBook(root, bookId, outDir)
    const meta = { bookId, title: 书名, genre: 类型, synopsis: 简介 }
    await buildManifest(outDir, meta)
    expect(existsSync(join(outDir, EXPORT_MANIFEST_FILE))).toBe(true)

    await exportBook(root, bookId, outDir)
    expect(existsSync(join(outDir, EXPORT_MANIFEST_FILE))).toBe(false)
    expect(await auditExportDir(outDir)).toEqual([])
  })
})

describe('exportBook:发布物白名单硬校验', () => {
  it('书内的 .snapshots/_plan/settings.json/.md/私密笔记一个都不进导出目录', async () => {
    const bookId = await 建书([{ title: '第一章', body: '正文' }])
    // 书里塞满不该发布的东西(快照 / 导演侧车 / 私有配置 / 原稿 / 笔记)
    await mkdir(join(root, bookId, '.snapshots'), { recursive: true })
    await writeFile(join(root, bookId, '.snapshots', '001-1.md'), 'SECRET-SNAPSHOT', 'utf8')
    await mkdir(join(root, bookId, '_plan'), { recursive: true })
    await writeFile(join(root, bookId, '_plan', 'plan.json'), '{"题材":"SECRET-PLAN"}', 'utf8')
    await writeFile(join(root, bookId, 'settings.json'), '{"apiKey":"sk-SECRET"}', 'utf8')
    await writeFile(join(root, bookId, '私密笔记.md'), 'SECRET-NOTE', 'utf8')

    const r = await exportBook(root, bookId, outDir)
    expect(r.章节数).toBe(1)
    expect(await 列文件(outDir)).toEqual(['chapters/001.html', 'index.html', 'style.css'])
    for (const [rel, text] of Object.entries(await 读全部(outDir))) {
      expect(text, rel).not.toContain('SECRET')
      expect(text, rel).not.toContain('sk-')
    }
    // 硬校验本身也不报违规(导出目录干净)
    expect(await auditExportDir(outDir)).toEqual([])
    // 原稿与私密文件仍在书里(导出是只读操作,不动源文件)
    expect(await readChapter(root, bookId, '001-第一章')).toBe('正文')
    expect(existsSync(join(root, bookId, '私密笔记.md'))).toBe(true)
  })

  it('outDir 预置 .md → 抛中文错误,写盘前就被拦下(不留半成品、也不动原文件)', async () => {
    const bookId = await 建书(三章)
    const 原稿 = join(outDir, 'leak.md')
    await writeFile(原稿, '# 原稿', 'utf8')
    await expect(exportBook(root, bookId, outDir)).rejects.toThrow(
      /导出目录含非本工具生成的文件,请更换目录或清空后重试/
    )
    await expect(exportBook(root, bookId, outDir)).rejects.toThrow(/leak\.md\(Markdown 原稿\)/)
    expect(existsSync(join(outDir, EXPORT_INDEX_FILE))).toBe(false)
    expect(existsSync(join(outDir, EXPORT_CHAPTER_DIR))).toBe(false)
    expect(await readFile(原稿, 'utf8')).toBe('# 原稿')
  })

  it('内容层第二道:文件名放行、内容含 apiKey 文本 → 照样抛中文错误', async () => {
    const bookId = await 建书(三章)
    // 文件名在白名单内(顶层 style.css),内容层照样拦下 —— 校验不是「只认名字」
    await writeFile(join(outDir, EXPORT_STYLE_FILE), 'body{--k:"apiKey: sk-abcdef"}', 'utf8')
    const err = await exportBook(root, bookId, outDir).catch((e: unknown) => String(e))
    expect(String(err)).toContain('style.css(含 apiKey 文本)')
    expect(existsSync(join(outDir, EXPORT_INDEX_FILE))).toBe(false)
  })

  it('outDir 预置 .snapshots 目录 / settings.json → 抛中文错误', async () => {
    const bookId = await 建书(三章)
    await mkdir(join(outDir, '.snapshots'), { recursive: true })
    await writeFile(join(outDir, 'settings.json'), '{}', 'utf8')
    const err = await exportBook(root, bookId, outDir).catch((e: unknown) => String(e))
    expect(String(err)).toContain('.snapshots(私密目录)')
    expect(String(err)).toContain('settings.json(私有配置)')
  })

  it('auditExportDir:.git 跳过、超限文件跳过文本扫描、干净目录返回空', async () => {
    const bookId = await 建书(三章)
    await exportBook(root, bookId, outDir)
    // .git 是 Task 3/4 发布工作目录的常态:整目录跳过(连里面的 apiKey 文本也不扫、也不算违规)
    await mkdir(join(outDir, '.git'), { recursive: true })
    await writeFile(join(outDir, '.git', 'config'), '[remote "origin"]\napiKey = sk-x', 'utf8')
    expect(await auditExportDir(outDir)).toEqual([])

    // 白名单内的文件超过 maxScanBytes → 只做文件名校验不读内容;上限内则照查
    const index = join(outDir, EXPORT_INDEX_FILE)
    await writeFile(index, `<!-- ${'x'.repeat(64)} apiKey: sk-x -->`, 'utf8')
    expect(await auditExportDir(outDir, { maxScanBytes: 16 })).toEqual([])
    expect(await auditExportDir(outDir)).toEqual([`${EXPORT_INDEX_FILE}(含 apiKey 文本)`])

    // 非本工具生成的文件:与体积、内容无关,一律违规(默认上限下与内容层违规同时报出)
    await writeFile(join(outDir, 'big.txt'), 'x'.repeat(64), 'utf8')
    expect((await auditExportDir(outDir)).sort()).toEqual([
      'big.txt(非本工具生成的文件)',
      `${EXPORT_INDEX_FILE}(含 apiKey 文本)`
    ])
  })
})

describe('P1-1:严格允许清单(旧窄黑名单漏网的样本一律拒绝)', () => {
  /** 旧版「只拦 .md/.snapshots/_plan/settings.json/含 apiKey 文本」时能溜过去的 7 个样本。 */
  const 违规样本: [string, string][] = [
    ['.env', '隐藏文件'],
    ['token.json', '非本工具生成的文件'],
    ['notes.txt', '非本工具生成的文件'],
    ['draft.markdown', '非本工具生成的文件'],
    ['chapters/notes.html', '非本工具生成的章节页'],
    ['.snapshots', '私密文件'],
    ['_plan', '私密文件']
  ]
  const 样本内容 = 'PRIVATE-CONTENT'

  /** 按相对路径往 outDir 里塞一个样本文件(父目录按需创建)。 */
  async function 塞样本(rel: string): Promise<string> {
    const file = join(outDir, ...rel.split('/'))
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, 样本内容, 'utf8')
    return file
  }

  it('7 个样本各自触发中文违规项(auditExportDir 逐条点名)', async () => {
    for (const [rel] of 违规样本) await 塞样本(rel)
    const violations = await auditExportDir(outDir)
    expect(violations).toHaveLength(违规样本.length)
    for (const [rel, reason] of 违规样本) {
      expect(violations, rel).toContain(`${rel}(${reason})`)
    }
  })

  it('任一违法样本存在 → exportBook 抛中文错误:不写站点文件、不删原有文件', async () => {
    const bookId = await 建书(三章)
    for (const [rel] of 违规样本) await 塞样本(rel)

    await expect(exportBook(root, bookId, outDir)).rejects.toThrow(
      /导出目录含非本工具生成的文件,请更换目录或清空后重试/
    )
    const err = await exportBook(root, bookId, outDir).catch((e: unknown) => String(e))
    for (const [rel] of 违规样本) expect(String(err), rel).toContain(rel)

    // 写盘前拦下:导出目录里没有任何站点产物
    expect(existsSync(join(outDir, EXPORT_INDEX_FILE))).toBe(false)
    expect(existsSync(join(outDir, EXPORT_CHAPTER_DIR, '001.html'))).toBe(false)
    // 原有文件原样保留(不静默删除)
    for (const [rel] of 违规样本) {
      expect(await readFile(join(outDir, ...rel.split('/')), 'utf8'), rel).toBe(样本内容)
    }
  })

  it('合法产物目录(我方产物 + .git + 可选封面)→ 通过', async () => {
    const bookId = await 建书(三章)
    await exportBook(root, bookId, outDir)
    await mkdir(join(outDir, '.git'), { recursive: true })
    await writeFile(join(outDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
    await writeFile(join(outDir, 'cover.png'), 'PNG', 'utf8') // 封面在白名单内(二进制不做文本扫描)

    expect(await auditExportDir(outDir)).toEqual([])
    // 再导一次照样通过:.git 与封面既不算违规、也不会被镜像清理删掉
    expect((await exportBook(root, bookId, outDir)).章节数).toBe(3)
    expect(existsSync(join(outDir, '.git', 'HEAD'))).toBe(true)
    expect(existsSync(join(outDir, 'cover.png'))).toBe(true)
    expect(await auditExportDir(outDir)).toEqual([])
  })

  it('命名口径纯函数:章节页只认 3 位数字.html,顶层只认 4 类固定产物 + 封面 + EPUB 形状', () => {
    expect(CHAPTER_PAGE_PATTERN.test('001.html')).toBe(true)
    expect(isGeneratedChapterPageName('999.html')).toBe(true)
    expect(isGeneratedChapterPageName('001-notes.html')).toBe(false) // 比 `^\d{3}.*` 更紧,防止误删
    expect(isGeneratedChapterPageName('notes.html')).toBe(false)
    expect(isGeneratedChapterPageName('001.htm')).toBe(false)
    for (const name of [
      'index.html',
      'INDEX.HTML',
      'style.css',
      'manifest.json',
      'cover.png',
      'cover.JPEG',
      // M4 Task 2 ①:EPUB(本工具【导出 EPUB】的产物 `{消毒书名}.epub`)可随站点分发。
      // 注:M4 Task 2 评审 P2 起这里只能证明**文件名形状**过关 —— 顶层 epub 还要"已登记在
      // manifest.json 的 files 里"才放行,见下面 P2 ①~⑤ 那组用例(auditExportDir 才管放行)。
      '测试书.epub',
      '雪&原_纪.epub',
      'BOOK.EPUB'
    ]) {
      expect(isAllowedRootFileName(name), name).toBe(true)
    }
    for (const name of [
      'about.html',
      'README.md',
      'cover.gif',
      'notes.txt',
      '.env',
      'epub',
      '书.epub.txt'
    ]) {
      expect(isAllowedRootFileName(name), name).toBe(false)
    }
  })

  // ---- M4 Task 2 评审 P2:顶层 epub 从"文件名形状"收紧为"仅在登记清单里的才放行" ----
  it('P2 ①:无 manifest 时顶层 epub 被拒(中文原因),文件原样保留、不写任何站点产物', async () => {
    const bookId = await 建书(三章)
    const epub = join(outDir, '测试书.epub')
    await writeFile(epub, 'PK\u0003\u0004二进制假装', 'utf8')

    expect(await auditExportDir(outDir)).toEqual([`测试书.epub(${EPUB_UNREGISTERED_REASON})`])
    await expect(exportBook(root, bookId, outDir)).rejects.toThrow(
      `测试书.epub(${EPUB_UNREGISTERED_REASON})`
    )
    // 拒绝是"写盘前"的:一个站点产物都没落，也没把人家的文件删掉
    expect(existsSync(join(outDir, EXPORT_INDEX_FILE))).toBe(false)
    expect(existsSync(join(outDir, EXPORT_CHAPTER_DIR))).toBe(false)
    expect(await readFile(epub, 'utf8')).toBe('PK\u0003\u0004二进制假装')
  })

  it('P2 ②:有 manifest 但没登记这个 epub(用户后来手放)→ 拒绝', async () => {
    const bookId = await 建书(三章)
    await exportBook(root, bookId, outDir)
    // 第一次发布:清单里只有站点产物(此刻目录里还没有 epub)
    await buildManifest(outDir, { bookId, title: 书名, genre: 类型, synopsis: 简介 })
    // 用户在发布之后把手放的 epub 丢进发布目录
    await writeFile(join(outDir, '别人给的.epub'), 'PK\u0003\u0004', 'utf8')

    expect(await auditExportDir(outDir)).toEqual([`别人给的.epub(${EPUB_UNREGISTERED_REASON})`])
    await expect(exportBook(root, bookId, outDir)).rejects.toThrow(EPUB_UNREGISTERED_REASON)
  })

  it('P2 ③:清单坏掉 / 不是本工具生成的 → 顶层 epub 同样被拒(读不到登记 = 不放行)', async () => {
    await writeFile(join(outDir, '测试书.epub'), 'PK\u0003\u0004', 'utf8')

    // 坏 JSON
    await writeFile(join(outDir, EXPORT_MANIFEST_FILE), '{ 不是 JSON', 'utf8')
    expect(await auditExportDir(outDir)).toEqual([`测试书.epub(${EPUB_UNREGISTERED_REASON})`])
    // 合法 JSON 但不是本工具的清单(generator 不符)→ 不算登记凭据
    await writeFile(
      join(outDir, EXPORT_MANIFEST_FILE),
      JSON.stringify({ generator: '别的东西', files: [{ file: '测试书.epub' }] }),
      'utf8'
    )
    expect(await auditExportDir(outDir)).toEqual([`测试书.epub(${EPUB_UNREGISTERED_REASON})`])
    // 少了 files 数组(schema 1 的旧清单)→ 无登记可言
    await writeFile(
      join(outDir, EXPORT_MANIFEST_FILE),
      JSON.stringify({ generator: EXPORT_MANIFEST_GENERATOR, schema: 1 }),
      'utf8'
    )
    expect(await auditExportDir(outDir)).toEqual([`测试书.epub(${EPUB_UNREGISTERED_REASON})`])
    // 登记的嵌套路径不能顺带放行顶层同名文件
    await writeFile(
      join(outDir, EXPORT_MANIFEST_FILE),
      JSON.stringify({
        generator: EXPORT_MANIFEST_GENERATOR,
        files: [{ file: `${EXPORT_CHAPTER_DIR}/测试书.epub` }]
      }),
      'utf8'
    )
    expect(await auditExportDir(outDir)).toEqual([`测试书.epub(${EPUB_UNREGISTERED_REASON})`])
  })

  it('P2 ④:已登记的顶层 epub 放行 —— 含"导出会删掉旧清单"的收尾自查(登记名单跨删除传回)', async () => {
    const bookId = await 建书(三章)
    const epub = join(outDir, '测试书.epub')
    await writeFile(epub, 'PK\u0003\u0004已登记的 epub', 'utf8')
    // 本工具生成的清单(登记 epub:readManifestFiles 按形状收进 files)
    const first = await buildManifest(outDir, {
      bookId,
      title: 书名,
      genre: 类型,
      synopsis: 简介
    })
    expect(first.files.map((f) => f.file)).toContain('测试书.epub')
    expect(await auditExportDir(outDir)).toEqual([])

    // 再导一次:导出流程会**删掉旧 manifest.json** —— 已登记的 epub 不能被误判成未登记而拒绝
    expect((await exportBook(root, bookId, outDir)).章节数).toBe(3)
    expect(existsSync(join(outDir, EXPORT_MANIFEST_FILE))).toBe(false)
    expect(existsSync(epub)).toBe(true)
    expect(await readFile(epub, 'utf8')).toBe('PK\u0003\u0004已登记的 epub')

    // 发布链路随后重建清单 → 清单里仍有它 → 审计照常通过(与 publishPublic 的 ⓪/②/③/④ 同序)
    const again = await buildManifest(outDir, {
      bookId,
      title: 书名,
      genre: 类型,
      synopsis: 简介
    })
    expect(again.files.map((f) => f.file)).toContain('测试书.epub')
    expect(await auditExportDir(outDir)).toEqual([])
  })

  it('P2 ⑤:登记按大小写不敏感比对(Windows 口径),且镜像清理不碰 epub', async () => {
    const bookId = await 建书(三章)
    await writeFile(join(outDir, 'BOOK.EPUB'), 'PK\u0003\u0004', 'utf8')
    // 登记发生在**导出之前**(发布链路 ⓪ 的那道审计就在这个位置:目录里已有 epub 就必须先有登记)
    await buildManifest(outDir, { bookId, title: 书名, genre: 类型, synopsis: 简介 })
    expect(await auditExportDir(outDir)).toEqual([])
    // 大小写不同也认(登记名单按小写比较)
    expect(await auditExportDir(outDir, { registeredFiles: ['book.epub'] })).toEqual([])

    expect((await exportBook(root, bookId, outDir)).章节数).toBe(3)
    expect(existsSync(join(outDir, 'BOOK.EPUB'))).toBe(true)
  })

  it('M4 Task 2 ①:chapters/ 下的 epub 仍违规(EPUB 只能待在顶层)', async () => {
    const bookId = await 建书(三章)
    await mkdir(join(outDir, EXPORT_CHAPTER_DIR), { recursive: true })
    await writeFile(join(outDir, EXPORT_CHAPTER_DIR, '书.epub'), 'x', 'utf8')
    await expect(exportBook(root, bookId, outDir)).rejects.toThrow(
      /chapters\/书\.epub\(非本工具生成/
    )
  })
})

describe('P1-2:镜像清理范围收敛(不静默删非我方文件)', () => {
  /** 一个固定在过去的时间戳:用来证明「文件没被重写/删除」。 */
  const 过去 = new Date('2020-01-02T03:04:05Z')

  it('含 about.html 的目录 → 拒绝导出,内容与 mtime 原样保留', async () => {
    const bookId = await 建书(三章)
    const about = join(outDir, 'about.html')
    await writeFile(about, '<html>手写的关于页</html>', 'utf8')
    await utimes(about, 过去, 过去)
    const before = await stat(about)

    await expect(exportBook(root, bookId, outDir)).rejects.toThrow(
      /about\.html\(非本工具生成的文件\)/
    )
    const after = await stat(about)
    expect(after.mtimeMs).toBe(before.mtimeMs)
    expect(await readFile(about, 'utf8')).toBe('<html>手写的关于页</html>')
    expect(await 列文件(outDir)).toEqual(['about.html'])
  })

  it('含 notes.txt 的目录 → 拒绝导出且原样保留;清空后重试正常导出', async () => {
    const bookId = await 建书(三章)
    const notes = join(outDir, 'notes.txt')
    await writeFile(notes, '手写笔记', 'utf8')
    await utimes(notes, 过去, 过去)
    const before = await stat(notes)

    await expect(exportBook(root, bookId, outDir)).rejects.toThrow(
      /导出目录含非本工具生成的文件,请更换目录或清空后重试/
    )
    expect((await stat(notes)).mtimeMs).toBe(before.mtimeMs)
    expect(await readFile(notes, 'utf8')).toBe('手写笔记')
    expect(existsSync(join(outDir, EXPORT_INDEX_FILE))).toBe(false)

    // 错误信息给的出路可执行:清空后重试 → 正常导出
    await rm(notes, { force: true })
    expect((await exportBook(root, bookId, outDir)).章节数).toBe(3)
  })

  it('chapters/ 下手写页面 → 拒绝导出(旧版会在重导时把它静默删掉)', async () => {
    const bookId = await 建书(三章)
    await mkdir(join(outDir, EXPORT_CHAPTER_DIR), { recursive: true })
    const 手写 = join(outDir, EXPORT_CHAPTER_DIR, 'about.html')
    await writeFile(手写, '<html>手写</html>', 'utf8')
    await utimes(手写, 过去, 过去)
    const before = await stat(手写)

    const err = await exportBook(root, bookId, outDir).catch((e: unknown) => String(e))
    expect(String(err)).toContain('chapters/about.html(非本工具生成的章节页)')
    expect((await stat(手写)).mtimeMs).toBe(before.mtimeMs)
    expect(await readFile(手写, 'utf8')).toBe('<html>手写</html>')
    expect(existsSync(join(outDir, EXPORT_INDEX_FILE))).toBe(false)
  })

  it('纯我方产物目录 → 正常镜像更新:删陈旧章节页、保留 .git、幂等', async () => {
    const bookId = await 建书(三章)
    await exportBook(root, bookId, outDir)
    await mkdir(join(outDir, '.git'), { recursive: true })
    const head = join(outDir, '.git', 'HEAD')
    await writeFile(head, 'ref: refs/heads/main\n', 'utf8')
    await utimes(head, 过去, 过去)
    const headBefore = await stat(head)
    // 陈旧章节页(上次遗留;命名符合生成模式 → 属于我方产物 → 本次清掉)
    await writeFile(join(outDir, EXPORT_CHAPTER_DIR, '099.html'), '<html>陈旧</html>', 'utf8')

    expect((await exportBook(root, bookId, outDir)).章节数).toBe(3)
    expect(existsSync(join(outDir, EXPORT_CHAPTER_DIR, '099.html'))).toBe(false)
    expect(await 列文件(outDir)).toEqual([
      '.git/HEAD',
      'chapters/001.html',
      'chapters/002.html',
      'chapters/003.html',
      'index.html',
      'style.css'
    ])
    // .git 不在清理范围:mtime 未变
    expect((await stat(head)).mtimeMs).toBe(headBefore.mtimeMs)

    // 幂等:再导一次,产物逐字节一致
    const 快照 = await 读全部(outDir)
    await exportBook(root, bookId, outDir)
    expect(await 读全部(outDir)).toEqual(快照)
    expect(await auditExportDir(outDir)).toEqual([])
  })
})
