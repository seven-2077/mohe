/* 打包产物验证(**静态校验:只读 dist/ 下的产物与解 asar 列表**;**不启动 Electron、不开窗口、不联网、不装包**) ——
 *   注意口径:本脚本**不是"零副作用"** —— 它会把解出的 asar 条目清单写到 `dist/asar-list.txt`(仅供人工排查,
 *   覆盖写、不进 git);在 `pnpm verify:pack` 里它与 `verify-packaged-modules.mjs` 各是一个 **node 子进程**(共两个)。
 *   pnpm verify:pack          # 与依赖入口检查一起跑(package.json 的脚本)
 *   node scripts/verify-packaging.mjs
 *
 * 前置:先产出打包产物(`pnpm dist`,或只要结构时用 `pnpm dist:dir`)。
 *
 * 断言:
 *   ① dist/ 三个产物存在且非空(Setup / Portable / blockmap)+ win-unpacked 目录;
 *   ② 可执行文件 = dist/win-unpacked/墨河.exe(名字来自 productName);
 *   ②-b **`latest.yml` 一致性**(M4 Task 7 新增,仅当 dist/ 里有它时):元数据里声明的
 *      `path` / `files[].url` 必须在 dist/ 里真实存在,且安装包那条 = `mohe-Setup-<版本>.exe`(ASCII 口径)。
 *      这一条防的是「artifactName 带中文 → electron-builder 把 ASCII 安全名写进 latest.yml →
 *      electron-updater 按 path 下载 404 → 自动更新静默失败」;
 *   ③ resources/app.asar 存在,且包内**没有**本仓库的源码/测试/仓库内部资料
 *      (src/、scripts/、内部文档与开发期过程目录、*.test.*、__tests__/),也没有依赖自带的 src/ 与覆盖率产物;
 *   ④ 包内**有**运行期三件套:out/main、out/preload、out/renderer + package.json + resources;
 *   ⑤ asar 内 package.json 的 main 指向 out/main/index.js(extraMetadata 生效)。
 *
 * 产物**文件名**前缀是 ASCII 的 `mohe-`(界面/快捷方式仍是「墨河」):见 electron-builder.yml 的
 * artifactName 注释与 README《为什么文件名是 ASCII》。
 *
 * 来源:M4 Task 3 的实现者脚本(开发期一次性脚本,未入库)。
 * Task 5 把它**搬进仓库**(未入库的路径 README 里指向它等于给别人一个空指针),
 * 路径口径与 asar 解析改为「先 require.resolve 仓库内已装的 @electron/asar,失败再扫 .pnpm」——
 * 不依赖 `npx asar` 下载,离线可跑。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
// 本文件在 scripts/ 下,仓库根 = 上一级(搬进仓库时唯一需要改的路径口径)
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * 解析 @electron/asar(仓库内已装,不联网、不装新依赖):
 *   ① 先走 Node 的正常解析(pnpm 若把它打平到顶层 node_modules 就是这条);
 *   ② 否则扫 `node_modules/.pnpm` 找实际安装的 `@electron+asar@<版本>`(**不写死版本号**,
 *      electron-builder 升级后这里依然有效)。
 */
function resolveAsar() {
  try {
    return require.resolve('@electron/asar')
  } catch {
    /* 落到 .pnpm 回落 */
  }
  const pnpmDir = join(repoRoot, 'node_modules', '.pnpm')
  if (!existsSync(pnpmDir)) return null
  const candidates = readdirSync(pnpmDir)
    .filter((name) => name.startsWith('@electron+asar@'))
    .sort() // 同装多版本时取字典序最后一个(近似最高版本),保证结果可重复
  for (const name of candidates.reverse()) {
    const pkgDir = join(pnpmDir, name, 'node_modules', '@electron', 'asar')
    if (existsSync(join(pkgDir, 'package.json'))) return pkgDir
  }
  return null
}

const asarPath = resolveAsar()
if (asarPath === null) {
  console.error('✗ 未找到仓库内的 @electron/asar(请先 `pnpm install`;本脚本不联网、不装包)')
  process.exit(1)
}
const asar = require(asarPath)

const VERSION = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).version
const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

const dist = join(repoRoot, 'dist')
// 产物文件名前缀必须是 **ASCII**(M4 Task 7 修复):中文名会让 electron-builder 写进 latest.yml 的
// 是它自己推的 ASCII 安全名,而实际产物/上传资产是中文名 → electron-updater 按 path 下载 404。
// 界面与快捷方式仍是「墨河」(productName),只有**文件名**是 ASCII。口径见 README 与 electron-builder.yml。
const BASENAME = 'mohe'
// blockmap 是增量更新用的差分包索引,几十 KB 量级属正常,不能和安装包用同一个下限
const artifacts = [
  { file: `${BASENAME}-Setup-${VERSION}.exe`, min: 1024 * 1024 },
  { file: `${BASENAME}-Portable-${VERSION}.exe`, min: 1024 * 1024 },
  { file: `${BASENAME}-Setup-${VERSION}.exe.blockmap`, min: 1024 }
]
for (const { file, min } of artifacts) {
  const p = join(dist, file)
  const ok = existsSync(p) && statSync(p).size >= min
  check(
    `① 产物存在且非空:${file}`,
    ok,
    ok ? `${(statSync(p).size / 1048576).toFixed(2)} MB` : '缺失或异常小'
  )
}

const exe = join(dist, 'win-unpacked', '墨河.exe')
check('② 可执行文件 dist/win-unpacked/墨河.exe 存在', existsSync(exe))

// ---------------------------------------------------------------------------
// ②-b **更新元数据一致性**(M4 Task 7 修复的死因,这里做成常驻回归护栏)
//   若 dist/ 里有 latest.yml(按 README 注入 publish 配置构建后才有),就必须:
//     · 它声明的 path / files[].url —— 全部在 dist/ 里**真实存在**,且
//     · 安装包那一条恰好是本次版本的 `${BASENAME}-Setup-${VERSION}.exe`(ASCII)。
//   因为 electron-updater 是"读 latest.yml 的 path → 去 Release 取同名资产":
//   名字不一致 = 自动更新**下载环节必 404**(而且用户侧只表现为"下载不动",极难排查)。
// ---------------------------------------------------------------------------
const latestYml = join(dist, 'latest.yml')
if (!existsSync(latestYml)) {
  console.log('(无 dist/latest.yml:本轮未注入 publish 配置 —— 更新元数据一致性检查跳过)')
} else {
  const text = readFileSync(latestYml, 'utf8')
  const declared = text
    .split(/\r?\n/)
    .map((line) => /^\s*(?:-\s*)?(?:path|url)\s*:\s*(.+?)\s*$/.exec(line))
    .filter((m) => m !== null)
    .map((m) => m[1].replace(/^['"]|['"]$/g, ''))
  const missing = declared.filter((n) => !existsSync(join(dist, n)))
  check(
    `②-b latest.yml 声明的产物名全部真实存在于 dist/(共 ${declared.length} 条:${declared.join('、') || '无'})`,
    declared.length > 0 && missing.length === 0,
    missing.length === 0
      ? '声明的 path/url 与磁盘文件名逐字符一致'
      : `dist/ 里不存在:${missing.join('、')}`
  )
  check(
    `②-b latest.yml 的安装包名 = ${BASENAME}-Setup-${VERSION}.exe(ASCII 口径)`,
    declared.includes(`${BASENAME}-Setup-${VERSION}.exe`)
  )
}

const asarInDist = join(dist, 'win-unpacked', 'resources', 'app.asar')
const hasAsar = existsSync(asarInDist)
check('③ resources/app.asar 存在', hasAsar)
if (!hasAsar) {
  console.log('\n✗ 没有 app.asar,跳过包内断言:请先运行 `pnpm dist`(或 `pnpm dist:dir`)')
  console.log(`FAIL ${results.filter((r) => !r.ok).length}/${results.length} 项断言未通过`)
  process.exit(1)
}

const list = asar.listPackage(asarInDist).map((p) => p.replace(/\\/g, '/'))
const listFile = join(dist, 'asar-list.txt')
mkdirSync(dist, { recursive: true })
writeFileSync(listFile, list.join('\n'))
console.log(`(asar 条目总数 = ${list.length};完整清单已写到 dist/asar-list.txt)`)

const leaks = {
  '本仓库 src/': list.filter((p) => /^\/src\//.test(p)),
  '本仓库 docs/': list.filter((p) => /^\/docs\//.test(p)),
  '本仓库 scripts/': list.filter((p) => /^\/scripts\//.test(p)),
  '.superpowers/': list.filter((p) => /^\/\.superpowers\//.test(p)),
  '任何 *.test.* / *.spec.*': list.filter((p) => /\.(test|spec)\./.test(p)),
  '任何 __tests__/ 或 tests/ 目录': list.filter((p) => /\/(__tests__|tests?)\//.test(p)),
  '任何 *.ts / *.tsx(含依赖自带源码)': list.filter((p) => /\.(ts|tsx)$/.test(p)),
  '任何 *.map(源码映射)': list.filter((p) => /\.map$/.test(p)),
  '任何 *.cov.*(依赖的覆盖率构建)': list.filter((p) => /\.cov\./.test(p))
}
for (const [name, hits] of Object.entries(leaks)) {
  check(
    `③ 包内不含 ${name}`,
    hits.length === 0,
    hits.length
      ? hits.slice(0, 5).join(', ') + (hits.length > 5 ? ` …(+${hits.length - 5})` : '')
      : '0 命中'
  )
}

// 「任何依赖自带的 src/ 目录都不进包」这条**有一个已记录的例外**:debug@4 的 package.json main
// 指向 ./src/index.js —— 它的**运行期入口就在 src/ 里**,排除掉会让打包版 `require('debug')` 直接
// 失败(electron-updater 的初始化异常被静默兜住 → 自动更新永远不生效),故 electron-builder.yml
// 把整个 debug 包重新加回白名单(见该文件 files 段注释)。这里断言:除 debug 的 src/ 外**再无**任何
// src/ 泄漏 —— 口径仍是「包内无源码」,只是把那个例外写死成可检查的边界。
const srcHits = list.filter((p) => /\/src\//.test(p))
const srcExceptDebug = srcHits.filter((p) => !/^\/node_modules\/debug\/src\//.test(p))
check(
  '③ 包内不含 任何 *src*/ 目录(唯一例外:debug@4 的运行期入口在 src/)',
  srcExceptDebug.length === 0,
  srcExceptDebug.length
    ? srcExceptDebug.slice(0, 5).join(', ') +
        (srcExceptDebug.length > 5 ? ` …(+${srcExceptDebug.length - 5})` : '')
    : `0 泄漏(${srcHits.length} 条命中全部来自已记录的 node_modules/debug/src/)`
)

for (const need of [
  '/out/main/index.js',
  '/out/preload/index.js',
  '/out/renderer/index.html',
  '/package.json',
  '/resources/icon.png',
  '/resources/mohe.ico'
]) {
  check(`④ 包内有 ${need}`, list.includes(need))
}

const pkg = JSON.parse(asar.extractFile(asarInDist, 'package.json').toString('utf8'))
check(
  '⑤ asar 内 package.json 的 main 指向 out/main/index.js',
  pkg.main === './out/main/index.js',
  `main=${pkg.main}, name=${pkg.name}, version=${pkg.version}`
)
check(
  '⑤ 包内 package.json 的 productName = 墨河',
  pkg.productName === '墨河',
  `productName=${pkg.productName}`
)

// asarUnpack:resources/** → 解包目录里应当也有那份图标
check(
  '④ asarUnpack 生效:resources/app.asar.unpacked/resources/mohe.ico 存在',
  existsSync(join(dist, 'win-unpacked/resources/app.asar.unpacked/resources/mohe.ico'))
)

const failed = results.filter((r) => !r.ok)
console.log(
  failed.length === 0
    ? `\n全部 ${results.length} 项断言通过`
    : `\nFAIL ${failed.length}/${results.length} 项断言未通过`
)
process.exit(failed.length === 0 ? 0 : 1)
