// publish/zip.ts 单测(M3 Task 3):自研最小 ZIP 写器 / 读取器。
//
// 覆盖:
// - `crc32` 已知向量(与 zlib/gzip 同一多项式);
// - `dosDateTime` 编码与「1980 边界夹取」;
// - `writeZip` → `readZipEntries` / `readZipEntryData` 往返:条目名、方法、长度、CRC 全部自洽;
// - 条目名 UTF-8(中文)、条目名安全校验(绝对路径 / `..` / 空名)、默认按名排序(可复现;
//   `sort:false` 保持传入顺序);
// - 破坏性用例(数据被改 → CRC 校验失败;方法被伪造成 DEFLATE → 明确拒绝);
// - 非法包(乱码)→ 中文错误;`zipDirectory` 递归打包目录。
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ZIP_METHOD_DEFLATE,
  ZIP_METHOD_STORE,
  assertSafeEntryName,
  collectFiles,
  crc32,
  dosDateTime,
  readZipEntries,
  readZipEntryData,
  writeZip,
  zipDirectory
} from '../zip'

let base: string

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'zip-test-'))
})

afterEach(async () => {
  await rm(base, { recursive: true, force: true })
})

const 时间 = new Date(2026, 8, 5, 12, 34, 56)

describe('crc32', () => {
  it('已知向量(与 zlib 一致)', () => {
    expect(crc32(Buffer.from('123456789', 'utf8'))).toBe(0xcbf43926)
    expect(crc32(Buffer.from('', 'utf8'))).toBe(0)
    expect(crc32(Buffer.from('a', 'utf8'))).toBe(0xe8b7be43)
    expect(crc32(Buffer.from('雪', 'utf8'))).toBe(crc32(Buffer.from('雪', 'utf8')))
  })

  it('返回无符号 32 位整数', () => {
    const v = crc32(Buffer.from('The quick brown fox jumps over the lazy dog', 'utf8'))
    expect(v).toBe(0x414fa339)
    expect(v >>> 0).toBe(v)
  })
})

describe('dosDateTime', () => {
  it('编码可反解回原值(秒按 2 秒精度截断)', () => {
    const { time, date } = dosDateTime(时间)
    expect(((date >> 9) & 0x7f) + 1980).toBe(2026)
    expect((date >> 5) & 0x0f).toBe(9)
    expect(date & 0x1f).toBe(5)
    expect(time >> 11).toBe(12)
    expect((time >> 5) & 0x3f).toBe(34)
    expect((time & 0x1f) * 2).toBe(56)
  })

  it('早于 1980 的年份夹到 1980(避免写出非法 DOS 时间)', () => {
    const { date } = dosDateTime(new Date(1970, 0, 1))
    expect(((date >> 9) & 0x7f) + 1980).toBe(1980)
  })
})

describe('writeZip / readZipEntries:结构化往返', () => {
  it('条目名、方法、长度、CRC 全部自洽', () => {
    const buf = writeZip(
      [
        { name: 'index.html', data: Buffer.from('<html>首页</html>', 'utf8') },
        { name: 'chapters/001.html', data: Buffer.from('<html>第一章</html>', 'utf8') },
        { name: 'style.css', data: Buffer.from('body{}', 'utf8') }
      ],
      { mtime: 时间 }
    )

    const entries = readZipEntries(buf)
    expect(entries.map((e) => e.name)).toEqual(['chapters/001.html', 'index.html', 'style.css'])
    for (const e of entries) {
      expect(e.method).toBe(ZIP_METHOD_STORE)
      const data = readZipEntryData(buf, e)
      expect(e.crc32).toBe(crc32(data))
      expect(e.compressedSize).toBe(data.byteLength)
      expect(e.uncompressedSize).toBe(data.byteLength)
    }
    const index = entries.find((e) => e.name === 'index.html')
    expect(index).toBeDefined()
    expect(readZipEntryData(buf, index!).toString('utf8')).toBe('<html>首页</html>')
    expect(index!.crc32).toBe(crc32(Buffer.from('<html>首页</html>', 'utf8')))
  })

  it('中文条目名按 UTF-8 写入并原样读回', () => {
    const buf = writeZip([{ name: '章节/第一章.html', data: Buffer.from('正文', 'utf8') }], {
      mtime: 时间
    })
    const [entry] = readZipEntries(buf)
    expect(entry.name).toBe('章节/第一章.html')
    expect(readZipEntryData(buf, entry).toString('utf8')).toBe('正文')
  })

  it('默认按条目名排序(逐字节可复现);sort:false 保持传入顺序', () => {
    const a = { name: 'b.html', data: Buffer.from('b') }
    const b = { name: 'a.html', data: Buffer.from('a') }
    expect(readZipEntries(writeZip([a, b], { mtime: 时间 })).map((e) => e.name)).toEqual([
      'a.html',
      'b.html'
    ])
    expect(
      readZipEntries(writeZip([a, b], { mtime: 时间, sort: false })).map((e) => e.name)
    ).toEqual(['b.html', 'a.html'])
    // 同样输入 + 同样注入时间 → 逐字节相同
    expect(writeZip([a, b], { mtime: 时间 }).equals(writeZip([b, a], { mtime: 时间 }))).toBe(true)
  })

  it('空包也是合法的 zip(0 条目)', () => {
    const buf = writeZip([], { mtime: 时间 })
    expect(readZipEntries(buf)).toEqual([])
  })
})

describe('读取器的破坏性防护', () => {
  it('数据被改动 → CRC32 校验失败(中文错误)', () => {
    const buf = writeZip([{ name: 'a.txt', data: Buffer.from('hello') }], { mtime: 时间 })
    const [entry] = readZipEntries(buf)
    const dataOffset = entry.offset + 30 + 'a.txt'.length
    buf[dataOffset] = 'H'.charCodeAt(0) // 'h' → 'H'
    expect(() => readZipEntryData(buf, entry)).toThrow(/CRC32 校验失败/)
  })

  it('方法被伪造成 DEFLATE → 明确拒绝(不返回垃圾数据)', () => {
    const buf = writeZip([{ name: 'a.txt', data: Buffer.from('hello') }], { mtime: 时间 })
    const [entry] = readZipEntries(buf)
    expect(() => readZipEntryData(buf, { ...entry, method: ZIP_METHOD_DEFLATE })).toThrow(
      /只支持 STORED/
    )
  })

  it('不是 zip 的字节 → 中文错误;截断的中央目录 → 中文错误', () => {
    expect(() => readZipEntries(Buffer.from('这不是一个 zip 文件'))).toThrow(/不是有效的 zip/)
    const buf = writeZip([{ name: 'a.txt', data: Buffer.from('hello') }], { mtime: 时间 })
    const eocd = buf.length - 22
    // 把中央目录起始偏移指到越界处 → 解析时报损坏
    const broken = Buffer.from(buf)
    broken.writeUInt32LE(broken.length + 10, eocd + 16)
    expect(() => readZipEntries(broken)).toThrow(/已损坏|截断/)
  })
})

describe('assertSafeEntryName', () => {
  it('拒绝绝对路径 / 盘符 / `..` 逃逸 / 空名,并把反斜杠规范成 `/`', () => {
    expect(assertSafeEntryName('chapters/001.html')).toBe('chapters/001.html')
    expect(assertSafeEntryName('chapters\\001.html')).toBe('chapters/001.html')
    for (const bad of ['', '  ', '/etc/passwd', 'C:\\x\\y', '../a.txt', 'a/../../b.txt', 'a//b']) {
      expect(() => assertSafeEntryName(bad)).toThrow(/条目名非法/)
    }
  })
})

describe('zipDirectory', () => {
  it('递归打包目录(条目名 = 相对路径)', async () => {
    const dir = join(base, 'pkg')
    await mkdir(join(dir, 'chapters'), { recursive: true })
    await writeFile(join(dir, 'index.html'), 'home', 'utf8')
    await writeFile(join(dir, 'chapters', '001.html'), 'c1', 'utf8')

    const buf = await zipDirectory(dir, { mtime: 时间 })
    const entries = readZipEntries(buf)
    expect(entries.map((e) => e.name)).toEqual(['chapters/001.html', 'index.html'])
    const byName = new Map(entries.map((e) => [e.name, e]))
    expect(readZipEntryData(buf, byName.get('chapters/001.html')!).toString('utf8')).toBe('c1')
    expect(await collectFiles(dir)).toEqual([
      { name: 'chapters/001.html', path: join(dir, 'chapters', '001.html') },
      { name: 'index.html', path: join(dir, 'index.html') }
    ])
  })
})
