// publish/privatePack.ts 单测(M3 Task 3):私密内容包(zip)与单文件 HTML 变体。
//
// 覆盖:
// - `exportPrivatePack`:文件名 `{书名}-内容包-{ts}.zip`、章节数/字数、zip 结构
//   (`index.html` / `chapters/{3 位数字}.html` / `style.css` / `manifest.json`,条目 CRC 逐条复核);
// - **包内字节 = 磁盘导出物**(另起一次 exportBook + buildManifest 比对,同一注入时钟 → 逐字节一致);
// - **不含原稿/私密内容**:无 `.md`/`.markdown`/`.txt`、无 `.snapshots`/`_plan`/`settings.json`、
//   包内文本不含 `apiKey`(复用 Task 2 审计 + 本模块逐条复核);
// - `collectPackEntries` 白名单:混入 `.md` / `.snapshots` → 中文错误(拒绝打包);
// - M4 Task 2 ①:顶层 `*.epub` 在私密包白名单内(与发布物白名单同源:exporter.isAllowedRootFileName);
//   **M4 Task 2 评审 P2**:该白名单只管名字形状,打包前那道审计另要求"已登记在清单里" ——
//   未登记的顶层 epub 会被中文拦下,登记后正常打包(见 collectPackEntries 那组用例);
// - 排除章节、同名不覆盖(`-2` 后缀)、空书、书不存在 / 编号重复的中文错误透出;
// - `safeFileStem` / `timestampOf` 纯函数;单文件 HTML(转义、锚点、内联样式、无脚本)。
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createBook, createChapter, saveChapter } from '../../domain/library'
import { EPUB_UNREGISTERED_REASON, STYLE_CSS, exportBook } from '../exporter'
import { buildManifest } from '../manifest'
import {
  PACK_CHAPTER_DIR,
  PACK_INDEX_FILE,
  PACK_MANIFEST_FILE,
  PACK_STYLE_FILE,
  collectPackEntries,
  exportPrivatePack,
  exportSingleFileHtml,
  isPackEntryNameAllowed,
  renderSingleFileHtml,
  safeFileStem,
  timestampOf
} from '../privatePack'
import { ZIP_METHOD_STORE, readZipEntries, readZipEntryData, writeZip } from '../zip'

let root: string
let outDir: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pack-root-'))
  outDir = await mkdtemp(join(tmpdir(), 'pack-out-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
  await rm(outDir, { recursive: true, force: true })
})

/** 固定时钟:本地 2026-09-05 12:34:56 → 文件名时间戳 `20260905-123456`。 */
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

/** 从 zip 字节里取出「条目名 → 数据」,并在取出时顺带校验 CRC/长度(读取器自身会校验)。 */
function 解包(buf: Uint8Array): Map<string, Buffer> {
  const out = new Map<string, Buffer>()
  for (const e of readZipEntries(buf)) out.set(e.name, readZipEntryData(buf, e))
  return out
}

describe('exportPrivatePack:文件名与返回契约', () => {
  it('文件名 {书名}-内容包-{ts}.zip,章节数/字数/字节数正确', async () => {
    const bookId = await 建书([
      { title: '雪山之下', body: '第一段。\n\n第二段。' },
      { title: '雪谷', body: '第二章正文。' }
    ])
    const res = await exportPrivatePack(root, bookId, outDir, { now: () => NOW })

    expect(res.文件名).toBe('测试书-内容包-20260905-123456.zip')
    expect(res.路径).toBe(join(outDir, res.文件名))
    expect(existsSync(res.路径)).toBe(true)
    expect(res.章节数).toBe(2)
    expect(res.字数).toBeGreaterThan(0)
    expect(res.字节数).toBe((await stat(res.路径)).size)
    expect(res.条目).toEqual([
      'chapters/001.html',
      'chapters/002.html',
      'index.html',
      'manifest.json',
      'style.css'
    ])
  })

  it('同名内容包不覆盖:第二次自动加 -2,且内容逐字节一致(同一注入时钟)', async () => {
    const bookId = await 建书([{ title: '雪山之下', body: '正文' }])
    const a = await exportPrivatePack(root, bookId, outDir, { now: () => NOW })
    const b = await exportPrivatePack(root, bookId, outDir, { now: () => NOW })
    expect(a.文件名).toBe('测试书-内容包-20260905-123456.zip')
    expect(b.文件名).toBe('测试书-内容包-20260905-123456-2.zip')
    expect(existsSync(a.路径)).toBe(true)
    expect(existsSync(b.路径)).toBe(true)
    expect((await readFile(a.路径)).equals(await readFile(b.路径))).toBe(true)
  })

  it('排除章节:透传 excludeSortKeys,包内章节与章节数同步减少', async () => {
    const bookId = await 建书([
      { title: '雪山之下', body: '一' },
      { title: '雪谷', body: '二' },
      { title: '雪线', body: '三' }
    ])
    const res = await exportPrivatePack(root, bookId, outDir, {
      now: () => NOW,
      excludeSortKeys: ['002']
    })
    expect(res.章节数).toBe(2)
    expect(res.条目.filter((n) => n.startsWith('chapters/'))).toEqual([
      'chapters/001.html',
      'chapters/003.html'
    ])
  })

  it('空书:包内没有章节页,manifest.chapters 为空', async () => {
    const bookId = await 建书([])
    const res = await exportPrivatePack(root, bookId, outDir, { now: () => NOW })
    expect(res.章节数).toBe(0)
    expect(res.条目).toEqual(['index.html', 'manifest.json', 'style.css'])
    const buf = 解包(await readFile(res.路径))
    expect(JSON.parse(buf.get('manifest.json')!.toString('utf8')).chapters).toEqual([])
  })

  it('书不存在 → 中文错误,不留任何文件', async () => {
    await expect(exportPrivatePack(root, '不存在的书', outDir, { now: () => NOW })).rejects.toThrow(
      '书不存在'
    )
    expect(existsSync(join(outDir, '测试书-内容包-20260905-123456.zip'))).toBe(false)
  })

  it('章节编号重复 → Task 2 的中文错误原样透出', async () => {
    const bookId = await 建书([])
    await writeFile(join(root, bookId, '章节', '001-甲.md'), 'A', 'utf8')
    await writeFile(join(root, bookId, '章节', '001-乙.md'), 'B', 'utf8')
    await expect(exportPrivatePack(root, bookId, outDir, { now: () => NOW })).rejects.toThrow(
      /章节编号重复\(001\)/
    )
  })

  it('章节编号不是 3 位数字 → 中文错误透出', async () => {
    const bookId = await 建书([{ title: '正常章', body: '正文' }])
    await writeFile(join(root, bookId, '章节', '说明.md'), '手工文件', 'utf8')
    await expect(exportPrivatePack(root, bookId, outDir, { now: () => NOW })).rejects.toThrow(
      /章节编号不是 3 位数字/
    )
  })
})

describe('exportPrivatePack:zip 结构与内容', () => {
  it('条目齐全、方法 STORED、CRC 与长度自洽、manifest 字段正确', async () => {
    const bookId = await 建书([
      { title: '雪山之下', body: '第一段。\n\n**重点**' },
      { title: '雪谷', body: '第二章。' }
    ])
    const res = await exportPrivatePack(root, bookId, outDir, { now: () => NOW })
    const buf = await readFile(res.路径)
    expect(buf.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(true)

    const entries = readZipEntries(buf)
    expect(entries.map((e) => e.name)).toEqual([...res.条目].sort())
    for (const e of entries) {
      expect(e.method).toBe(ZIP_METHOD_STORE)
      const data = readZipEntryData(buf, e) // 内部已做 CRC32 + 长度校验
      expect(e.uncompressedSize).toBe(data.byteLength)
      expect(e.crc32).toBeGreaterThanOrEqual(0)
    }

    const 包 = 解包(buf)
    const index = 包.get(PACK_INDEX_FILE)!.toString('utf8')
    expect(index).toContain('测试书')
    expect(index).toContain('chapters/001.html')
    expect(index).not.toContain('<script')

    const manifest = JSON.parse(包.get(PACK_MANIFEST_FILE)!.toString('utf8'))
    expect(manifest.bookId).toBe(bookId)
    expect(manifest.title).toBe('测试书')
    expect(manifest.version).toBe(Math.floor(NOW / 1000))
    expect(manifest.chapters.map((c: { file: string }) => c.file)).toEqual([
      'chapters/001.html',
      'chapters/002.html'
    ])
    expect(包.get(PACK_STYLE_FILE)!.toString('utf8')).toBe(STYLE_CSS)
    // 包里都是相对路径的站点文件,没有绝对路径/父目录逃逸
    for (const name of res.条目) expect(name).not.toMatch(/^\/|\.\.|\\/)
  })

  it('包内字节 = 磁盘导出物(同期 exportBook + buildManifest 逐字节比对)', async () => {
    const bookId = await 建书([
      { title: '雪山之下', body: '第一段。\n\n第二段。' },
      { title: '雪谷', body: '# 小节\n\n正文' }
    ])
    const res = await exportPrivatePack(root, bookId, outDir, { now: () => NOW })

    const 对照 = await mkdtemp(join(tmpdir(), 'pack-ref-'))
    try {
      await exportBook(root, bookId, 对照)
      await buildManifest(
        对照,
        { bookId, title: 书名, genre: '奇幻', synopsis: '雪原上的故事。' },
        { now: () => NOW }
      )
      const 包 = 解包(await readFile(res.路径))
      expect([...包.keys()].sort()).toEqual(res.条目)
      for (const [name, data] of 包) {
        const 磁盘 = await readFile(join(对照, ...name.split('/')))
        expect(data.equals(磁盘), `条目 ${name} 与磁盘导出物不一致`).toBe(true)
      }
    } finally {
      await rm(对照, { recursive: true, force: true })
    }
  })

  it('不含任何原稿 / 私密内容(.md/.snapshots/_plan/settings.json/apiKey)', async () => {
    const bookId = await 建书([{ title: '雪山之下', body: '正文内容。\n\n第二段。' }])
    // 书目录里放上私密文件:它们绝不能进包(注:章节目录里的任何 .md 都会被当成章节,
    // 所以原稿笔记放在书根 —— 它同样属于「不能进包」的东西)
    await writeFile(join(root, bookId, '笔记.md'), '私密笔记', 'utf8')
    await mkdir(join(root, bookId, '.snapshots'), { recursive: true })
    await writeFile(join(root, bookId, 'settings.json'), '{"apiKey":"sk-secret"}', 'utf8')

    const res = await exportPrivatePack(root, bookId, outDir, { now: () => NOW })
    for (const name of res.条目) {
      expect(name.toLowerCase()).not.toMatch(/\.(md|markdown|txt)$/)
      expect(name).not.toContain('.snapshots')
      expect(name).not.toContain('_plan')
      expect(name.toLowerCase()).not.toContain('settings.json')
    }
    const 包 = 解包(await readFile(res.路径))
    for (const [, data] of 包) {
      const text = data.toString('utf8')
      expect(text).not.toContain('sk-secret')
      expect(text).not.toContain('私密笔记')
      expect(text).not.toMatch(/apikey/i)
    }
    // 原稿确实还在书库里(说明「没进包」不是因为源文件不存在)
    expect(existsSync(join(root, bookId, '笔记.md'))).toBe(true)
  })
})

describe('collectPackEntries:白名单复核(拒绝打包)', () => {
  async function 造站点(dir: string, extra?: (d: string) => Promise<void>): Promise<void> {
    await mkdir(join(dir, PACK_CHAPTER_DIR), { recursive: true })
    await writeFile(join(dir, PACK_INDEX_FILE), 'home', 'utf8')
    await writeFile(join(dir, PACK_STYLE_FILE), 'css', 'utf8')
    await writeFile(join(dir, PACK_MANIFEST_FILE), '{}', 'utf8')
    await writeFile(join(dir, PACK_CHAPTER_DIR, '001.html'), 'c1', 'utf8')
    if (extra) await extra(dir)
  }

  it('干净目录:返回全部白名单条目(排序)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pack-clean-'))
    try {
      await 造站点(dir)
      expect((await collectPackEntries(dir)).map((e) => e.name)).toEqual([
        'chapters/001.html',
        'index.html',
        'manifest.json',
        'style.css'
      ])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('混入 .md 原稿 → 中文错误(导出器审计拦下)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pack-md-'))
    try {
      await 造站点(dir, async (d) => {
        await writeFile(join(d, '笔记.md'), '# 原稿', 'utf8')
      })
      await expect(collectPackEntries(dir)).rejects.toThrow(/含非本工具生成的文件|笔记\.md/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('混入 .snapshots 目录 / 手写 html → 中文错误', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pack-private-'))
    try {
      await 造站点(dir, async (d) => {
        await mkdir(join(d, '.snapshots'), { recursive: true })
        await writeFile(join(d, PACK_CHAPTER_DIR, 'about.html'), '手写页面', 'utf8')
      })
      await expect(collectPackEntries(dir)).rejects.toThrow(/非本工具生成/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('白名单外的顶层目录 / 含 apiKey 文本 → 中文错误', async () => {
    const dirA = await mkdtemp(join(tmpdir(), 'pack-dir-'))
    const dirB = await mkdtemp(join(tmpdir(), 'pack-key-'))
    try {
      await 造站点(dirA, async (d) => {
        await mkdir(join(d, 'assets'), { recursive: true })
      })
      await expect(collectPackEntries(dirA)).rejects.toThrow(/assets/)
      await 造站点(dirB, async (d) => {
        await writeFile(join(d, PACK_INDEX_FILE), 'const apiKey = "x"', 'utf8')
      })
      await expect(collectPackEntries(dirB)).rejects.toThrow(/apiKey/)
    } finally {
      await rm(dirA, { recursive: true, force: true })
      await rm(dirB, { recursive: true, force: true })
    }
  })

  // M4 Task 2 ①:EPUB 白名单的**第三处**(私密包条目白名单)—— 与发布物白名单同源(共用
  // exporter.isAllowedRootFileName),故顶层 `*.epub` 名字形状同样放行;`.md/.txt` 那道独立后缀拒绝不受影响。
  // M4 Task 2 评审 P2:打包前那道审计(与公开档同一份 `assertExportClean`)多一道**登记**要求 ——
  // 未登记的顶层 epub 会被中文拦下;登记过(清单里有它)则照常打包。
  it('顶层 *.epub:名字形状在私密包白名单内;未登记的会被审计拦下,登记后正常打包', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pack-epub-'))
    try {
      await 造站点(dir, async (d) => {
        await writeFile(join(d, '测试书.epub'), 'PK\u0003\u0004', 'utf8')
      })
      expect(isPackEntryNameAllowed('测试书.epub')).toBe(true)
      expect(isPackEntryNameAllowed('BOOK.EPUB')).toBe(true)
      expect(isPackEntryNameAllowed(`chapters/书.epub`)).toBe(false) // 章节目录下仍只认 3 位数字.html

      // 未登记(造站点里那份 manifest 是假的 `{}`)→ 打包前审计中文拒绝(评审 P2 同源闸门)
      await expect(collectPackEntries(dir)).rejects.toThrow(EPUB_UNREGISTERED_REASON)

      // 登记之后(本工具生成的清单里含它)→ 条目顺序由 zip.collectFiles 决定
      // (含中文名时与语言环境有关)→ 这里只断言**集合**
      await buildManifest(dir, { bookId: 'pack-epub', title: '测试书' })
      const names = (await collectPackEntries(dir)).map((e) => e.name)
      expect([...names].sort()).toEqual(
        ['chapters/001.html', 'index.html', 'manifest.json', 'style.css', '测试书.epub'].sort()
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('纯函数:文件名消毒与时间戳', () => {
  it('safeFileStem:替换非法字符/去尾点、空名回落、设备名避让、限长', () => {
    expect(safeFileStem('测试书')).toBe('测试书')
    expect(safeFileStem('雪/原:纪?')).toBe('雪_原_纪_')
    expect(safeFileStem('   ')).toBe('未命名')
    expect(safeFileStem('CON')).toBe('_CON')
    expect(safeFileStem('nul')).toBe('_nul')
    expect(safeFileStem('尾巴点...')).toBe('尾巴点')
    expect(safeFileStem('a'.repeat(100))).toHaveLength(60)
  })

  it('timestampOf:YYYYMMDD-HHmmss(本地时间,可排序、无冒号)', () => {
    expect(timestampOf(new Date(2026, 8, 5, 12, 34, 56).getTime())).toBe('20260905-123456')
    expect(timestampOf(new Date(2026, 0, 1, 0, 0, 0).getTime())).toBe('20260101-000000')
  })

  it('书名含非法字符时,内容包文件名被消毒', async () => {
    const bookId = await 建书([{ title: '章', body: '正文' }], { title: '雪/原:纪?' })
    const res = await exportPrivatePack(root, bookId, outDir, { now: () => NOW })
    expect(res.文件名).toBe('雪_原_纪_-内容包-20260905-123456.zip')
    expect(res.文件名).not.toMatch(/[\\/:*?"<>|]/)
  })
})

describe('单文件 HTML 变体', () => {
  it('目录锚点 + 全部章节 + 内联样式 + 无脚本/无外链', async () => {
    const bookId = await 建书([
      { title: '雪山之下', body: '第一段。\n\n第二段。' },
      { title: '雪谷', body: '**加粗**' }
    ])
    const { html, 章节数, 字数 } = await renderSingleFileHtml(root, bookId)
    expect(章节数).toBe(2)
    expect(字数).toBeGreaterThan(0)
    expect(html).toContain(`<style>\n${STYLE_CSS}</style>`)
    expect(html).toContain('href="#ch-001"')
    expect(html).toContain('id="ch-001"')
    expect(html).toContain('id="ch-002"')
    expect(html).toContain('第 001 章 雪山之下')
    expect(html).toContain('第 002 章 雪谷')
    expect(html).toContain('<strong>加粗</strong>')
    expect(html).not.toContain('<script')
    expect(html).not.toContain('http://')
    expect(html).not.toContain('https://')
    expect(html.endsWith('\n')).toBe(true)
  })

  it('转义:书名 / 简介 / 章节标题里的 HTML 特殊字符被转义', async () => {
    // 章节标题经 domain 的 sanitizeName 会换掉 `/ : * ? " < > |`(目录名安全),但 `&` 会原样保留 ——
    // 这正是「manifest/标题里是原文、插 HTML 前必须转义」要防的形态
    const bookId = await 建书(
      [{ title: '甲&乙丙', body: '<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>' }],
      { title: 'A<b>B</b>', synopsis: '<i>简介</i>' }
    )
    const { html } = await renderSingleFileHtml(root, bookId)
    expect(html).toContain('A&lt;b&gt;B&lt;/b&gt;')
    expect(html).not.toContain('<b>B</b>')
    expect(html).toContain('&lt;i&gt;简介&lt;/i&gt;')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<img src=x')
    // 章节标题(原文含 &)在目录与正文标题两处都被转义
    expect(html).toContain('第 001 章 甲&amp;乙丙')
    expect(html).not.toContain('第 001 章 甲&乙丙')
  })

  it('空书:占位段落;exportSingleFileHtml 落盘并返回字节数', async () => {
    const bookId = await 建书([])
    const { html, 章节数 } = await renderSingleFileHtml(root, bookId)
    expect(章节数).toBe(0)
    expect(html).toContain('(暂无章节)')

    const file = join(outDir, '深', '一层', '测试书-单文件.html')
    const res = await exportSingleFileHtml(root, bookId, file)
    expect(res.章节数).toBe(0)
    expect(res.路径).toBe(file)
    expect(res.字节数).toBe((await stat(file)).size)
    expect(await readFile(file, 'utf8')).toBe(html)
  })

  it('书不存在 → 中文错误', async () => {
    await expect(renderSingleFileHtml(root, '无此书')).rejects.toThrow('书不存在')
  })
})

describe('zip 读取器的交叉验证', () => {
  it('自研写出的包能被自研读取器完整还原(含条目顺序)', () => {
    const buf = writeZip([
      { name: 'b.html', data: Buffer.from('B') },
      { name: 'a.html', data: Buffer.from('A') }
    ])
    const names = readZipEntries(buf).map((e) => e.name)
    expect(names).toEqual(['a.html', 'b.html'])
  })
})
