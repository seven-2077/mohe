// 发布编排层(M3 Task 4):把 Task 2 的导出器 / Task 3 的本地 git 发布器与私密内容包
// 串成「一键发布」的**唯一**入口,并统一处理三档语义、白名单前置校验、PAT 清洗与流程记账。
//
// 约束(见内部计划文档 Global Constraints / Task 4 + Task 2/3 评审移交):
// - 纯逻辑,**禁 Electron**:书库根 `root`、配置(明文 `PublishConfig`)、工作目录根 `workRoot`、
//   内容包目录 `packRoot`、时钟 `now`、git 执行器 `runGit` 全部由调用方注入
//   (主进程 ipc.ts 从 index.ts 取 userData 路径;单测传临时目录 + fake `runGit`);
// - **流程顺序是硬约束**:`exportBook` → `buildManifest` → `commitAll`(`exportBook` 会删掉旧的
//   `manifest.json`,清单必须在导出**之后**生成,否则站点清单描述的是上一次的结构);
// - **发布目录校验 + 白名单前置校验是硬约束**,公开档一路共 **4 处**白名单校验 + 1 处路径校验
//   (README「发布物白名单」一节与这里必须同口径):
//   先 `assertPublishDirOutsideLibrary`:`publishDir` 落在书库内(含书库根本身)→ 中文拒绝
//   (M4 Task 2 ③:两侧先 realpath 展开符号链接/junction,darwin 也折叠大小写);
//   同一道校验还在 `publish:preview` 里以**告警行**形式前移(M4 Task 2 ②:`路径告警`,
//   误配在"先看清单"这一步就红字提示,清单照常展示,真正的拒绝仍在这里);
//   再 ① `assertExportClean(workDir)`(在 `ensureWorkDir` **之前**)—— 否则真实 git 会先在误选的
//      目录里 `git init` 出一个空 `.git`,白名单拦得住站点文件却拦不住这个副作用;
//   ② `exportBook` 内部写盘前;③ 写盘后(规格要求的完成后断言);
//   ④ `commitAll` 之前 —— `commitAll` 是裸 `git add -A`,目录里任何非我方产物都会被提交并推送出去,
//      故提交前显式再跑一次:工作目录里若有 `.gitignore` / README / 手放文件,这里就以**中文**错误
//      拦下(提示「更换目录或清空后重试」),一个字节都不会进提交;**②③④ 即「导出写盘前 / 写盘后 /
//      提交前」三道**,加上 ① 的「建仓前」是**四处**;
// - **错误消息原样透出中文**(章节编号重复/非 3 位数字/白名单违规等来自 Task 2/3 的中文错误),
//   但一律先过 `redact(text, token)` —— PAT 不出现在任何返回给渲染层的文案里;
// - **PAT 不落盘**:只经 `push` 的一次性 URL 使用(`gitpublisher` 保证不写 remote 配置);
// - 三档语义:`off` → 发布动作**直接拒绝**(中文);`public` → 站点 + manifest(有远端则推送,
//   无远端仅本地提交并给出中文提示);`private` → 本地内容包 zip(**不进 git、不推送**);
// - 流程日志:`recordAudit` 写账本(场景 `'publish'`),账本写失败被 recordAudit 内部吞掉,
//   绝不让记账问题打断一次发布;
// - 自动发布:节流状态由 `createPublishThrottle` 记账(纯内存、可注入时钟单测),
//   与 `chapter:save` / `director:write` 钩子配合(失败由调用方 console.warn,不打断写作)。
import { realpathSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename, dirname, join, parse, relative, resolve, sep } from 'node:path'
import type {
  BookMeta,
  PublishEpubResult,
  PublishMode,
  PublishPreview,
  PublishPreviewChapter,
  PublishRunResult,
  PublishUndoResult
} from '../../shared/types'
import { listChapters, readBook } from '../domain/library'
import { providerName, recordAudit } from '../quality/audit'
import type { PublishConfig } from '../settings'
import {
  CHAPTER_SORT_KEY_PATTERN,
  EXPORT_CHAPTER_DIR,
  EXPORT_INDEX_FILE,
  EXPORT_MANIFEST_FILE,
  EXPORT_STYLE_FILE,
  assertExportClean,
  exportBook
} from './exporter'
import {
  assertBranchName,
  commitAll,
  ensureWorkDir,
  push,
  redact,
  spawnRunGit,
  stripCredentials,
  undoLastPublish,
  type RunGit,
  type UndoResult
} from './gitpublisher'
import { buildManifest } from './manifest'
import { exportEpub } from './epub'
import { PACK_NAME_SUFFIX, exportPrivatePack, safeFileStem, timestampOf } from './privatePack'

/** 默认发布工作目录根(userData 下的目录名;主进程经 index.ts 拼绝对路径注入)。 */
export const PUBLISH_WORK_DIR_NAME = 'publish-work'
/** 私密内容包默认输出目录名(书库根下的旁路目录,与 `_backup` 同法:无 meta.json → 不成书、不入索引)。 */
export const PRIVATE_PACK_DIR_NAME = '_publish'
/** 自动发布节流窗口(毫秒):距上次自动发布不足此窗口 → 跳过(计划约定 5 分钟)。 */
export const AUTO_PUBLISH_THROTTLE_MS = 5 * 60_000
/** `meta.publish === 'off'` 时发布动作的拒绝文案(中文;UI 与 IPC 共用同一句)。 */
export const PUBLISH_OFF_ERROR =
  '本书的发布档位是「不发布」,请先把档位切换为「公开」或「私密」再发布'
/**
 * 发布目录落在书库内(含书库根本身)时的拒绝文案(M3 Task 6 评审 P2-2;中文,直接可用)。
 * 冒烟与单测断言同一句,避免两处文案漂移。
 */
export const PUBLISH_DIR_INSIDE_LIBRARY_ERROR = '发布目录不能位于书库目录内,请选择书库之外的空目录'
/** 未配置远端仓库时的本地提交提示(计划中约定的原句)。 */
export const LOCAL_ONLY_HINT = '已生成发布物,未配置远端仓库,仅本地提交'

// ---- 依赖注入面 --------------------------------------------------------------

/**
 * 单测用的**编排钩子**(可换成 spy 以断言调用顺序)。
 * 只覆盖「顺序断言真正关心的四个动作」:导出 / 清单 / 白名单校验 / 内容包;
 * commit 与 push 的顺序由注入的 `runGit` 断言(它们内部只走 git 命令,无需再包一层)。
 */
export interface PublishHooks {
  exportBook?: typeof exportBook
  buildManifest?: typeof buildManifest
  assertExportClean?: typeof assertExportClean
  exportPrivatePack?: typeof exportPrivatePack
}

/** 发布编排的全部外部依赖(全部注入,模块自身零全局状态)。 */
export interface PublishDeps {
  /** 书库根(domain/library 的 root) */
  root: string
  /** 发布配置(**明文**,含 Token;main 进程内经 settings.readPublishConfig 取) */
  config: PublishConfig
  /** 发布工作目录根(缺省 = userData/publish-work;每本书在其下建同名子目录) */
  workRoot: string
  /** 私密内容包输出目录(缺省 = `<root>/_publish`) */
  packRoot?: string
  /** 时钟注入(单测固定 manifest 版本与内容包文件名;缺省 Date.now) */
  now?: () => number
  /** git 执行器注入(缺省 spawn 本机 git;单测传 fake 断言命令序列) */
  runGit?: RunGit
  /** 流程记账文件(userData/ai-audit.jsonl;缺省 undefined = 不记账) */
  auditFile?: string
  /** 编排钩子(单测 spy;缺省 = 真实实现) */
  hooks?: PublishHooks
}

const defaultGit: RunGit = spawnRunGit()

function runGitOf(deps: PublishDeps): RunGit {
  return deps.runGit ?? defaultGit
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// ---- 路径与产物命名 ----------------------------------------------------------

/** 书 id 是否可安全用作目录名(meta.id 是消毒后的书名,这里只做防御性拦截)。 */
function assertSafeBookId(bookId: string): string {
  const id = (bookId ?? '').trim()
  if (id === '' || id.includes('/') || id.includes('\\') || id.includes('..')) {
    throw new Error(`书 id 非法,无法确定发布工作目录:${bookId}`)
  }
  return id
}

/**
 * 发布工作目录:`<发布目录根>/<bookId>`。
 * 配置里的 `publishDir` 是**根目录覆盖**(空串 = 默认 `workRoot`),每本书仍各自落到同名子目录
 * —— 多本书共用同一个发布目录时也不会互相污染产物(镜像语义的清理只在各自子目录内发生)。
 */
export function publishWorkDirOf(
  deps: Pick<PublishDeps, 'workRoot' | 'config'>,
  bookId: string
): string {
  const base = (deps.config.publishDir ?? '').trim()
  return join(base !== '' ? base : deps.workRoot, assertSafeBookId(bookId))
}

/** 私密内容包输出目录(缺省 = 书库根下 `_publish/`)。 */
export function publishPackDirOf(deps: Pick<PublishDeps, 'root' | 'packRoot'>): string {
  return deps.packRoot ?? join(deps.root, PRIVATE_PACK_DIR_NAME)
}

// ---- 发布目录合法性(必须在建仓/写盘之前) -----------------------------------

/**
 * 路径比较的注入面(M4 Task 2 ③):平台判定 + 符号链接/junction 解析。
 * 两者都可注入,故「darwin 折叠大小写」与「realpath 展开链接」两个分支都能在**不建 junction、
 * 不换平台**的前提下单测(真 junction 另有 Windows 实测用例,见 publishSite.test.ts)。
 */
export interface PathCompareOptions {
  /** 平台判定(缺省 `process.platform`);大小写是否折叠只看它 */
  platform?: NodeJS.Platform
  /** 路径真实化(缺省 `fs.realpathSync.native`;测试可注入 fake 模拟链接) */
  realpath?: (path: string) => string
}

/** 该平台的文件系统是否**大小写不敏感**(win32 与 darwin 都折叠;其余 POSIX 不折叠)。 */
export function foldsCase(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' || platform === 'darwin'
}

/** 缺省 realpath:`fs.realpathSync.native`(Windows 上直接走系统 API,能展开 junction 与 symlink)。 */
const defaultRealpath = (path: string): string => realpathSync.native(path)

/**
 * 把路径真实化(**展开符号链接/junction**),并容忍「目录还不存在」:
 * 从**最深的已存在祖先**开始 realpath,再把剩下的相对片段原样接回去。
 *
 * 为什么必须容忍不存在:`publishDir` 允许是一个**尚未创建**的专用空目录(发布时才 mkdir),
 * 对它直接 `realpath` 会 ENOENT;而"尚不存在"恰恰是绕过前缀校验的高危写法之一
 * (`书库/还没建的子目录`),所以这里逐级向上找到第一个已存在的祖先,再拼回尾部 ——
 * 于是「书库/新目录」会被解析到书库的**真实路径**之下,链接绕行也被一并识破。
 * 全部祖先都不存在(理论不可达:盘根总在)→ 退回 `resolve(path)`,与旧实现行为一致。
 */
export function realpathDeep(
  path: string,
  realpath: (path: string) => string = defaultRealpath
): string {
  const fallback = resolve(path)
  let current = fallback
  const tail: string[] = []
  for (;;) {
    try {
      const real = realpath(current)
      return tail.length === 0 ? real : join(real, ...tail.reverse())
    } catch {
      const parent = dirname(current)
      if (parent === current) return fallback
      tail.push(basename(current))
      current = parent
    }
  }
}

/**
 * 路径归一(**比较用**;M3 Task 6 评审 P2-2 + M4 Task 2 ③):绝对化 → 去末尾分隔符 → 大小写折叠。
 * 四条都必要:
 * - `resolve` 把 `.` / `..` / 相对路径 / 混合分隔符(`C:/a\b`)统一成平台绝对路径 —— 否则
 *   「`书库/../书库/我的书`」这类写法能绕过前缀判断;
 * - 去尾分隔符:`书库\` 与 `书库` 必须判等(用户手打路径经常带尾斜杠);
 * - 大小写折叠:Windows 与 **macOS(darwin)** 的文件系统默认都大小写不敏感,`D:\书库` 与 `d:\书库`
 *   是**同一个**目录 —— 只按字符串前缀判断会让小写写法绕过校验(M3 只折叠 win32,darwin 是
 *   M4 Task 2 ③ 补上的;其余 POSIX 不折叠,那里 `A` 与 `a` 确实是两个不同目录);
 * - 真实路径:调用方先 `realpathDeep`(展开链接、容忍不存在)—— 字符串前缀看不出「链接指向书库」。
 * 根路径(`C:\` / `/`)不能把尾分隔符去掉,否则 `C:\` 会退化成相对路径 `C:`。
 */
function normalizePathForCompare(p: string, platform: NodeJS.Platform = process.platform): string {
  const abs = resolve(p)
  const root = parse(abs).root
  const trimmed = abs.length > root.length ? abs.replace(/[\\/]+$/, '') : abs
  return foldsCase(platform) ? trimmed.toLowerCase() : trimmed
}

/**
 * `child` 是否就是 `parent` 本身、或位于 `parent` 之内(纯函数;单测直接调)。
 * 边界用**分隔符**判定,不做裸 `startsWith`:`/a/书库-旧` 不能被判成 `/a/书库` 之内。
 * M4 Task 2 ③:两侧先 `realpathDeep`(展开链接 + 容忍不存在)再归一。
 */
export function isSameOrInsidePath(
  parent: string,
  child: string,
  opts: PathCompareOptions = {}
): boolean {
  const platform = opts.platform ?? process.platform
  const realpath = opts.realpath ?? defaultRealpath
  const p = normalizePathForCompare(realpathDeep(parent, realpath), platform)
  const c = normalizePathForCompare(realpathDeep(child, realpath), platform)
  if (c === p) return true
  const prefix = p.endsWith(sep) || p.endsWith('/') || p.endsWith('\\') ? p : p + sep
  return c.startsWith(prefix)
}

/**
 * **发布目录不得位于书库根内**(M3 Task 6 评审:P2 残余面)。
 *
 * 为什么要在最前面单独拦一道:白名单校验(assertExportClean)只在**书目录本身**被误选时
 * 才以「非本工具生成的文件(meta.json)」间接拦下;而「书库内的一个空子目录」能干净通过白名单
 * —— 于是站点产物会被写进书库里(`<书库>/发布工作区/<书名>/`),与书稿混在一起,书库列表 /
 * 备份 / 索引用到的书库根也不再是「只有书」。
 * 因此这里直接以中文拒绝(与「发布目录须专用」是同一条产品口径),并且**必须早于**任何
 * 建仓(`ensureWorkDir` 的 `git init`)/写盘动作 —— 被拒绝时目标目录里一个字节都不该多出来。
 * 只校验**显式配置**的 `publishDir`:空串 = 用 userData 下的默认工作目录根,天然在书库之外。
 *
 * M4 Task 2 ③ 补强(路径解析口径):两侧先 `realpathDeep` 展开符号链接/junction
 * —— 「`D:\我的链接` 指向 `D:\书库`」这类绕行,旧实现只看字符串前缀是**拦不住**的;
 * macOS(darwin)也一律折叠大小写(见 normalizePathForCompare)。
 * @param opts 平台/realpath 注入(缺省真实平台与真实 fs;测试用)
 * @throws 中文错误(PUBLISH_DIR_INSIDE_LIBRARY_ERROR,附上解析后的目录与真实路径便于排错)
 */
export function assertPublishDirOutsideLibrary(
  root: string,
  publishDir: string,
  opts: PathCompareOptions = {}
): void {
  const dir = (publishDir ?? '').trim()
  if (dir === '') return
  if (isSameOrInsidePath(root, dir, opts)) {
    const realpath = opts.realpath ?? defaultRealpath
    const resolved = resolve(dir)
    const real = realpathDeep(dir, realpath)
    // 链接/junction 场景下"配置的路径"与"实际指向"不是一回事,一并给出,排错时一眼看出绕行
    const via = real === resolved ? '' : `;实际指向:${real}`
    throw new Error(
      `${PUBLISH_DIR_INSIDE_LIBRARY_ERROR}(当前发布目录:${resolved}${via};书库目录:${resolve(root)})`
    )
  }
}

/**
 * 发布目录预检的**告警行**(M4 Task 2 ②):复用发布时同一道校验,但**不抛** ——
 * 预览是「先看清单」的只读动作,误配不该让整份清单消失:把中文原因作为告警行返回(UI 红字),
 * 清单照常展示。空串 = 没有告警。
 * 私密档不比(内容包落 `<书库根>/_publish`,与 `publishDir` 无关;切到公开档才会用到它)。
 */
export function publishDirWarningOf(
  root: string,
  publishDir: string,
  opts: PathCompareOptions = {}
): string {
  try {
    assertPublishDirOutsideLibrary(root, publishDir, opts)
    return ''
  } catch (err) {
    return errorText(err)
  }
}

/** 私密内容包文件名主干(与 `exportPrivatePack` 实际产出一致;同名冲突时实际会补 `-2`)。 */
export function packFileNameOf(title: string, ms: number): string {
  return `${safeFileStem(title)}-${PACK_NAME_SUFFIX}-${timestampOf(ms)}.zip`
}

/**
 * 由仓库 URL 推导 GitHub Pages 站点地址(纯函数;非 GitHub / 形状不认识 → null):
 * - `https://github.com/owner/repo(.git)` → `https://owner.github.io/repo/`;
 * - `https://github.com/owner/owner.github.io` → `https://owner.github.io/`(用户站点根仓库);
 * - 其余(自建 GitLab、本地路径、ssh 远端)一律 null —— 不猜测托管商的 Pages 规则,
 *   UI 只展示仓库地址本身。
 */
export function pagesUrlOf(repoUrl: string): string | null {
  const clean = stripCredentials(repoUrl).trim()
  let url: URL
  try {
    url = new URL(clean)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  const host = url.hostname.toLowerCase()
  if (host !== 'github.com' && host !== 'www.github.com') return null
  const parts = url.pathname
    .replace(/^\/+/, '')
    .replace(/\.git$/i, '')
    .split('/')
    .filter((p) => p !== '')
  if (parts.length < 2) return null
  const owner = parts[0].toLowerCase()
  const repo = parts[1]
  if (repo.toLowerCase() === `${owner}.github.io`) return `https://${owner}.github.io/`
  return `https://${owner}.github.io/${repo}/`
}

/** 排除清单归一:只收合法的 3 位章节编号(其余静默丢弃 —— 越界键本来也匹配不上任何章节)。 */
export function normalizeExcludes(raw?: readonly string[]): Set<string> {
  const out = new Set<string>()
  if (raw === undefined) return out
  for (const key of raw) {
    if (typeof key === 'string' && CHAPTER_SORT_KEY_PATTERN.test(key)) out.add(key)
  }
  return out
}

/**
 * `meta.json.publish` 归一:只认三档;缺失、手改坏或写入未知值一律按 **off** 处理。
 * 安全方向:认不出的档位不该被当成「公开」而把内容推出去。
 */
export function publishModeOf(meta: { publish?: unknown }): PublishMode {
  return meta.publish === 'public' || meta.publish === 'private' ? meta.publish : 'off'
}

/** 公开档将落盘的产物文件名(与 `exportBook` + `buildManifest` 的实际产出同源常量拼出)。 */
function siteFileNamesOf(chapters: readonly PublishPreviewChapter[]): string[] {
  return [
    EXPORT_INDEX_FILE,
    ...chapters.filter((c) => !c.排除).map((c) => `${EXPORT_CHAPTER_DIR}/${c.sortKey}.html`),
    EXPORT_STYLE_FILE,
    EXPORT_MANIFEST_FILE
  ]
}

/** 把绝对路径列表转成相对 `dir` 的 POSIX 风格相对路径(产物展示用)。 */
function relativeNames(dir: string, files: readonly string[]): string[] {
  return files.map((f) => relative(dir, f).replace(/\\/g, '/')).sort()
}

// ---- 内容清单预览 ------------------------------------------------------------

/**
 * 生成「将公开的内容清单」(publish:preview):书名/类型/简介、章节列表(含逐章字数与是否被排除)、
 * 本次将公开的章节数与字数、产物文件名列表、产物目录、远端(已剥凭据)/分支/自动发布开关,
 * 以及**发布目录预检告警**(M4 Task 2 ②:`路径告警`,误配在预览即红字提示,但不拦清单)。
 * `off` 档位**也可以预览**(用户往往先看清单再决定切哪个档位):
 * 此时产物按公开档的站点文件展示(切到公开档即这套产物)。
 * @throws 书不存在 / 书 id 非法(中文)
 */
export async function previewPublish(
  deps: PublishDeps,
  input: { bookId: string; excludeSortKeys?: readonly string[] }
): Promise<PublishPreview> {
  const meta = await readBook(deps.root, input.bookId)
  if (meta === null) throw new Error('书不存在')
  const bookId = assertSafeBookId(meta.id)
  const exclude = normalizeExcludes(input.excludeSortKeys)

  const chapters: PublishPreviewChapter[] = []
  let 字数 = 0
  let 章节数 = 0
  for (const c of await listChapters(deps.root, bookId)) {
    const 排除 = exclude.has(c.sortKey)
    chapters.push({ sortKey: c.sortKey, title: c.title, wordCount: c.wordCount, 排除 })
    if (!排除) {
      章节数 += 1
      字数 += c.wordCount
    }
  }

  const mode = publishModeOf(meta)
  const ms = (deps.now ?? Date.now)()
  // M4 Task 2 ②:**路径校验前移**到预览 —— 误配的发布目录(书库内 / 链接绕行)在这里就以中文
  // 红字提示,而不是等用户点完「立即发布」才失败(那时建仓动作已经跑过、体验也更差)。
  // 复用发布时同一道 assertPublishDirOutsideLibrary(不另立口径),但只当**告警**:
  // 「先看清单」的交互不变(清单照常展示),真正的拒绝仍发生在 publishPublic 里。
  // 私密档不比:内容包落 `<书库根>/_publish`,与 publishDir 无关。
  const 路径告警 =
    mode === 'private' ? '' : publishDirWarningOf(deps.root, deps.config.publishDir ?? '')
  return {
    bookId,
    档位: mode,
    书名: meta.title,
    类型: meta.genre ?? '',
    简介: meta.synopsis ?? '',
    章节数,
    总章节数: chapters.length,
    字数,
    章节: chapters,
    产物: mode === 'private' ? [packFileNameOf(meta.title, ms)] : siteFileNamesOf(chapters),
    产物目录: mode === 'private' ? publishPackDirOf(deps) : publishWorkDirOf(deps, bookId),
    远端: stripCredentials(deps.config.repoUrl ?? ''),
    分支: deps.config.branch,
    自动发布: deps.config.autoPublish === true,
    路径告警
  }
}

// ---- 发布(三档) --------------------------------------------------------------

/** 发布**成功**的两种结果(公开/私密);失败形态只由 `publishBook` 最外层的 catch 产生。 */
type PublishSuccess = Exclude<PublishRunResult, { ok: false }>

/**
 * 公开档:`确保工作目录` → `exportBook` → `buildManifest` → **`assertExportClean`(提交前白名单)**
 * → `commitAll` → 有远端才 `push`(无远端 = 仅本地提交,返回中文提示)。
 * 配置了发布仓库 URL 但工作目录里没有远端时 `ensureWorkDir` 会写入 origin(URL 已剥凭据)。
 * @throws 导出器/发布器的一切中文错误(调用方 publishBook 负责转 `{ ok:false, error }` 并 redact)
 */
async function publishPublic(
  deps: PublishDeps,
  meta: BookMeta,
  bookId: string,
  exclude: ReadonlySet<string>
): Promise<PublishSuccess> {
  const cfg = deps.config
  const branch = assertBranchName(cfg.branch)
  // **前移的一道(路径)**:配置里的发布目录落在书库内(含书库根本身)→ 立刻中文拒绝
  // (M3 Task 6 评审 P2-2)。它比下面 ⓪ 的白名单校验更早:被拒绝时目标目录里一个字节都不会多出来,
  // 书库根也不会被塞进站点产物(取舍说明见 assertPublishDirOutsideLibrary)。
  assertPublishDirOutsideLibrary(deps.root, cfg.publishDir ?? '')
  const workDir = publishWorkDirOf(deps, bookId)
  const remoteConfigured = (cfg.repoUrl ?? '').trim() !== ''
  const exportBookFn = deps.hooks?.exportBook ?? exportBook
  const buildManifestFn = deps.hooks?.buildManifest ?? buildManifest
  const assertCleanFn = deps.hooks?.assertExportClean ?? assertExportClean

  // ⓪ **目录合法性校验前移**(M3 Task 6 顺手修复 2):`ensureWorkDir` 会对没有 `.git` 的目录跑
  //    `git init` —— 真实 git 下,这意味着「在误选的目录里凭空造出一个空 `.git`」。最典型的误填是
  //    把 `publishDir` 指到书库根:`publishDir` 是**根目录覆盖**,于是工作目录 = `<publishDir>/<bookId>`
  //    = **书目录本身**;此时白名单校验要等到导出阶段才拦下(站点文件一个都不会写),但书目录里已经
  //    多了一个不该有的 `.git`(用户看不出、也不会自动清)。所以先跑一次白名单校验:目标目录已存在
  //    且含非我方文件 → 立刻中文拒绝,**一个字节不写、一条 git 命令都不发**。
  //    不误伤的两条:目录不存在时 `auditExportDir` 按空目录处理(通过);目录只含我方产物 + `.git`
  //    时通过(`.git` 本来就在白名单的跳过清单里)—— 「复用上次的发布工作目录继续增量发布」不受影响。
  await assertCleanFn(workDir)

  // ① 工作目录:不存在就建 + `git init -b <branch>`;配置了远端则写/更新 origin(URL 已剥凭据)
  const work = await ensureWorkDir(workDir, {
    branch,
    runGit: deps.runGit,
    ...(remoteConfigured ? { remoteUrl: cfg.repoUrl } : {})
  })

  // ② 导出站点(镜像语义:清理陈旧章节页 + 删掉过期 manifest.json)
  const exported = await exportBookFn(deps.root, bookId, workDir, {
    excludeSortKeys: [...exclude]
  })

  // ③ 清单必须在导出**之后**生成(导出会删掉旧 manifest —— 顺序硬约束)
  const manifest = await buildManifestFn(
    workDir,
    { bookId, title: meta.title, genre: meta.genre ?? '', synopsis: meta.synopsis ?? '' },
    deps.now === undefined ? {} : { now: deps.now }
  )

  // ④ 提交前白名单校验(硬约束):commitAll 是裸 `add -A`,这一步是「不把非我方产物推出去」的闸门
  await assertCleanFn(workDir)

  // ⑤ 提交(无变更 → committed:false,幂等不报错)
  const commit = await commitAll(workDir, `发布《${manifest.title}》v${manifest.version}`, {
    runGit: deps.runGit
  })

  // ⑥ 只有**显式配置了发布仓库 URL**才推送:避免「URL 被清空后仍推往工作目录里遗留的旧 origin」
  //    这一危险方向(宁可不推并如实提示,也不做没被要求的外部写操作)
  const hint: string[] = []
  let 已推送 = false
  if (!commit.committed) hint.push('本次内容与上次发布一致,未产生新提交')
  if (!remoteConfigured) {
    hint.push(LOCAL_ONLY_HINT)
    if (work.remoteUrl !== null) {
      hint.push('发布工作目录里仍留有上次配置的远端 origin,填好发布仓库 URL 后即可推送')
    }
  } else {
    const pushed = await push(workDir, { branch, pat: cfg.token, runGit: deps.runGit })
    已推送 = true
    const pages = pagesUrlOf(cfg.repoUrl)
    hint.push(
      `已推送到 ${pushed.url}(分支 ${branch})` +
        (pages === null ? '' : `;GitHub Pages 站点:${pages}`)
    )
  }

  return {
    ok: true,
    档位: 'public',
    链接提示: hint.join(';'),
    manifestVersion: manifest.version,
    commitHash: commit.hash,
    产物目录: workDir,
    已推送,
    远端: remoteConfigured ? stripCredentials(cfg.repoUrl) : null,
    分支: branch,
    章节数: exported.章节数,
    字数: exported.字数,
    产物: relativeNames(workDir, exported.文件).concat(EXPORT_MANIFEST_FILE).sort()
  }
}

/**
 * 私密档:导出**本地内容包**(zip)—— 不进公开仓库、不触摸 git、不推送。
 * 包内含站点文件 + 清单(白名单条目),落 `<packRoot>/{书名}-内容包-{ts}.zip`(同名自动加序号)。
 */
async function publishPrivate(
  deps: PublishDeps,
  bookId: string,
  exclude: ReadonlySet<string>
): Promise<PublishSuccess> {
  const packDir = publishPackDirOf(deps)
  const packFn = deps.hooks?.exportPrivatePack ?? exportPrivatePack
  const pack = await packFn(deps.root, bookId, packDir, {
    excludeSortKeys: [...exclude],
    ...(deps.now === undefined ? {} : { now: deps.now })
  })
  return {
    ok: true,
    档位: 'private',
    链接提示: `内容包只是本机文件,不会进入任何公开仓库:${pack.路径}`,
    内容包路径: pack.路径,
    产物目录: packDir,
    内容包条目: pack.条目,
    章节数: pack.章节数,
    字数: pack.字数,
    字节数: pack.字节数
  }
}

/** 发布动作的账本动作名(公开/私密/撤销;只写中文动作,不含任何仓库凭据)。 */
function publishActionName(mode: 'public' | 'private'): string {
  return mode === 'public' ? '发布(公开档)' : '发布(私密档)'
}

/**
 * **导出 EPUB3**(M3 Task 5;publish:exportEpub 的编排入口)。
 *
 * 与三档发布的关系:EPUB 是**本地产物**,不进 git、不推送、也不看 `meta.publish` 档位
 * —— 「不发布」档位的作者同样可以要一个 .epub(自己发给朋友/导进阅读器),没有理由拦。
 * 因此这里不做 PUBLISH_OFF_ERROR 那一档判定(报告里记为有意偏离)。
 * 落盘目录与私密内容包同源(`<packRoot>` = 缺省 `<书库根>/_publish`),便于用户在一个地方找到本机产物。
 * 失败一律 `{ ok:false, error }` 且先过 `redact`(与发布同一条「PAT 绝不进文案」的底线)。
 */
export async function exportEpubFile(
  deps: PublishDeps,
  input: { bookId: string; excludeSortKeys?: readonly string[] }
): Promise<PublishEpubResult> {
  try {
    const meta = await readBook(deps.root, input.bookId)
    if (meta === null) throw new Error('书不存在')
    const bookId = assertSafeBookId(meta.id)
    const exclude = normalizeExcludes(input.excludeSortKeys)
    const outDir = publishPackDirOf(deps)

    return await recordAudit<PublishEpubResult>(
      deps.auditFile,
      { 场景: 'publish', 动作: '导出 EPUB', provider: providerName(deps.config.repoUrl) },
      async () => {
        const epub = await exportEpub(deps.root, bookId, outDir, {
          excludeSortKeys: [...exclude],
          ...(deps.now === undefined ? {} : { now: deps.now })
        })
        return {
          ok: true,
          路径: epub.路径,
          文件名: epub.文件名,
          产物目录: outDir,
          提示: `EPUB 是本机文件,不会进入任何公开仓库:${epub.路径}`,
          章节数: epub.章节数,
          字数: epub.字数,
          字节数: epub.字节数,
          条目: epub.条目,
          标识: epub.标识
        }
      }
    )
  } catch (err) {
    return { ok: false, error: redact(errorText(err), deps.config.token) }
  }
}

/**
 * **一键发布**(publish:run 的编排入口)。
 * 读 `meta.json.publish` 决定档位:`off` → 直接拒绝(中文);`public` / `private` → 走对应流程。
 * 一切抛出的错误都转成 `{ ok:false, error }` 且先过 `redact`(PAT 绝不出现在文案里),
 * 渲染层原样展示即可、可直接重试(Task 2/3 的错误文案本来就是中文)。
 */
export async function publishBook(
  deps: PublishDeps,
  input: { bookId: string; excludeSortKeys?: readonly string[] }
): Promise<PublishRunResult> {
  try {
    const meta = await readBook(deps.root, input.bookId)
    if (meta === null) throw new Error('书不存在')
    const mode = publishModeOf(meta)
    if (mode === 'off') throw new Error(PUBLISH_OFF_ERROR)
    const bookId = assertSafeBookId(meta.id)
    const exclude = normalizeExcludes(input.excludeSortKeys)

    // 流程记账(场景 'publish'):账本写失败被 recordAudit 吞掉,不影响发布本身。
    // 发布不是 AI 调用,故 chars 恒为 0(账本的 chars/tokens 字段按「AI 产出」语义留空)。
    return await recordAudit<PublishSuccess>(
      deps.auditFile,
      {
        场景: 'publish',
        动作: publishActionName(mode === 'private' ? 'private' : 'public'),
        provider: providerName(deps.config.repoUrl)
      },
      async () =>
        mode === 'private'
          ? await publishPrivate(deps, bookId, exclude)
          : await publishPublic(deps, meta, bookId, exclude)
    )
  } catch (err) {
    return { ok: false, error: redact(errorText(err), deps.config.token) }
  }
}

// ---- 撤销上次发布 -------------------------------------------------------------

/** 工作目录里是否已有 git 仓库(`.git` 目录;不存在 = 从没发布过)。 */
async function hasRepo(workDir: string): Promise<boolean> {
  return stat(join(workDir, '.git')).then(
    () => true,
    () => false
  )
}

/**
 * 撤销上次发布(publish:undo):对上次发布提交生成一条**还原提交**再推送(实现见 Task 3
 * `undoLastPublish`:普通提交用 `git revert`,首次发布(根提交)退化为清空已发布内容)。
 * 前置检查给出比 git 更友好的中文提示:
 * - 工作目录不存在 / 不是仓库 → 「没有可撤销的发布」;
 * - 没有配置远端(工作目录里也没有 origin)→ 同样「没有可撤销的发布」,
 *   并在**生成还原提交之前**就返回(不在本地留下一次半途的还原提交)。
 */
export async function undoPublish(
  deps: PublishDeps,
  input: { bookId: string }
): Promise<PublishUndoResult> {
  try {
    const meta = await readBook(deps.root, input.bookId)
    if (meta === null) throw new Error('书不存在')
    const bookId = assertSafeBookId(meta.id)
    const branch = assertBranchName(deps.config.branch)
    const workDir = publishWorkDirOf(deps, bookId)
    if (!(await hasRepo(workDir))) {
      throw new Error('发布工作目录不存在,没有可撤销的发布(请先发布一次)')
    }
    const runGit = runGitOf(deps)
    const remote = await runGit(['remote', 'get-url', 'origin'], workDir)
    const remoteUrl = remote.code === 0 ? remote.stdout.trim() : ''
    if (remoteUrl === '') {
      throw new Error('发布工作目录没有配置远端仓库,没有可撤销的发布(仅本地提交无需撤销)')
    }

    const undone = await recordAudit<UndoResult>(
      deps.auditFile,
      { 场景: 'publish', 动作: '撤销上次发布', provider: providerName(remoteUrl) },
      () =>
        undoLastPublish(workDir, branch, {
          pat: deps.config.token,
          runGit: deps.runGit
        })
    )
    const 提示 =
      undone.kind === 'revert'
        ? `已撤销上次发布:${undone.target} → 还原提交 ${undone.undoCommit},远端分支 ${branch} 已回到上一次内容`
        : `已撤销上次发布:这是该仓库的首次发布(无更早版本可还原),远端分支 ${branch} 已清空;本机生成物保留,可再次发布`
    return {
      ok: true,
      提示,
      目标提交: undone.target,
      还原提交: undone.undoCommit,
      方式: undone.kind
    }
  } catch (err) {
    return { ok: false, error: redact(errorText(err), deps.config.token) }
  }
}

// ---- 自动发布(节流) ---------------------------------------------------------

/** 自动发布节流记账(纯内存;时钟可注入 → 单测无需真等 5 分钟)。 */
export interface PublishThrottle {
  /** 距上次自动发布是否已过窗口(时钟回拨按「已到期」处理,避免被长期跳过)。 */
  due(bookId: string): boolean
  /** 记一次自动发布(缺省用注入时钟的当前时刻)。 */
  mark(bookId: string, at?: number): void
  /** 上次触发时刻(毫秒;从未触发 → null)。 */
  lastAt(bookId: string): number | null
  /** 清空记账(单个书或全部;仅测试/诊断用)。 */
  reset(bookId?: string): void
}

/** 建立节流记账器(模块内不持全局状态:由 ipc.ts 持有一个,单测各建各的)。 */
export function createPublishThrottle(
  opts: { now?: () => number; throttleMs?: number } = {}
): PublishThrottle {
  const now = opts.now ?? Date.now
  const throttleMs = opts.throttleMs ?? AUTO_PUBLISH_THROTTLE_MS
  const marks = new Map<string, number>()
  return {
    due(bookId: string): boolean {
      const last = marks.get(bookId)
      if (last === undefined) return true
      const at = now()
      // 时钟回拨(at < last)按到期处理:否则负差值恒小于窗口,自动发布会长期静默跳过
      return at < last || at - last >= throttleMs
    },
    mark(bookId: string, at?: number): void {
      marks.set(bookId, at ?? now())
    },
    lastAt(bookId: string): number | null {
      return marks.get(bookId) ?? null
    },
    reset(bookId?: string): void {
      if (bookId === undefined) marks.clear()
      else marks.delete(bookId)
    }
  }
}

/** 自动发布的结论:跳过(附中文原因)或本次真的跑了一次发布。 */
export type AutoPublishOutcome =
  { skipped: true; 原因: string } | { skipped: false; 结果: PublishRunResult }

/**
 * 自动发布(chapter:save / director:write 成功后的钩子调用者):
 * 三个前置条件全满足才真正发布 —— ① 配置里 `autoPublish` 已开;② 节流窗口已过(缺省 5 分钟);
 * ③ 该书的 `meta.publish === 'public'`(私密档产出本地内容包,不该被写作事件反复触发)。
 * 无论本次发布成功还是失败都**记账一次**:失败(mock 掉线/PAT 失效/工作目录有异物)时
 * 也不该每次保存都去重试一次推送。
 * 本函数不抛错:书不存在/档位不符按跳过返回,发布失败以 `{ ok:false }` 结果返回
 * (调用方 ipc.ts 只 console.warn,不打断写作)。
 */
export async function autoPublishIfDue(
  deps: PublishDeps,
  input: { bookId: string; throttle: PublishThrottle }
): Promise<AutoPublishOutcome> {
  if (deps.config.autoPublish !== true) return { skipped: true, 原因: '自动发布未开启' }
  if (!input.throttle.due(input.bookId)) {
    return {
      skipped: true,
      原因: `距上次自动发布不足 ${Math.round(AUTO_PUBLISH_THROTTLE_MS / 60_000)} 分钟`
    }
  }
  const meta = await readBook(deps.root, input.bookId)
  if (meta === null) return { skipped: true, 原因: '书不存在' }
  if (publishModeOf(meta) !== 'public') return { skipped: true, 原因: '本书档位不是公开' }

  const 结果 = await publishBook(deps, { bookId: input.bookId })
  // 成败都记账:失败的自动发布不进入「每次保存都重试」的循环
  input.throttle.mark(input.bookId)
  return { skipped: false, 结果 }
}
