// 自动更新(electron-updater)的**纯逻辑内核**(M4 Task 4)。
//
// ---------------------------------------------------------------------------
// 为什么单独一个文件、且是「零 Electron / 零网络 / 零 fs」
// ---------------------------------------------------------------------------
// 计划里对自动更新有几条**必须成立**的硬口径(Global Constraints + Task 4):
//   ① 开发模式 / 未打包 → **绝不**发起网络检查;
//   ② `MOHE_DISABLE_UPDATER` 置真 → 不启用;
//   ③ 未配置 GitHub owner/repo → 不启用,**且不报错**(用户不该被"没配更新源"打扰);
//   ④ 自动检查**每日一次**(节流),手动检查不受节流限制;
//   ⑤ `autoDownload = false`:发现新版本只提示,下载要用户/UI 显式触发;下载完成后提示「重启安装」;
//   ⑥ 一切失败**静默**(只 `console.warn`),绝不打扰写作、绝不上抛。
// 这些口径如果写在 index.ts 里就只能靠"读代码相信它",所以本文件把它们做成**可注入的纯函数**:
// 依赖(当前时间、autoUpdater 端口、日志)全部由参数传入,单测用 mock 就能穷举(不联网、不启动 Electron,
// 见 `src/main/__tests__/updater.test.ts`)。真正碰 Electron 的接线只有一处:`./updaterRuntime.ts`。
//
// ---------------------------------------------------------------------------
// feed(更新源)配置口径 —— 本任务选定的方案(计划里「二选一」的那一步)
// ---------------------------------------------------------------------------
// electron-updater 需要知道「去哪个 GitHub 仓库找 latest.yml / 安装包」。两种落法:
//   【方案 A(本任务实现)】**运行时注入 feedURL**:仓库配置里 `publish: null` 保持不变,
//     由主进程把 `{ provider:'github', owner, repo }` 传给 `autoUpdater.setFeedURL(...)`。
//     owner/repo 来自环境变量 `MOHE_UPDATE_REPO`(优先)或 `settings.json` 的 `update.repo`。
//     好处:① 打包配置里不写死一个**还不知道**的仓库(本项目尚未配 git 远端,写死只会是错的);
//           ② 换仓库/做灰度不需要重新打包;③ 未配置时天然「不启用、不报错」。
//     代价:electron-builder **不会**生成 `latest.yml` / `app-update.yml`(`publish: null` 就没元数据),
//           必须显式让它生成 —— 见下。
//   【方案 B】**构建期注入 publish**:在 electron-builder.yml 补
//     `publish: { provider: github, owner: <owner>, repo: <repo> }`,构建后 dist/ 会多出
//     `latest.yml`,包内也会带 `app-update.yml`(那时 updater 连 setFeedURL 都不用调)。
//     本仓库不采用它当默认,因为 owner 尚未确定;但**生成更新元数据仍需它**(或它的 CLI 等价物):
//       npx electron-builder --win --publish never \
//         --config.publish.provider=github --config.publish.owner=<owner> --config.publish.repo=<repo>
//     这条命令只写 `dist/latest.yml`,不上传(上传是 `scripts/release.mjs` 的活)。
//     `scripts/release.mjs --dry-run` 会在 `latest.yml` 缺失时给出中文提醒。
// 两者不冲突:方案 B 生成的元数据 + 方案 A 的运行时 feed 正是发布流程的推荐组合。
//
// 另注(端口/绿色版的边界,已在文档与状态视图里说明):electron-updater **不支持 portable(绿色版)**
// 目标的自动更新(官方限制:portable 是单文件解包运行,没有可替换的安装目录)。绿色版用户需手动下载新包;
// 更新功能只对 NSIS 安装版生效。
import { redact } from './publish/gitpublisher' // 复用 M3 的凭据清洗(四层:字面量/URL 编码/base64/兜底形态)
import type {
  UpdateCheckView,
  UpdateDownloadView,
  UpdateStatusView,
  UpdaterPhase, // 状态视图的形状**单一来源**在 shared/types(IPC 两端共用);本文件只实现逻辑
  UpdaterReason
} from '../shared/types'

/** 环境变量名:关闭自动更新(真值表见 isTruthyFlag;用于 CI / 冒烟 / 用户排障)。 */
export const DISABLE_UPDATER_ENV = 'MOHE_DISABLE_UPDATER'
/** 环境变量名:更新源仓库(`owner/repo` 或 GitHub URL)。未设置 → 看 settings.json 的 update.repo。 */
export const UPDATE_REPO_ENV = 'MOHE_UPDATE_REPO'
/** 自动检查的节流窗口:每日一次(计划 Task 4 的「每日一次节流」)。 */
export const DEFAULT_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000

/** `process.env` 形状(只读;单测可传字面量对象)。 */
export type EnvLike = Readonly<Record<string, string | undefined>>

// ===========================================================================
// 1. 开关:MOHE_DISABLE_UPDATER
// ===========================================================================

/** 认作「真」的取值(大小写不敏感、忽略首尾空白;与 main/headless.ts 同一张表,避免两套口径)。 */
const TRUTHY = ['1', 'true', 'yes', 'on'] as const

/**
 * 环境变量 → 布尔。只认 `1/true/yes/on`(大小写不敏感);未设置/空串/其他值 → false。
 * 口径与 `main/headless.ts` 完全一致:**宁可把"看不懂的值"当假**(不悄悄改变行为),
 * 而"关闭自动更新"这种事另有明确写法(`MOHE_DISABLE_UPDATER=1`)。
 */
export function isTruthyFlag(raw: string | undefined): boolean {
  if (raw === undefined) return false
  return (TRUTHY as readonly string[]).includes(raw.trim().toLowerCase())
}

/** `MOHE_DISABLE_UPDATER` 是否要求关闭自动更新。 */
export function isUpdaterDisabled(env: EnvLike): boolean {
  return isTruthyFlag(env[DISABLE_UPDATER_ENV])
}

// ===========================================================================
// 2. feed:仓库标识解析
// ===========================================================================

/** 解析成功后的 feed(全是**非密信息**,可安全进日志 / 状态视图)。 */
export interface UpdateFeed {
  provider: 'github'
  owner: string
  repo: string
  /** `owner/repo`(展示/日志用) */
  repoSpec: string
  /** Releases 页面(展示用;不含任何凭据) */
  releasesUrl: string
}

/** owner / repo 单段的合法字符(与 GitHub 的仓库命名规则同口径的第一条:字母数字开头)。 */
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/**
 * 把各种「像仓库的东西」解析成 `{ owner, repo }`;不认识 → null。
 * 支持(常见写法都收,避免用户因为格式被静默忽略):
 *   `owner/repo`、`https://github.com/owner/repo`、`https://github.com/owner/repo.git`、
 *   `git@github.com:owner/repo.git`、`ssh://git@github.com/owner/repo`、`github.com/owner/repo`。
 * 拒绝:空串、只有一段(`owner`)、多段(`owner/repo/releases`)、含空白/非法字符、非 github.com 主机
 * (本应用的更新只走 https://github.com;别的托管站点不在 M4 范围内)。
 */
export function parseRepoSpec(raw: string): { owner: string; repo: string } | null {
  let s = (raw ?? '').trim()
  if (s === '') return null
  s = s.replace(/^git\+/i, '') // git+https://... (package.json 里常见的依赖写法)
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '') // 去掉 scheme:https:// / ssh:// / git://
  s = s.replace(/^[^@/]*@/, '') // 去掉 userinfo:git@
  s = s.replace(/^github\.com[:/]/i, '') // 去掉主机名(只认 github.com)
  s = s.replace(/\.git$/i, '').replace(/\/+$/, '')
  if (s.includes('github.com')) return null // 形如 https://gist.github.com/... → 主机不认识
  const parts = s.split('/')
  if (parts.length !== 2) return null
  const [owner, repo] = parts
  if (!SEGMENT.test(owner) || !SEGMENT.test(repo)) return null
  return { owner, repo }
}

/** `{ owner, repo }` → feed 对象(纯拼装,不做校验 —— 校验在 parseRepoSpec)。 */
export function githubFeed(owner: string, repo: string): UpdateFeed {
  return {
    provider: 'github',
    owner,
    repo,
    repoSpec: `${owner}/${repo}`,
    releasesUrl: `https://github.com/${owner}/${repo}/releases`
  }
}

/** feed 配置的来源(环境变量优先于设置文件)。 */
export type FeedSource = 'env' | 'settings'

/**
 * feed 解析结果(三态):
 * - `ok`:解析成功(repoSpec 可用于日志/状态视图);
 * - `unset`:**没配置** → 调用方不启用更新器、也**不打警告**(未配置不是错误);
 * - `invalid`:**配了但看不懂** → 不启用,调用方打一条中文 warn(仅此一处会"报错",且只是日志)。
 */
export type FeedResolution =
  | { kind: 'ok'; feed: UpdateFeed; source: FeedSource }
  | { kind: 'unset' }
  | { kind: 'invalid'; source: FeedSource; raw: string }

/** `MOHE_UPDATE_REPO`(已配)优先;否则用设定文件里的 `update.repo`;都没有 → unset。 */
export function resolveUpdateFeed(input: {
  env: EnvLike
  settingsRepo?: string | null
}): FeedResolution {
  const fromEnv = (input.env[UPDATE_REPO_ENV] ?? '').trim()
  if (fromEnv !== '') {
    const spec = parseRepoSpec(fromEnv)
    return spec === null
      ? { kind: 'invalid', source: 'env', raw: fromEnv }
      : { kind: 'ok', feed: githubFeed(spec.owner, spec.repo), source: 'env' }
  }
  const fromFile = (input.settingsRepo ?? '').trim()
  if (fromFile !== '') {
    const spec = parseRepoSpec(fromFile)
    return spec === null
      ? { kind: 'invalid', source: 'settings', raw: fromFile }
      : { kind: 'ok', feed: githubFeed(spec.owner, spec.repo), source: 'settings' }
  }
  return { kind: 'unset' }
}

// ===========================================================================
// 3. 启用判定(启用条件矩阵)
// ===========================================================================

/** 未启用的原因(机器可读;中文说明见 note / updaterReasonText)。类型单一来源见 shared/types。 */
export type UpdaterOffReason = Exclude<UpdaterReason, 'enabled'>

export interface UpdaterDecision {
  enabled: boolean
  reason: UpdaterReason
  /** 中文说明(进日志 / 状态视图;不含任何秘密) */
  note: string
  /** 解析出的 feed(**未启用时也可能非空** —— 例如"配了仓库但没打包",便于状态视图如实展示) */
  feed: UpdateFeed | null
  feedSource: FeedSource | null
  /** feed 配置问题(unset / invalid);enabled 为真时必为 null */
  feedProblem: 'unset' | 'invalid' | null
  /** 非法配置的原文(仅用于日志;owner/repo 不是秘密) */
  feedRaw: string | null
}

/** 原因 → 中文说明(状态视图与日志共用一份文案,避免两处漂移)。 */
export function updaterReasonText(reason: UpdaterReason): string {
  switch (reason) {
    case 'enabled':
      return '自动更新已启用(仅打包版;自动检查每日一次,下载需手动确认)'
    case 'not-initialized':
      return '自动更新尚未初始化'
    case 'not-packaged':
      return '当前未打包(开发模式),不启用自动更新、也不会发起任何网络检查'
    case 'disabled-by-env':
      return `已由环境变量 ${DISABLE_UPDATER_ENV} 关闭自动更新`
    case 'feed-unset':
      return `未配置更新源仓库(设置 ${UPDATE_REPO_ENV}=owner/repo 或 settings.json 的 update.repo),自动更新不启用`
    case 'feed-invalid':
      return `更新源仓库配置无法解析(应为 owner/repo 或 https://github.com/owner/repo),自动更新不启用`
    case 'version-unknown':
      return '无法确定当前版本号,自动更新不启用'
    case 'init-failed':
      return '自动更新初始化失败(已忽略,不影响正常使用)'
  }
}

/**
 * **启用条件矩阵**(计划 Task 4 的核心口径,单测逐条覆盖):
 * ① feed 配置非法(invalid)→ 不启用(调用方打一条 warn);
 * ② `isPackaged === false` → 不启用(未打包/开发模式,绝不联网);
 * ③ `MOHE_DISABLE_UPDATER=1` → 不启用;
 * ④ feed 未配置(unset)→ 不启用(且不算错误);
 * ⑤ 版本号为空 → 不启用(拿不到版本就没法比较,宁可不动);
 * ⑥ 以上都不成立 → 启用。
 *
 * **顺序即优先级,且"启用与否"不受顺序影响**(六条里前五条一律 `enabled:false`,顺序只决定
 * 报出**哪一个** `reason`/中文说明)。①的用意是诊断可见性:配置**写错了**(比如 `MOHE_UPDATE_REPO`
 * 填成 `not a repo`)必须能被说出来 —— 它若被 `not-packaged` 掩盖,开发者/运维在未打包环境里改配置
 * 永远看不到"改了没生效"的线索(P3 修复点)。打包状态②、环境变量开关③、未配置④、版本缺失⑤
 * 都属"环境/正常情况",只在没有配置错误时才轮到它们出面。
 * 注意②的硬口径**不变**:未打包仍然无论配置如何都返回 `enabled:false`(开发模式绝不放行联网)。
 */
export function decideUpdaterEnablement(input: {
  isPackaged: boolean
  env: EnvLike
  appVersion?: string
  settingsRepo?: string | null
}): UpdaterDecision {
  const resolution = resolveUpdateFeed({ env: input.env, settingsRepo: input.settingsRepo })
  const feed = resolution.kind === 'ok' ? resolution.feed : null
  const feedSource = resolution.kind === 'unset' ? null : resolution.source
  const feedProblem = resolution.kind === 'ok' ? null : resolution.kind
  const feedRaw = resolution.kind === 'invalid' ? resolution.raw : null
  const base = { feed, feedSource, feedProblem, feedRaw }
  const off = (reason: UpdaterOffReason): UpdaterDecision => ({
    enabled: false,
    reason,
    note: updaterReasonText(reason),
    ...base
  })

  // ① 配置**写错了**优先报出(否则会被后面的 not-packaged / disabled-by-env 掩盖,见上方注释)
  if (resolution.kind === 'invalid') return off('feed-invalid')
  if (!input.isPackaged) return off('not-packaged')
  if (isUpdaterDisabled(input.env)) return off('disabled-by-env')
  if (resolution.kind === 'unset') return off('feed-unset')
  if ((input.appVersion ?? '').trim() === '') return off('version-unknown')
  return { enabled: true, reason: 'enabled', note: updaterReasonText('enabled'), ...base }
}

// ===========================================================================
// 4. 每日一次节流(状态机)
// ===========================================================================

export interface UpdateThrottleState {
  /** 上次**自动**检查的时刻(ms;从未检查 → null) */
  lastCheckAt: number | null
  /** 下次允许自动检查的时刻(从未检查 → null = 现在就可以) */
  nextAllowedAt: number | null
}

/** 每日一次节流的记账器(纯内存;进程重启即重新计一次窗口,最坏多查一次,可接受)。 */
export interface UpdateThrottle {
  /** 此刻是否该做一次自动检查(手动检查**不查这里**)。 */
  isDue(at?: number): boolean
  /** 记一次自动检查(at 缺省 = 现在)。 */
  markChecked(at?: number): void
  state(): UpdateThrottleState
  /** 清掉记账(仅测试/排障用)。 */
  reset(): void
}

/**
 * 每日一次节流。语义:
 * - 从未检查 → 到期(启动后第一次自动检查放行);
 * - 距上次不足 `intervalMs` → 不到期(**不发任何网络请求**);
 * - 系统时钟**回拨**(at < lastCheckAt)→ 到期:宁可多查一次,也不要因为一次时钟错乱
 *   "永远不再检查更新"(用户手动改时间/时区/睡眠唤醒都可能出现);
 * - 只记**自动**检查;手动检查由 UI 显式触发,永远放行,且不消耗自动检查的每日额度。
 */
export function createDailyThrottle(
  opts: { intervalMs?: number; now?: () => number } = {}
): UpdateThrottle {
  const intervalMs = Math.max(0, opts.intervalMs ?? DEFAULT_CHECK_INTERVAL_MS)
  const now = opts.now ?? ((): number => Date.now())
  let lastCheckAt: number | null = null
  return {
    isDue(at?: number): boolean {
      const t = at ?? now()
      if (lastCheckAt === null) return true
      if (t < lastCheckAt) return true // 时钟回拨
      return t - lastCheckAt >= intervalMs
    },
    markChecked(at?: number): void {
      lastCheckAt = at ?? now()
    },
    state(): UpdateThrottleState {
      return {
        lastCheckAt,
        nextAllowedAt: lastCheckAt === null ? null : lastCheckAt + intervalMs
      }
    },
    reset(): void {
      lastCheckAt = null
    }
  }
}

// ===========================================================================
// 5. 事件 → 状态(纯 reducer;UI 文案在这里统一)
// ===========================================================================

export interface UpdaterState {
  phase: UpdaterPhase
  /** 与本次检查/下载相关的新版本号(未知 → null) */
  version: string | null
  /** 下载进度([0,100];非下载阶段为 0) */
  percent: number
  /** 中文提示(给 UI / 日志;**已过 redact**) */
  message: string | null
  /** 最近一次错误的中文描述(已 redact;无错误 → null) */
  error: string | null
}

export type UpdaterEvent =
  | { type: 'check-started' }
  | { type: 'check-failed'; error: string }
  | { type: 'update-available'; version: string }
  | { type: 'update-not-available'; version?: string | null }
  | { type: 'download-started'; version?: string | null }
  | { type: 'download-progress'; percent: number }
  | { type: 'download-failed'; error: string }
  | { type: 'downloaded'; version?: string | null }

/** 初始状态(未做过任何检查)。 */
export function initialUpdaterState(): UpdaterState {
  return { phase: 'idle', version: null, percent: 0, message: null, error: null }
}

function clampPercent(raw: number): number {
  if (!Number.isFinite(raw)) return 0
  return Math.min(100, Math.max(0, Math.round(raw)))
}

/**
 * 事件 → 新状态。**纯函数**(同一个 state + 同一个 event 永远得到同一个结果),故
 * 「发现新版本 → 不自动下载」「下载完成 → 提示重启安装」「任何失败 → 静默(phase=error,不抛)」
 * 这些口径都能离线单测。
 */
export function reduceUpdaterEvent(state: UpdaterState, event: UpdaterEvent): UpdaterState {
  switch (event.type) {
    case 'check-started':
      return { ...state, phase: 'checking', percent: 0, message: '正在检查更新…', error: null }
    case 'update-available':
      return {
        ...state,
        phase: 'available',
        version: event.version,
        percent: 0,
        message: `发现新版本 ${event.version};下载由你决定(不会自动下载)`,
        error: null
      }
    case 'update-not-available':
      return {
        ...state,
        phase: 'up-to-date',
        version: event.version ?? null,
        percent: 0,
        message: '当前已是最新版本',
        error: null
      }
    case 'download-started':
      return {
        ...state,
        phase: 'downloading',
        version: event.version ?? state.version,
        percent: 0,
        message: '正在下载新版本…',
        error: null
      }
    case 'download-progress':
      return { ...state, phase: 'downloading', percent: clampPercent(event.percent) }
    case 'downloaded':
      return {
        ...state,
        phase: 'downloaded',
        version: event.version ?? state.version,
        percent: 100,
        message: `新版本${event.version !== undefined && event.version !== null ? ` ${event.version}` : ''}已下载完成,重启应用即可安装`,
        error: null
      }
    case 'check-failed':
      return {
        ...state,
        phase: 'error',
        percent: 0,
        message: `检查更新失败(已忽略,不影响写作):${event.error}`,
        error: event.error
      }
    case 'download-failed':
      return {
        ...state,
        phase: 'error',
        percent: 0,
        message: `下载更新失败(已忽略,稍后可重试):${event.error}`,
        error: event.error
      }
  }
}

// ===========================================================================
// 6. 可注入端口 + 内核
// ===========================================================================

/** electron-updater 的 `autoUpdater.on(...)` 事件名(我们只订阅这几个)。 */
export type UpdaterPortEvent =
  | 'checking-for-update'
  | 'update-available'
  | 'update-not-available'
  | 'download-progress'
  | 'update-downloaded'
  | 'error'

/**
 * electron-updater `autoUpdater` 的**结构子集**(最小端口):
 * 只声明我们真正用到的东西 —— 单测可用几行 fake 实现(不加载 electron-updater、不联网、不起 Electron);
 * 运行时把真实的 `autoUpdater` 造型过去(见 updaterRuntime.ts 的说明与断言)。
 */
export interface UpdaterPort {
  /** 必须显式为 false(计划口径:发现新版本只提示,不自动下载)。 */
  autoDownload: boolean
  /** 下载完成后退出应用即安装(「重启安装」的另一半)。 */
  autoInstallOnAppQuit: boolean
  /** 日志口(electron-updater 的 `logger` 是可写属性;我们塞一个"只走 warn 且已 redact"的实现)。 */
  logger?: unknown
  /** 指定 feed(见文件头「方案 A」)。 */
  setFeedURL(options: { provider: 'github'; owner: string; repo: string }): void
  checkForUpdates(): Promise<unknown> | unknown
  downloadUpdate(): Promise<unknown> | unknown
  /** 下载完成后立刻退出并安装(「重启安装」按钮;electron-updater 原生,退出进程)。可选=防御。 */
  quitAndInstall?(): void
  on(event: UpdaterPortEvent, listener: (payload?: unknown) => void): unknown
}

/**
 * 给 electron-updater 用的日志口。为什么要自己塞一个(而不是用它的默认 `console`):
 *   ① **静默口径**(计划原文「失败静默 console.warn」):electron-updater 默认在 error 时
 *      `logger.error('Error: ' + stack)`,整段堆栈直接进控制台;这里统一改成 `console.warn`,
 *      只留一行可读原因(不打扰用户,也不至于什么线索都没有);
 *   ② **凭据清洗**:它打印的 URL/错误里若混进 token,必须过 redact(M3 同一条底线);
 *   ③ `debug` 静默(默认只有 NoOpLogger 才不吭声,而 NoOpLogger 会把 info/error 一起吞掉)。
 * 形状:electron-updater 只调用 info/warn/error/debug(实测 out/*.js 里没有用到 `logger.file`),
 * 故这四个方法足够;调用参数可能是任意类型,统一 `String()` 后清洗。
 */
export function createUpdaterLogger(opts: {
  warn: (message: string) => void
  log?: (message: string) => void
}): unknown {
  /**
   * 压成**一行**并截断:electron-updater 传进来的常常是 `Error: ${error.stack}`(几十行堆栈 +
   * 一整个 Headers 对象 + set-cookie),直接透传会把日志刷满,且容易夹带凭据。
   * 压行后仍保留关键信息(HTTP 状态码 + 出错的 URL 在前 400 字内),够排障。
   */
  const oneLine = (args: unknown[]): string => {
    const text = redact(args.map((a) => (typeof a === 'string' ? a : String(a))).join(' '))
      .replace(/\s+/g, ' ')
      .trim()
    return text.length > 400 ? `${text.slice(0, 400)}…` : text
  }
  const log = opts.log ?? ((): void => undefined)
  return {
    info: (...args: unknown[]): void => log(`[updater] ${oneLine(args)}`),
    warn: (...args: unknown[]): void => opts.warn(`[updater] ${oneLine(args)}`),
    error: (...args: unknown[]): void => opts.warn(`[updater] ${oneLine(args)}`),
    debug: (): void => undefined
  }
}

/** IPC / UI 用的状态视图:形状单一来源 = shared/types 的 UpdateStatusView(IPC 两端共用一份)。 */
export type UpdaterStatus = UpdateStatusView

/** 一次检查的结果(`performed:false` = 一个字节的网络请求都没发);形状见 shared/types。 */
export type CheckOutcome = UpdateCheckView

/** 一次下载触发的结果;形状见 shared/types。 */
export type DownloadOutcome = UpdateDownloadView

export interface UpdaterCore {
  checkNow(opts?: { manual?: boolean }): Promise<CheckOutcome>
  downloadNow(): Promise<DownloadOutcome>
  /** 下载完成后立刻退出并安装(「重启安装」;未下载完/未启用 → 中文 error,不退出)。 */
  installNow(): Promise<{ ok: boolean; error?: string }>
  status(): UpdaterStatus
}

export interface UpdaterCoreOptions {
  decision: UpdaterDecision
  /** `app.getVersion()`(由调用方注入,纯逻辑模块不碰 Electron) */
  appVersion?: string
  /** autoUpdater 端口;未启用/初始化失败 → null(内核仍能回答状态,只是永远不联网) */
  port?: UpdaterPort | null
  now?: () => number
  intervalMs?: number
  /** 日志口(失败静默 = 只走这里);默认 console.warn */
  warn?: (message: string) => void
  /** 正常日志口(默认 console.log;electron-updater 的 info 走它) */
  log?: (message: string) => void
}

/**
 * 创建更新器内核。**所有副作用(注册监听、setFeedURL)都在这里一次性完成,且全部容错** ——
 * 初始化失败只是「更新不可用」,绝不影响应用启动与写作。
 */
export function createUpdaterCore(options: UpdaterCoreOptions): UpdaterCore {
  const appVersion = (options.appVersion ?? '').trim()
  const warn = options.warn ?? ((m: string): void => console.warn(m))
  const log = options.log ?? ((m: string): void => console.log(m))
  const now = options.now ?? ((): number => Date.now())
  const throttle = createDailyThrottle({ intervalMs: options.intervalMs, now })

  let enabled = options.decision.enabled
  let reason: UpdaterReason = options.decision.reason
  const feed = options.decision.feed
  const port: UpdaterPort | null = options.decision.enabled ? (options.port ?? null) : null
  let state = initialUpdaterState()

  /** 统一入口:端口调用/监听全部包一层,失败只 warn(静默失败口径的唯一落点)。返回是否成功。 */
  const safe = (what: string, fn: () => void): boolean => {
    try {
      fn()
      return true
    } catch (err) {
      warn(`[updater] ${what}失败(已忽略):${redact(errorText(err))}`)
      return false
    }
  }

  const apply = (event: UpdaterEvent): void => {
    state = reduceUpdaterEvent(state, event)
  }

  if (options.decision.enabled && port === null) {
    // 启用条件成立但没有端口(调用方忘了给) → 视为初始化失败,不联网
    enabled = false
    reason = 'init-failed'
    warn(`[updater] ${updaterReasonText('init-failed')}(缺少 autoUpdater 端口)`)
  } else if (enabled && port !== null && feed !== null) {
    const p = port
    // 三件初始化全部成功才算真的启用;任一步抛错 → 降级为"更新不可用"(应用照常启动)
    const ready = safe('初始化', () => {
      p.autoDownload = false // 口径①:发现新版本只提示,不自动下载
      p.autoInstallOnAppQuit = true // 口径②:下载完成后"重启应用即安装"
      p.setFeedURL({ provider: 'github', owner: feed.owner, repo: feed.repo })
      // 日志口:失败改走 console.warn 且已 redact(见 createUpdaterLogger 的注释)
      p.logger = createUpdaterLogger({ warn, log })
    })
    if (!ready) {
      enabled = false
      reason = 'init-failed'
    } else {
      // 订阅事件:payload 形状按 electron-updater 的实际回调参数(UpdateInfo / ProgressInfo / Error)
      safe('注册事件监听', () => {
        p.on('checking-for-update', () => apply({ type: 'check-started' }))
        p.on('update-available', (info) => {
          const version = versionOf(info)
          apply({ type: 'update-available', version: version ?? '未知版本' })
        })
        p.on('update-not-available', () => apply({ type: 'update-not-available' }))
        p.on('download-progress', (info) =>
          apply({ type: 'download-progress', percent: percentOf(info) })
        )
        p.on('update-downloaded', (info) => {
          const version = versionOf(info)
          apply(version === null ? { type: 'downloaded' } : { type: 'downloaded', version })
        })
        p.on('error', (err) => {
          // 同一个 error 事件既可能是检查失败也可能是下载失败 → 按当前阶段归类(文案不同)
          const message = redact(errorText(err))
          apply(
            state.phase === 'downloading'
              ? { type: 'download-failed', error: message }
              : { type: 'check-failed', error: message }
          )
        })
      })
    }
  }

  const status = (): UpdaterStatus => {
    const t = throttle.state()
    return {
      currentVersion: appVersion,
      enabled: enabled && port !== null,
      reason,
      reasonText: updaterReasonText(reason),
      repo: feed === null ? null : feed.repoSpec,
      feedUrl: feed === null ? null : feed.releasesUrl,
      phase: state.phase,
      availableVersion: state.version,
      percent: state.percent,
      message: state.message,
      error: state.error,
      lastCheckAt: t.lastCheckAt,
      nextCheckAt: t.nextAllowedAt,
      autoDownload: false
    }
  }

  return {
    /**
     * 触发一次检查。
     * - `manual: true`(UI「检查更新」按钮)→ 不受每日节流限制,也不消耗自动额度;
     * - 缺省(启动后的自动检查)→ 每日一次:不到期直接返回 `performed:false`,**一个请求都不发**;
     * - 未启用(未打包/被禁用/未配置/初始化失败)→ 立即返回 `performed:false`,不发请求;
     * - `checkForUpdates()` **同步抛错** → 一个字节都没发出去,故如实返回 `performed:false`
     *   (`reason:'error'`),且**不消耗当日的自动检查额度**(口径:`performed:false` ≡ 没发请求);
     * - 失败静默:异步拒绝与 `error` 事件都只记 warn,返回值永远是"已尝试"。
     */
    async checkNow(opts?: { manual?: boolean }): Promise<CheckOutcome> {
      const manual = opts?.manual === true
      const p = port
      if (!enabled || p === null) {
        return { performed: false, reason: 'disabled', status: status() }
      }
      if (!manual && !throttle.isDue()) {
        return { performed: false, reason: 'throttled', status: status() }
      }
      const sent = safe('检查更新', () => {
        void Promise.resolve(p.checkForUpdates()).catch((err: unknown) => {
          apply({ type: 'check-failed', error: redact(errorText(err)) })
        })
      })
      // 同步抛错(端口炸了 / feed URL 解析失败)→ 请求根本没发出去:如实报 performed:false,
      // 并**不记账**(否则"没发请求"却把当日唯一的自动检查额度烧掉,用户当天再也等不到检查)。
      if (!sent) {
        return { performed: false, reason: 'error', status: status() }
      }
      // 请求已发出才记账:记账在前/在后对并发无差别(到 return 为止没有任何 await,不会被打断),
      // 但在"同步抛错"这条路径上,记账在后才与 performed:false 的口径自洽。
      if (!manual) throttle.markChecked()
      return { performed: true, reason: 'ok', status: status() }
    },

    /**
     * 手动下载(autoDownload=false 的必要配套):仅在「已发现新版本」时有意义。
     * 未启用 / 还没有可用版本 → 中文 error 返回,不发请求;已下载完成 → 幂等成功。
     * 注:本方法**不等待**下载结束(electron-updater 的 downloadUpdate 是个长任务),
     * 立即返回「已开始」;进度经 `download-progress` 事件写进状态,失败经事件落到 phase='error'。
     */
    async downloadNow(): Promise<DownloadOutcome> {
      const p = port
      if (!enabled || p === null) {
        return { ok: false, error: '自动更新未启用', status: status() }
      }
      if (state.phase === 'downloaded') return { ok: true, status: status() }
      if (state.phase !== 'available') {
        return { ok: false, error: '当前没有可下载的新版本(请先检查更新)', status: status() }
      }
      apply({ type: 'download-started', version: state.version })
      const ok = safe('下载更新', () => {
        void Promise.resolve(p.downloadUpdate()).catch((err: unknown) => {
          apply({ type: 'download-failed', error: redact(errorText(err)) })
        })
      })
      if (!ok) {
        return { ok: false, error: state.error ?? '下载更新失败', status: status() }
      }
      return { ok: true, status: status() }
    },

    /**
     * 立刻重启并安装已下载好的新版本。
     * - 未启用 / 没有端口 / 还没下载完 → 中文 error 原样返回(应用不退出,用户可继续);
     * - 端口没有 quitAndInstall(旧版 electron-updater 形态) → 中文 error,引导用户重启应用安装;
     * - 成功则端口自行退出进程并拉起安装器(本调用之后主进程代码不再继续跑)。
     */
    async installNow(): Promise<{ ok: boolean; error?: string }> {
      const p = port
      if (!enabled || p === null) return { ok: false, error: '自动更新未启用' }
      if (state.phase !== 'downloaded') {
        return { ok: false, error: '新版本尚未下载完成,请先下载再重启安装' }
      }
      if (typeof p.quitAndInstall !== 'function') {
        return { ok: false, error: '当前版本不支持立即安装,请退出应用后重新打开即自动安装' }
      }
      // 这一步会退出进程;不 await(同步调用即触发退出)。
      safe('重启安装', () => p.quitAndInstall?.())
      return { ok: true }
    },

    status
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * 从一个「被 `await import('electron-updater')` 拿到的模块命名空间」里取出 `autoUpdater`。
 *
 * **为什么不能直接写 `const { autoUpdater } = await import('electron-updater')`**(实测踩到的坑):
 * electron-updater 是 CJS 包,而它的 `autoUpdater` 是**在 exports 上定义的 getter**
 * (`Object.defineProperty(exports, 'autoUpdater', { get: … })`)—— Node 的 ESM→CJS 命名导出探测
 * (`cjs-module-lexer`)认不出这种形态,实测 `Object.keys(await import('electron-updater'))` 里有
 * `AppUpdater`/`NsisUpdater` 等,**偏偏没有 `autoUpdater`**。于是解构写法在真实运行时拿到的是
 * `undefined` → 端口为空 → 内核降级为 `init-failed` → **自动更新静默失效**(不报错、不崩溃,
 * 只是永远不更新;这正是最难发现的一类故障)。
 *
 * **三重回落的实测依据**(Node v24.18.0,`node -e "import('electron-updater')"` 的键序):
 * `[…'AppUpdater','NsisUpdater'…,'__esModule','default','module.exports']` ——
 *   ① 命名导出 `mod.autoUpdater`:老/未来形态(ESM 包、显式导出)直接命中,最省事;
 *   ② `mod.default`:通常就是 `module.exports`,getter 在这个对象上访问才会被求值;
 *   ③ `mod['module.exports']`:Node 22.12+/24 起,`import()` 一个 CJS 模块时命名空间上会**多带一个
 *      字面量键 `'module.exports'`**(指向同一个 `module.exports`)。实测在 Node 24 上它确实存在;
 *      保留这条是为了覆盖"`default` 不存在或被 interop 换成别的形状、但 `module.exports` 还在"的
 *      模块形态 —— 少一条回落就是又一次静默失效。
 *
 * **内部 try**(P3 修复点):`autoUpdater` 是 getter,取它的值会**当场构造** `NsisUpdater`
 * (读 electron 的 `app.getVersion()`)。在非 Electron 环境 / 初始化早期访问会**抛错**
 * (实测 `TypeError: Cannot read properties of undefined (reading 'getVersion')`)。
 * 于是每个候选都各自 try:某条形态取不到就试下一条,全部拿不到 → `null`
 * (调用方降级 + 中文日志),绝不把异常抛给调用方。
 *
 * 形状防御:模块形态将来再变(比如改成 ESM 包)也只会得到 `null`,不会炸。
 */
export function resolveAutoUpdater(mod: unknown): UpdaterPort | null {
  if (typeof mod !== 'object' || mod === null) return null
  const ns = mod as Record<string, unknown>
  return pickAutoUpdater(ns) ?? pickAutoUpdater(ns.default) ?? pickAutoUpdater(ns['module.exports'])
}

/** 从一个候选容器上取 `autoUpdater`;取不到或**取值时抛错**(getter 会构造实例)一律 → null。 */
function pickAutoUpdater(container: unknown): UpdaterPort | null {
  if (typeof container !== 'object' || container === null) return null
  try {
    const candidate = (container as { autoUpdater?: unknown }).autoUpdater
    return candidate === undefined || candidate === null ? null : (candidate as UpdaterPort)
  } catch {
    return null
  }
}

/** 从 electron-updater 的 UpdateInfo 里取版本号(形状防御:payload 缺失/类型不对 → null)。 */
function versionOf(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null) return null
  const version = (payload as { version?: unknown }).version
  return typeof version === 'string' && version.trim() !== '' ? version.trim() : null
}

/** 从 electron-updater 的 ProgressInfo 里取百分比(形状防御)。 */
function percentOf(payload: unknown): number {
  if (typeof payload !== 'object' || payload === null) return 0
  const percent = (payload as { percent?: unknown }).percent
  return typeof percent === 'number' ? percent : 0
}
