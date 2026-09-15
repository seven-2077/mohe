// 自动更新的**运行时接线**(M4 Task 4):唯一碰 Electron / electron-updater 的地方。
//
// 分工(与 main/userdata.ts ↔ main/userdataRuntime.ts 同一套路):
//   · ./updater.ts  = 纯逻辑内核(启用条件矩阵 / feed 解析 / 每日节流 / 事件状态机),零 Electron;
//   · 本文件        = 取 `app.isPackaged` / `app.getVersion()` / `process.env` / settings.json,
//                     在**判定为启用**之后才 `import('electron-updater')`,把真实 autoUpdater 接上内核。
//
// 关键设计:**动态 import**。未打包 / 被禁用 / 未配置仓库时,electron-updater 这个模块**根本不会被加载**
// —— 「开发模式不启动网络检查」因此不止是"逻辑上不调用",而是"那条代码路径压根没加载"。同时这也让
// 单测完全不需要 electron-updater 参与(mock 端口即可)。
//
// 失败一律静默:初始化里的任何异常都只 `console.warn`,绝不上抛 —— 更新是锦上添花,不能影响启动/写作。
import { app } from 'electron'
import { readUpdateRepo } from './settings'
import {
  createUpdaterCore,
  decideUpdaterEnablement,
  resolveAutoUpdater,
  updaterReasonText,
  type UpdaterCore
} from './updater'
import type { UpdateCheckView, UpdateDownloadView, UpdateStatusView } from '../shared/types'

/**
 * 内核单例。`null` = 还没初始化(whenReady 之前 / IPC 那几十毫秒的窗口期)→ 状态视图返回
 * reason='not-initialized'(如实说明"还没轮到初始化",而不是假装未打包)。
 */
let core: UpdaterCore | null = null

/** 未初始化时的状态视图(全部字段保守取值:不启用、无 feed、无提示)。 */
function notInitializedStatus(): UpdateStatusView {
  return {
    currentVersion: '',
    enabled: false,
    reason: 'not-initialized',
    reasonText: updaterReasonText('not-initialized'),
    repo: null,
    feedUrl: null,
    phase: 'idle',
    availableVersion: null,
    percent: 0,
    message: null,
    error: null,
    lastCheckAt: null,
    nextCheckAt: null,
    autoDownload: false
  }
}

/**
 * 读 settings.json 里的更新源仓库(`update.repo`)。**容错**:文件缺失/坏 JSON/没这个域 → 空串;
 * 意外 IO 错误也不抛(只记一条 warn)—— 读不到配置的后果是"不启用更新",不是"启动失败"。
 */
async function readSettingsRepo(settingsFile: string): Promise<string> {
  try {
    return await readUpdateRepo(settingsFile)
  } catch (err) {
    console.warn(
      `[updater] 读取设置文件失败(已忽略,自动更新按未配置处理):${err instanceof Error ? err.message : String(err)}`
    )
    return ''
  }
}

/**
 * 初始化更新器(由 index.ts 在 `app.whenReady()` 内调用,**不 await**):
 * - 判定为不启用 → 只打一条中文日志,绝不加载 electron-updater、绝不联网;
 * - 判定为启用 → 动态加载 electron-updater,接上端口,并立刻做一次**自动检查**(每日一次节流:
 *   节流未到就直接返回,一个请求都不发);
 * - 任何异常都被兜住(本函数永不抛)。
 */
export async function initUpdater(opts: { settingsFile: string }): Promise<void> {
  if (core !== null) return
  try {
    const settingsRepo = await readSettingsRepo(opts.settingsFile)
    const decision = decideUpdaterEnablement({
      isPackaged: app.isPackaged,
      env: process.env,
      appVersion: app.getVersion(),
      settingsRepo
    })
    const appVersion = app.getVersion()

    if (!decision.enabled) {
      // 未启用:只记日志(未配置 feed 属正常情况,连警告都不算)
      console.log(`[updater] ${decision.note}`)
      if (decision.reason === 'feed-invalid') {
        console.warn(`[updater] 更新源配置原文:${decision.feedRaw ?? '(空)'}`)
      }
      core = createUpdaterCore({ decision, appVersion, port: null })
      return
    }

    // 注意:必须经 resolveAutoUpdater 取端口 —— electron-updater 的 `autoUpdater` 是 exports 上的
    // getter,Node 的 CJS 命名导出探测认不出它,直接解构会拿到 undefined(= 更新静默失效)。
    // 详见 main/updater.ts 里该函数的文档注释(含实测证据)。
    const mod: unknown = await import('electron-updater')
    const port = resolveAutoUpdater(mod)
    if (port === null) {
      throw new Error('electron-updater 未导出 autoUpdater(模块形态可能已变化)')
    }
    core = createUpdaterCore({ decision, appVersion, port })
    console.log(`[updater] ${decision.note};更新源 = ${decision.feed?.repoSpec ?? '(未配置)'}`)
    // 启动后的自动检查:每日一次(节流在核心里);不 await、失败静默
    const outcome = await core.checkNow()
    console.log(
      outcome.performed
        ? '[updater] 已发起一次每日更新检查(失败会静默记日志)'
        : `[updater] 本次未发起更新检查(${outcome.reason})`
    )
  } catch (err) {
    console.warn(
      `[updater] 初始化失败(已忽略,不影响正常使用):${err instanceof Error ? err.message : String(err)}`
    )
    if (core === null) {
      // 降级为"更新不可用"的内核:状态视图如实说明,调用永远不联网
      core = createUpdaterCore({
        decision: {
          enabled: false,
          reason: 'init-failed',
          note: updaterReasonText('init-failed'),
          feed: null,
          feedSource: null,
          feedProblem: null,
          feedRaw: null
        },
        appVersion: app.getVersion(),
        port: null
      })
    }
  }
}

/** 当前更新状态(IPC `update:status`;未初始化 → not-initialized)。**只读,永不联网。** */
export function updaterStatus(): UpdateStatusView {
  return core === null ? notInitializedStatus() : core.status()
}

/** 手动检查更新(IPC `update:check`;不受每日节流限制,也不消耗自动检查的额度)。 */
export async function checkForUpdatesNow(): Promise<UpdateCheckView> {
  if (core === null) {
    return { performed: false, reason: 'disabled', status: notInitializedStatus() }
  }
  return core.checkNow({ manual: true })
}

/** 手动下载已发现的新版本(IPC `update:download`;autoDownload=false 的配套动作)。 */
export async function downloadUpdateNow(): Promise<UpdateDownloadView> {
  if (core === null) {
    return { ok: false, error: '自动更新未启用', status: notInitializedStatus() }
  }
  return core.downloadNow()
}

/** 立刻退出并安装已下载好的新版本(IPC `update:install`;成功即退出进程)。 */
export async function installUpdateNow(): Promise<{ ok: boolean; error?: string }> {
  if (core === null) {
    return { ok: false, error: '自动更新未启用' }
  }
  return core.installNow()
}
