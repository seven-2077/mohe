/* 打包入口(`pnpm dist` / `pnpm dist:dir`)—— **在 CA 环境里**跑 `electron-vite build` + `electron-builder`。
 *
 * 【它解决什么问题】换一台机器(尤其公司网络 / 代理 / 安全软件做了 TLS 中间人的环境)第一次
 * `pnpm dist` 几乎必踩:
 *     unable to verify the first certificate
 * 成因是 Node 默认只信自带的那份 Mozilla 根证书列表(`NODE_EXTRA_CA_CERTS` 之流要手工配),
 * 而 electron-builder 在打包阶段要**联网**下载 electron 二进制 / winCodeSign / nsis 等工件,
 * 证书链里那把"企业根"Node 不认 → 握手失败 → 打包直接死在中途,报错还很不像"证书问题"。
 *
 * 【为什么这么修】Node 22.15+ / 23.2+ 提供 `--use-system-ca`:让 Node **读取操作系统证书库**
 * (Windows 上就是「受信任的根证书颁发机构」),企业根自然在内 —— 一次也不用改机器配置。
 * 本脚本把它**合并**进已有的 `NODE_OPTIONS`(不覆盖用户/CI 传进来的值),然后依次跑两步:
 *     ① `electron-vite build`   —— 产出 out/(主进程 / preload / 渲染层)
 *     ② `electron-builder`      —— 打 Windows 产物(dist/)
 * 两步都在同一份环境里跑,所以下游子进程(`electron-builder` → `app-builder` → 下载器)也继承到。
 *
 * 【设计取舍(为什么是脚本而不是 package.json 里内联设变量)】
 *   · 内联 `set NODE_OPTIONS=...&&` 只对 Windows cmd 有效(pnpm 会用 cmd),在 PowerShell / CI
 *     的 bash 上口径不同,而且**会覆盖**用户已有的 NODE_OPTIONS;
 *   · 用 .npmrc 的 `node-options` 会污染**所有** pnpm 脚本(连 `pnpm test` 都带上),影响面过大;
 *   · 放这里:一个地方、跨 shell 一致、可合并、可打印、可自检(见下 `--print-env` / `--check-ca`)。
 *
 * 【逃生舱】若某个 Node 版本不认识 `--use-system-ca`,脚本**不会**硬塞(硬塞会让 Node 直接
 * `bad option` 起不来),而是打中文提示让你改用 `NODE_EXTRA_CA_CERTS=<企业根.pem>`。
 * 需要临时关掉本行为:`MOHE_NO_SYSTEM_CA=1 pnpm dist`。
 *
 * 用法:
 *   node scripts/dist.mjs                    # = pnpm dist(= electron-vite build + electron-builder --win)
 *   node scripts/dist.mjs --dir              # = pnpm dist:dir(只解包,不打安装包)
 *   node scripts/dist.mjs --dir --no-build   # 复用已有 out/,只跑 electron-builder
 *   node scripts/dist.mjs --publish never --config.publish.provider=github \
 *        --config.publish.owner=<owner> --config.publish.repo=<repo>   # 生成 latest.yml(额外参数原样透传)
 *   node scripts/dist.mjs --print-env        # 只打印将要使用的环境与命令(不跑构建)
 *   node scripts/dist.mjs --help
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

const USAGE = `墨河 打包入口(= electron-vite build + electron-builder,自带 CA 环境)

用法:
  node scripts/dist.mjs [选项] [-- <electron-builder 的额外参数>]

选项:
  --dir               只产出解包目录(dist/win-unpacked),不打安装包(= pnpm dist:dir)
  --no-build          跳过 \`electron-vite build\`(复用已有 out/)
  --clean             先清空 dist/(避免旧版本残留产物混进本轮发布物)
  --print-env         只打印将要使用的环境变量与命令行,**不执行任何构建**
  --help              显示本说明

额外参数:
  其余参数(如 --publish never / --config.publish.owner=x / --mac)原样透传给 electron-builder。
  生成更新元数据 latest.yml 的标准写法(不改仓库里的 publish: null):
    node scripts/dist.mjs --publish never --config.publish.provider=github \\
      --config.publish.owner=<owner> --config.publish.repo=<repo>

环境:
  NODE_OPTIONS         已有值会被**合并**保留;本脚本追加 --use-system-ca(让 Node 信任系统证书库)
  MOHE_NO_SYSTEM_CA=1  显式关掉上面的追加(排障用)
  MOHE_CA_EXTRA        =<path.pem> 额外注入的企业根证书 → 转成 NODE_EXTRA_CA_CERTS 传给子进程
`

const args = process.argv.slice(2)
if (args.includes('--help') || args.includes('-h')) {
  console.log(USAGE)
  process.exit(0)
}

const dirMode = args.includes('--dir')
const noBuild = args.includes('--no-build')
const cleanMode = args.includes('--clean')
const printEnv = args.includes('--print-env')
/** 透传给 electron-builder 的参数(剔除本脚本自己的开关)。 */
const passthrough = args.filter(
  (a) => !['--dir', '--no-build', '--clean', '--print-env'].includes(a)
)

/**
 * 合并 `--use-system-ca` 到 NODE_OPTIONS:
 *   · 已有值**保留**(不覆盖用户/CI 的设置);
 *   · 已经写过就不重复追加(幂等,避免 `--use-system-ca --use-system-ca`);
 *   · `MOHE_NO_SYSTEM_CA=1` 时整条跳过(排障逃生舱)。
 */
function withSystemCa(env) {
  if ((env.MOHE_NO_SYSTEM_CA ?? '') === '1') {
    return { env, note: 'MOHE_NO_SYSTEM_CA=1 → 不注入 --use-system-ca' }
  }
  const [major, minor] = process.versions.node.split('.').map(Number)
  // --use-system-ca 自 Node 22.15 / 23.2 起可用。低于此版本硬塞会让 Node 以 `bad option` 直接退出,
  // 所以宁可**不注入**并给出中文替代方案(见 emitCaFallbackHint)。
  const supported = major >= 24 || (major === 23 && minor >= 2) || (major === 22 && minor >= 15)
  if (!supported) {
    return {
      env,
      note: `Node ${process.versions.node} 不支持 --use-system-ca(需 ≥22.15 / ≥23.2),未注入`
    }
  }
  const current = (env.NODE_OPTIONS ?? '').trim()
  if (current.includes('--use-system-ca')) {
    return { env, note: 'NODE_OPTIONS 已含 --use-system-ca(未重复追加)' }
  }
  const merged = `${current} --use-system-ca`.trim()
  return { env: { ...env, NODE_OPTIONS: merged }, note: `NODE_OPTIONS="${merged}"` }
}

/** 打印「证书问题」的中文自救指引(只在失败时打,不制造噪音)。 */
function emitCaFallbackHint() {
  console.error(
    [
      '',
      '  ── 如果上面的失败信息里有 certificate / unable to verify / self-signed 之类字样 ──',
      '  这是 Node 不信任你所在网络的 TLS 中间人根证书(公司代理 / 安全软件很常见),不是打包配置的问题。',
      '  两条自救路径(任选):',
      '    ① 确认 Node ≥ 22.15 后用本脚本打包(它会自动加 --use-system-ca,信任系统证书库):',
      '         node -v && pnpm dist',
      '    ② 把企业根证书导出成 PEM,再指给 Node:',
      '         setx NODE_EXTRA_CA_CERTS "C:\\path\\to\\corp-root.pem"',
      '      或本次临时:  $env:NODE_EXTRA_CA_CERTS="C:\\path\\to\\corp-root.pem"; pnpm dist',
      '  也可用 MOHE_CA_EXTRA=<path.pem> 让本脚本替你转成 NODE_EXTRA_CA_CERTS。'
    ].join('\n')
  )
}

const ca = withSystemCa({ ...process.env })
if ((ca.env.MOHE_CA_EXTRA ?? '') !== '' && (ca.env.NODE_EXTRA_CA_CERTS ?? '') === '') {
  ca.env.NODE_EXTRA_CA_CERTS = ca.env.MOHE_CA_EXTRA
  ca.note += `;NODE_EXTRA_CA_CERTS=${ca.env.MOHE_CA_EXTRA}`
}

/**
 * 解析 `node_modules/.bin/<name>` 下的可执行垫片为**绝对路径**。
 *
 * 【为什么必须这么做(实测踩到的坑)】`pnpm dist` / `pnpm dist:dir` 是在 **pnpm 脚本环境**里跑的 ——
 * 只有那时 `node_modules/.bin` 才在 PATH 上,裸写 `electron-vite` / `electron-builder` 才解析得到。
 * 一旦有人直接 `node scripts/dist.mjs`,裸名字就会以
 *     'electron-vite' is not recognized as an internal or external command
 * 失败(M4 Task 7 实测)。脚本要能**独立跑**,所以这里自己把垫片路径解析出来;
 * 解析不到时退回裸名字(那时由调用方的 PATH 负责,并会给出可读的命令未找到错误)。
 */
function resolveBin(name) {
  const binDir = join(repoRoot, 'node_modules', '.bin')
  for (const candidate of [`${name}.cmd`, `${name}.exe`, name]) {
    const full = join(binDir, candidate)
    if (existsSync(full)) return full
  }
  return name
}

/**
 * Windows 上这些垫片都是 `.cmd`,必须经 cmd.exe 调(Node 20+ 直接 spawn `.cmd` 会 EINVAL)。
 *
 * 【为什么这里可以安全地拼字符串】参数**全部来自开发者自己的命令行**,且含空格/特殊字符的参数会被包成
 * `"a b"`,cmd 只把它当**同一个参数**,不会再把 `&` / `|` / `^` 当命令分隔符(既挡注入,也顺手解决路径含
 * 空格被截断的问题)。含引号或 `%` 的畸形参数直接拒绝执行并中文报错。
 * **注意不要给整条命令再套一层引号**:cmd 会把外层引号当命令名的一部分,报
 * `'"C:\...\electron-builder.cmd --win --dir"' is not recognized`(实测踩过)。
 */
const run = (label, command, commandArgs, extraEnv = {}) => {
  const quote = (a) => {
    if (/["%]/.test(a)) {
      console.error(
        `✗ 参数里不允许出现引号或 % :「${a}」\n` +
          '  (经 cmd.exe 传递时这两个字符无法安全转义;请改用不含它们的参数值。)'
      )
      process.exit(1)
    }
    return /[\s&|<>^]/.test(a) ? `"${a}"` : a
  }
  const bin = resolveBin(command)
  const cmdline = [bin, ...commandArgs].map(quote).join(' ')
  console.log(`\n[dist] ${label}:${cmdline}`)
  const started = Date.now()
  const r = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', cmdline], {
    cwd: repoRoot,
    stdio: 'inherit',
    env: { ...ca.env, ...extraEnv },
    windowsHide: true
  })
  const secs = ((Date.now() - started) / 1000).toFixed(1)
  if (r.status !== 0) {
    console.error(`\n✗ ${label} 失败(exit ${r.status ?? '(被信号终止)'},耗时 ${secs}s)`)
    emitCaFallbackHint()
    process.exit(typeof r.status === 'number' ? r.status : 1)
  }
  console.log(`[dist] ✓ ${label} 完成(${secs}s)`)
}

/** electron-builder 的参数:--dir 决定「只解包」还是「出安装包」。 */
const builderArgs = ['--win', ...(dirMode ? ['--dir'] : []), ...passthrough]

console.log('== 墨河 打包(pnpm dist / dist:dir 的统一入口)==')
console.log(`  Node            : ${process.versions.node}(${process.platform})`)
console.log(`  CA 环境         : ${ca.note}`)
console.log(
  `  模式            : ${dirMode ? '--dir(只解包 dist/win-unpacked)' : '出安装包(NSIS + portable)'}`
)
console.log(`  跳过前端构建    : ${noBuild ? '是(--no-build)' : '否'}`)
console.log(`  清理 dist/      : ${cleanMode ? '是(--clean)' : '否'}`)
console.log(`  electron-builder: electron-builder ${builderArgs.join(' ')}`)

if (printEnv) {
  console.log('\n(--print-env:只打印,不执行)')
  process.exit(0)
}

if (cleanMode) {
  // 旧版本的残留产物必须清掉:发布脚本会因"文件名版本与 package.json 不一致"直接拒发,
  // 而且 `latest.yml` 的取证会被旧名文件污染(改了产物名之后尤其明显)。仅清 dist/,不动 out/。
  const distDir = join(repoRoot, 'dist')
  if (existsSync(distDir)) {
    rmSync(distDir, { recursive: true, force: true })
    console.log(`\n[dist] --clean:已清空 ${distDir}`)
  }
}

if (!noBuild) run('① electron-vite build', 'electron-vite', ['build'])
else console.log('\n[dist] ① 跳过 electron-vite build(--no-build)')

run('② electron-builder', 'electron-builder', builderArgs)

// 收尾体检:产物目录里若存在 latest.yml,顺手核对它与实际安装包名是否一致 ——
// 这正是 M4 Task 7 修掉的那个"自动更新必 404"缺陷,在这里再挡一次(打包时就能发现,不必等到发布)。
const distDir = join(repoRoot, 'dist')
const latestYml = join(distDir, 'latest.yml')
if (existsSync(latestYml)) {
  const version = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).version
  const declared = readFileSync(latestYml, 'utf8')
    .split(/\r?\n/)
    .map((l) => /^\s*(?:-\s*)?(?:path|url)\s*:\s*(.+?)\s*$/.exec(l))
    .filter((m) => m !== null)
    .map((m) => m[1].replace(/^['"]|['"]$/g, ''))
  const problems = declared.filter((n) => !existsSync(join(distDir, n)))
  console.log('\n[dist] latest.yml 一致性自检:')
  console.log(`  path/url = ${declared.length > 0 ? declared.join('、') : '(未解析到字段)'}`)
  if (problems.length > 0) {
    console.error(
      `  ✗ 下列名字在 dist/ 里**不存在** → electron-updater 会 404:${problems.join('、')}\n` +
        `    请检查 electron-builder.yml 的 artifactName 是否为 ASCII(本仓库口径:mohe-Setup-${version}.exe)。`
    )
    process.exit(1)
  }
  console.log('  ✓ 与 dist/ 中实际存在的文件名逐字符一致')
}
