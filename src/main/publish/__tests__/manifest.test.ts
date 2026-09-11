// publish/manifest.ts 单测(M3 Task 2;M4 Task 2 ① 补 `files` 章节外条目):站点清单的结构、哈希与版本口径。
//
// 覆盖:
// - `buildManifest` 写出 `outDir/manifest.json` 并返回同一对象(2 空格缩进 + 结尾换行);
// - 字段齐全:schema(=MANIFEST_SCHEMA,现 2)/ bookId / title / genre / synopsis / version / updatedAt
//   / chapters / **files** / generator(version = 注入时钟的秒级时间戳;`opts.version` 可传递增号覆盖);
// - 章节条目:sortKey / title / file(`chapters/{sortKey}.html`)/ bytes / sha256,按 sortKey 升序;
// - **bytes 与 sha256 与磁盘实际字节一致**:与测试侧独立 `node:crypto` + `statSync` 复核;
// - 章节元信息来源:章节页 head 的 meta 标签(属性顺序无关);手写页面没有 meta → 回落文件名主干;
// - 空书 / `chapters` 目录缺失 → `chapters: []`,清单照样生成;
// - **M4 Task 2 ①:`files` = 白名单内的章节外顶层产物**(index.html / style.css / `*.epub`;封面同理),
//   排除 `manifest.json` 自己、排除白名单外文件与目录,哈希与磁盘一致、按文件名升序;
// - `sha256Of` 已知向量、`renderManifest` 纯函数格式化。
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createBook, createChapter, saveChapter } from '../../domain/library'
import { EXPORT_CHAPTER_DIR, EXPORT_MANIFEST_FILE, exportBook } from '../exporter'
import {
  MANIFEST_FILE,
  MANIFEST_GENERATOR,
  MANIFEST_SCHEMA,
  buildManifest,
  manifestVersionOf,
  readManifestChapters,
  readManifestFiles,
  renderManifest,
  sha256Of
} from '../manifest'
import type { Manifest, ManifestFile } from '../manifest'

let root: string
let outDir: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'manifest-root-'))
  outDir = await mkdtemp(join(tmpdir(), 'manifest-site-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
  await rm(outDir, { recursive: true, force: true })
})

/** 固定时钟:本地 2026-09-05 12:34:56(version 与 updatedAt 同源)。 */
const NOW = new Date(2026, 8, 5, 12, 34, 56).getTime()
const 元信息 = { bookId: '测试书', title: '测试书', genre: '奇幻', synopsis: '雪原上的故事。' }

async function 建书导站(
  chapters: { title: string; body: string }[]
): Promise<{ bookId: string; outDir: string }> {
  const meta = await createBook(root, {
    title: 元信息.title,
    genre: 元信息.genre,
    synopsis: 元信息.synopsis
  })
  for (const c of chapters) {
    const info = await createChapter(root, meta.id, c.title)
    await saveChapter(root, meta.id, info.id, c.body)
  }
  await exportBook(root, meta.id, outDir)
  return { bookId: meta.id, outDir }
}

describe('buildManifest:结构与落盘', () => {
  it('写出 manifest.json 并返回同一对象(2 空格缩进 + 结尾换行)', async () => {
    const { bookId } = await 建书导站([{ title: '雪山之下', body: '正文' }])
    const manifest = await buildManifest(outDir, 元信息, { now: () => NOW })

    const file = join(outDir, MANIFEST_FILE)
    expect(MANIFEST_FILE).toBe(EXPORT_MANIFEST_FILE)
    expect(existsSync(file)).toBe(true)
    const text = await readFile(file, 'utf8')
    expect(text.endsWith('\n')).toBe(true)
    expect(text).toContain(`\n  "schema": ${MANIFEST_SCHEMA},`)
    expect(JSON.parse(text)).toEqual(manifest)
    expect(manifest.bookId).toBe(bookId)
  })

  it('字段齐全:schema/bookId/title/genre/synopsis/version/updatedAt/chapters/files/generator', async () => {
    await 建书导站([{ title: '雪山之下', body: '正文' }])
    const manifest = await buildManifest(outDir, 元信息, { now: () => NOW })
    expect(manifest.schema).toBe(MANIFEST_SCHEMA)
    expect(manifest.generator).toBe(MANIFEST_GENERATOR)
    expect(manifest.title).toBe('测试书')
    expect(manifest.genre).toBe('奇幻')
    expect(manifest.synopsis).toBe('雪原上的故事。')
    expect(manifest.version).toBe(manifestVersionOf(NOW))
    expect(manifest.updatedAt).toBe(new Date(NOW).toISOString())
    expect(Array.isArray(manifest.files)).toBe(true)
  })

  it('version:默认取注入时钟的秒级时间戳;opts.version 传递增号覆盖', async () => {
    await 建书导站([{ title: '雪山之下', body: '正文' }])
    const a = await buildManifest(outDir, 元信息, { now: () => NOW })
    expect(a.version).toBe(Math.floor(NOW / 1000))
    const b = await buildManifest(outDir, 元信息, { now: () => NOW, version: a.version + 1 })
    expect(b.version).toBe(a.version + 1)
  })

  it('meta 缺省字段(genre/synopsis 未传)→ 空串,不写 undefined', async () => {
    await 建书导站([])
    const manifest = await buildManifest(outDir, { bookId: 'x', title: 'y' }, { now: () => NOW })
    expect(manifest.genre).toBe('')
    expect(manifest.synopsis).toBe('')
    expect(await readFile(join(outDir, MANIFEST_FILE), 'utf8')).not.toContain('undefined')
  })
})

describe('buildManifest:章节条目与哈希', () => {
  it('章节条目按 sortKey 升序,file 为 chapters/{sortKey}.html,标题取自章节页', async () => {
    await 建书导站([
      { title: '雪山之下', body: '一' },
      { title: '雪谷', body: '二' },
      { title: '雪线', body: '三' }
    ])
    const manifest = await buildManifest(outDir, 元信息, { now: () => NOW })
    expect(manifest.chapters.map((c) => [c.sortKey, c.title, c.file])).toEqual([
      ['001', '雪山之下', 'chapters/001.html'],
      ['002', '雪谷', 'chapters/002.html'],
      ['003', '雪线', 'chapters/003.html']
    ])
  })

  it('bytes 与 sha256 与磁盘实际字节一致(独立 node:crypto/statSync 复核)', async () => {
    await 建书导站([
      { title: '雪山之下', body: '第一段。\n\n第二段。' },
      { title: '雪谷', body: '# 小节\n\n**重点**' }
    ])
    const manifest = await buildManifest(outDir, 元信息, { now: () => NOW })
    expect(manifest.chapters).toHaveLength(2)
    for (const c of manifest.chapters) {
      const file = join(outDir, ...c.file.split('/'))
      const buf = readFileSync(file)
      expect(c.bytes).toBe(statSync(file).size)
      expect(c.bytes).toBe(buf.byteLength)
      expect(c.sha256).toBe(createHash('sha256').update(buf).digest('hex'))
      expect(c.sha256).toMatch(/^[0-9a-f]{64}$/)
    }
    // 不同章节 → 不同哈希(哈希确实按文件内容算,而不是常量)
    expect(manifest.chapters[0].sha256).not.toBe(manifest.chapters[1].sha256)
  })

  it('元信息齐全时才需要书库:清单只读 outDir(改章节页 → 哈希随之变化)', async () => {
    await 建书导站([{ title: '雪山之下', body: '正文' }])
    const before = await buildManifest(outDir, 元信息, { now: () => NOW })
    await writeFile(join(outDir, EXPORT_CHAPTER_DIR, '001.html'), '<html>改过</html>', 'utf8')
    const after = await buildManifest(outDir, 元信息, { now: () => NOW })
    expect(after.chapters[0].sha256).not.toBe(before.chapters[0].sha256)
    expect(after.chapters[0].bytes).toBe(Buffer.byteLength('<html>改过</html>'))
  })
})

describe('buildManifest:空书与手写页面', () => {
  it('空书:chapters 为空数组,清单照样落盘', async () => {
    await 建书导站([])
    const manifest = await buildManifest(outDir, 元信息, { now: () => NOW })
    expect(manifest.chapters).toEqual([])
    expect(existsSync(join(outDir, MANIFEST_FILE))).toBe(true)
  })

  it('chapters 目录缺失 → 空数组(不报错)', async () => {
    expect(await readManifestChapters(outDir)).toEqual([])
    const manifest = await buildManifest(outDir, 元信息, { now: () => NOW })
    expect(manifest.chapters).toEqual([])
  })

  it('手写页面:meta 属性顺序无关、实体反转义;无 meta → 回落文件名主干', async () => {
    await mkdir(join(outDir, EXPORT_CHAPTER_DIR), { recursive: true })
    await writeFile(
      join(outDir, EXPORT_CHAPTER_DIR, '007.html'),
      '<html><head><meta name="chapter-sort-key" content="007" />' +
        '<meta name="chapter-title" content="甲&amp;乙&lt;丙&gt;" /></head></html>',
      'utf8'
    )
    // 属性顺序反过来也要读得出来
    await writeFile(
      join(outDir, EXPORT_CHAPTER_DIR, '008.html'),
      '<html><head><meta content="倒序标题" name="chapter-title" /></head></html>',
      'utf8'
    )
    // 完全没有 meta(非本导出器生成)→ sortKey/title 都回落文件名主干
    await writeFile(
      join(outDir, EXPORT_CHAPTER_DIR, '009.html'),
      '<html><head></head><body>无 meta</body></html>',
      'utf8'
    )
    const chapters = await readManifestChapters(outDir)
    expect(chapters.map((c) => [c.sortKey, c.title])).toEqual([
      ['007', '甲&乙<丙>'],
      ['008', '倒序标题'],
      ['009', '009']
    ])
  })
})

describe('buildManifest:files(章节外顶层产物,M4 Task 2 ①)', () => {
  it('普通站点导出:files = index.html + style.css(白名单内的顶层文件),不含 manifest.json 自己', async () => {
    await 建书导站([{ title: '雪山之下', body: '正文' }])
    const manifest = await buildManifest(outDir, 元信息, { now: () => NOW })
    expect(manifest.files.map((f) => f.file)).toEqual(['index.html', 'style.css'])
    // 自指会导致"写清单前算的哈希"与落盘内容必然不符 → 必须排除
    expect(manifest.files.some((f) => f.file === MANIFEST_FILE)).toBe(false)
    // chapters/ 是目录 → 不进 files(章节条目只归 chapters)
    expect(manifest.files.some((f) => f.file.startsWith('chapters'))).toBe(false)
  })

  it('顶层 *.epub 入清单(bytes/sha256 与磁盘一致),顺序按文件名升序', async () => {
    await 建书导站([{ title: '雪山之下', body: '正文' }])
    await writeFile(join(outDir, '测试书.epub'), 'PK\u0003\u0004假装是 epub', 'utf8')
    await writeFile(join(outDir, 'cover.png'), 'fakepng', 'utf8')
    const manifest = await buildManifest(outDir, 元信息, { now: () => NOW })
    expect(manifest.files.map((f) => f.file)).toEqual([
      'cover.png',
      'index.html',
      'style.css',
      '测试书.epub'
    ])
    const epub = manifest.files.find((f) => f.file === '测试书.epub')!
    const buf = readFileSync(join(outDir, '测试书.epub'))
    expect(epub.bytes).toBe(buf.byteLength)
    expect(epub.bytes).toBe(statSync(join(outDir, '测试书.epub')).size)
    expect(epub.sha256).toBe(createHash('sha256').update(buf).digest('hex'))
    expect(epub.sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it('白名单外的顶层文件不进 files(不是本工具产物;由 assertExportClean 另行中文拒绝)', async () => {
    await 建书导站([])
    await writeFile(join(outDir, 'notes.txt'), '手放的文件', 'utf8')
    await writeFile(join(outDir, '.env'), 'TOKEN=1', 'utf8')
    const manifest = await buildManifest(outDir, 元信息, { now: () => NOW })
    expect(manifest.files.map((f) => f.file)).toEqual(['index.html', 'style.css'])
    expect(await readManifestFiles(outDir)).toEqual(manifest.files)
  })

  it('目录缺失 → files 为空数组(不报错,与 chapters 同法)', async () => {
    await rm(outDir, { recursive: true, force: true })
    expect(await readManifestFiles(outDir)).toEqual([])
    const manifest = await buildManifest(outDir, 元信息, { now: () => NOW })
    expect(manifest.files).toEqual([])
    expect(manifest.chapters).toEqual([])
  })

  it('EPUB 内容变化 → 哈希随之变化(增量拉取据此发现"换了一版 EPUB")', async () => {
    await 建书导站([])
    await writeFile(join(outDir, '书.epub'), 'v1', 'utf8')
    const before = await buildManifest(outDir, 元信息, { now: () => NOW })
    await writeFile(join(outDir, '书.epub'), 'v2-更长一些', 'utf8')
    const after = await buildManifest(outDir, 元信息, { now: () => NOW })
    const pick = (m: Manifest): ManifestFile => {
      const hit = m.files.find((f) => f.file === '书.epub')
      if (hit === undefined) throw new Error('清单里应有 书.epub')
      return hit
    }
    expect(pick(after).sha256).not.toBe(pick(before).sha256)
    expect(pick(after).bytes).not.toBe(pick(before).bytes)
  })
})

describe('纯函数', () => {
  it('sha256Of:已知向量(Node createHash 一致)', () => {
    expect(sha256Of('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    expect(sha256Of('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    // 文本与字节一致(UTF-8)
    expect(sha256Of('雪')).toBe(sha256Of(Buffer.from('雪', 'utf8')))
  })

  it('renderManifest:2 空格缩进 + 结尾换行,可 JSON.parse 还原', () => {
    const manifest: Manifest = {
      schema: MANIFEST_SCHEMA,
      bookId: 'b',
      title: 't',
      genre: '',
      synopsis: '',
      version: 1,
      updatedAt: '2026-09-05T00:00:00.000Z',
      chapters: [],
      files: [],
      generator: MANIFEST_GENERATOR
    }
    const text = renderManifest(manifest)
    expect(text).toBe(`${JSON.stringify(manifest, null, 2)}\n`)
    expect(JSON.parse(text)).toEqual(manifest)
  })
})
