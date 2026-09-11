// 最小 ZIP 读写器(M3 Task 3):零原生依赖、纯 JS,给「私密内容包」用(后续 Task 5 的 EPUB3 容器复用)。
//
// 为什么自研而不是引依赖:内容包 / EPUB 只需要**最朴素的容器**能力(打包一批文件 + 读回来校验),
// STORED(不压缩)即可满足;引 zip 库会引入压缩/流式/加密等一堆用不上的攻击面与原生依赖风险。
//
// 写:`crc32` + 本地文件头(0x04034b50)+ 中央目录(0x02014b50)+ EOCD(0x06054b50),
//    条目名按 UTF-8 编码并置通用位标记 0x0800(UTF-8 名),所以中文文件名也正确。
// 读:只实现 STORED(method 0)的解析与 **CRC32 校验** —— 读回时逐条比对 CRC 与长度,
//    足以证明「包没写坏、条目名与内容对得上」;遇到 DEFLATE 等未实现方法抛中文错误而不是返回垃圾。
import { readdir, readFile } from 'node:fs/promises'
import { join, posix } from 'node:path'

/** STORED(不压缩):本模块目前唯一写出的压缩方法。 */
export const ZIP_METHOD_STORE = 0
/** DEFLATE:读取时会被明确拒绝(未实现,不留「假装能解」的坑)。 */
export const ZIP_METHOD_DEFLATE = 8

const LOCAL_HEADER_SIG = 0x04034b50
const CENTRAL_HEADER_SIG = 0x02014b50
const EOCD_SIG = 0x06054b50
/** 置位表示条目名按 UTF-8 编码(RFC 1951 之外的通用约定,现代解压器都认)。 */
const FLAG_UTF8 = 0x0800
/** ZIP 固定用 DOS 时间(1980 起算)。 */
const DOS_EPOCH_YEAR = 1980

// ---- CRC32(标准多项式 0xEDB88320,与 zip/gzip 一致) ----------------------

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = (c & 1) === 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[i] = c >>> 0
  }
  return table
})()

/** 计算 CRC32(返回无符号 32 位整数)。已知向量:`crc32('123456789') === 0xcbf43926`。 */
export function crc32(data: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/** DOS 日期时间对(`time` = 时/分/秒,`date` = 年/月/日);超出 1980–2107 会被夹到边界。 */
export function dosDateTime(when: Date): { time: number; date: number } {
  const year = Math.min(2107, Math.max(DOS_EPOCH_YEAR, when.getFullYear()))
  const date = ((year - DOS_EPOCH_YEAR) << 9) | ((when.getMonth() + 1) << 5) | when.getDate()
  const time = (when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1)
  return { time, date }
}

// ---- 写入 -------------------------------------------------------------------

export interface ZipInputEntry {
  /** 条目名(包内路径,**始终用 `/` 分隔**;ZIP 规范要求) */
  name: string
  data: Uint8Array
  /** 条目时间(缺省 = 调用方传入的默认时间) */
  mtime?: Date
}

export interface ZipWriteOptions {
  /** 所有条目的默认时间(缺省当前时间);固定它可以得到**逐字节可复现**的包。 */
  mtime?: Date
  /** 条目名排序(缺省按名升序 → 可复现;false = 保持传入顺序) */
  sort?: boolean
}

/** 条目名校验:非空、不含反斜杠/绝对路径/`..` 逃逸、不以 `/` 开头(避免解压时逃逸目录)。 */
export function assertSafeEntryName(name: string): string {
  const n = name.trim().replace(/\\/g, '/')
  const bad =
    n === '' ||
    n.startsWith('/') ||
    /^[A-Za-z]:/.test(n) ||
    n.split('/').some((seg) => seg === '..' || seg === '')
  if (bad) throw new Error(`内容包条目名非法:${name}`)
  return n
}

/** 打包成 ZIP(STORED,不压缩)。返回 Buffer。 */
export function writeZip(entries: readonly ZipInputEntry[], opts: ZipWriteOptions = {}): Buffer {
  const baseTime = opts.mtime ?? new Date()
  const list = [...entries]
  if (opts.sort !== false) list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0

  for (const entry of list) {
    const name = assertSafeEntryName(entry.name)
    const nameBuf = Buffer.from(name, 'utf8')
    const dataBuf = Buffer.from(entry.data)
    const { time, date } = dosDateTime(entry.mtime ?? baseTime)
    const crc = crc32(dataBuf)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(LOCAL_HEADER_SIG, 0)
    local.writeUInt16LE(20, 4) // version needed
    local.writeUInt16LE(FLAG_UTF8, 6)
    local.writeUInt16LE(ZIP_METHOD_STORE, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(dataBuf.length, 18) // compressed size(= 原文,STORED)
    local.writeUInt32LE(dataBuf.length, 22) // uncompressed size
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28) // extra field length
    locals.push(local, nameBuf, dataBuf)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(CENTRAL_HEADER_SIG, 0)
    central.writeUInt16LE(20, 4) // version made by
    central.writeUInt16LE(20, 6) // version needed
    central.writeUInt16LE(FLAG_UTF8, 8)
    central.writeUInt16LE(ZIP_METHOD_STORE, 10)
    central.writeUInt16LE(time, 12)
    central.writeUInt16LE(date, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(dataBuf.length, 20)
    central.writeUInt32LE(dataBuf.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30) // extra
    central.writeUInt16LE(0, 32) // comment
    central.writeUInt16LE(0, 34) // disk number start
    central.writeUInt16LE(0, 36) // internal attrs
    central.writeUInt32LE(0, 38) // external attrs
    central.writeUInt32LE(offset, 42) // 本地文件头偏移
    centrals.push(central, nameBuf)

    offset += local.length + nameBuf.length + dataBuf.length
  }

  const centralBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(EOCD_SIG, 0)
  eocd.writeUInt16LE(0, 4) // 本磁盘号
  eocd.writeUInt16LE(0, 6) // 中央目录起始磁盘号
  eocd.writeUInt16LE(list.length, 8) // 本磁盘条目数
  eocd.writeUInt16LE(list.length, 10) // 总条目数
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20) // 注释长度

  return Buffer.concat([...locals, centralBuf, eocd])
}

// ---- 读取(校验用) ----------------------------------------------------------

export interface ZipReadEntry {
  name: string
  method: number
  crc32: number
  compressedSize: number
  uncompressedSize: number
  /** 本地文件头在包内的偏移 */
  offset: number
}

/** 定位 EOCD(从尾部往前扫,最多 64 KiB + 22;带注释的包也找得到)。 */
function findEocd(buf: Buffer): number {
  const min = Math.max(0, buf.length - 0xffff - 22)
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i
  }
  return -1
}

/** 解析中央目录,返回条目清单(不含数据)。 */
export function readZipEntries(buf: Uint8Array): ZipReadEntry[] {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength)
  const eocd = findEocd(b)
  if (eocd < 0) throw new Error('不是有效的 zip:找不到中央目录结束记录')
  const count = b.readUInt16LE(eocd + 10)
  let pos = b.readUInt32LE(eocd + 16)
  const entries: ZipReadEntry[] = []
  for (let i = 0; i < count; i++) {
    if (pos + 46 > b.length || b.readUInt32LE(pos) !== CENTRAL_HEADER_SIG) {
      throw new Error('zip 中央目录已损坏或截断')
    }
    const method = b.readUInt16LE(pos + 10)
    const nameLen = b.readUInt16LE(pos + 28)
    const extraLen = b.readUInt16LE(pos + 30)
    const commentLen = b.readUInt16LE(pos + 32)
    entries.push({
      name: b.toString('utf8', pos + 46, pos + 46 + nameLen),
      method,
      crc32: b.readUInt32LE(pos + 16),
      compressedSize: b.readUInt32LE(pos + 20),
      uncompressedSize: b.readUInt32LE(pos + 24),
      offset: b.readUInt32LE(pos + 42)
    })
    pos += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

/** 取出条目的**原始数据**(STORED 直接切片,并校验长度、CRC32 与条目名一致)。 */
export function readZipEntryData(buf: Uint8Array, entry: ZipReadEntry): Buffer {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength)
  if (entry.method !== ZIP_METHOD_STORE) {
    throw new Error(`本读取器只支持 STORED(不压缩)的条目(${entry.name} 使用了方法 ${entry.method})`)
  }
  if (entry.offset + 30 > b.length || b.readUInt32LE(entry.offset) !== LOCAL_HEADER_SIG) {
    throw new Error(`zip 条目本地文件头已损坏:${entry.name}`)
  }
  const nameLen = b.readUInt16LE(entry.offset + 26)
  const extraLen = b.readUInt16LE(entry.offset + 28)
  const start = entry.offset + 30 + nameLen + extraLen
  const end = start + entry.compressedSize
  if (end > b.length) throw new Error(`zip 条目数据被截断:${entry.name}`)
  const data = b.subarray(start, end)
  if (data.length !== entry.uncompressedSize) {
    throw new Error(`zip 条目长度与中央目录不一致:${entry.name}`)
  }
  if (crc32(data) !== entry.crc32) throw new Error(`zip 条目 CRC32 校验失败:${entry.name}`)
  return data
}

/** 从 `dir` 递归收集所有普通文件(条目名用 `/` 分隔的相对路径,已排序)。 */
export async function collectFiles(
  dir: string,
  prefix = ''
): Promise<{ name: string; path: string }[]> {
  const out: { name: string; path: string }[] = []
  const entries = await readdir(join(dir, ...prefix.split('/').filter((s) => s !== '')), {
    withFileTypes: true
  })
  for (const entry of entries) {
    const rel = posix.join(prefix, entry.name)
    const abs = join(dir, ...rel.split('/'))
    if (entry.isDirectory()) out.push(...(await collectFiles(dir, rel)))
    else if (entry.isFile()) out.push({ name: rel, path: abs })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

/** 打包一个目录(递归)为 ZIP;条目名 = 相对 `dir` 的 POSIX 路径。 */
export async function zipDirectory(dir: string, opts: ZipWriteOptions = {}): Promise<Buffer> {
  const files = await collectFiles(dir)
  const entries: ZipInputEntry[] = []
  for (const f of files) entries.push({ name: f.name, data: await readFile(f.path) })
  return writeZip(entries, opts)
}
