/* GitHub Releases 发布脚本(M4 Task 4)—— 把 `dist/` 里的发布物传到 GitHub Releases。
 *
 * 做什么(只做这一件事):
 *   校验 `dist/` 里的发布物(NSIS 安装包 / 绿色版 / blockmap / latest.yml)→ 打印/执行
 *   「创建或补齐一个 Release 并上传这些文件」。
 *
 * 不做什么(**边界,同样是硬约束**):
 *   · **不碰 git**:不改 remote、不 commit、不 push(发布物上传走 GitHub Releases API/gh CLI,
 *     与 M3 的站点发布链路完全无关,互不影响);
 *   · **不写盘**:除了 gh/API 上传本身,脚本不生成任何中间文件;
 *   · **token 只从环境变量读**(`GH_TOKEN`/`GITHUB_TOKEN`),不回显、不落盘、不进命令行参数
 *     (进程列表可见,故宁可让 gh 自己读环境变量,也不拼进 argv);
 *   · 任何对外文案都先过 `redact`(借鉴 M3 publish/gitpublisher.ts 的四层清洗:字面量 /
 *     URL 编码 / base64 两种拼法 / 兜底形态),即使出错也不会把凭据打进终端。
 *
 * 两种上传通道(优先 gh,缺失时给中文替代方案):
 *   ① `gh` CLI(推荐):走 GitHub 官方 CLI,凭据由 `gh auth login` 或 `GH_TOKEN` 提供;
 *   ② GitHub REST API + `GITHUB_TOKEN`:无 gh 时自动落这条(脚本内置 fetch 实现,不需要 curl)。
 *   **两条通道的覆盖语义必须一致**:gh 侧是 `--clobber`,API 侧等价实现 = 上传前先 `GET` 该
 *   Release 的 asset 列表 → 同名先 `DELETE` 再 `POST`(见 `uploadAssets`)。
 *
 * `latest.yml` 是**硬校验**(P2 收紧):缺它时 electron-updater 发现不了新版本 = 用户收不到更新,
 * 属于"发布出来的东西是残的",故默认**中止**(exit 非零 + 中文说明)。若确实要发一个不含更新
 * 元数据的版本(例如只给绿色版用户手工下载),用 `--allow-missing-metadata` 显式放行(降为警告)。
 *
 * dry-run(**默认推荐先跑它**):`node scripts/release.mjs --dry-run`
 *   → 打印将上传的文件清单(名称/大小/所属 tag/目标仓库)与**将要执行的命令**,
 *     不联网、不写盘、不上传(唯一的本地动作是探测本机有没有 `gh`:`gh --version`,不触网)。
 *
 * 用法:
 *   node scripts/release.mjs --dry-run
 *   node scripts/release.mjs --dry-run --repo=owner/repo --tag=v0.1.0 --dist=dist
 *   node scripts/release.mjs --dry-run --allow-missing-metadata   # 明确接受"无更新元数据"
 *   node scripts/release.mjs --repo=owner/repo            # 真上传(需 gh 或 GITHUB_TOKEN)
 *   MOHE_RELEASE_REPO=owner/repo node scripts/release.mjs # 仓库也可用环境变量给
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))

/** 产品显示名(electron-builder.yml 的 productName;界面 / 快捷方式 / 卸载项都用它)。 */
export const PRODUCT_NAME = '墨河'
/**
 * **产物文件名前缀(ASCII)** —— 必须与 `electron-builder.yml` 的 `nsis.artifactName` /
 * `portable.artifactName` 逐字符一致(M4 Task 7 修复)。
 *
 * 为什么不直接用 `PRODUCT_NAME`:artifactName 一旦带中文,electron-builder 生成 `latest.yml`
 * 时写的却是它自己推的 ASCII 安全名(`<package.json name>-setup-<version>.exe`),于是
 * 「实际产物 / 上传资产」与「latest.yml 的 path」不一致 → electron-updater 按 path 下载必然 404。
 * 改成 ASCII 后这条链路天然对齐(中文还会在百分号编码 / CI 上传回读 / 日志乱码上继续踩坑)。
 * 显示名不受影响:`PRODUCT_NAME` 仍是「墨河」,变的只是**文件名**。
 */
export const ARTIFACT_BASENAME = 'mohe'
/** 发布物白名单(延续 M3 口径:仓库只放安装包 / 更新元数据)。 */
export const ARTIFACT_KINDS = ['nsis', 'portable', 'blockmap', 'metadata']
/** 目标仓库的环境变量名(优先于 `GITHUB_REPOSITORY`,后者是 CI 自带变量)。 */
export const RELEASE_REPO_ENV = 'MOHE_RELEASE_REPO'
/** token 环境变量(gh CLI 认 GH_TOKEN;两个都读,只用于"有没有"的判断,永不回显)。 */
export const TOKEN_ENVS = ['GH_TOKEN', 'GITHUB_TOKEN']

// ===========================================================================
// 1. 凭据清洗(借鉴 M3 src/main/publish/gitpublisher.ts 的 redact)
// ===========================================================================

/**
 * 把文本里一切「像凭据的东西」替换成 `***`。**所有对外输出(错误/命令回显)都必须过这里。**
 * 覆盖:① 传入的 secret 字面量;② `encodeURIComponent(secret)`(URL 转义形态);
 * ③ base64(`x-access-token:<secret>` 与 `<secret>:` 两种 basic 头拼法);
 * ④ 兜底:URL userinfo、`x-access-token:`/`oauth2:`/`git:` 前缀、GitHub token 形态
 *    (`ghp_`/`gho_`/`ghu_`/`ghs_`/`ghr_`/`github_pat_`)、`Authorization: Basic/Bearer` 头。
 */
export function redact(text, secrets = []) {
  let out = String(text ?? '')
  const forms = []
  for (const secret of secrets) {
    const raw = (secret ?? '').trim()
    if (raw === '') continue
    forms.push(raw, encodeURIComponent(raw))
    forms.push(Buffer.from(`x-access-token:${raw}`, 'utf8').toString('base64'))
    forms.push(Buffer.from(`${raw}:`, 'utf8').toString('base64'))
  }
  // 长形态优先,避免短的先被替换后长的残留
  for (const form of [...new Set(forms)].sort((a, b) => b.length - a.length)) {
    out = out.split(form).join('***')
  }
  out = out.replace(/(\/\/)[^/\s@]+@/g, '$1***@')
  out = out.replace(
    /(?:x-access-token:|oauth2:|git:)[^\s@'"]+/gi,
    (m) => `${m.slice(0, m.indexOf(':') + 1)}***`
  )
  out = out.replace(/\bgh[pousr]_[A-Za-z0-9]{10,}\b/g, '***')
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, '***')
  out = out.replace(/(Authorization:\s*Basic\s+)[A-Za-z0-9+/=]+/gi, '$1***')
  out = out.replace(/(Authorization:\s*Bearer\s+)[^\s'"]+/gi, '$1***')
  return out
}

/** 收集环境里所有"可能被回显"的凭据(判断存在性用;值本身绝不打印)。 */
export function secretsFromEnv(env = process.env) {
  return TOKEN_ENVS.map((k) => env[k]).filter((v) => typeof v === 'string' && v !== '')
}

// ===========================================================================
// 2. 参数解析
// ===========================================================================

const USAGE = `墨河 发布脚本(GitHub Releases)

用法:
  node scripts/release.mjs --dry-run [--repo=owner/repo] [--tag=v0.1.0] [--dist=dist]
  node scripts/release.mjs --repo=owner/repo            # 真上传(需 gh CLI 或 GITHUB_TOKEN)

选项:
  --dry-run              只打印清单与将执行的命令(不联网、不写盘、不上传)
  --repo=owner/repo      目标仓库(优先);也可用环境变量 ${RELEASE_REPO_ENV} / GITHUB_REPOSITORY
  --tag=v0.1.0           目标 tag(缺省 = v + package.json 的 version)
  --dist=dist            产物目录(缺省 = 仓库根的 dist/)
  --title=...            Release 标题(缺省 = 墨河 v<version>)
  --notes-file=path      用文件内容当 Release 说明(缺省用内置模板)
  --allow-missing-metadata
                         显式接受"缺少 latest.yml":不中止,只警告(默认缺它是**硬错误**,
                         因为用户将收不到自动更新)
  --help                 显示本说明
`

/**
 * 解析命令行参数。**未知参数一律中文报错**(静默忽略会让"我以为传了"变成"其实没生效")。
 * 只支持 `--key=value` 形式(带值的选项)与裸开关 `--dry-run` / `--allow-missing-metadata` / `--help`。
 */
export function parseArgs(argv) {
  const out = {
    dryRun: false,
    help: false,
    repo: '',
    tag: '',
    dist: '',
    title: '',
    notesFile: '',
    allowMissingMetadata: false
  }
  for (const arg of argv) {
    if (arg === '--dry-run' || arg === '--dry') {
      out.dryRun = true
      continue
    }
    if (arg === '--allow-missing-metadata') {
      out.allowMissingMetadata = true
      continue
    }
    if (arg === '--help' || arg === '-h') {
      out.help = true
      continue
    }
    const m = /^--([a-z-]+)=(.*)$/.exec(arg)
    if (m === null) throw new Error(`无法识别的参数「${arg}」(用 --help 看用法)`)
    const [, key, value] = m
    switch (key) {
      case 'repo':
        out.repo = value.trim()
        break
      case 'tag':
        out.tag = value.trim()
        break
      case 'dist':
        out.dist = value.trim()
        break
      case 'title':
        out.title = value
        break
      case 'notes-file':
        out.notesFile = value.trim()
        break
      default:
        throw new Error(`无法识别的参数「--${key}」(用 --help 看用法)`)
    }
  }
  return out
}

// ===========================================================================
// 3. 产物收集与校验
// ===========================================================================

/** 字节数 → 人读("93,865,958 B(89.5 MiB)")。 */
export function formatBytes(bytes) {
  const n = Number(bytes) || 0
  const mib = n / (1024 * 1024)
  const exact = n.toLocaleString('en-US')
  return `${exact} B(${mib.toFixed(1)} MiB)`
}

const SETUP_RE = new RegExp(`^${ARTIFACT_BASENAME}-Setup-(.+)\\.exe$`)
const PORTABLE_RE = new RegExp(`^${ARTIFACT_BASENAME}-Portable-(.+)\\.exe$`)
const METADATA_RE = /^latest(-[a-z0-9-]+)?\.yml$/i

/**
 * 扫描产物目录并做两件校验:
 *   ① **存在性**:安装包(NSIS)、绿色版(portable)与**更新元数据 `latest.yml`** 是必须的
 *      (blockmap 可选);`latest.yml` 缺失默认**进 errors = 中止发布**,除非调用方显式传
 *      `allowMissingMetadata`(见下)—— 没有它 electron-updater 发现不了新版本,用户收不到更新;
 *   ② **版本一致性**:产物文件名里的版本必须等于 package.json 的 version,不一致(如 dist 里留着
 *      上一个版本的残留)一律拒绝上传 —— 否则会把旧包挂到新 tag 上,用户装了旧版还以为升级了。
 * 目录不存在 / 缺必需产物 / 版本不一致 → 全部进 `errors`(中文),调用方据此报错退出。
 *
 * @param {string} distDir 产物目录
 * @param {string} version package.json 的版本(产物命名与之一致)
 * @param {{ allowMissingMetadata?: boolean }} [opts]
 *   `allowMissingMetadata:true` = 已用 `--allow-missing-metadata` 显式接受"发一个不含更新元数据的
 *   版本" → `latest.yml` 缺失降级为**警告**(保留旧行为),其余校验不变。
 */
export function collectArtifacts(distDir, version, opts = {}) {
  const files = []
  const errors = []
  const warnings = []
  if (!existsSync(distDir)) {
    errors.push(`产物目录不存在:${distDir};请先运行 \`pnpm dist\` 生成发布物。`)
    return { files, errors, warnings }
  }
  const entries = readdirSync(distDir, { withFileTypes: true })
  const names = entries.filter((e) => e.isFile()).map((e) => e.name)
  const notProduct = []
  const mismatched = []
  const found = { nsis: [], portable: [], blockmap: [], metadata: [] }

  for (const name of names) {
    const full = join(distDir, name)
    const size = statSync(full).size
    const setup = SETUP_RE.exec(name)
    const portable = PORTABLE_RE.exec(name)
    if (setup !== null) {
      if (setup[1] !== version) mismatched.push({ name, version: setup[1] })
      else found.nsis.push({ name, path: full, size, kind: 'nsis', required: true })
      continue
    }
    if (portable !== null) {
      if (portable[1] !== version) mismatched.push({ name, version: portable[1] })
      else found.portable.push({ name, path: full, size, kind: 'portable', required: true })
      continue
    }
    if (/\.blockmap$/i.test(name)) {
      const base = name.replace(/\.blockmap$/i, '')
      const m = SETUP_RE.exec(base) ?? PORTABLE_RE.exec(base)
      if (m !== null && m[1] !== version) {
        mismatched.push({ name, version: m[1] })
        continue
      }
      // 只上传**本次版本**安装包的 blockmap(增量更新用);认不出归属的 blockmap 忽略
      if (m === null) notProduct.push(name)
      else found.blockmap.push({ name, path: full, size, kind: 'blockmap', required: false })
      continue
    }
    if (METADATA_RE.test(name)) {
      found.metadata.push({ name, path: full, size, kind: 'metadata', required: false })
      continue
    }
    notProduct.push(name) // 例如 builder-debug.yml / builder-effective-config.yaml
  }

  if (found.nsis.length === 0 && !mismatched.some((m) => SETUP_RE.test(m.name))) {
    errors.push(
      `未找到安装包 ${ARTIFACT_BASENAME}-Setup-${version}.exe(期望在 ${distDir});请先运行 \`pnpm dist\`。`
    )
  }
  if (found.portable.length === 0 && !mismatched.some((m) => PORTABLE_RE.test(m.name))) {
    errors.push(
      `未找到绿色版 ${ARTIFACT_BASENAME}-Portable-${version}.exe(期望在 ${distDir});请先运行 \`pnpm dist\`。`
    )
  }
  if (mismatched.length > 0) {
    errors.push(
      `产物文件名与 package.json 版本(${version})不一致:\n` +
        mismatched.map((m) => `    ${m.name}(版本 ${m.version})`).join('\n') +
        `\n  请重新构建(pnpm dist),或先清掉旧版本残留产物再发布。`
    )
  }
  const missingMetadataHint =
    'electron-builder 的更新元数据:缺少它时 electron-updater **无法**发现新版本,\n' +
    '  用户收不到任何自动更新(安装包本身仍可正常下载使用)。生成方式(不动仓库配置 publish: null):\n' +
    `    npx electron-builder --win --publish never --config.publish.provider=github \\\n` +
    '      --config.publish.owner=<owner> --config.publish.repo=<repo>'
  if (found.metadata.length === 0) {
    if (opts.allowMissingMetadata === true) {
      // 显式放行(--allow-missing-metadata):保留旧行为(只警告),但在文案里写明"这是被显式接受的"
      warnings.push(
        `缺少 latest.yml:用户将收不到更新(已用 --allow-missing-metadata 显式放行,不再中止)。\n` +
          `  latest.yml 是 ${missingMetadataHint}`
      )
    } else {
      errors.push(
        '缺少 latest.yml:用户将收不到更新;请先按提示构建或显式使用 --allow-missing-metadata。\n' +
          `  latest.yml 是 ${missingMetadataHint}`
      )
    }
  }
  if (found.blockmap.length === 0 && found.nsis.length > 0) {
    warnings.push('未找到安装包的 .blockmap:不影响安装,但自动更新要整包下载(无增量)。')
  }
  if (notProduct.length > 0) {
    warnings.push(`以下文件不属于发布物白名单,将**不上传**:${notProduct.sort().join('、')}`)
  }

  files.push(...found.nsis, ...found.portable, ...found.blockmap, ...found.metadata)
  files.sort((a, b) => a.name.localeCompare(b.name))
  return { files, errors, warnings }
}

/**
 * **发布前一致性护栏(M4 Task 7 新增,防回归)**:`latest.yml` 里的 `path` / `files[].url`
 * 必须与 `dist/` 里**真实存在的文件名**逐字符一致。
 *
 * 为什么必须挡在这里 —— electron-updater 的下载路径是这样的:
 *   ① 拉 `<feed>/latest.yml` → ② 读 `path`(或 `files[0].url`)得到资产名 → ③ 去 Release 取该名字的资产。
 * 只要 ② 的名字和 ③ 要取的名字不同,第 ③ 步就是 404 ——
 * **自动更新在下载环节 100% 失败**,而且用户侧只表现为"检查到新版本但下载不动"。
 *
 * 本函数正是那个原始缺陷的复现点:若 `artifactName` 写成中文「墨河-Setup-0.1.0.exe」,
 * electron-builder 却把**它自己推的 ASCII 安全名** `mohe-setup-0.1.0.exe` 写进 latest.yml →
 * 声明名在 dist/ 里根本不存在(实际文件叫中文名)→ 这里报错中止,不会把坏元数据发出去。
 *
 * 注意比对基准是 **dist/ 目录的实际文件**(不是"将要上传的白名单"):白名单校验会把旧的中文名
 * 产物判为"不属于发布物"从而先行报错,那样这条护栏就永远不会被触发到——而那恰恰是要防的场景。
 *
 * @param {string} distDir 产物目录
 * @param {Array<{name: string}>} files 已通过白名单校验的文件(只用于确认 latest.yml 是否存在)
 * @returns {{ errors: string[], warnings: string[] }}
 */
export function checkLatestYmlConsistency(distDir, files) {
  const errors = []
  const warnings = []
  const metaName = files.find((f) => METADATA_RE.test(f.name))?.name ?? 'latest.yml'
  if (!existsSync(join(distDir, metaName))) return { errors, warnings } // 缺 metadata 由 collectArtifacts 报错
  let onDisk = []
  try {
    onDisk = readdirSync(distDir, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name)
  } catch (err) {
    errors.push(`无法读取产物目录 ${distDir}(${err instanceof Error ? err.message : String(err)})`)
    return { errors, warnings }
  }
  const actual = new Set(onDisk)
  let text
  try {
    text = readFileSync(join(distDir, metaName), 'utf8')
  } catch (err) {
    errors.push(`无法读取 ${metaName}(${err instanceof Error ? err.message : String(err)})`)
    return { errors, warnings }
  }
  // 只抽 `path:` / `- url:` 这两个 electron-updater 真正用来拼下载地址的字段
  const declared = []
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:-\s*)?(?:path|url)\s*:\s*(.+?)\s*$/.exec(line)
    if (m !== null) declared.push(m[1].replace(/^['"]|['"]$/g, ''))
  }
  if (declared.length === 0) {
    warnings.push(`${metaName} 里没有 path / files[].url 字段,无法核对资产名一致性。`)
    return { errors, warnings }
  }
  const missing = declared.filter((name) => !actual.has(name))
  if (missing.length > 0) {
    const setupLike = onDisk.filter(
      (n) => /-setup-.*\.exe$/i.test(n) || /-portable-.*\.exe$/i.test(n)
    )
    errors.push(
      `${metaName} 的产物名与 dist/ 里的实际文件名不一致 → electron-updater 按该名字去 Release\n` +
        `  取文件会 404,自动更新将在**下载环节失败**(发布出去就是线上事故,故在此中止):\n` +
        `    ${metaName} 声明        : ${missing.map((n) => `「${n}」`).join('、')}\n` +
        `    dist/ 里实际没有这些文件;${
          setupLike.length > 0
            ? `实际安装包 / 绿色版叫:${setupLike
                .sort()
                .map((n) => `「${n}」`)
                .join('、')}`
            : 'dist/ 里也没有安装包(请先 `pnpm dist`)'
        }\n` +
        `  常见成因:electron-builder.yml 的 nsis.artifactName / portable.artifactName 不是 ASCII\n` +
        `  (electron-builder 生成 latest.yml 时会退回它自己推的 ASCII 安全名,与实际产物名对不上)。\n` +
        `  修法:把 artifactName 改成 ASCII(本仓库口径 = \`${ARTIFACT_BASENAME}-Setup-\${version}.exe\` /\n` +
        `        \`${ARTIFACT_BASENAME}-Portable-\${version}.exe\`),重新 \`pnpm dist\`。`
    )
  }
  return { errors, warnings }
}

// ===========================================================================
// 4. 命令计划(dry-run 打印 / 真上传执行,同一份计划)
// ===========================================================================

/** Release 说明缺省模板(未签名 + 两种安装方式 + 数据位置提示)。 */
export function defaultNotes(version) {
  return [
    `墨河 v${version}(Windows)`,
    '',
    `- 安装版:${ARTIFACT_BASENAME}-Setup-${version}.exe(NSIS,可选安装目录,创建桌面/开始菜单快捷方式)`,
    `- 绿色版:${ARTIFACT_BASENAME}-Portable-${version}.exe(免安装,双击即用)`,
    '',
    `> 文件名是 ASCII(${ARTIFACT_BASENAME}-*),安装后的**界面、快捷方式、开始菜单项仍然是「${PRODUCT_NAME}」**。`,
    '> 这么命名是为了让自动更新链路(产物名 = Release 资产名 = latest.yml 的 path)完全一致,避免中文名导致的下载 404。',
    '',
    '本版**未做代码签名**,首次运行 Windows SmartScreen 可能拦截;处理方式见 README。',
    '自动更新仅对安装版生效;绿色版请手动下载替换。'
  ].join('\n')
}

/**
 * 生成上传计划(纯函数,便于 dry-run 打印与单测断言):
 * - gh 通道:`gh release view` 判断是否已存在 → 已存在走 `gh release upload --clobber`,
 *   不存在走 `gh release create`(两步都给出,让用户一眼看明白脚本会怎么判断);
 * - API 通道(无 gh):先建 Release,再逐个上传 asset。
 */
export function planUpload({ tag, repo, title, notes, files, ghAvailable, tokenPresent }) {
  const repoArg = repo === '' ? '<owner>/<repo>' : repo
  const fileNames = files.map((f) => f.name)
  const ghSteps = [
    {
      label: '判断该 tag 的 Release 是否已存在(只读)',
      command: `gh release view ${tag} --repo ${repoArg}`
    },
    {
      label: '若不存在 → 创建 Release 并上传全部产物',
      command: [
        'gh release create',
        tag,
        ...fileNames,
        '--repo',
        repoArg,
        '--title',
        `"${title}"`,
        '--notes',
        `"${notes.split('\n')[0]}…"`,
        '--latest'
      ].join(' ')
    },
    {
      label: '若已存在 → 补齐/覆盖产物(--clobber)',
      command: `gh release upload ${tag} ${fileNames.join(' ')} --repo ${repoArg} --clobber`
    }
  ]
  const apiBase = `https://api.github.com/repos/${repoArg}`
  const apiSteps = [
    {
      label: '创建 Release(Authorization: Bearer $GITHUB_TOKEN)',
      command:
        `POST ${apiBase}/releases\n` +
        `      body: {"tag_name":"${tag}","name":"${title}","draft":false,"prerelease":false,"body":"…"}`
    },
    {
      label: '上传前清掉同名旧产物(等价 gh 的 --clobber:REST 无 clobber 参数,必须"先删再传")',
      command:
        `GET  ${apiBase}/releases/<release_id>/assets?per_page=100\n` +
        `      若存在同名 asset → DELETE ${apiBase}/releases/assets/<asset_id>`
    },
    {
      label:
        '逐个上传产物(Authorization: Bearer $GITHUB_TOKEN,Content-Type: application/octet-stream)',
      command: fileNames
        .map(
          (n) =>
            `POST https://uploads.github.com/repos/${repoArg}/releases/<release_id>/assets?name=${n}  ← ${n}`
        )
        .join('\n      ')
    }
  ]
  return {
    tag,
    repo,
    ghSteps,
    apiSteps,
    /** 真上传会走哪条通道(gh 优先) */
    channel: ghAvailable ? 'gh' : tokenPresent ? 'api' : 'none'
  }
}

// ===========================================================================
// 5. 运行环境探测与执行
// ===========================================================================

/**
 * 探测本机 gh CLI(**本地命令,不联网**）。
 * Windows 上 gh 既可能是 gh.exe(msi 装的),也可能是 gh.cmd(npm/scoop 装的)—— 后者需要 shell,
 * 所以两种方式都试一次(sh 探测是只读的,重试无副作用);结果里的 `shell` 交给后续命令复用,
 * 避免"探测成功但执行时因缺 shell 失败"。
 */
export function detectGh(spawn = spawnSync) {
  for (const shell of [false, true]) {
    const probe = spawn('gh', ['--version'], { stdio: 'ignore', shell, windowsHide: true })
    if (!probe.error && probe.status === 0) return { available: true, shell }
  }
  return { available: false, shell: false }
}

/** 执行一条 gh 命令并返回 { code, output(已 redact) }。 */
function runGh(args, { shell }, secrets) {
  const r = spawnSync('gh', args, {
    encoding: 'utf8',
    shell,
    windowsHide: true, // 绝不弹出控制台窗口
    maxBuffer: 8 * 1024 * 1024
  })
  const output = redact([r.stdout ?? '', r.stderr ?? ''].join('').trim(), secrets)
  return {
    code: r.error ? 1 : (r.status ?? 1),
    output,
    error: r.error ? redact(String(r.error.message), secrets) : ''
  }
}

/** 走 GitHub REST API 建 Release 并上传产物(无 gh 时的替代方案;token 只来自环境变量)。 */
async function uploadViaApi({ repo, tag, title, notes, files }, secrets) {
  const token = (process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? '').trim()
  if (token === '') {
    return { ok: false, message: `未检测到 gh CLI,也没有设置 GITHUB_TOKEN(或 GH_TOKEN),无法上传。` }
  }
  const [owner, name] = repo.split('/')
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'mohe-release-script'
  }
  const createRes = await fetch(`https://api.github.com/repos/${owner}/${name}/releases`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      tag_name: tag,
      name: title,
      body: notes,
      draft: false,
      prerelease: false
    })
  })
  if (!createRes.ok) {
    const text = redact(await createRes.text(), secrets)
    // 422 = 该 tag 的 Release 已存在 → 退回复用已有 Release(与 gh 的 upload --clobber 同义)
    if (createRes.status !== 422) {
      return { ok: false, message: `创建 Release 失败(HTTP ${createRes.status}):${text}` }
    }
    console.log(`  · 该 tag 的 Release 已存在(HTTP 422),改为向已有 Release 上传产物`)
    const existing = await fetch(
      `https://api.github.com/repos/${owner}/${name}/releases/tags/${tag}`,
      { headers }
    )
    if (!existing.ok) {
      return { ok: false, message: `读取已有 Release 失败(HTTP ${existing.status})` }
    }
    const release = await existing.json()
    return uploadAssets(release, { owner, name, headers, files, secrets })
  }
  const release = await createRes.json()
  return uploadAssets(release, { owner, name, headers, files, secrets })
}

/**
 * 把产物逐个传到已建好的 Release(导出以便单测:覆盖语义"同名先删再传"要靠调用序列断言)。
 * 调用序列:`GET .../releases/<id>/assets` → (同名时)`DELETE .../releases/assets/<id>` → `POST uploads...`。
 */
export async function uploadAssets(release, { owner, name, headers, files, secrets }) {
  const releaseId = release.id
  // 覆盖语义对齐:gh 通道有 `--clobber`,API 通道没有 —— 同名 asset 时 `POST .../assets` 直接
  // 422(already_exists),会让"Release 已存在、重跑发布"必然失败。故先取一份已有清单,逐个清掉同名。
  const listed = await listExistingAssets({ owner, name, releaseId, headers, secrets })
  if (!listed.ok) return { ok: false, message: listed.message }
  for (const file of files) {
    const existingId = listed.byName.get(file.name)
    if (existingId !== undefined) {
      const removed = await deleteAsset({ owner, name, assetId: existingId, headers, secrets })
      if (!removed.ok) return { ok: false, message: removed.message }
      console.log(`  · 已删除同名旧产物 ${file.name}(asset ${existingId},等价 gh --clobber)`)
    }
    const body = readFileSync(file.path)
    const res = await fetch(
      `https://uploads.github.com/repos/${owner}/${name}/releases/${releaseId}/assets?name=${encodeURIComponent(file.name)}`,
      {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/octet-stream' },
        body
      }
    )
    if (!res.ok) {
      const text = redact(await res.text(), secrets)
      return { ok: false, message: `上传 ${file.name} 失败(HTTP ${res.status}):${text}` }
    }
    console.log(`  ✓ 已上传 ${file.name}(${formatBytes(file.size)})`)
  }
  return {
    ok: true,
    message: `已通过 GitHub API 上传 ${files.length} 个产物到 ${owner}/${name}@${release.tag_name}`
  }
}

/**
 * 列出该 Release 上已有的 asset(name → id)。
 * 失败(网络 / 权限)时返回 ok:false:宁可中止也不"盲发" —— 同名 asset 会让 POST 422,
 * 而"先删后传"是 API 通道对齐 `gh --clobber` 的唯一保证。
 */
async function listExistingAssets({ owner, name, releaseId, headers, secrets }) {
  const res = await fetch(
    `https://api.github.com/repos/${owner}/${name}/releases/${releaseId}/assets?per_page=100`,
    { headers }
  )
  if (!res.ok) {
    const text = redact(await res.text(), secrets)
    return {
      ok: false,
      message: `读取已有产物列表失败(HTTP ${res.status});无法保证覆盖同名产物,已中止:${text}`
    }
  }
  const list = await res.json()
  const byName = new Map()
  if (Array.isArray(list)) {
    for (const asset of list) {
      if (asset !== null && typeof asset === 'object') {
        const { id, name: assetName } = asset
        if (typeof id === 'number' && typeof assetName === 'string') byName.set(assetName, id)
      }
    }
  }
  return { ok: true, byName }
}

/** 删除一个已有 asset(`DELETE /repos/{owner}/{repo}/releases/assets/{asset_id}`)。 */
async function deleteAsset({ owner, name, assetId, headers, secrets }) {
  const res = await fetch(
    `https://api.github.com/repos/${owner}/${name}/releases/assets/${assetId}`,
    { method: 'DELETE', headers }
  )
  if (!res.ok) {
    const text = redact(await res.text(), secrets)
    return { ok: false, message: `删除同名旧产物失败(HTTP ${res.status}):${text}` }
  }
  return { ok: true }
}

// ===========================================================================
// 6. main
// ===========================================================================

/** 读 package.json 的 version(发布的唯一版本来源)。 */
export function readPackageVersion(root = repoRoot) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const version = String(pkg.version ?? '').trim()
  if (!/^\d+\.\d+\.\d+/.test(version))
    throw new Error(`package.json 的 version 非法:「${version}」`)
  return version
}

async function main(argv) {
  const args = parseArgs(argv)
  if (args.help) {
    console.log(USAGE)
    return 0
  }
  const version = readPackageVersion()
  const distDir = resolvePath(args.dist === '' ? join(repoRoot, 'dist') : args.dist)
  const tag = args.tag === '' ? `v${version}` : args.tag
  const repo =
    args.repo !== ''
      ? args.repo
      : (process.env[RELEASE_REPO_ENV] ?? process.env.GITHUB_REPOSITORY ?? '').trim()
  const notes =
    args.notesFile === ''
      ? defaultNotes(version)
      : readFileSync(resolvePath(args.notesFile), 'utf8')
  const title = args.title === '' ? `${PRODUCT_NAME} ${tag}` : args.title
  const secrets = secretsFromEnv()

  console.log(
    `== ${PRODUCT_NAME} 发布(GitHub Releases)${args.dryRun ? ' —— DRY-RUN:不联网、不写盘、不上传' : ''} ==`
  )
  console.log(`  版本(package.json) : ${version}`)
  console.log(`  目标 tag           : ${tag}${args.tag === '' ? '(缺省 = v + version)' : ''}`)
  console.log(
    `  目标仓库            : ${repo === '' ? `(未配置:用 --repo=owner/repo 或环境变量 ${RELEASE_REPO_ENV})` : repo}`
  )
  console.log(`  产物目录            : ${distDir}`)
  console.log(`  Release 标题        : ${title}`)
  if (args.allowMissingMetadata) {
    console.log(
      '  ! 已显式接受缺少 latest.yml(--allow-missing-metadata):本次不因此中止,但用户收不到更新'
    )
  }

  const { files, errors, warnings } = collectArtifacts(distDir, version, {
    allowMissingMetadata: args.allowMissingMetadata
  })
  // 发布前一致性护栏:latest.yml 里声明的产物名必须与实际要上传的产物名逐字符一致
  // (artifactName 用中文时 electron-builder 会写它自己推的 ASCII 安全名 → 下载必 404)
  const metaCheck = checkLatestYmlConsistency(distDir, files)
  errors.push(...metaCheck.errors)
  warnings.push(...metaCheck.warnings)
  for (const w of warnings) console.log(`  ! ${w}`)
  if (errors.length > 0) {
    console.error('\n✗ 产物校验未通过,已中止(没有上传任何东西):')
    for (const e of errors) console.error(`  - ${e}`)
    if (!args.allowMissingMetadata) {
      console.error(
        '  (若确实要发布一个不含更新元数据的版本,请显式加 --allow-missing-metadata 重跑;见 --help)'
      )
    }
    return 1
  }

  console.log(`\n将上传 ${files.length} 个文件:`)
  files.forEach((f, i) => {
    const kindText = {
      nsis: 'NSIS 安装包',
      portable: '绿色版',
      blockmap: '增量更新块图',
      metadata: '更新元数据'
    }[f.kind]
    console.log(
      `  ${String(i + 1).padStart(2)}. ${f.name.padEnd(34)} ${formatBytes(f.size).padEnd(24)} [${f.kind}${f.required ? '/必需' : '/可选'}] ${kindText}`
    )
  })

  const gh = detectGh()
  const tokenPresent = secrets.length > 0
  console.log(
    `\n  上传通道            : ${gh.available ? 'gh CLI(已检测到)' : tokenPresent ? 'GitHub API(GITHUB_TOKEN 已设置;未检测到 gh CLI)' : '尚无可用通道'}`
  )
  console.log(`  gh 探测             : 本地执行 \`gh --version\`(不联网)`)
  const plan = planUpload({
    tag,
    repo,
    title,
    notes,
    files,
    ghAvailable: gh.available,
    tokenPresent
  })

  console.log('\n将执行的命令:')
  console.log('  【通道 A:gh CLI】')
  for (const step of plan.ghSteps) {
    console.log(`    · ${step.label}`)
    console.log(`      ${step.command.split('\n').join('\n      ')}`)
  }
  console.log(
    '  【通道 B:GitHub API + GITHUB_TOKEN(无 gh 时的替代方案;token 只从环境变量读,不回显)】'
  )
  for (const step of plan.apiSteps) {
    console.log(`    · ${step.label}`)
    console.log(`      ${step.command}`)
  }
  if (!gh.available) {
    console.log(
      '\n  提示:本机未检测到 `gh` CLI。安装方式(任选其一)——\n' +
        '    · winget install --id GitHub.cli      然后 `gh auth login`(推荐)\n' +
        '    · 或设置 GITHUB_TOKEN 环境变量(需 repo 权限),本脚本会自动改用通道 B'
    )
  }

  if (args.dryRun) {
    console.log('\nDRY-RUN 结束:没有联网、没有写盘、没有执行任何上传命令。')
    return 0
  }

  if (repo === '') {
    console.error(
      `\n✗ 未指定目标仓库:请用 --repo=owner/repo 或设置环境变量 ${RELEASE_REPO_ENV}(CI 里可用 GITHUB_REPOSITORY)。`
    )
    return 1
  }
  if (tag !== `v${version}`) {
    console.log(`\n  ! tag(${tag})与 package.json 版本(v${version})不一致,请确认这是有意为之。`)
  }

  if (gh.available) {
    const view = runGh(['release', 'view', tag, '--repo', repo], gh, secrets)
    if (view.code === 0) {
      console.log(`\n→ 该 tag 的 Release 已存在,补齐/覆盖产物(gh release upload --clobber)`)
      const up = runGh(
        ['release', 'upload', tag, ...files.map((f) => f.path), '--repo', repo, '--clobber'],
        gh,
        secrets
      )
      if (up.code !== 0) {
        console.error(`✗ 上传失败(退出码 ${up.code}):${up.output || up.error}`)
        return 1
      }
      console.log(`✓ 上传完成:${up.output || 'gh 未输出内容'}`)
      return 0
    }
    console.log(`\n→ 该 tag 的 Release 不存在,创建并上传(gh release create)`)
    const created = runGh(
      [
        'release',
        'create',
        tag,
        ...files.map((f) => f.path),
        '--repo',
        repo,
        '--title',
        title,
        '--notes',
        notes,
        '--latest'
      ],
      gh,
      secrets
    )
    if (created.code !== 0) {
      console.error(
        `✗ 创建 Release 失败(退出码 ${created.code}):${created.output || created.error}`
      )
      return 1
    }
    console.log(`✓ 发布完成:${created.output || 'gh 未输出内容'}`)
    return 0
  }

  // 通道 B:GitHub REST API(token 只来自环境变量)
  console.log('\n→ 未检测到 gh CLI,改用 GitHub REST API 上传')
  const api = await uploadViaApi({ repo, tag, title, notes, files }, secrets)
  if (!api.ok) {
    console.error(`✗ ${api.message}`)
    return 1
  }
  console.log(`✓ ${api.message}`)
  return 0
}

// 直接执行(`node scripts/release.mjs ...`)才跑 main;被单测 import 时不产生任何副作用
const invoked =
  process.argv[1] !== undefined && resolvePath(process.argv[1]) === fileURLToPath(import.meta.url)
if (invoked) {
  try {
    const code = await main(process.argv.slice(2))
    process.exit(code)
  } catch (err) {
    console.error(`✗ ${redact(err instanceof Error ? err.message : String(err), secretsFromEnv())}`)
    process.exit(1)
  }
}
