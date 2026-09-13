// M4 Task 1 ②:数据目录决策 —— 必须是**第一条 import**,且只为副作用:该模块在加载期
// 完成「沿用旧目录 / 使用新目录」的判定并 app.setPath(早于本文件其余 import 的模块体,
// 更早于 app.whenReady()),保证下面所有 DEFAULT_* 路径函数一出生就指向正确目录。
// 决策结果、日志与迁移动作见 ./userdataRuntime(纯逻辑在 ./userdata,可单测)。
import './userdataRuntime'
import { app, shell, BrowserWindow } from 'electron'
import { join } from 'node:path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import { registerIpc } from './ipc'
import { focusPrimaryWindow } from './singleInstance' // M4 Task 1 ⑤:第二实例把主实例窗口拉到前台(纯逻辑在 ./singleInstance)
import { indexDbPath } from './search/indexer' // M2b Task 2:搜索索引库路径助手(userData/.search/index.sqlite)
import { PRIVATE_PACK_DIR_NAME } from './publish/publishSite' // M3 Task 4:私密内容包目录名(唯一口径)
import { HEADLESS_ENV, HEADLESS_FLAG, isHeadlessRun } from './headless' // M4 Task 2:无窗口模式判定(纯逻辑在 ./headless)
import { initUpdater } from './updaterRuntime' // M4 Task 4:自动更新(electron-updater;判定纯逻辑在 ./updater)

/** 默认书库根目录:userData/书库(主进程唯一数据目录,渲染层经 IPC 访问) */
export const DEFAULT_LIBRARY_DIR = (): string => join(app.getPath('userData'), '书库')

/** 设置文件:userData/settings.json(AI 服务商配置;Task 6 起被 ai:run/ai:test 读取,Task 7 设置 UI 复用) */
export const DEFAULT_SETTINGS_FILE = (): string => join(app.getPath('userData'), 'settings.json')

/** AI 调用账本:userData/ai-audit.jsonl(M2a Task 4 主进程定文件路径;各 AI 调用点经 quality/audit 追加,渲染层经 IPC 读取) */
export const DEFAULT_AUDIT_FILE = (): string => join(app.getPath('userData'), 'ai-audit.jsonl')

/** 全文检索索引库:userData/.search/index.sqlite(M2b Task 2 派生数据,不入书库;随机器重建) */
export const DEFAULT_SEARCH_DB = (): string => indexDbPath(app.getPath('userData'))

/**
 * 发布工作目录根:userData/publish-work(M3 Task 4)。
 * 每本书在其下建同名子目录(见 publish/publishSite.publishWorkDirOf);可在发布配置里
 * 用 publishDir 覆盖这个根目录。发布产物**只**落在这里,不混进书库。
 */
export const DEFAULT_PUBLISH_WORK_DIR = (): string => join(app.getPath('userData'), 'publish-work')

/** 私密内容包输出目录:书库根下 `_publish/`(M3 Task 4;旁路目录,无 meta.json → 不成书、不入索引)。 */
export const DEFAULT_PUBLISH_PACK_DIR = (): string =>
  join(DEFAULT_LIBRARY_DIR(), PRIVATE_PACK_DIR_NAME)

// ---------------------------------------------------------------------------
// M4 Task 2:**无窗口模式**(`--headless` / `MOHE_HEADLESS=1`)。
//
// 硬约束(用户):**禁止打开应用窗口**。但「不建 BrowserWindow」= 渲染层/ preload / IPC 一行都跑不了,
// 端到端验证(冒烟)无从谈起。故本模式的口径是:**照常创建窗口(渲染进程与 CDP 全都在),但永不显示** ——
//   · `show: false`(模板本来就是这个值)+ **不注册** `ready-to-show → show()`;
//   · 操作系统层面不存在可见窗体(MainWindowHandle = 0),`document.visibilityState` 也不是 visible。
// 判定纯逻辑在 ./headless(命令行 + 环境变量,可单测);这里再兜一层 Electron 官方的
// `app.commandLine.hasSwitch('headless')`(它对 `--headless` / `--headless=true` 的解析与 Chromium 一致)。
// ---------------------------------------------------------------------------
const HEADLESS =
  isHeadlessRun({ argv: process.argv, env: process.env }) ||
  app.commandLine.hasSwitch(HEADLESS_FLAG.replace(/^--/, ''))

// ---------------------------------------------------------------------------
// 开屏(编排 B · 2.2s)。资源全内联在 resources/splash.html(无外部依赖)。
//
// 口径:
//   · **无窗口模式下一律不创建** —— 开屏也是可见窗口,同样受「禁止打开应用窗口」约束;
//   · `MOHE_DISABLE_SPLASH=1` 可显式关闭(排障 / 用户偏好);
//   · 主窗口 `ready-to-show` 且开屏已展示满 `SPLASH_MIN_MS` → 关开屏、再显示主窗口,
//     这样既不闪白屏,也不会出现"开屏一闪而过"的廉价感。
// ---------------------------------------------------------------------------
const SPLASH_MIN_MS = 2200
let splashWindow: BrowserWindow | null = null
let splashShownAt = 0

function createSplash(): void {
  if (HEADLESS || process.env['MOHE_DISABLE_SPLASH'] === '1') return
  splashWindow = new BrowserWindow({
    width: 720,
    height: 420,
    show: false,
    frame: false,
    resizable: false,
    skipTaskbar: true,
    backgroundColor: '#101316',
    title: '墨河',
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
  })
  splashWindow.once('ready-to-show', () => {
    splashShownAt = Date.now()
    splashWindow?.show()
  })
  splashWindow.on('closed', () => {
    splashWindow = null
  })
  void splashWindow.loadFile(join(__dirname, '../../resources/splash.html'))
}

function createWindow(): void {
  // Create the browser window.
  const mainWindow = new BrowserWindow({
    width: 900,
    height: 670,
    show: false,
    title: '墨河', // M4 Task 1:产品更名(渲染层 index.html <title> 同值,页面标题会覆盖窗口标题)
    autoHideMenuBar: true,
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      // 渲染层零 Node 权限:仅经 preload 白名单(window.api)访问主进程能力
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  if (HEADLESS) {
    // 无窗口模式:窗口对象照建(CDP / 渲染层可用),但**永不 show()**。
    // 这条日志是冒烟脚本的断言锚点(证明无窗口模式真的生效,而不是"以为传了参数")。
    console.log(
      `[headless] 无窗口模式(${HEADLESS_FLAG} 或 ${HEADLESS_ENV}=1):窗口仅内存存在` +
        `(show=false,isVisible=${mainWindow.isVisible()}),不会显示;渲染层/CDP 照常可用`
    )
  } else {
    // 有窗口启动(默认):恢复模板行为 —— 页面画好了再显示,避免白屏闪烁。
    // 有开屏时再多一步:等开屏展示满最短时长,再「关开屏 → 显示主窗口」。
    mainWindow.on('ready-to-show', () => {
      if (!splashWindow || splashShownAt === 0) {
        mainWindow.show()
        return
      }
      const wait = Math.max(0, SPLASH_MIN_MS - (Date.now() - splashShownAt))
      setTimeout(() => {
        splashWindow?.close()
        mainWindow.show()
      }, wait)
    })
  }

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  // HMR for renderer base on electron-vite cli.
  // Load the remote URL for development or the local html file for production.
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

// ---------------------------------------------------------------------------
// M4 Task 1 ⑤(评审 P1):**单实例锁** —— 必须在 app.whenReady() 之前、注册任何 IPC 之前。
//
// 为什么:没有它,用户可以同时开两个实例指向同一个数据目录 ——
//   ① 两个实例先后保存同一章 = 后写的静默覆盖先写的;
//   ② 两个实例可能同时对同一对目录做数据迁移(复制 → 改名),互相踩出半成品;
//   ③ Chromium 的 userData(会话/缓存)本就不支持被两个进程同时使用。
//
// 拿不到锁 = 已有主实例在跑:本实例**立即退出**,不注册 IPC、不建窗口、不迁移、不写任何数据;
// 已有窗口的恢复与聚焦交给主实例的 `second-instance` 事件(纯逻辑 focusPrimaryWindow,可单测)
// —— 但**无窗口模式下不聚焦**(M4 Task 2 评审 P1,见该处理器内的说明)。
// 说明:本模块之前 `import './userdataRuntime'` 已执行(ESM import 提升,先于这里的任何语句),
// 它只做「目录决策 + mkdir + setPath」——全是只读或幂等操作(决策出的目录此刻必然已存在),
// 不会造成第二个实例写坏数据;决策日志里也能看到第二个实例的启动痕迹。
// ---------------------------------------------------------------------------
const gotSingleInstanceLock = app.requestSingleInstanceLock()

if (!gotSingleInstanceLock) {
  console.log('[instance] 已有实例在运行,本实例退出(避免并发写同一数据目录)')
  app.quit()
} else {
  app.on('second-instance', () => {
    // 第二实例已把自己的命令行参数交给主实例并退出;这里把已有窗口拉到前台作为可见反馈。
    //
    // M4 Task 2 评审 P1:**无窗口模式下一律不聚焦** —— Windows 上 Electron 对**不可见窗口**调
    // `focus()`(以及 `restore()`)会先 `Show` 把窗口弹出来,一次聚焦请求就能让"永不显示"的窗口
    // 出现在屏幕上,直接违反「禁止打开应用窗口」的硬约束。故 headless 下**只记日志、什么都不做**
    // (这条日志也是冒烟脚本的断言锚点:证明第二实例通知被收到、但聚焦被跳过)。
    // 另有第二层保护:singleInstance.focusPrimaryWindow 的缺省判定同样读无窗口开关(P1「更稳」那条)。
    if (HEADLESS) {
      console.log(
        '[headless] 忽略 second-instance 聚焦请求(无窗口模式:不 restore / 不 focus,' +
          '避免把不可见窗口 Show 出来)'
      )
      return
    }
    const focused = focusPrimaryWindow(BrowserWindow.getAllWindows())
    console.log(
      focused
        ? '[instance] 检测到第二个实例启动,已聚焦已有窗口'
        : '[instance] 检测到第二个实例启动,但当前没有可聚焦的窗口'
    )
  })

  // This method will be called when Electron has finished
  // initialization and is ready to create browser windows.
  // Some APIs can only be used after this event occurs.
  app.whenReady().then(() => {
    // Set app user model id for windows(M4 Task 1:与 electron-builder 的 appId 一致,
    // 任务栏/开始菜单快捷方式按此归组;改名前为 electron-toolkit 模板值 com.electron)
    electronApp.setAppUserModelId('com.mohe.novel')

    // Default open or close DevTools by F12 in development
    // and ignore CommandOrControl + R in production.
    // see https://github.com/alex8088/electron-toolkit/tree/master/packages/utils
    app.on('browser-window-created', (_, window) => {
      optimizer.watchWindowShortcuts(window)
    })

    registerIpc()

    // -------------------------------------------------------------------------
    // M4 Task 4:自动更新(electron-updater)。
    //
    // **不 await**(初始化可能动态加载 electron-updater,不该拖住窗口创建),失败全内部兜住。
    // 硬口径全在 initUpdater 之前的判定里(纯逻辑,见 ./updater 的启用条件矩阵):
    //   · 未打包(app.isPackaged=false)/ `MOHE_DISABLE_UPDATER=1` / 未配置更新源仓库
    //     → **不加载 electron-updater、不发起任何网络检查**(连模块都不会被 require);
    //   · 自动检查每日一次(节流);autoDownload=false,下载由用户显式触发;
    //   · 一切失败只 console.warn,不影响写作。
    // 冒烟/CI 想彻底关掉更新器:设 `MOHE_DISABLE_UPDATER=1`(scripts/smoke-headless.mjs 已设)。
    // -------------------------------------------------------------------------
    void initUpdater({ settingsFile: DEFAULT_SETTINGS_FILE() })

    createSplash()
    createWindow()

    app.on('activate', function () {
      // On macOS it's common to re-create a window in the app when the
      // dock icon is clicked and there are no other windows open.
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })

  // Quit when all windows are closed, except on macOS. There, it's common
  // for applications and their menu bar to stay active until the user quits
  // explicitly with Cmd + Q.
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit()
    }
  })
}
