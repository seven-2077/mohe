/* 无窗口冒烟(M4 Task 2 核心交付:`--headless` 真机验证) —— 全程**不会有任何可见窗口**。
 *
 * 为什么需要:`--headless` 的判定是纯逻辑(单测覆盖),但「窗口真的没显示、渲染层真的完整加载、
 * CDP 真的能驱动」只有启动一次真实 Electron 才能证明。本脚本正是那次启动,且**只以无窗口方式**启动。
 *
 * 前置:`pnpm build`(electron-vite build → out/);脚本自己检查产物存在,不存在就中文报错退出。
 * 运行前请关闭正在运行的「墨河 / AI写作助手」——单实例锁会让本实例直接退出(脚本会给出中文提示)。
 *
 * 断言(全部是"没有可见窗口也不影响"的证据):
 *   ① 主进程日志含 `[headless] 无窗口模式…isVisible=false`(无窗口模式确实生效,不是"以为传了参数");
 *   ② CDP(`--remote-debugging-port`)可连,且存在 type=page 的 target(headless 下仍创建 BrowserWindow);
 *   ③ 渲染层**完整加载**:`document.title === '墨河'`、`.app` 已挂载、`window.api` 白名单在;
 *   ④ IPC 真的通:经 CDP 调 `window.api.library.list()` / `app.dataDirInfo()` 拿到真实数据;
 *   ⑤ **OS 层无可见窗体**:主进程及其子进程的 `MainWindowHandle` 全为 0
 *      (由 PowerShell `Get-Process` 独立取证,不依赖应用自述);CDP 刚连上时与收尾前**各查一次**;
 *   ⑥ 渲染层零 console error / 零未捕获异常(CDP 全程监听 Runtime/Log)。
 *   ⑦ **第二实例通知被忽略聚焦**(M4 Task 2 评审 P1):再起一个 `--headless` 实例 → 它因单实例锁
 *      立即退出,主实例日志出现 `[headless] 忽略 second-instance 聚焦请求` 且**没有**「已聚焦已有窗口」,
 *      并且此时进程树里依旧没有可见窗体 —— 这条断言就是「不可见窗口被 focus 进而 Show 出来」的回归闸门。
 *   辅助信息:`document.visibilityState` —— **实测本机 Electron 39 + Windows 下,show:false 的窗口
 *   仍报 `visible/false`**(Chromium 的可见性并不跟随"窗口有没有显示"),故它**不作为**判据,只打印;
 *   窗口不可见的硬证据是 OS 层 MainWindowHandle=0(两条)+ 主进程日志 isVisible=false + 代码层面
 *   headless 分支根本不注册 `ready-to-show → show()`。
 *
 * 数据边界(**如实说明**):本脚本**不隔离**数据目录,跑的是应用的真实 `%APPDATA%\<墨河|AI写作助手>`
 * —— Electron 的 `app.getPath('appData')` 走 Windows 已知文件夹 API,**不读 `APPDATA` 环境变量**
 * (M4 Task 1 已实测),故"临时 APPDATA"做不到隔离。
 * 代价可控:脚本**只读**(library.list / app.dataDirInfo),不写书库、不改 settings.json、不触发迁移;
 * 唯一的写入是 Chromium 自己的 profile/缓存(与正常启动应用等价)。
 *
 * 环境复原(M4 Task 2 评审 P2):`taskkill /T /F` 只杀**本次启动的**进程树,且**三条退出路径都清理**
 * —— ① 正常跑完;② `process.on('exit')`(任何 exit 都会走);③ **Ctrl+C / SIGINT 与 SIGTERM / SIGHUP**
 * (信号处理里清理后以**非零码**退出:130 = SIGINT,143 = SIGTERM,129 = SIGHUP)。
 * 为什么信号那条必须有:默认的信号处理会**直接终止** Node、不跑 `exit` 钩子 → 留下的 Electron
 * 子进程(**没有可见窗口**,用户看不见也就想不到去关)会一直占着单实例锁,下次正常启动应用会"莫名退出"。
 *
 * 用法:pnpm smoke  (= node scripts/smoke-headless.mjs)
 *      node scripts/smoke-headless.mjs --port=9438        # 自定义 CDP 端口
 *      node scripts/smoke-headless.mjs --log=D:\x.log     # 自定义主进程日志落点
 *      node scripts/smoke-headless.mjs --dry              # 只做自检:不起 Electron,用桩子进程演练
 *                                                         # SIGINT 清理(退出码 130 + 桩子进程被杀)
 *      MOHE_SMOKE_EXE=<绝对路径> node scripts/smoke-headless.mjs   # M4 Task 3:改为冒烟**打包产物**
 *                                                         # (dist/win-unpacked/墨河.exe);仍是无窗口启动
 */
import { existsSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const argOf = (name, fallback) =>
  (process.argv.find((a) => a.startsWith(`--${name}=`)) ?? `--${name}=${fallback}`).slice(
    name.length + 3
  )
const PORT = Number(argOf('port', '9438'))
const LOG = argOf('log', join(repoRoot, 'scripts', '.smoke-headless', 'smoke-headless.log'))
const SECOND_LOG = LOG.replace(/\.log$/, '') + '.second-instance.log'
const DRY = process.argv.includes('--dry')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const results = []
function check(name, ok, extra = '') {
  results.push({ name, ok: !!ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  | ' + extra : ''}`)
}

// ---- 清理:三条退出路径都走这里(M4 Task 2 评审 P2) ---------------------------
/** 本次脚本启动的**全部**子进程 pid(主实例 + 第二实例 + dry 桩子)。 */
const childPids = new Set()
/** 退出码→清理→退出(信号路径专用:非零码;正常路径见文件末尾的显式 exit)。 */
const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }
let cleaned = false
function cleanup() {
  if (cleaned) return
  cleaned = true
  for (const pid of childPids) {
    try {
      // /T 连带子进程(Chromium 的 GPU / renderer / utility 进程),/F 强制
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
    } catch {
      /* 进程可能已自行退出 */
    }
  }
}
process.on('exit', cleanup)
for (const [sig, code] of Object.entries(SIGNAL_EXIT)) {
  process.on(sig, () => {
    // **必须先清理再退出**:默认行为是立刻终止、不跑 exit 钩子 —— 留下的 Electron 子进程没有可见
    // 窗口,用户看不见也关不掉,会一直占着单实例锁(下次启动应用会"莫名退出")。
    console.log(
      `\n收到 ${sig}:清理本次进程树(${[...childPids].join(', ') || '无'})后以退出码 ${code} 退出`
    )
    cleanup()
    process.exit(code)
  })
}

// ---- 前置:构建产物 ----
const mainEntry = join(repoRoot, 'out', 'main', 'index.js')
if (!existsSync(mainEntry)) {
  console.error(`FAIL 未找到构建产物 ${mainEntry};请先运行 pnpm build`)
  process.exit(1)
}

mkdirSync(dirname(LOG), { recursive: true })
const logFd = openSync(LOG, 'w')

// M4 Task 3:可选的「打包产物冒烟」开关 —— 设 `MOHE_SMOKE_EXE=<绝对路径>` 时改为启动
// electron-builder --dir 的产物(`dist/win-unpacked/墨河.exe`),这是验证「安装包里那一份」
// 真的能跑(而不只是 dev 依赖里的 electron 能跑)的唯一方式。
// 差异仅两点:① 可执行文件换掉;② 不传应用目录 `.`(打包版自带入口,asar 内的 package.json)。
// 断言、无窗口取证、清理逻辑**全部照旧** —— 尤其是 `--headless`,任何时候都不会开可见窗口。
// 不设这个变量 = 原来的开发态冒烟,行为一字不变。
const packagedExe = (process.env.MOHE_SMOKE_EXE ?? '').trim()
if (packagedExe && !existsSync(packagedExe)) {
  console.error(`FAIL MOHE_SMOKE_EXE 指向的文件不存在:${packagedExe};请先运行 pnpm dist:dir`)
  process.exit(1)
}
const electronPath = packagedExe || require('electron')

// ---- dry:不起 Electron,用桩子进程演练"信号 → 清理 → 非零码"这条路径 --------
if (DRY) {
  console.log('DRY 自检(不会启动 Electron,不会有任何窗口)')
  console.log(`DRY 构建产物存在:${mainEntry}`)
  console.log(`DRY electron 可执行文件:${electronPath}`)
  check('cleanup 已挂到 exit 钩子', process.listenerCount('exit') >= 1)
  for (const sig of Object.keys(SIGNAL_EXIT)) {
    check(
      `${sig} 有专门处理(默认行为会跳过 exit 钩子,留下占着单实例锁的不可见实例)`,
      process.listenerCount(sig) >= 1
    )
  }
  const stub = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: ['ignore', 'ignore', 'ignore']
  })
  childPids.add(stub.pid)
  await sleep(500)
  const dryFailed = results.filter((r) => !r.ok)
  if (dryFailed.length > 0) {
    console.error(
      `\nFAIL dry 自检未通过(${dryFailed.length} 项):${dryFailed.map((r) => r.name).join('、')}`
    )
    process.exit(1)
  }
  console.log(`DRY 桩子进程 pid = ${stub.pid}(模拟未被清理时残留的不可见实例)`)
  console.log(`DRY 现在自发 SIGINT(等价于 Ctrl+C),观察它是否被杀掉且退出码非零`)
  process.emit('SIGINT')
  await sleep(3000) // 正常走不到这里(上面的处理会 process.exit(130))
  console.error('FAIL SIGINT 处理没有退出进程')
  process.exit(9)
}

// **唯一的启动方式**:`--headless`(无窗口模式)+ CDP 端口;没有任何"先试有窗口"的分支。
// env 里额外钉死 `MOHE_DISABLE_UPDATER=1`(M4 Task 4):冒烟跑的是**打包产物**(app.isPackaged=true),
// 若本机恰好设了 MOHE_UPDATE_REPO,更新器就会在冒烟过程中真的发起一次 GitHub 检查 ——
// 冒烟必须是**离线可重复**的,所以这里显式关掉(它只是"再关一层",未打包/未配置时本来也不会启用)。
const child = spawn(
  electronPath,
  packagedExe
    ? ['--headless', `--remote-debugging-port=${PORT}`]
    : ['.', '--headless', `--remote-debugging-port=${PORT}`],
  {
    cwd: repoRoot,
    stdio: ['ignore', logFd, logFd],
    env: { ...process.env, MOHE_DISABLE_UPDATER: '1' }
  }
)
childPids.add(child.pid)
console.log(
  `electron pid = ${child.pid}(--headless,--remote-debugging-port=${PORT})` +
    (packagedExe ? `;目标=打包产物 ${packagedExe}` : ';目标=开发态 electron + 应用目录 .')
)
console.log(`主进程日志 = ${LOG}`)

/** 读主进程日志(窗口不可见的另一条证据链:无窗口模式日志 + 无报错)。 */
function mainLog() {
  try {
    return readFileSync(LOG, 'utf8')
  } catch {
    return ''
  }
}

/** OS 层取证:主进程进程树里是否有**可见**窗体(依赖应用自述是不算数的)。 */
function osVisibleWindows(pid) {
  const ps = [
    `$ids = @(${pid})`,
    `$kids = Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}" -ErrorAction SilentlyContinue`,
    `foreach ($k in $kids) { $ids += $k.ProcessId }`,
    `$vis = @()`,
    `foreach ($id in $ids) {`,
    `  $p = Get-Process -Id $id -ErrorAction SilentlyContinue`,
    `  if ($p -ne $null -and $p.MainWindowHandle -ne 0) { $vis += ("{0}:{1}" -f $p.Id, $p.MainWindowTitle) }`,
    `}`,
    `if ($vis.Count -eq 0) { "VISIBLE=0" } else { "VISIBLE=" + $vis.Count + " -> " + ($vis -join ",") }`
  ].join('; ')
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    encoding: 'utf8'
  })
  if (r.status !== 0) return { ok: false, raw: (r.stderr || '').trim() || `exit ${r.status}` }
  const raw = (r.stdout || '').trim()
  return { ok: raw === 'VISIBLE=0', raw }
}

// ---- 连 CDP ----
let target = null
for (let i = 0; i < 120 && !target; i++) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
    target = list.find((t) => t.type === 'page')
  } catch {
    /* 端口尚未就绪 */
  }
  if (!target) await sleep(300)
}
if (!target) {
  const log = mainLog()
  console.error(`FAIL 无法连接 CDP 端口 ${PORT}(无窗口模式下也应可连)`)
  if (log.includes('已有实例在运行')) {
    console.error('提示:已有「墨河 / AI写作助手」实例在运行(单实例锁)→ 请关闭后重跑本冒烟')
  }
  console.error(log)
  process.exit(1)
}
check('② CDP 可连且有 type=page target(无窗口模式仍创建 BrowserWindow)', true, target.url)

// ⑤-a OS 层第一次取证(渲染层还没就绪时就查:证明从启动起就没有可见窗体)
const osEarly = osVisibleWindows(child.pid)
check('⑤ 启动早期:进程树内无可见窗体(MainWindowHandle 全为 0)', osEarly.ok, osEarly.raw)

const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve)
  ws.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')))
})

let msgId = 0
const pending = new Map()
const pageErrors = []
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id) {
    const p = pending.get(m.id)
    if (!p) return
    pending.delete(m.id)
    if (m.error) p.reject(new Error(JSON.stringify(m.error)))
    else p.resolve(m.result)
    return
  }
  if (m.method === 'Runtime.exceptionThrown') {
    const d = m.params.exceptionDetails
    pageErrors.push(`exception: ${d.text} ${d.exception?.description ?? ''}`.trim())
  } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
    pageErrors.push(
      `console.error: ${(m.params.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ')}`
    )
  } else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
    pageErrors.push(`log.error: ${m.params.entry.text}`)
  }
})

function cmd(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++msgId
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
}

async function evaluate(expression) {
  const res = await cmd('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (res.exceptionDetails) {
    throw new Error(
      `页面求值异常:${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description ?? ''}`
    )
  }
  return res.result.value
}

await cmd('Runtime.enable')
await cmd('Log.enable')
await cmd('Page.enable')

// ---- 等渲染层挂载 ----
let ready = false
for (let i = 0; i < 100 && !ready; i++) {
  try {
    ready = await evaluate(`!!document.querySelector('.app') && !!window.api`)
  } catch {
    /* 页面还在加载 */
  }
  if (!ready) await sleep(300)
}
check('③ 渲染层就绪(.app 挂载 + window.api 在白名单内)', ready)

const title = await evaluate('document.title')
check(
  '③ document.title = 墨河(改名声效;也证明 index.html 真被加载并解析)',
  title === '墨河',
  `title=${title}`
)

const apiShape = await evaluate(
  `({ has: typeof window.api === 'object' && window.api !== null,
      libraryList: typeof window.api?.library?.list === 'function',
      appDataDir: typeof window.api?.app?.dataDirInfo === 'function' })`
)
check(
  '③ window.api 通道齐全(library.list / app.dataDirInfo)',
  apiShape.has && apiShape.libraryList && apiShape.appDataDir,
  JSON.stringify(apiShape)
)

// ④ IPC 往返(渲染层 → 主进程 → 渲染层);只读,不碰书稿
const books = await evaluate('window.api.library.list()')
check(
  '④ IPC 往返:library.list() 返回数组(真实书库,只读)',
  Array.isArray(books),
  `共 ${Array.isArray(books) ? books.length : '?'} 本`
)

const dataDir = await evaluate('window.api.app.dataDirInfo()')
const currentDir = String(dataDir?.currentDir ?? '')
check(
  '④ IPC 往返:app.dataDirInfo() 给出真实数据目录(决策生效)',
  currentDir !== '' && /^[A-Za-z]:[\\/]/.test(currentDir),
  `currentDir=${currentDir} reason=${dataDir?.reason}`
)

const visibility = await evaluate(`document.visibilityState + '/' + document.hidden`)
console.log(
  `INFO  document.visibilityState/hidden = ${visibility}` +
    '(实测该值**不反映**窗口是否显示:show:false 时仍是 visible;判据见 ⑤ 的 OS 层取证)'
)

/** 主进程日志里"跳过第二实例聚焦"的锚点(与 src/main/index.ts 的日志同字面量)。 */
const HEADLESS_IGNORE_NOTICE = '[headless] 忽略 second-instance 聚焦请求'
/** 旧实现的日志:它意味着真的调了 `restore()/focus()`(Windows 上会把不可见窗口 Show 出来)。 */
const FOCUSED_NOTICE = '已聚焦已有窗口'

/** 等子进程退出(超时返回 false 并杀掉它,避免留下不可见实例)。 */
function waitForExit(proc, timeoutMs) {
  return new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) {
      resolve(true)
      return
    }
    const timer = setTimeout(() => {
      try {
        spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' })
      } catch {
        /* 已退出 */
      }
      resolve(false)
    }, timeoutMs)
    proc.on('exit', () => {
      clearTimeout(timer)
      resolve(true)
    })
  })
}

// ---- ⑦ 第二实例:headless 下必须**忽略聚焦请求**(M4 Task 2 评审 P1) ------------
// 再起一个实例:它拿不到单实例锁 → 立即退出,并把这次启动通知交给主实例(second-instance)。
// 旧实现的主实例收到通知后会 `restore()/focus()` 已有窗口 —— 而 Windows 上对**不可见窗口**调
// focus 会先把它 Show 出来,一次聚焦请求就能让"永不显示"的窗口出现在屏幕上。
// 第二实例本身也带 `--headless`:即便单实例锁失效(题外情形),它也不会开窗 —— 本脚本任何时候都不冒险。
{
  const secondFd = openSync(SECOND_LOG, 'w')
  const second = spawn(electronPath, packagedExe ? ['--headless'] : ['.', '--headless'], {
    cwd: repoRoot,
    stdio: ['ignore', secondFd, secondFd],
    env: process.env
  })
  childPids.add(second.pid)
  console.log(`第二实例 pid = ${second.pid}(--headless;应因单实例锁立即退出)`)

  const exited = await waitForExit(second, 20_000)
  const secondLog = (() => {
    try {
      return readFileSync(SECOND_LOG, 'utf8')
    } catch {
      return ''
    }
  })()
  check(
    '⑦ 第二实例因单实例锁立即退出(不建窗口、不注册 IPC)',
    exited && /已有实例在运行/.test(secondLog),
    (secondLog.split('\n').find((l) => l.includes('[instance]')) ?? '(无该行)').trim()
  )

  // 主实例收到通知 → 只记日志、不聚焦;给它一点落盘时间再读
  let noticed = false
  for (let i = 0; i < 40 && !noticed; i++) {
    if (mainLog().includes(HEADLESS_IGNORE_NOTICE)) noticed = true
    else await sleep(250)
  }
  const afterSecond = mainLog()
  check(
    '⑦ 主实例收到 second-instance 通知但**跳过聚焦**(headless 硬约束)',
    noticed,
    (afterSecond.split('\n').find((l) => l.includes('second-instance')) ?? '(无该行)').trim()
  )
  check(
    '⑦ 主实例日志里没有「已聚焦已有窗口」(确证未调 restore/focus)',
    !afterSecond.includes(FOCUSED_NOTICE)
  )
  console.log(`第二实例日志 = ${SECOND_LOG}`)
}

// ⑤ OS 层:无可见窗体(第二次取证:第二实例通知之后、整个运行期结束前再确认一次)
const os = osVisibleWindows(child.pid)
check('⑤ 收尾前:进程树内仍无任何可见窗体(MainWindowHandle 全为 0)', os.ok, os.raw)

// ⑥ 主进程日志:无窗口模式锚点
const log = mainLog()
check(
  '① 主进程日志含 [headless] 无窗口模式…isVisible=false',
  /\[headless\] 无窗口模式/.test(log) && /isVisible=false/.test(log),
  (log.split('\n').find((l) => l.includes('[headless]')) ?? '(无该行)').trim()
)

// ⑥ 零 console error
await sleep(500)
check('⑥ 渲染层零 console error / 零未捕获异常', pageErrors.length === 0, pageErrors.join(' ; '))

console.log('\n---- 主进程日志(全文)----')
console.log(log.trim() || '(空)')

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} PASS`)
try {
  ws.close()
} catch {
  /* 已关闭 */
}
cleanup()
process.exit(failed.length === 0 ? 0 : 1)
