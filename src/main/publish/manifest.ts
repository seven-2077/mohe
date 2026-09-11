// 发布清单(M3 Task 2):扫描一个**已导出的站点目录**,生成 `manifest.json`(章节 → 文件/字节/哈希)。
//
// 约束(见内部计划文档 Global Constraints / Task 2):
// - 纯 Node `fs`/`crypto` + 纯逻辑,禁 Electron;目录与时钟(`now`)由调用方注入;
// - 清单描述的是**磁盘上真实的导出物**:章节来源 = `outDir/chapters/*.html`(不是书库),
//   `bytes` 与 `sha256` 都取自同一份读出的字节,故清单与文件永远自洽(Task 4/5 的「manifest 增量」
//   就是比对 sha256:一致的章节不重传);
// - 章节的 sortKey/title 从章节页 head 的 meta 标签反查(写读同源,见 `exporter.renderChapterPage`);
//   手写/外来页面没有这两个 meta → 回落文件名主干(不报错,清单仍能生成);
// - `version` = 注入时钟的**秒级时间戳**(单调、可比较);同一秒内两次部署会得到同一个 version,
//   需要严格递增号的调用方显式传 `opts.version`(如上次 version + 1);
// - 章节**之外**的顶层产物(M4 Task 2 ①:`index.html` / `style.css` / 封面 / `*.epub`)记在 `files`,
//   同样是「路径 + 字节数 + sha256」——增量拉取据此判断"站点结构之外还有什么变了"(如换了一版 EPUB);
// - 只写 `outDir/manifest.json`,不碰目录里其他任何文件;不含任何正文/私密内容,只有元信息与哈希。
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  EXPORT_CHAPTER_DIR,
  EXPORT_MANIFEST_FILE,
  EXPORT_MANIFEST_GENERATOR,
  isAllowedRootFileName,
  type BookSiteMeta,
  readChapterPageMeta
} from './exporter'

/** 清单文件名(与导出器的「过期清单清理」同一常量,避免两处字面量漂移)。 */
export const MANIFEST_FILE = EXPORT_MANIFEST_FILE
/**
 * 清单结构版本(结构变更时递增;消费方按 schema 决定能不能读)。
 * v1 → v2(M4 Task 2 ①):新增 `files`(**章节外顶层产物**:`index.html` / `style.css` / 封面 / `*.epub`)。
 * 为什么算"结构变更"而不是可选字段:v1 消费方若按「chapters 之外没有别的东西」做增量清理/镜像,
 * 加一个它看不见的文件列表会让两侧口径不一致 —— 明确升版本号比"约定忽略未知字段"更安全。
 */
export const MANIFEST_SCHEMA = 2
/**
 * 生成器标识(清单里标明产物出自哪个程序)。
 * **字面量唯一定义在 `exporter.EXPORT_MANIFEST_GENERATOR`**(与 `MANIFEST_FILE` 同一模式:manifest
 * 单向依赖 exporter,避免循环导入)。它同时是 M4 Task 2 评审 P2 的凭据口径 —— 顶层 epub 的放行
 * 判据是"登记在本工具写的清单里",故审计器要能认出这份清单确实是本工具生成的(见 exporter
 * `readRegisteredRootFiles`)。
 */
export const MANIFEST_GENERATOR = EXPORT_MANIFEST_GENERATOR

/** 清单内的单章条目。 */
export interface ManifestChapter {
  /** 章节序号键(与 `domain/library` 的章节目录名一致,如 `001`) */
  sortKey: string
  /** 章节标题(取自章节页 meta;缺失时回落文件名主干) */
  title: string
  /** 相对 outDir 的章节页路径(POSIX 分隔符),如 `chapters/001.html` */
  file: string
  /** 文件字节数(UTF-8 编码后的实际大小) */
  bytes: number
  /** 文件字节的 SHA-256(小写十六进制;与 bytes 同源,均取自同一次读取) */
  sha256: string
}

/** 清单内的**章节外顶层产物**条目(M4 Task 2 ①;结构同章节条目:路径 + 字节数 + 哈希)。 */
export interface ManifestFile {
  /** 相对 outDir 的路径(顶层文件名,如 `index.html` / `测试书.epub`) */
  file: string
  /** 文件字节数 */
  bytes: number
  /** 文件字节的 SHA-256(与 bytes 同源,均取自同一次读取) */
  sha256: string
}

/** `manifest.json` 的结构(schema 2)。 */
export interface Manifest {
  schema: typeof MANIFEST_SCHEMA
  bookId: string
  title: string
  genre: string
  synopsis: string
  /** 部署版本号(缺省 = 注入时钟的秒级时间戳;可用 opts.version 传递增号) */
  version: number
  /** 生成时间(ISO;取自注入时钟,与 version 同源) */
  updatedAt: string
  chapters: ManifestChapter[]
  /**
   * 章节外顶层产物(M4 Task 2 ①):`index.html` / `style.css` / 可选封面 / 可选 `*.epub`
   * —— **不含 `manifest.json` 自己**(自己描述自己要么自指、要么写前算的哈希与落盘内容必然不符)。
   * 为什么需要它:EPUB 这类"非章节产物"变更时,增量拉取(按 sha256 比对)也得看得见。
   */
  files: ManifestFile[]
  generator: string
}

/** 生成清单所需的书籍元信息(结构上兼容 `shared/types` 的 `BookMeta`)。 */
export interface ManifestMeta extends BookSiteMeta {
  bookId: string
}

export interface ManifestOptions {
  /** 时钟注入(缺省 Date.now);决定 version 与 updatedAt */
  now?: () => number
  /** 显式版本号(优先于时间戳;需要严格递增号的调用方传上次 version + 1) */
  version?: number
}

/** 版本号口径:注入时刻的秒级时间戳(单调、可比较、人可读)。 */
export function manifestVersionOf(ms: number): number {
  return Math.floor(ms / 1000)
}

/** SHA-256(小写十六进制);文本按 UTF-8 编码后再算,与落盘字节一致。 */
export function sha256Of(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

/** 清单文本:2 空格缩进 + 结尾换行(git diff 友好、尾部追加友好)。 */
export function renderManifest(manifest: Manifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`
}

/**
 * 扫描 `outDir/chapters/*.html` 生成章节条目(按 sortKey 升序;同 key 再按文件名,顺序稳定)。
 * 每个文件只读一次:同一份 Buffer 既算 bytes 也算 sha256 → 两个字段不可能互相矛盾。
 */
export async function readManifestChapters(outDir: string): Promise<ManifestChapter[]> {
  const dir = join(outDir, EXPORT_CHAPTER_DIR)
  let names: string[]
  try {
    names = (await readdir(dir)).filter((n) => n.toLowerCase().endsWith('.html'))
  } catch {
    return [] // 章节目录不存在 = 零章节(空书也是合法导出)
  }
  const out: ManifestChapter[] = []
  for (const name of names) {
    const buf = await readFile(join(dir, name)).catch(() => null)
    if (buf === null) continue // 扫描期间被删:跳过,不让整份清单失败
    const stem = name.slice(0, -'.html'.length)
    const meta = readChapterPageMeta(buf.toString('utf8'))
    out.push({
      sortKey: meta === null || meta.sortKey === '' ? stem : meta.sortKey,
      title: meta === null || meta.title === '' ? stem : meta.title,
      file: `${EXPORT_CHAPTER_DIR}/${name}`,
      bytes: buf.byteLength,
      sha256: sha256Of(buf)
    })
  }
  return out.sort((a, b) => a.sortKey.localeCompare(b.sortKey) || a.file.localeCompare(b.file))
}

/**
 * 扫描 `outDir` **顶层**的章节外产物(M4 Task 2 ①),按文件名升序。
 *
 * 口径:
 * - **只收白名单内的顶层文件**(`isAllowedRootFileName`:index.html / style.css / 封面 / `*.epub`);
 *   白名单外的东西不是本工具产物(导出/提交前的 `assertExportClean` 会另行以中文错误拦下),
 *   清单不去描述它们 —— 否则清单会变成"目录里有什么就列什么",与白名单口径背道而驰;
 * - **`*.epub` 按形状登记,不等于放行**(M4 Task 2 评审 P2):清单是"磁盘上有什么"的**事实描述**,
 *   放行凭据则是**上一份清单**里有没有它(exporter `auditExportDir` 的两段式判据)。两者刻意分开:
 *   若这里也按"是否已登记"过滤,清单就会漏记一个确实在目录里、也确实会被提交的 epub,
 *   事实与描述反而对不上;
 * - **排除 `manifest.json` 自己**:它由本次生成覆盖,写它之前算出的哈希必然与落盘内容不符;
 * - 目录一律跳过(`chapters/` 由 `readManifestChapters` 负责);
 * - 单个文件读失败(扫描期间被删)→ 跳过,不让整份清单失败(与章节扫描同法);
 * - 排序用**码位序**(`<` 比较)而不是 `localeCompare`:文件名里既有 ASCII 又有中文,
 *   locale 相关的排序在不同机器/语言设置下结果不同,清单是要落盘并跨机比对的东西,必须可复现。
 */
export async function readManifestFiles(outDir: string): Promise<ManifestFile[]> {
  let entries
  try {
    entries = await readdir(outDir, { withFileTypes: true })
  } catch {
    return [] // 目录不存在 = 还没有任何产物(空书导出也应有清单,故不报错)
  }
  const out: ManifestFile[] = []
  for (const entry of entries) {
    if (entry.isDirectory()) continue
    if (entry.name === MANIFEST_FILE) continue // 不自指(见 Manifest.files 注释)
    if (!isAllowedRootFileName(entry.name)) continue // 白名单外:不是本工具产物
    const buf = await readFile(join(outDir, entry.name)).catch(() => null)
    if (buf === null) continue
    out.push({ file: entry.name, bytes: buf.byteLength, sha256: sha256Of(buf) })
  }
  return out.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
}

/**
 * 生成清单**并落盘** `outDir/manifest.json`(返回同一对象,便于调用方直接用;两者内容一致)。
 * 目录不存在时按需创建(空书导出也应有清单)。
 */
export async function buildManifest(
  outDir: string,
  meta: ManifestMeta,
  opts: ManifestOptions = {}
): Promise<Manifest> {
  const ms = (opts.now ?? Date.now)()
  const chapters = await readManifestChapters(outDir)
  const files = await readManifestFiles(outDir)
  const manifest: Manifest = {
    schema: MANIFEST_SCHEMA,
    bookId: meta.bookId,
    title: meta.title ?? '',
    genre: meta.genre ?? '',
    synopsis: meta.synopsis ?? '',
    version: opts.version ?? manifestVersionOf(ms),
    updatedAt: new Date(ms).toISOString(),
    chapters,
    files,
    generator: MANIFEST_GENERATOR
  }
  await mkdir(outDir, { recursive: true })
  await writeFile(join(outDir, MANIFEST_FILE), renderManifest(manifest), 'utf8')
  return manifest
}
