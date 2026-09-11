/* 打包产物依赖完整性检查(**静态检查 asar**;**本脚本自身不启动任何进程、不开窗口、不联网、不装包** ——
 * 注意:它在 `pnpm verify:pack` 里是与 `verify-packaging.mjs` 并列的**两个 node 子进程**之一,
 * 而 `verify-packaging.mjs` 会写一份 `dist/asar-list.txt` 清单,故整条 `verify:pack` 只能称"只读校验",
 * 不是"零副作用"。口径见 README「### 打包」段)。
 *   pnpm verify:pack                                  # 与产物断言一起跑(package.json 的脚本)
 *   node scripts/verify-packaged-modules.mjs
 *
 * 背景(实测踩到的坑):`electron-builder.yml` 的 files 白名单里有一条「排除 node_modules 下所有 src
 * 目录」(目的是"包内无源码"),但 **debug@4 的运行期入口就在 src/**(它的 package.json main 指向
 * src/index.js)—— 于是打包版里 electron-updater → builder-util-runtime → debug 的 require 直接失败:
 *   `Cannot find module '...app.asar\node_modules\debug\src\index.js'`
 * 结果:更新器初始化失败被 try/catch 静默兜住 → **自动更新永远不生效**(不报错、不崩溃,最难发现)。
 *
 * 本脚本把这类"入口文件被排除规则误伤"的问题变成**可静态复现**的检查:
 * 遍历 asar 里每个 `node_modules/<pkg>/package.json`,按 main/exports 解析入口,验证它在 asar 里存在。
 *
 * 来源:M4 Task 4 的实现者脚本(开发期一次性脚本,未入库),
 * Task 5 搬进仓库并纳入 `pnpm verify:pack`(未入库的路径不能作为交付路径)。
 */
import { existsSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const ASAR = join(repoRoot, 'dist', 'win-unpacked', 'resources', 'app.asar')

if (!existsSync(ASAR)) {
  console.error(`FAIL 未找到 ${ASAR};请先运行 pnpm dist:dir`)
  process.exit(1)
}

/** 解析 @electron/asar:先正常解析,失败再扫 `node_modules/.pnpm`(不写死版本号、不联网装包)。 */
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
    .sort()
  for (const name of candidates.reverse()) {
    const pkgDir = join(pnpmDir, name, 'node_modules', '@electron', 'asar')
    if (existsSync(join(pkgDir, 'package.json'))) return pkgDir
  }
  return null
}

const asarLib = resolveAsar()
if (asarLib === null) {
  console.error('✗ 未找到仓库内的 @electron/asar(请先 `pnpm install`;本脚本不联网、不装包)')
  process.exit(1)
}
const { listPackage, extractFile } = require(asarLib)

// 实测口径(listPackage/extractFile 在 Windows 上):listPackage 返回**反斜杠**路径,
// extractFile 必须拿到与 listPackage 一致的原样字符串;为便于比较,这里两边都建映射。
const rawEntries = listPackage(ASAR)
const norm = (p) => '/' + String(p).replace(/\\/g, '/').replace(/^\/+/, '')
const entries = rawEntries.map(norm)
const entrySet = new Set(entries)
const originalOf = new Map(rawEntries.map((p) => [norm(p), p.replace(/^[\\/]+/, '')]))
const readFromAsar = (p) => {
  const original = originalOf.get(p)
  if (original === undefined) throw new Error(`${p} 不在 asar 里`)
  return extractFile(ASAR, original).toString('utf8')
}
console.log(`asar:${ASAR}`)
console.log(`条目数:${entries.length}`)

const pkgJsonPaths = entries.filter((p) =>
  /(^|\/)node_modules\/([^/]+|@[^/]+\/[^/]+)\/package\.json$/.test(p)
)
console.log(`待检查的依赖包:${pkgJsonPaths.length}\n`)

/**
 * 候选入口(相对包根):main / exports 的 require|import|node|default / 兜底 index.js。
 * 返回 `{ list, declared }`:`declared=false` = 这个包**没有声明任何入口**(如 @types/* 纯类型包),
 * 此时缺 index.js 属正常,不该报成"打包漏了文件"。
 */
function candidates(pkg) {
  const out = []
  const push = (v) => {
    if (typeof v === 'string' && v !== '') out.push(v.replace(/^\.\//, ''))
  }
  push(pkg.main)
  const root = typeof pkg.exports === 'string' ? pkg.exports : pkg.exports?.['.']
  if (typeof root === 'string') push(root)
  else if (root !== null && typeof root === 'object') {
    push(root.require)
    push(root.import)
    push(root.node)
    push(root.default)
  }
  const declared = out.length > 0
  push('index.js') // Node 的默认解析(没声明 main 时找 index.js)
  // Node 的解析会补扩展名:main 写 "lib/index" 时实际文件是 lib/index.js
  const list = [
    ...new Set(out.flatMap((rel) => [rel, `${rel}.js`, `${rel}.json`, `${rel}/index.js`]))
  ]
  return { list, declared }
}

const problems = []
for (const pkgPath of pkgJsonPaths) {
  let pkg
  try {
    pkg = JSON.parse(readFromAsar(pkgPath))
  } catch (err) {
    problems.push({ pkgPath, reason: `package.json 读取失败:${err.message}` })
    continue
  }
  const base = posix.dirname(pkgPath)
  const { list, declared } = candidates(pkg)
  const found = list.some((rel) => {
    const full = posix.join(base, rel)
    return entrySet.has(full) || [...entrySet].some((e) => e.startsWith(`${full}/`))
  })
  if (found) continue
  if (!declared) continue // 没声明入口、也没有 index.js:纯类型包,跳过
  problems.push({
    pkgPath,
    reason: `入口文件不在 asar 里(main=${JSON.stringify(pkg.main ?? null)},候选 ${list.slice(0, 6).join(' / ')})`,
    pkg: pkg.name
  })
}

if (problems.length === 0) {
  console.log('✓ 全部依赖的入口文件都在 asar 里(没有"被排除规则误伤"的包)')
  process.exit(0)
}
console.log(`✗ 发现 ${problems.length} 个依赖入口缺失(打包版运行时会 require 失败):`)
for (const p of problems) console.log(`  - ${p.pkg ?? ''} ${p.pkgPath}\n      ${p.reason}`)
process.exit(1)
