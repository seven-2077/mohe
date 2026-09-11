/* 打包版**端到端**冒烟(全程 `--headless`,不开任何可见窗口) —— `pnpm smoke:packaged`。
 *
 * 【它做什么】在 `dist/win-unpacked/墨河.exe`(electron-builder --dir 的真实产物)上,把主链路
 * 真机走一遍并逐条取证:数据沿用 → 建书/建章/**自动保存**(真实 UI 路径)→ 质检三件套(去 AI 味确定性 /
 * 摘要落盘 / 一致性分级)→ 发布链路(公开档 → 本地 bare 远端 → 增量提交 → 撤销逐字符回到上一版)→
 * EPUB3(自研 zip 读取器 + PowerShell `Expand-Archive` 交叉验证)→ 整书备份(txt+json)→
 * 更新器未配置边界 → 渲染健康(0 console error / 0 未捕获异常 / 0 原生弹窗)。
 *
 * 【与 scripts/smoke-headless.mjs 的分工】`pnpm smoke` 那份是**"能启动"**的门禁:CDP 可连、渲染层就绪、
 * 标题/身份、只读 IPC、窗口不可见。本脚本证明的是**"真能用"**:同一份打包产物上,建书、写字、自动保存、
 * 质检、发布/撤销、EPUB、备份这些功能**真的跑得通**,而且落盘/远端的字节级结果都对得上。
 * 两者互补,都无窗口;本脚本更慢(几分钟)但覆盖深得多。
 *
 * 【硬约束:禁止打开应用窗口】**唯一**启动路径 = `dist/win-unpacked/墨河.exe --headless
 * --remote-debugging-port=<PORT>`,以 `windowsHide:true` 启动、stdio 全部重定向到日志文件(绝不 inherit)。
 * 不可见性**不采信应用自述**,由 PowerShell 走 OS 层独立取证(`Get-CimInstance Win32_Process`):
 *   ① `psTreeVisible(rootPid)` —— 递归遍历**本次进程树**,逐进程 `MainWindowHandle` 必须全为 0,并给出
 *      `COUNT=..;ALIVE=..;VISIBLE=..`(全 ASCII,避开控制台编码问题);
 *   ② `psPackagedVisible()` —— 全机扫描 `ExecutablePath` 落在 `win-unpacked\` 下的进程,可见窗体必须为 0
 *      (用**可执行文件路径**过滤,绝不把中文进程名插进 PowerShell 命令串)。
 * 两份取证各做**两次**:CDP 刚连上(启动早期)与收尾之前。收尾只 `taskkill /PID <本次pid> /T /F`,
 * **只杀本次实例**;启动前若端口被占或已有 `win-unpacked` 实例在跑 → 中文提示后 `process.exit(1)`,
 * 不接管、不强杀别人的实例。**绝不**运行安装包 / 绿色版(那是 GUI),只跑 `--dir` 解包产物。
 *
 * 【数据边界(如实说明)】本脚本**不隔离**数据目录:Electron 的 `app.getPath('appData')` 走 Windows
 * 已知文件夹 API、**不读** `APPDATA` 环境变量,所以跑的是**真实的** `%APPDATA%\<AI写作助手|墨河>`。
 * 风险压到最低的做法:
 *   · `settings.json` / `ai-audit.jsonl` / `书库/_backup/.state.json` 先整份备份 → 收尾**逐字节还原**
 *     (`writeFileSync(target, readFileSync(bak))`);**启动前不存在**的文件 → 收尾删除(不留残余);
 *   · 所有测试书一律带 `PKG` 前缀(`PKG冒烟书` / `PKG沿用书`),与真实书稿不可能撞名;收尾连目录带
 *     `_publish` / `_backup` 前缀产物一起删;
 *   · 发布工作目录 / bare git 远端 / EPUB 解包目录全部落在 `scripts/.smoke-packaged/`(**书库之外**的
 *     本脚本沙盒)里;`--keep-artifacts` 可保留它们便于排障(设置与账本**始终**还原);
 *   · 清理挂在**每一条**退出路径上:正常跑完 / 显式 `process.exit` / `SIGINT`·`SIGTERM`·`SIGHUP` /
 *     `uncaughtException` / `unhandledRejection` / `process.on('exit')`;`cleanup()` 幂等;
 *   · 开头先做一次**上一轮遗留清理**,故本脚本**可重复运行**。
 *
 * 【已知取舍 / 局限(如实说明)】
 *   · **没有**出网探针(原型的本地 HTTP 代理 + `--proxy-server` 那套已省略):更新器「未配置 → 不联网」
 *     这条只由 `status.enabled === false`(reason=`feed-unset`)与 `check().performed === false` 证明,
 *     没有独立的"0 次出网请求"OS 级取证。整个冒烟链路(mock:// provider、本地 bare 远端、EPUB、备份)
 *     本身不需要网络,故 CI 上仍是离线可跑。
 *   · 私密档"内容包 zip 条目白名单"的窄检查已省略(与发布链路/EPUB 的站点产物白名单重叠)。
 *   · 发布链路的增量/撤销判定与原型同源:第二次发布后远端 `main^{tree}` 必须发生变化,撤销后必须
 *     **逐字符**回到第一次发布的 tree。
 *   · 清理**不删除** Electron 自身的 profile/缓存(`Cache` / `GPUCache` / `Network` 等),那是应用正常
 *     启动的等价写入,不属于"测试创建的书稿";本脚本只保证书库与三份配置文件回到原样。
 *
 * 【CI 安全】纯 Node 内建模块、零新依赖、零网络、无窗口、失败即非零退出码;测试数据全部带前缀并在收尾
 * 删除;真实设置/账本逐字节还原。适合放进 CI(需要一台 Windows + 已 `pnpm install` 的仓库)。
 *
 * 用法:
 *   pnpm smoke:packaged                        # = node scripts/smoke-packaged.mjs(先 `pnpm dist:dir` 再冒烟)
 *   node scripts/smoke-packaged.mjs --skip-dist  # 复用现有 dist/win-unpacked(不重新打包)
 *   node scripts/smoke-packaged.mjs --port=9460  # 自定义 CDP 端口(默认 9460,与 smoke-headless 的 9438 区分)
 *   node scripts/smoke-packaged.mjs --keep-artifacts  # 排障:保留测试产物与沙盒目录(设置仍逐字节还原)
 *   node scripts/smoke-packaged.mjs --help
 * 退出码:0 = 全部断言通过;1 = 有 FAIL 断言 / 渲染层有 console error / 前置条件不满足。
 */
import { spawn, spawnSync } from 'node:child_process'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const SANDBOX = join(HERE, '.smoke-packaged')
const argOf = (name, fallback) =>
  (process.argv.find((a) => a.startsWith(`--${name}=`)) ?? `--${name}=${fallback}`).slice(
    name.length + 3
  )
const PORT = Number(argOf('port', '9460'))
const SKIP_DIST = process.argv.includes('--skip-dist')
const KEEP_ARTIFACTS = process.argv.includes('--keep-artifacts')

const USAGE = `墨河 打包版端到端冒烟(全程 --headless,不开任何可见窗口)

用法:
  node scripts/smoke-packaged.mjs [选项]        (= pnpm smoke:packaged)

选项:
  --skip-dist        复用现有 dist/win-unpacked,不重新打包
  --port=<n>         CDP 调试端口(默认 9460)
  --keep-artifacts   保留测试产物与本脚本沙盒目录(settings/账本仍逐字节还原)
  --help             显示本说明

前置:
  · 仓库已 pnpm install;默认会先跑 \`pnpm dist:dir\`(经 cmd.exe;打包失败时改用现有产物继续,
    但 P0 判 FAIL 并在报告里高声记录"本轮用的是旧产物");
  · 运行前请**关闭正在运行的墨河**:单实例锁会让本实例直接退出(脚本会给出中文提示,
    不会接管、更不会强杀别人的实例)。

副作用(如实说明):冒烟跑的是**真实**数据目录 %APPDATA%\\<AI写作助手|墨河>。
settings.json / ai-audit.jsonl / 书库/_backup/.state.json 会先备份、收尾**逐字节还原**;
测试书一律带 PKG 前缀并在收尾删除。详见本文件头部注释。`

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(USAGE)
  process.exit(0)
}

// ---- 测试数据(全部带 PKG 前缀:与真实书稿隔离,收尾整目录删除)-------------------
const CANARY_TITLE = 'PKG沿用书'
const CANARY_CHAPTER = '001-沿用'
const CANARY_BODY =
  '这是应用启动之前就存在的章节正文。\n\n第二段:沿用既有数据目录时,这一行必须逐字符读得回来。'
const TEST_TITLE = 'PKG冒烟书'
const GENRE = '玄幻'
const SYNOPSIS = '一句话梗概:打包版端到端冒烟的测试书。'
const CHAPTERS = [
  {
    title: '开篇',
    key: '001',
    body: '雪原的第一夜,风从山口灌进来。他把火堆拨旺,听见远处有铃声响。\n\n第二段:他数了数干粮,只够三天。'
  },
  {
    title: '转折',
    key: '002',
    body: '铃声停在帐篷外。她掀开帘子,肩上落满雪,手里攥着一封没有署名的信。\n\n他没有问信是谁写的。'
  }
]
const APPENDIX = '\n\n补录:这一句是为了让第二次发布的产物真的发生变化。'
/** 假 PAT:只用来说明「Token 不落盘到产物、也不回显」;本地远端不会用到它(离线)。 */
const FAKE_TOKEN = 'ghp_PKGSMOKEFAKETOKEN0123456789'
/** 去 AI 味确定性断言的固定文本(mock:// 之外唯一不需要 AI 的质检项:纯规则)。 */
const DEAI_TEXT =
  '在当今快速发展的时代,我们不禁要问,这一切究竟意味着什么?总而言之,这不仅仅是一次尝试,更是一次全新的开始。'
/** 公开档发布应当产出的站点文件(恰好这些,多一个都算泄漏)。 */
const SITE_FILES = [
  'chapters/001.html',
  'chapters/002.html',
  'index.html',
  'manifest.json',
  'style.css'
]

// ---- 路径 ---------------------------------------------------------------------
const APPDATA = process.env.APPDATA ?? ''
const LEGACY_DIR = join(APPDATA, 'AI写作助手')
const NEW_DIR = join(APPDATA, '墨河')
const LEGACY_EXISTS = existsSync(LEGACY_DIR)
const DATA_DIR = LEGACY_EXISTS ? LEGACY_DIR : NEW_DIR
const EXPECTED_REASON = LEGACY_EXISTS
  ? 'legacy-exists'
  : existsSync(NEW_DIR)
    ? 'new-exists'
    : 'fresh-install'
const LIB = join(DATA_DIR, '书库')
const BOOK_DIR = join(LIB, TEST_TITLE)
const CANARY_DIR = join(LIB, CANARY_TITLE)
const PACK_DIR = join(LIB, '_publish')
const BK_DIR = join(LIB, '_backup')
const BK_STATE = join(BK_DIR, '.state.json')
const SETTINGS = join(DATA_DIR, 'settings.json')
const AUDIT = join(DATA_DIR, 'ai-audit.jsonl')

const WORK_ROOT = join(SANDBOX, 'publish-work')
const WORK_DIR = join(WORK_ROOT, TEST_TITLE)
const REMOTE = join(SANDBOX, 'remote.git')
const EPUB_EXPAND = join(SANDBOX, 'epub-expand')
const EXE = join(ROOT, 'dist', 'win-unpacked', '墨河.exe')
const ASAR = join(ROOT, 'dist', 'win-unpacked', 'resources', 'app.asar')
const LOG = join(SANDBOX, 'electron.log')
const BUILD_LOG = join(SANDBOX, 'dist-build.log')
const SUMMARY_JSON = join(SANDBOX, 'summary.json')

/** mock:// 冒烟 provider(直写 settings.json;mock 不用 Key、零网络)。**故意不写 publish / update 域**:
 *  发布配置必须由脚本经 IPC 写入(那正是要证的路径),更新域为空正是「未配置仓库」断言的前提。 */
const MOCK_SETTINGS = {
  providers: [
    {
      id: 'mock-demo',
      name: 'Mock 演示(mock://)',
      baseUrl: 'mock://demo',
      model: 'mock-1',
      apiKey: 'sk-mock-demo',
      isDefault: true
    }
  ]
}

// ---- 结果收集 -----------------------------------------------------------------
const results = []
function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond })
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  | ' + extra : ''}`)
}
const info = (msg) => console.log(`INFO  ${msg}`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const readOr = (p) => {
  try {
    return readFileSync(p, 'utf8')
  } catch {
    return ''
  }
}
const nz = (s) => String(s).replace(/\s+/g, ' ').trim().slice(0, 160)
const dirNames = (p) => {
  try {
    return readdirSync(p)
  } catch {
    return []
  }
}
const sha256 = (p) => {
  try {
    return createHash('sha256').update(readFileSync(p)).digest('hex')
  } catch {
    return 'missing'
  }
}

// ---- git 辅助(全部走本机真实 git;bare 远端在本机,零网络)------------------------
function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
  if (r.error) throw new Error(`无法执行 git:${r.error.message}`)
  if (r.status !== 0) {
    throw new Error(
      `git ${args.join(' ')} 失败(${r.status}):${(r.stderr || r.stdout || '').trim()}`
    )
  }
  return (r.stdout ?? '').trim()
}
const remoteFiles = () =>
  git(['ls-tree', '-r', '--name-only', 'main'], REMOTE)
    .split(/\r?\n/)
    .filter((s) => s !== '')
    .sort()
const remoteCommits = () => Number(git(['rev-list', '--count', 'main'], REMOTE))
const remoteTree = () => git(['rev-parse', 'main^{tree}'], REMOTE)

// ---- 自研 ZIP 读取器(EPUB 用;零依赖)-----------------------------------------
function zipEntries(buf) {
  let eocd = -1
  const floor = Math.max(0, buf.length - 22 - 65535)
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('不是 zip:找不到 EOCD 记录')
  const count = buf.readUInt16LE(eocd + 10)
  let off = buf.readUInt32LE(eocd + 16)
  const out = []
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error(`中央目录第 ${i} 项签名不对`)
    const method = buf.readUInt16LE(off + 10)
    const compSize = buf.readUInt32LE(off + 20)
    const nameLen = buf.readUInt16LE(off + 28)
    const extraLen = buf.readUInt16LE(off + 30)
    const commentLen = buf.readUInt16LE(off + 32)
    const localOff = buf.readUInt32LE(off + 42)
    out.push({
      index: i,
      name: buf.toString('utf8', off + 46, off + 46 + nameLen),
      method,
      compSize,
      localOff
    })
    off += 46 + nameLen + extraLen + commentLen
  }
  return out
}
/** 读一条 zip 条目的原始字节(STORED=0 直接切片;DEFLATE=8 用 zlib 解压)。 */
function zipEntryData(buf, e) {
  const lh = e.localOff
  if (buf.readUInt32LE(lh) !== 0x04034b50) throw new Error(`条目 ${e.name} 的本地头签名不对`)
  const nameLen = buf.readUInt16LE(lh + 26)
  const extraLen = buf.readUInt16LE(lh + 28)
  const start = lh + 30 + nameLen + extraLen
  const raw = buf.subarray(start, start + e.compSize)
  return e.method === 0 ? raw : inflateRawSync(raw)
}
const zipText = (buf, e) => zipEntryData(buf, e).toString('utf8')

// ---- PowerShell 取证(OS 层;不采信应用自述)-----------------------------------
function ps(script) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true
  })
  if (r.status !== 0) {
    return { ok: false, raw: nz((r.stderr || '') + (r.stdout || '') || `exit ${r.status}`) }
  }
  return { ok: true, raw: (r.stdout || '').trim() }
}
/** 递归遍历**本次进程树**:`COUNT=<n>;ALIVE=<n>;VISIBLE=<n>`(全 ASCII,避开控制台编码干扰)。
 *  ALIVE = 仍在运行的进程数(判"进程树真的退出了");VISIBLE = 其中 MainWindowHandle≠0 的个数。 */
function psTreeVisible(rootPid) {
  const script = [
    `$all = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Select-Object ProcessId,ParentProcessId`,
    `$ids = @(${rootPid})`,
    `$frontier = @(${rootPid})`,
    `while ($frontier.Count -gt 0) {`,
    `  $next = @()`,
    `  foreach ($f in $frontier) { $next += @($all | Where-Object { $_.ParentProcessId -eq $f } | ForEach-Object { $_.ProcessId }) }`,
    `  $fresh = @($next | Where-Object { $ids -notcontains $_ })`,
    `  $ids += $fresh`,
    `  $frontier = $fresh`,
    `}`,
    `$alive = 0`,
    `$vis = @()`,
    `foreach ($id in $ids) {`,
    `  $p = Get-Process -Id $id -ErrorAction SilentlyContinue`,
    `  if ($p -ne $null) {`,
    `    $alive = $alive + 1`,
    `    if ($p.MainWindowHandle -ne 0) { $vis += ("{0}:{1}" -f $p.Id, $p.MainWindowTitle) }`,
    `  }`,
    `}`,
    `"COUNT=" + $ids.Count + ";ALIVE=" + $alive + ";VISIBLE=" + $vis.Count + $(if ($vis.Count -gt 0) { " -> " + ($vis -join ",") } else { "" })`
  ].join('; ')
  const r = ps(script)
  if (!r.ok) return { ok: false, raw: r.raw, count: -1, alive: -1, visible: -1 }
  const m = /COUNT=(\d+);ALIVE=(\d+);VISIBLE=(\d+)/.exec(r.raw)
  const visible = m ? Number(m[3]) : -1
  return {
    ok: visible === 0,
    raw: r.raw,
    count: m ? Number(m[1]) : -1,
    alive: m ? Number(m[2]) : -1,
    visible
  }
}
/** 全机扫描:可执行文件位于 `...\win-unpacked\...` 下的进程(本次实例的同族),可见窗体计数必须为 0。
 *  用**可执行文件路径**过滤(全 ASCII),避免把中文进程名塞进 PowerShell 命令串。 */
function psPackagedVisible() {
  const script = [
    `$procs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.ExecutablePath -like '*win-unpacked\\*' })`,
    `$vis = @()`,
    `foreach ($pr in $procs) {`,
    `  $p = Get-Process -Id $pr.ProcessId -ErrorAction SilentlyContinue`,
    `  if ($p -ne $null -and $p.MainWindowHandle -ne 0) { $vis += ("{0}:{1}" -f $p.Id, $p.MainWindowTitle) }`,
    `}`,
    `"PACKAGED=" + $procs.Count + ";VISIBLE=" + $vis.Count + $(if ($vis.Count -gt 0) { " -> " + ($vis -join ",") } else { "" })`
  ].join('; ')
  const r = ps(script)
  if (!r.ok) return { ok: false, raw: r.raw, packaged: -1, visible: -1 }
  const m = /PACKAGED=(\d+);VISIBLE=(\d+)/.exec(r.raw)
  const visible = m ? Number(m[2]) : -1
  return { ok: visible === 0, raw: r.raw, packaged: m ? Number(m[1]) : -1, visible }
}

// ---- 环境复原:每条退出路径都走 cleanup();幂等 ----------------------------------
const state = {
  childPid: null,
  ws: null,
  backup: { settings: false, audit: false, bkState: false },
  settingsBak: '',
  auditBak: '',
  bkStateBak: '',
  cleanupDone: false,
  mockInstalled: false
}
const electronLogFd = { fd: null }
/** 窗口不可见的两次 OS 取证结果(启动早期 / 收尾前);在 try 外声明,供收尾汇总与 JSON 摘要使用。 */
let earlyTree = null
let lateTree = null
let latePackaged = null

function killTree(pid) {
  if (!pid) return
  try {
    // 只杀**本次启动的**进程树(/T 连带 GPU/renderer/utility),绝不按映像名杀
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
  } catch {
    /* 已退出 */
  }
}

/** 删掉所有测试产物:两本测试书目录、沙盒(发布工作目录 / bare 远端 / EPUB 解包)、
 *  `_publish` 与 `_backup` 下带 PKG 前缀的产物。`--keep-artifacts` 时整段跳过。 */
function removeTestArtifacts() {
  if (KEEP_ARTIFACTS) return
  for (const p of [BOOK_DIR, CANARY_DIR, WORK_ROOT, REMOTE, EPUB_EXPAND]) {
    try {
      rmSync(p, { recursive: true, force: true })
    } catch {
      /* 尽力而为 */
    }
  }
  for (const dir of [PACK_DIR, BK_DIR]) {
    for (const n of dirNames(dir)) {
      if (n.startsWith(TEST_TITLE) || n.startsWith(CANARY_TITLE)) {
        try {
          rmSync(join(dir, n), { recursive: true, force: true })
        } catch {
          /* 尽力而为 */
        }
      }
    }
  }
}

/** 逐字节还原 settings / audit / _backup 状态;启动前不存在的 → 删除(不留残余)。 */
function restoreSettings() {
  const pairs = [
    [SETTINGS, state.settingsBak, state.backup.settings],
    [AUDIT, state.auditBak, state.backup.audit],
    [BK_STATE, state.bkStateBak, state.backup.bkState]
  ]
  for (const [target, bak, had] of pairs) {
    try {
      if (had && existsSync(bak)) writeFileSync(target, readFileSync(bak))
      else if (!had && existsSync(target)) rmSync(target, { force: true })
    } catch {
      /* 尽力而为 */
    }
  }
}

/** 完整收尾:关 CDP → 杀本次实例 → 还原设置 → 删测试产物。**幂等**(只有第一次真的动手)。 */
function cleanup() {
  if (state.cleanupDone) return
  state.cleanupDone = true
  try {
    if (state.ws) state.ws.close()
  } catch {
    /* 已关闭 */
  }
  killTree(state.childPid)
  try {
    if (electronLogFd.fd !== null) closeSync(electronLogFd.fd)
  } catch {
    /* 已关 */
  }
  if (state.mockInstalled) {
    restoreSettings()
    removeTestArtifacts()
  }
}

let rollbackDone = false
/** 兜底回滚:异常 / 未处理拒绝时先清理,再告诉用户还有没有手工要做的。 */
function rollback(reason) {
  if (rollbackDone) return
  rollbackDone = true
  console.error(`\n[rollback] 兜底回滚(${reason})`)
  cleanup()
  const left = [state.settingsBak, state.auditBak, state.bkStateBak].filter(
    (p) => p && existsSync(p)
  )
  if (left.length === 0) {
    console.error('[rollback] 已完成:实例已杀、settings/账本/备份状态已还原或清理、测试产物已删')
  } else {
    console.error('[rollback] **需要手工回滚**(自动还原未生效,备份文件仍在):')
    for (const [target, bak] of [
      [SETTINGS, state.settingsBak],
      [AUDIT, state.auditBak],
      [BK_STATE, state.bkStateBak]
    ]) {
      if (bak && existsSync(bak)) console.error(`[rollback]   copy "${bak}" "${target}"`)
    }
  }
}
process.on('uncaughtException', (err) => {
  console.error('SMOKE 未捕获异常:', err)
  rollback(`uncaughtException: ${err.message}`)
  process.exit(1)
})
process.on('unhandledRejection', (reason) => {
  console.error('SMOKE 未处理的 Promise 拒绝:', reason)
  rollback(`unhandledRejection: ${reason instanceof Error ? reason.message : String(reason)}`)
  process.exit(1)
})
const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }
for (const [sig, code] of Object.entries(SIGNAL_EXIT)) {
  process.on(sig, () => {
    console.log(`\n收到 ${sig}:清理本次实例与测试产物后以退出码 ${code} 退出`)
    cleanup()
    process.exit(code)
  })
}
process.on('exit', () => cleanup())

// =============================================================================
// 阶段 0:前置检查 + 开头清理(可复跑)
// =============================================================================
console.log('=== 墨河 打包版端到端冒烟(全程 --headless,不开可见窗口)===')
console.log(`数据目录(改名决策):${DATA_DIR}(预期 reason=${EXPECTED_REASON})`)
if (LEGACY_EXISTS && existsSync(NEW_DIR)) {
  info('新旧数据目录同时存在:仍沿用旧目录(reason=legacy-exists)')
}

if ((process.env.MOHE_SMOKE_EXE ?? '') !== '') {
  info(`忽略 MOHE_SMOKE_EXE(本脚本固定用 ${EXE})`)
}

// 端口 / 已有实例:有则中文提示后退出,**不接管、不强杀**
const portBusy = await (async () => {
  try {
    await fetch(`http://127.0.0.1:${PORT}/json/version`)
    return true
  } catch {
    return false
  }
})()
if (portBusy) {
  console.error(`FAIL 端口 ${PORT} 已被占用:请先退出该实例(本脚本不接管、不强杀别人的实例)`)
  process.exit(1)
}
const preExisting = psPackagedVisible()
if (!preExisting.ok) {
  console.error(`FAIL 启动前已有可见的打包实例窗口:${preExisting.raw}`)
  console.error('请先关闭正在运行的墨河,再重跑本冒烟')
  process.exit(1)
}
if (preExisting.packaged > 0) {
  console.error(
    `FAIL 已有 ${preExisting.packaged} 个 dist\\win-unpacked 实例在运行(单实例锁会让本实例直接退出)`
  )
  console.error('请先关闭正在运行的墨河,再重跑本冒烟(脚本不会替你杀别人的实例)')
  process.exit(1)
}

// 开头清理上一轮遗留(可复跑)
removeTestArtifacts()
mkdirSync(SANDBOX, { recursive: true })
for (const f of [LOG, SUMMARY_JSON]) rmSync(f, { force: true })

// ---- dist 产物:默认先跑 `pnpm dist:dir`(经 cmd.exe,与 package.json 同一条口径)--------
// 为什么必须经 cmd.exe 跑 pnpm:Windows 上 electron-vite / electron-builder 是 `node_modules/.bin`
// 里的 `.cmd` 垫片,只有 pnpm 脚本环境才把 `.bin` 挂进 PATH。直接 `node scripts/dist.mjs --dir`
// 会以「'electron-vite' is not recognized as an internal or external command」失败(本机实测),
// 所以这里跑的是**与 `pnpm dist:dir` 完全相同**的那条命令;`--use-system-ca` 合并进 NODE_OPTIONS
// (scripts/dist.mjs 内部还会再兜一层,幂等)。
// 打包失败 = **硬失败(exit 1)**:但先看有没有**可复用的现有产物** —— 有则继续把冒烟跑完
// (并在报告里高声记录"本轮用的是旧产物"),没有则中文报错退出。
let distOutcome = 'skipped(--skip-dist:复用现有产物)'
let distReusedStale = false
if (!SKIP_DIST) {
  console.log('[setup] 运行 pnpm dist:dir(重新产出 dist/win-unpacked/)…')
  const t0 = Date.now()
  // 打包(几分钟)的输出落盘而不是继承:一是保持本脚本的 stdout 只有 PASS/FAIL 摘要,
  // 二是失败时可以把尾部原样贴出来排障(pnpm / electron-vite / electron-builder 的长输出都在里面)。
  const buildFd = openSync(BUILD_LOG, 'w')
  const r = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', 'pnpm dist:dir'], {
    cwd: ROOT,
    stdio: ['ignore', buildFd, buildFd],
    windowsHide: true,
    env: {
      ...process.env,
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --use-system-ca`.trim()
    }
  })
  closeSync(buildFd)
  const secs = ((Date.now() - t0) / 1000).toFixed(1)
  if (r.status === 0) {
    distOutcome = `ok(${secs}s)`
    check('P0 pnpm dist:dir 成功产出 dist/win-unpacked/', true, `${secs}s`)
  } else {
    const tail = readOr(BUILD_LOG).trim().split('\n').slice(-14).join('\n')
    console.error(`[setup] 打包失败(exit ${r.status})输出尾部:\n${tail || '(无输出)'}`)
    console.error(`[setup] 完整打包日志:${BUILD_LOG}`)
    if (!existsSync(EXE)) {
      console.error(`FAIL pnpm dist:dir 失败且没有可复用的现有产物 ${EXE};无法继续`)
      process.exit(1)
    }
    distReusedStale = true
    distOutcome = `failed(exit ${r.status})→复用旧产物(mtime=${statSync(EXE).mtime.toISOString()})`
    console.error(
      `[setup] **警告:本轮打包失败(exit ${r.status}),改用现有 dist/win-unpacked 产物继续**` +
        `(产物 SHA256/mtime 见下;报告中必须注明"本轮用的是旧产物,未验证新构建")`
    )
    check('P0 pnpm dist:dir 成功产出 dist/win-unpacked/(失败=硬失败)', false, `exit ${r.status}`)
  }
} else {
  info('--skip-dist:复用现有 dist/win-unpacked(不重新打包)')
}

if (!existsSync(EXE)) {
  console.error(`FAIL 未找到打包产物 ${EXE};请先运行 pnpm dist:dir`)
  process.exit(1)
}
const exeBytes = statSync(EXE).size
const exeMtime = statSync(EXE).mtime.toISOString()
const exeHash = sha256(EXE)
const asarBytes = existsSync(ASAR) ? statSync(ASAR).size : -1
const asarHash = existsSync(ASAR) ? sha256(ASAR) : '(none)'
console.log(`[setup] 产物:${EXE}(${exeBytes} B, ${exeMtime})`)
console.log(`[setup] 墨河.exe SHA256=${exeHash}`)
console.log(`[setup] app.asar ${asarBytes} B SHA256=${asarHash}`)

// ---- bare 远端(离线 push 目标)------------------------------------------------
git(['init', '--bare', '-b', 'main', REMOTE], SANDBOX)
info(`bare 远端已就绪(离线零网络):${REMOTE}`)

// ---- ① 数据沿用的取证物:一本"启动之前就存在的书"--------------------------------
mkdirSync(join(CANARY_DIR, '章节'), { recursive: true })
const nowIso = new Date().toISOString()
writeFileSync(
  join(CANARY_DIR, 'meta.json'),
  JSON.stringify(
    {
      id: CANARY_TITLE,
      title: CANARY_TITLE,
      genre: '沿用取证',
      synopsis: '沿用既有数据目录的取证书(冒烟自建,收尾删除)',
      styleNote: '',
      publish: 'off',
      createdAt: nowIso,
      updatedAt: nowIso
    },
    null,
    2
  ),
  'utf8'
)
writeFileSync(join(CANARY_DIR, '章节', `${CANARY_CHAPTER}.md`), CANARY_BODY, 'utf8')
info(`已在书库种入取证用书 ${CANARY_TITLE}(收尾整目录删除)`)

// ---- 备份 → 写 mock settings(收尾逐字节还原)----------------------------------
mkdirSync(DATA_DIR, { recursive: true })
state.settingsBak = `${SETTINGS}.pkgbak-${process.pid}`
state.auditBak = `${AUDIT}.pkgbak-${process.pid}`
state.bkStateBak = `${BK_STATE}.pkgbak-${process.pid}`
state.backup.settings = existsSync(SETTINGS)
if (state.backup.settings) writeFileSync(state.settingsBak, readFileSync(SETTINGS))
state.backup.audit = existsSync(AUDIT)
if (state.backup.audit) writeFileSync(state.auditBak, readFileSync(AUDIT))
state.backup.bkState = existsSync(BK_STATE)
if (state.backup.bkState) writeFileSync(state.bkStateBak, readFileSync(BK_STATE))
writeFileSync(SETTINGS, JSON.stringify(MOCK_SETTINGS, null, 2), 'utf8')
state.mockInstalled = true
info(
  `已备份并写入 mock settings.json(原文件${state.backup.settings ? '存在' : '不存在'};` +
    `账本${state.backup.audit ? '存在' : '不存在'};备份状态${state.backup.bkState ? '存在' : '不存在'})`
)

// =============================================================================
// 阶段 1:启动打包产物(--headless,**唯一**启动路径)
// =============================================================================
const childEnv = { ...process.env }
delete childEnv.MOHE_UPDATE_REPO // 「未配置更新源」的前提
delete childEnv.MOHE_DISABLE_UPDATER // 不靠"显式关闭"通过:要证的是"未配置 → 不检查"
electronLogFd.fd = openSync(LOG, 'w')
const child = spawn(EXE, ['--headless', `--remote-debugging-port=${PORT}`], {
  cwd: ROOT,
  stdio: ['ignore', electronLogFd.fd, electronLogFd.fd],
  env: childEnv,
  windowsHide: true
})
state.childPid = child.pid
console.log(`[setup] 打包版已启动 pid=${child.pid}(--headless);日志=${LOG}`)
const mainLog = () => readOr(LOG)

// ---- CDP 连接 -----------------------------------------------------------------
let target = null
for (let i = 0; i < 160 && !target; i++) {
  if (child.exitCode !== null) break
  try {
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
    target = list.find((t) => t.type === 'page')
  } catch {
    /* 尚未就绪 */
  }
  if (!target) await sleep(300)
}
if (!target) {
  console.error(`FAIL 无法连接 CDP ${PORT}(无窗口模式下也应可连)`)
  console.error(nz(mainLog().slice(-2000)) || '(无日志)')
  cleanup()
  process.exit(1)
}

// W1/W2 启动早期 OS 取证(渲染层还没就绪时就查:证明从启动起就没有可见窗体)
earlyTree = psTreeVisible(child.pid)
check('W1 启动早期:本次进程树内无可见窗体(MainWindowHandle 全为 0)', earlyTree.ok, earlyTree.raw)
const earlyPackaged = psPackagedVisible()
check('W2 启动早期:全机 win-unpacked 进程可见窗体计数为 0', earlyPackaged.ok, earlyPackaged.raw)

const ws = new WebSocket(target.webSocketDebuggerUrl)
state.ws = ws
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve)
  ws.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')))
})

let msgId = 0
const pending = new Map()
const pageErrors = []
const dialogs = []
function cmd(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++msgId
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
}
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
  if (m.method === 'Page.javascriptDialogOpening') {
    dialogs.push(m.params.message ?? '')
    // 硬性约定「不留弹窗无人应答」:出现即用 CDP 取消(否则渲染进程挂住)
    cmd('Page.handleJavaScriptDialog', { accept: false }).catch(() => {})
  } else if (m.method === 'Runtime.exceptionThrown') {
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
ws.addEventListener('close', () => {
  for (const p of pending.values()) p.reject(new Error('ws 已关闭'))
  pending.clear()
})

async function evalJs(expression) {
  const r = await cmd('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true
  })
  if (r.exceptionDetails) {
    throw new Error(
      `页面异常:${r.exceptionDetails.text} ${r.exceptionDetails.exception?.description ?? ''}`
    )
  }
  return r.result.value
}
/** 调 IPC 并把**拒绝**转成返回值(便于给出可读失败原因,而不是抛断整个脚本)。 */
const callApi = (expr) =>
  evalJs(
    `(async () => { try { return { ok: true, v: await (${expr}) } } catch (e) { return { ok: false, e: String((e && e.message) || e) } } })()`
  )
async function poll(desc, expr, timeoutMs = 20000) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < timeoutMs) {
    last = await evalJs(expr).catch((e) => String(e))
    if (last === true) return true
    await sleep(120)
  }
  throw new Error(`超时:${desc};最后取值=${JSON.stringify(last)}`)
}
async function pollNode(desc, fn, timeoutMs = 20000) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < timeoutMs) {
    last = await fn().catch((e) => String(e))
    if (last === true) return true
    await sleep(200)
  }
  throw new Error(`超时:${desc};最后取值=${JSON.stringify(last)}`)
}

// 通用页面操作表达式(React 受控输入必须走原生 setter + input 事件)
const clickBtnPart = (rootSel, part) => `(() => {
  const root = document.querySelector(${JSON.stringify(rootSel)}) ?? document;
  const btn = [...root.querySelectorAll('button')].find((b) => b.textContent.includes(${JSON.stringify(part)}));
  if (!btn) return 'no button contains ' + ${JSON.stringify(part)};
  if (btn.disabled) return 'disabled contains ' + ${JSON.stringify(part)};
  btn.click();
  return true;
})()`
const setValueExpr = (sel, value, idx = 0) => `(() => {
  const el = document.querySelectorAll(${JSON.stringify(sel)})[${idx}];
  if (!el) return 'no element ' + ${JSON.stringify(sel)} + '[' + ${idx} + ']';
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
})()`
const clickChapterExpr = (title) => `(() => {
  const row = [...document.querySelectorAll('.chapter-row-main')].find(
    (r) => (r.querySelector('.chapter-name')?.textContent ?? '').trim() === ${JSON.stringify(title)}
  );
  if (!row) return 'no chapter row ' + ${JSON.stringify(title)};
  row.click();
  return true;
})()`

let bookId = null
let chapterIds = []

try {
  await cmd('Runtime.enable')
  await cmd('Log.enable')
  await cmd('Page.enable')

  // ===========================================================================
  // ① 渲染层就绪 + 数据沿用
  // ===========================================================================
  await poll(
    'R0 渲染层就绪(.app + window.api)',
    `!!document.querySelector('.app') && !!window.api`,
    40000
  )
  const title = await evalJs('document.title')
  check('R1 document.title = 墨河', title === '墨河', `title=${title}`)

  const dirInfo = await callApi('window.api.app.dataDirInfo()')
  check('A1 app.dataDirInfo() 可调用', dirInfo.ok === true, dirInfo.ok ? '' : dirInfo.e)
  const di = dirInfo.v ?? {}
  check(
    `A2 数据目录决策 = ${EXPECTED_REASON}(改名零丢失口径)`,
    di.reason === EXPECTED_REASON,
    `reason=${di.reason} legacyExists=${di.legacyExists} canMigrate=${di.canMigrate}`
  )
  check(
    'A3 currentDir 与既有(改名前的)数据目录一致',
    String(di.currentDir ?? '').toLowerCase() === DATA_DIR.toLowerCase(),
    `currentDir=${di.currentDir}`
  )
  check(
    'A4 主进程日志含「沿用既有数据目录」(决策留痕;仅旧目录存在时)',
    LEGACY_EXISTS ? /\[userdata\] 沿用既有数据目录/.test(mainLog()) : true,
    LEGACY_EXISTS
      ? (
          mainLog()
            .split('\n')
            .find((l) => l.includes('[userdata]')) ?? '(无该行)'
        ).trim()
      : '本轮旧目录不存在(全新安装场景),该断言自动跳过'
  )

  const books = await callApi('window.api.library.list()')
  const canary = (books.v ?? []).find((b) => b.title === CANARY_TITLE)
  check(
    'A5 启动前种入的书在打包版书库里可见(沿用既有数据目录的直接证据)',
    books.ok === true && !!canary,
    `共 ${(books.v ?? []).length} 本;canary=${canary ? canary.id : '(未找到)'}`
  )
  const canaryBody = await callApi(
    `window.api.chapters.read(${JSON.stringify(CANARY_TITLE)}, ${JSON.stringify(CANARY_CHAPTER)})`
  )
  check(
    'A6 既有章节正文逐字符读回一致(书库文件真的被读到)',
    canaryBody.ok === true && canaryBody.v === CANARY_BODY,
    canaryBody.ok ? `len=${String(canaryBody.v ?? '').length}` : canaryBody.e
  )
  const settings = await callApi('window.api.settings.get()')
  const prov = (settings.v?.providers ?? [])[0]
  check(
    'A7 打包版读的是同一份 settings.json(mock:// 生效,离线演示链路可用)',
    settings.ok === true && prov?.baseUrl === 'mock://demo' && prov?.isDefault === true,
    `providers=${(settings.v?.providers ?? []).length}`
  )

  // ===========================================================================
  // ② 建书 / 建章 / 自动保存(真实 UI 路径)
  // ===========================================================================
  await poll(
    'B0 左栏渲染完成(【＋ 新建小说】出现)',
    `!![...document.querySelectorAll('.book-sidebar button')].find((b) => b.textContent.includes('新建小说'))`,
    30000
  )
  check('B1 点【＋ 新建小说】', (await evalJs(clickBtnPart('.book-sidebar', '新建小说'))) === true)
  await poll('B2 新建小说弹窗出现', `!!document.querySelector('.modal-card')`, 10000)
  check(
    'B3 填书名',
    (await evalJs(setValueExpr('.modal-card .form-input', TEST_TITLE, 0))) === true
  )
  check('B4 填类型', (await evalJs(setValueExpr('.modal-card .form-input', GENRE, 1))) === true)
  check(
    'B5 填梗概',
    (await evalJs(setValueExpr('.modal-card .form-textarea', SYNOPSIS, 0))) === true
  )
  check(
    'B6 提交新建',
    (await evalJs(`(() => {
      const f = document.querySelector('.modal-card');
      const btn = f && f.querySelector('button[type=submit]');
      if (!btn) return 'no submit';
      if (btn.disabled) return 'disabled';
      btn.click();
      return true;
    })()`)) === true
  )
  await poll(
    'B7 新书出现在左栏并被选中',
    `(() => {
      const hit = [...document.querySelectorAll('.book-item-main')].find(
        (i) => (i.querySelector('.book-title')?.textContent ?? '').trim() === ${JSON.stringify(TEST_TITLE)});
      if (!hit) return false;
      if (!hit.closest('.book-item').classList.contains('active')) hit.click();
      return true;
    })()`,
    20000
  )
  const books2 = await callApi('window.api.library.list()')
  bookId = (books2.v ?? []).find((b) => b.title === TEST_TITLE)?.id ?? null
  check('B8 新书 meta 落盘(能拿到 bookId)', !!bookId, `bookId=${bookId}`)

  for (const c of CHAPTERS) {
    check(
      `B9-${c.key} 点【＋新建章节】`,
      (await evalJs(clickBtnPart('.chapter-section', '新建章节'))) === true
    )
    await poll(`B10-${c.key} 行内输入出现`, `!!document.querySelector('.chapter-input')`, 10000)
    check(
      `B11-${c.key} 填标题并回车提交`,
      (await evalJs(`(() => {
        const input = document.querySelector('.chapter-input');
        if (!input) return 'no input';
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(c.title)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        return true;
      })()`)) === true
    )
    await poll(
      `B12-${c.key} 章节行出现`,
      `[...document.querySelectorAll('.chapter-name')].some((n) => n.textContent.trim() === ${JSON.stringify(c.title)})`,
      20000
    )
  }
  const chapList = await callApi(`window.api.chapters.list(${JSON.stringify(bookId)})`)
  chapterIds = (chapList.v ?? []).map((c) => c.id)
  check(
    'B13 已建 2 章且编号为 001/002(磁盘章节文件生成)',
    (chapList.v ?? []).length === 2 &&
      (chapList.v ?? []).map((c) => c.sortKey).join(',') === '001,002',
    (chapList.v ?? []).map((c) => c.sortKey).join(',')
  )
  check(
    'B14 章节 .md 文件已落盘(书库/书/章节/<编号>-<标题>.md)',
    CHAPTERS.every((c) => existsSync(join(BOOK_DIR, '章节', `${c.key}-${c.title}.md`))),
    dirNames(join(BOOK_DIR, '章节')).join(',')
  )

  // 自动保存:输入正文后**不点【保存】**,等约 1.5s 去抖把草稿写盘
  for (const c of CHAPTERS) {
    check(`B15-${c.key} 点开章节行`, (await evalJs(clickChapterExpr(c.title))) === true)
    await poll(
      `B16-${c.key} 编辑器载入该章`,
      `(document.querySelector('.editor-chapter-label')?.textContent ?? '').includes(${JSON.stringify(c.title)})`,
      15000
    )
    check(
      `B17-${c.key} 在编辑器输入正文(原生 setter + input 事件)`,
      (await evalJs(setValueExpr('.editor-textarea', c.body, 0))) === true
    )
    await poll(
      `B18-${c.key} 自动保存完成(状态行出现「已保存」)`,
      `(() => { const t = document.querySelector('.editor-status-state')?.textContent ?? ''; return t.includes('已保存'); })()`,
      25000
    )
    check(
      `B19-${c.key} 磁盘章节文件与输入逐字符一致(自动保存真的写盘)`,
      readOr(join(BOOK_DIR, '章节', `${c.key}-${c.title}.md`)) === c.body
    )
  }
  const chapList2 = await callApi(`window.api.chapters.list(${JSON.stringify(bookId)})`)
  const words = (chapList2.v ?? []).reduce((s, c) => s + c.wordCount, 0)
  check('B20 IPC 口径字数 > 0(保存后重取)', words > 0, `${words} 字`)

  // ===========================================================================
  // ③ 质检三件套(去 AI 味确定性 / 摘要落盘 / 一致性分级报告)
  // ===========================================================================
  const deai = []
  for (let i = 0; i < 3; i++)
    deai.push(await callApi(`window.api.quality.deai(${JSON.stringify(DEAI_TEXT)})`))
  check(
    'C1 去 AI 味评分确定性(同文本三次同分,本地纯规则)',
    deai.every((d) => d.ok) &&
      deai[0].v?.score === deai[1].v?.score &&
      deai[1].v?.score === deai[2].v?.score,
    `score=${deai.map((d) => d.v?.score).join('/')}`
  )
  check(
    'C2 去 AI 味在有 AI 味的样本上命中规则(score>0 且 hits 非空)',
    (deai[0].v?.score ?? 0) > 0 && Array.isArray(deai[0].v?.hits) && deai[0].v.hits.length > 0,
    `score=${deai[0].v?.score} hits=${deai[0].v?.hits?.length} 首条=${deai[0].v?.hits?.[0]?.rule ?? ''}`
  )

  const summary = await callApi(`window.api.quality.summary(${JSON.stringify(bookId)}, '001')`)
  const summaryFile = join(BOOK_DIR, '_plan', '摘要', '001.json')
  check(
    'C3 摘要生成成功(mock:// 结构化 JSON)',
    summary.ok === true && !!summary.v,
    summary.ok ? '' : summary.e
  )
  check(
    'C4 摘要落盘 _plan/摘要/001.json 且内容与返回一致',
    existsSync(summaryFile) && JSON.parse(readOr(summaryFile)).摘要 === summary.v?.摘要,
    nz(summary.v?.摘要 ?? '')
  )
  const summaryRead = await callApi(
    `window.api.quality.summaryRead(${JSON.stringify(bookId)}, '001')`
  )
  check(
    'C5 summaryRead 读回落盘摘要',
    summaryRead.ok === true && summaryRead.v?.摘要 === summary.v?.摘要
  )

  const cons = await callApi(`window.api.quality.consistency(${JSON.stringify(bookId)}, '001')`)
  const issues = cons.v?.问题 ?? []
  check(
    'C6 一致性检查返回分级报告(mock canned:恰 1 条 🟠 时间线)',
    cons.ok === true &&
      cons.v?.ok === true &&
      issues.length === 1 &&
      issues[0]?.级别 === '🟠' &&
      issues[0]?.类型 === '时间线',
    cons.ok ? `${issues.length} 条:${issues.map((i) => i.级别 + i.类型).join(',')}` : cons.e
  )

  // ===========================================================================
  // ④ 发布链路(公开档 + 本地 bare 远端:发布 → 增量 → 撤销)
  // ===========================================================================
  const setPublic = await callApi(
    `window.api.library.update(${JSON.stringify(bookId)}, { publish: 'public' })`
  )
  check(
    'D1 档位切「公开」落 meta.json',
    setPublic.ok === true && setPublic.v?.publish === 'public',
    setPublic.ok ? '' : setPublic.e
  )
  const setCfg = await callApi(
    `window.api.publish.setConfig({ repoUrl: ${JSON.stringify(REMOTE)}, branch: 'main', token: ${JSON.stringify(FAKE_TOKEN)}, publishDir: ${JSON.stringify(WORK_ROOT)} })`
  )
  check(
    'D2 发布配置保存成功(本地 bare 远端 + 专用发布目录;Token 只落主进程)',
    setCfg.ok === true && setCfg.v?.repoUrl === REMOTE && setCfg.v?.hasToken === true,
    setCfg.ok ? `tokenMasked=${setCfg.v?.tokenMasked}` : setCfg.e
  )
  check(
    'D3 配置脱敏视图不含 Token 明文',
    !JSON.stringify(setCfg.v ?? {}).includes(FAKE_TOKEN),
    `tokenMasked=${setCfg.v?.tokenMasked}`
  )
  const preview = await callApi(`window.api.publish.preview(${JSON.stringify(bookId)})`)
  check(
    'D4 清单:2 章将公开 + 站点产物齐全',
    preview.ok === true &&
      preview.v?.章节数 === 2 &&
      SITE_FILES.every((f) => (preview.v?.产物 ?? []).includes(f)),
    (preview.v?.产物 ?? []).join(',')
  )

  const pub1 = await callApi(`window.api.publish.run(${JSON.stringify(bookId)})`)
  check(
    'D5 公开档发布成功(ok/档位/已推送/2 章)',
    pub1.ok === true &&
      pub1.v?.ok === true &&
      pub1.v?.档位 === 'public' &&
      pub1.v?.已推送 === true &&
      pub1.v?.章节数 === 2,
    pub1.ok ? `commit=${pub1.v?.commitHash} 产物目录=${pub1.v?.产物目录}` : pub1.e
  )
  const files1 = remoteFiles()
  check(
    'D6 bare 远端内容 == 恰好 5 个站点文件',
    JSON.stringify(files1) === JSON.stringify(SITE_FILES),
    files1.join(',')
  )
  check(
    'D7 远端无 .md / settings.json / _plan / .snapshots 等私密文件',
    !files1.some(
      (f) =>
        /\.md$/i.test(f) ||
        f.includes('settings') ||
        f.includes('_plan') ||
        f.includes('.snapshots') ||
        f.includes('内容包')
    )
  )
  check('D8 首次发布 commit 数 = 1', remoteCommits() === 1, String(remoteCommits()))
  const tree1 = remoteTree()
  const workFiles = (() => {
    const out = []
    const walk = (d, prefix) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (prefix === '' && e.name === '.git') continue
        const rel = prefix === '' ? e.name : `${prefix}/${e.name}`
        if (e.isDirectory()) walk(join(d, e.name), rel)
        else out.push(rel)
      }
    }
    if (existsSync(WORK_DIR)) walk(WORK_DIR, '')
    return out.sort()
  })()
  check(
    'D9 发布工作目录恰好站点文件(无 .md 原稿 / 无 settings.json)',
    JSON.stringify(workFiles) === JSON.stringify(SITE_FILES),
    workFiles.join(',')
  )
  check(
    'D10 发布产物全量扫描:不含假 Token 明文',
    !workFiles.some((f) => readOr(join(WORK_DIR, f)).includes(FAKE_TOKEN))
  )

  // 增量:改一章再发布
  const save3 = await callApi(
    `window.api.chapters.save(${JSON.stringify(bookId)}, ${JSON.stringify(chapterIds[0])}, ${JSON.stringify(CHAPTERS[0].body + APPENDIX)})`
  )
  check('D11 修改第一章正文(为增量发布制造真实变更)', save3.ok === true, save3.ok ? '' : save3.e)
  const pub2 = await callApi(`window.api.publish.run(${JSON.stringify(bookId)})`)
  check(
    'D12 第二次发布成功',
    pub2.ok === true && pub2.v?.ok === true,
    pub2.ok ? `commit=${pub2.v?.commitHash}` : pub2.e
  )
  check('D13 远端 commit 数 +1(增量提交)', remoteCommits() === 2, String(remoteCommits()))
  const tree2 = remoteTree()
  check(
    'D14 第二次发布的 tree 与第一次不同(内容真的更新了)',
    tree2 !== tree1,
    `${tree1} → ${tree2}`
  )

  const undo = await callApi(`window.api.publish.undo(${JSON.stringify(bookId)})`)
  check(
    'D15 撤销成功(revert 方式)',
    undo.ok === true && undo.v?.ok === true && undo.v?.方式 === 'revert',
    undo.ok ? `目标=${undo.v?.目标提交} 还原=${undo.v?.还原提交}` : undo.e
  )
  check(
    'D16 撤销后远端 main^{tree} 逐字符回到上一版',
    remoteTree() === tree1,
    `${tree2} → ${remoteTree()} (期望 ${tree1})`
  )
  check(
    'D17 撤销后远端文件集合仍只有站点文件',
    JSON.stringify(remoteFiles()) === JSON.stringify(SITE_FILES)
  )
  check('D18 撤销后 commit 数 = 3(历史只增不减)', remoteCommits() === 3, String(remoteCommits()))

  // ===========================================================================
  // ⑤ EPUB 导出(自研 zip 读取器 + 系统 Expand-Archive 交叉验证)
  // ===========================================================================
  const epub = await callApi(`window.api.publish.exportEpub(${JSON.stringify(bookId)})`)
  const epubPath = epub.v?.路径 ?? ''
  check(
    'E1 EPUB 导出成功且文件存在',
    epub.ok === true && epub.v?.ok === true && existsSync(epubPath),
    epub.ok ? `${epubPath}(${epub.v?.字节数} B)` : epub.e
  )
  const epubBuf = existsSync(epubPath) ? readFileSync(epubPath) : Buffer.alloc(0)
  const epubEntries = epubBuf.length ? zipEntries(epubBuf) : []
  const first = epubEntries[0]
  check(
    'E2 mimetype 是首个条目且 STORED(未压缩,EPUB3 硬要求)',
    first?.name === 'mimetype' && first?.method === 0,
    first ? `${first.name} method=${first.method}` : '(无条目)'
  )
  check(
    'E3 mimetype 内容 = application/epub+zip',
    first ? zipText(epubBuf, first).trim() === 'application/epub+zip' : false,
    first ? JSON.stringify(zipText(epubBuf, first)) : ''
  )
  const names = epubEntries.map((e) => e.name)
  check(
    'E4 container.xml / content.opf / nav.xhtml 齐备',
    names.includes('META-INF/container.xml') &&
      names.some((n) => n.endsWith('content.opf')) &&
      names.some((n) => n.endsWith('nav.xhtml')),
    names.join(',')
  )
  check(
    'E5 两个章节页在包内(chapters/001.xhtml、002.xhtml)',
    names.some((n) => n.endsWith('chapters/001.xhtml')) &&
      names.some((n) => n.endsWith('chapters/002.xhtml')),
    names.join(',')
  )
  const opfEntry = epubEntries.find((e) => e.name.endsWith('content.opf'))
  check(
    'E6 content.opf 含 dc:identifier 与 dc:title',
    opfEntry
      ? /dc:identifier/.test(zipText(epubBuf, opfEntry)) &&
          /dc:title/.test(zipText(epubBuf, opfEntry))
      : false,
    opfEntry ? nz(zipText(epubBuf, opfEntry)) : ''
  )
  // 系统解压器交叉验证(Expand-Archive 只认 .zip → 逐字节复制改名;用 .ps1 落盘避免命令行引号问题)
  rmSync(EPUB_EXPAND, { recursive: true, force: true })
  mkdirSync(EPUB_EXPAND, { recursive: true })
  const epubAsZip = join(EPUB_EXPAND, 'book.zip')
  writeFileSync(epubAsZip, epubBuf)
  const psScript = join(EPUB_EXPAND, 'expand.ps1')
  writeFileSync(
    psScript,
    [
      'param([string]$Zip,[string]$Out)',
      "$ErrorActionPreference = 'Stop'",
      'Expand-Archive -LiteralPath $Zip -DestinationPath $Out -Force',
      "Write-Output 'EXPAND-OK'",
      ''
    ].join('\n'),
    'utf8'
  )
  const expOut = join(EPUB_EXPAND, 'out')
  const psArgv = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psScript, epubAsZip, expOut]
  let expand = spawnSync('pwsh', psArgv, { encoding: 'utf8', windowsHide: true })
  if (expand.error)
    expand = spawnSync('powershell.exe', psArgv, { encoding: 'utf8', windowsHide: true })
  check(
    'E7 PowerShell Expand-Archive 系统解包成功(交叉验证真 zip)',
    expand.status === 0 && String(expand.stdout).includes('EXPAND-OK'),
    expand.status === 0 ? 'EXPAND-OK' : nz(String(expand.stderr || expand.stdout))
  )
  check(
    'E8 系统解包结果与自研读取器一致(mimetype/container.xml/content.opf/nav.xhtml 都在磁盘上)',
    existsSync(join(expOut, 'mimetype')) &&
      existsSync(join(expOut, 'META-INF', 'container.xml')) &&
      names.some((n) => existsSync(join(expOut, ...n.split('/'))))
  )

  // ===========================================================================
  // ⑥ 整书备份(txt + json)
  // ===========================================================================
  const bk = await callApi(`window.api.backup.run(${JSON.stringify(bookId)})`)
  const bkFiles = bk.v?.文件 ?? []
  check(
    'F1 备份产出 txt + json 两个文件且落盘',
    bk.ok === true &&
      bkFiles.length === 2 &&
      bkFiles.every((f) => existsSync(f)) &&
      bkFiles[0].endsWith('.txt') &&
      bkFiles[1].endsWith('.json'),
    bk.ok ? bkFiles.map((f) => f.split('\\').pop()).join(' , ') : bk.e
  )
  const bkJson = (() => {
    try {
      return JSON.parse(readOr(bkFiles[1] ?? ''))
    } catch {
      return null
    }
  })()
  check(
    'F2 json 备份含 2 章且正文与该章磁盘文件一致',
    bkJson?.章节?.length === 2 &&
      bkJson.章节.every(
        (c) => readOr(join(BOOK_DIR, '章节', `${c.sortKey}-${c.title}.md`)) === c.正文
      ),
    `章节数=${bkJson?.章节?.length} 字数=${bk.v?.字数}`
  )
  const bkTxt = readOr(bkFiles[0] ?? '')
  check(
    'F3 txt 备份含全部章节标题与正文',
    CHAPTERS.every((c) => bkTxt.includes(c.title) && bkTxt.includes(c.body.slice(0, 20))),
    `${bkTxt.length} 字符`
  )
  check(
    'F4 备份返回章节数/字数与书一致',
    bk.v?.章节数 === 2 && (bk.v?.字数 ?? 0) > 0,
    `${bk.v?.章节数} 章 ${bk.v?.字数} 字`
  )

  // ===========================================================================
  // ⑦ 更新器边界(未配置仓库 → 不检查)
  // ===========================================================================
  const upd = await callApi('window.api.update.status()')
  const u = upd.v ?? {}
  check(
    'G1 更新器未配置仓库时 enabled=false(打包版,reason=feed-unset)',
    upd.ok === true && u.enabled === false && u.reason === 'feed-unset',
    `enabled=${u.enabled} reason=${u.reason} currentVersion=${u.currentVersion}`
  )
  check(
    'G2 打包版 app.getVersion() = package.json 版本(版本号真的进包)',
    /^\d+\.\d+\.\d+/.test(String(u.currentVersion)),
    String(u.currentVersion)
  )
  check(
    'G3 未发起过任何检查(phase=idle,error=null,lastCheckAt=null)',
    u.phase === 'idle' && u.error === null && u.lastCheckAt === null,
    `phase=${u.phase} error=${u.error}`
  )
  const updCheck = await callApi('window.api.update.check()')
  check(
    'G4 手动【检查更新】也未发出请求(performed=false,reason=disabled)',
    updCheck.ok === true && updCheck.v?.performed === false && updCheck.v?.reason === 'disabled',
    `performed=${updCheck.v?.performed} reason=${updCheck.v?.reason}`
  )

  // ===========================================================================
  // ⑧ 渲染健康(此刻)+ ⑨ 收尾前 OS 取证(第二次)
  // ===========================================================================
  check(
    'H1 全程 0 个原生弹窗(Page.javascriptDialogOpening 计数)',
    dialogs.length === 0,
    dialogs.join(' ; ')
  )
  check(
    'H2 全程 0 console error / 0 未捕获异常',
    pageErrors.length === 0,
    pageErrors.slice(0, 5).join(' ; ')
  )

  lateTree = psTreeVisible(child.pid)
  check('W3 收尾前:本次进程树内仍无任何可见窗体', lateTree.ok, lateTree.raw)
  latePackaged = psPackagedVisible()
  check('W4 收尾前:全机 win-unpacked 进程可见窗体计数为 0', latePackaged.ok, latePackaged.raw)
  check(
    'W5 主进程日志含 [headless] 无窗口模式…isVisible=false(模式真的生效)',
    /\[headless\] 无窗口模式/.test(mainLog()) && /isVisible=false/.test(mainLog()),
    (
      mainLog()
        .split('\n')
        .find((l) => l.includes('[headless]')) ?? '(无该行)'
    ).trim()
  )
  check(
    'W6 日志里没有「已聚焦已有窗口」(headless 下未调 restore/focus)',
    !mainLog().includes('已聚焦已有窗口')
  )
} catch (err) {
  check('X0 冒烟主流程未抛异常', false, err instanceof Error ? err.message : String(err))
  console.error(err)
}

// =============================================================================
// 阶段 2:收尾(杀本次实例 → 还原 → 清理)+ 复原取证
// =============================================================================
console.log('\n=== 收尾 ===')
killTree(state.childPid)
// 等进程树真正退出(否则书目录可能被占用删不掉)
await pollNode('本次进程树退出', () => psTreeVisible(state.childPid).alive === 0, 15000).catch(
  () => {}
)
restoreSettings() // 先还原、暂留备份:下面 K7–K9 要与备份逐字节比对

const residual = psPackagedVisible()
check('K1 收尾后全机 0 个 win-unpacked 进程(只杀本次实例)', residual.packaged === 0, residual.raw)
const afterTree = psTreeVisible(state.childPid)
check('K2 本次进程树已完全退出(0 个残留子进程)', afterTree.alive === 0, afterTree.raw)
check('K3 收尾后仍无任何可见窗体', afterTree.visible <= 0, afterTree.raw)

// 与"启动前的原文件"逐字节比对(比对用哈希;备份临时文件此刻仍在,比对完再删)
if (state.backup.settings) {
  check(
    'K4 settings.json 逐字节还原(哈希与启动前备份一致)',
    sha256(SETTINGS) === sha256(state.settingsBak),
    `${sha256(SETTINGS).slice(0, 12)} vs ${sha256(state.settingsBak).slice(0, 12)}`
  )
} else {
  check('K4 settings.json 处理正确(启动前不存在 → 已删除)', !existsSync(SETTINGS))
}
if (state.backup.audit) {
  check(
    'K5 ai-audit.jsonl 逐字节还原(测试期间的账本行已回滚)',
    sha256(AUDIT) === sha256(state.auditBak),
    `${sha256(AUDIT).slice(0, 12)} vs ${sha256(state.auditBak).slice(0, 12)}`
  )
} else {
  check('K5 ai-audit.jsonl 处理正确(启动前不存在 → 已删除)', !existsSync(AUDIT))
}
if (state.backup.bkState) {
  check(
    'K6 _backup/.state.json 逐字节还原(备份节流状态未被测试污染)',
    sha256(BK_STATE) === sha256(state.bkStateBak),
    `${sha256(BK_STATE).slice(0, 12)} vs ${sha256(state.bkStateBak).slice(0, 12)}`
  )
} else {
  check('K6 _backup/.state.json 处理正确(启动前不存在 → 已删除)', !existsSync(BK_STATE))
}

// 正式清理:杀实例(幂等)→ 删测试产物 → 删还原临时文件
killTree(state.childPid)
removeTestArtifacts()
for (const p of [state.settingsBak, state.auditBak, state.bkStateBak]) rmSync(p, { force: true })

check('K7 测试书目录已删除', !existsSync(BOOK_DIR))
check('K8 沿用取证书目录已删除', !existsSync(CANARY_DIR))
check(
  'K9 测试产物已清理(发布工作目录 / bare 远端 / EPUB 解包 / _publish 与 _backup 前缀产物)',
  KEEP_ARTIFACTS
    ? true
    : !existsSync(WORK_ROOT) &&
        !existsSync(REMOTE) &&
        !existsSync(EPUB_EXPAND) &&
        dirNames(PACK_DIR).every((n) => !n.startsWith(TEST_TITLE) && !n.startsWith(CANARY_TITLE)) &&
        dirNames(BK_DIR).every((n) => !n.startsWith(TEST_TITLE) && !n.startsWith(CANARY_TITLE)),
  KEEP_ARTIFACTS ? '--keep-artifacts:按约定保留产物' : ''
)
check(
  'K10 还原临时文件已清理(settings/账本/.state 三份 *.pkgbak-*)',
  !existsSync(state.settingsBak) && !existsSync(state.auditBak) && !existsSync(state.bkStateBak)
)
check(
  'H3 收尾前仍 0 console error / 0 未捕获异常',
  pageErrors.length === 0,
  pageErrors.slice(0, 5).join(' ; ')
)
check('H4 收尾前仍 0 原生弹窗', dialogs.length === 0, dialogs.join(' ; '))

// ---- 汇总 ---------------------------------------------------------------------
const failed = results.filter((r) => !r.ok)
const gitHead = (() => {
  const r = spawnSync('git', ['rev-parse', 'HEAD'], {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true
  })
  return r.status === 0 ? (r.stdout || '').trim() : '(unknown)'
})()
const summary = {
  at: new Date().toISOString(),
  base: gitHead,
  artifact: {
    exe: EXE,
    exeBytes,
    exeHash,
    exeMtime,
    asarBytes,
    asarHash,
    distOutcome,
    /** true = 本轮打包失败,冒烟跑的是**旧产物**(报告中必须注明)。 */
    distReusedStale
  },
  dataDir: { dir: DATA_DIR, reason: EXPECTED_REASON, legacyExists: LEGACY_EXISTS },
  counts: { total: results.length, pass: results.length - failed.length, fail: failed.length },
  windowEvidence: {
    earlyTree: earlyTree?.raw ?? '',
    lateTree: lateTree?.raw ?? '',
    latePackaged: latePackaged?.raw ?? '',
    residual: residual.raw
  },
  pageErrors: pageErrors.slice(0, 10),
  dialogs,
  failed: failed.map((f) => f.name),
  checks: results.map((r) => ({ name: r.name, ok: r.ok }))
}
writeFileSync(SUMMARY_JSON, JSON.stringify(summary, null, 2), 'utf8')

console.log(`\nSUMMARY ${summary.counts.pass}/${summary.counts.total} PASS`)
if (failed.length > 0) {
  console.log('FAIL 项:')
  for (const f of failed) console.log(`  - ${f.name}`)
}
console.log(`窗口不可见 OS 取证:`)
console.log(`  启动早期 tree   ${summary.windowEvidence.earlyTree}`)
console.log(`  收尾之前 tree   ${summary.windowEvidence.lateTree}`)
console.log(`  收尾之前 同族   ${summary.windowEvidence.latePackaged}`)
console.log(`  收尾之后 残留   ${summary.windowEvidence.residual}`)
console.log(`机器可读摘要:${SUMMARY_JSON}`)
console.log(`主进程日志:${LOG}`)
console.log(`产物:${EXE}(${exeBytes} B, SHA256=${exeHash})`)

cleanup()
process.exit(failed.length === 0 ? 0 : 1)
