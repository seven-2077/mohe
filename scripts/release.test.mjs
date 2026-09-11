/* release.mjs 纯函数单测(M4 Task 4):产物收集/版本校验、命令计划、参数解析、凭据清洗。
 *
 * 与真跑互补:这里覆盖**边界**(缺产物 / 版本不一致 / 目录不存在 / latest.yml 缺失 / 未知参数),
 * 真跑(`node scripts/release.mjs --dry-run`)在报告里给出完整输出摘要作为"清单正确"的证据。
 * 全部离线:不联网、不执行 gh、不写盘(只在临时目录里造文件);API 通道用假 fetch 断言调用序列。
 */
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ARTIFACT_BASENAME,
  PRODUCT_NAME,
  RELEASE_REPO_ENV,
  checkLatestYmlConsistency,
  collectArtifacts,
  defaultNotes,
  detectGh,
  formatBytes,
  parseArgs,
  planUpload,
  readPackageVersion,
  redact,
  secretsFromEnv,
  uploadAssets
} from './release.mjs'

const VERSION = '0.1.0'
/**
 * 产物文件名前缀(**ASCII**)。与 `ARTIFACT_BASENAME` 同源 ——
 * M4 Task 7 修复前它是 `PRODUCT_NAME`(「墨河」),那份中文名会让 electron-builder 写进
 * `latest.yml` 的是它自己推的 ASCII 安全名 → 自动更新下载必 404。
 */
const ARTIFACT = ARTIFACT_BASENAME
let dist

/** 造一个产物目录;`names` 里每个名字都会生成一个内容非空的文件。 */
function makeDist(names) {
  dist = mkdtempSync(join(tmpdir(), 'release-dist-'))
  for (const name of names) {
    writeFileSync(join(dist, name), `fake ${name}`)
  }
  return dist
}

const FULL = [
  `${ARTIFACT}-Setup-0.1.0.exe`,
  `${ARTIFACT}-Portable-0.1.0.exe`,
  `${ARTIFACT}-Setup-0.1.0.exe.blockmap`,
  'latest.yml'
]

beforeEach(() => {
  dist = ''
})

// ===========================================================================
describe('readPackageVersion', () => {
  it('从 package.json 读出版本(发布的唯一版本来源)', () => {
    expect(readPackageVersion()).toBe(VERSION)
  })
})

// ===========================================================================
describe('formatBytes', () => {
  it('人读格式:精确字节 + MiB', () => {
    expect(formatBytes(93_865_958)).toBe('93,865,958 B(89.5 MiB)')
    expect(formatBytes(0)).toBe('0 B(0.0 MiB)')
  })
})

// ===========================================================================
describe('parseArgs', () => {
  it('缺省值:非 dry-run、无 repo、无 tag(即 v+version)、dist 为空(= 仓库根 dist)', () => {
    expect(parseArgs([])).toEqual({
      dryRun: false,
      help: false,
      repo: '',
      tag: '',
      dist: '',
      title: '',
      notesFile: '',
      allowMissingMetadata: false
    })
  })

  it('--dry-run / --dry 等价;--help 单独处理', () => {
    expect(parseArgs(['--dry-run']).dryRun).toBe(true)
    expect(parseArgs(['--dry']).dryRun).toBe(true)
    expect(parseArgs(['--help']).help).toBe(true)
  })

  it('--allow-missing-metadata 是裸开关(与 --dry-run/--help 同款);带 =value 一律中文报错', () => {
    expect(parseArgs([]).allowMissingMetadata).toBe(false)
    expect(parseArgs(['--dry-run', '--allow-missing-metadata'])).toMatchObject({
      dryRun: true,
      allowMissingMetadata: true
    })
    expect(() => parseArgs(['--allow-missing-metadata=true'])).toThrow(/无法识别的参数/)
  })

  it('--repo/--tag/--dist/--title/--notes-file 都取到值并 trim', () => {
    const a = parseArgs([
      '--repo= mohe-org/mohe ',
      '--tag=v9.9.9',
      '--dist= out/dist ',
      '--title=墨河 测试',
      '--notes-file= notes.md '
    ])
    expect(a).toMatchObject({
      repo: 'mohe-org/mohe',
      tag: 'v9.9.9',
      dist: 'out/dist',
      title: '墨河 测试',
      notesFile: 'notes.md'
    })
  })

  it('未知参数 → 中文报错(不静默忽略)', () => {
    expect(() => parseArgs(['--nope=1'])).toThrow(/无法识别的参数/)
    expect(() => parseArgs(['positional'])).toThrow(/无法识别的参数/)
  })
})

// ===========================================================================
describe('collectArtifacts:产物存在性 + 版本一致性', () => {
  it('产物齐全 → 安装包/绿色版为必需,blockmap 与 latest.yml 为可选;无错误无警告', () => {
    const r = collectArtifacts(makeDist(FULL), VERSION)
    expect(r.errors).toEqual([])
    expect(r.warnings).toEqual([])
    // 顺序 = files.sort(localeCompare)。ASCII 名(`mohe-*`)排在 `latest.yml` 之后 ——
    // 改名成 ASCII 前这里是中文名,排序结果不同(这是预期内的变化,不是回归)。
    expect(r.files.map((f) => f.name)).toEqual([
      'latest.yml',
      `${ARTIFACT}-Portable-0.1.0.exe`,
      `${ARTIFACT}-Setup-0.1.0.exe`,
      `${ARTIFACT}-Setup-0.1.0.exe.blockmap`
    ])
    expect(r.files.find((f) => f.kind === 'nsis')).toMatchObject({ required: true, kind: 'nsis' })
    expect(r.files.find((f) => f.kind === 'portable').required).toBe(true)
    expect(r.files.find((f) => f.kind === 'blockmap').required).toBe(false)
    expect(r.files.find((f) => f.kind === 'metadata').required).toBe(false)
    expect(r.files.every((f) => f.size > 0)).toBe(true)
  })

  it('产物目录不存在 → 中文错误(提示先跑 pnpm dist)', () => {
    const r = collectArtifacts(join(tmpdir(), 'release-not-exist-xyz'), VERSION)
    expect(r.files).toEqual([])
    expect(r.errors.join('\n')).toContain('产物目录不存在')
    expect(r.errors.join('\n')).toContain('pnpm dist')
  })

  it('缺安装包 → 中文错误点名期望文件名', () => {
    const r = collectArtifacts(makeDist([`${ARTIFACT}-Portable-0.1.0.exe`]), VERSION)
    expect(r.errors.join('\n')).toContain(`未找到安装包 ${ARTIFACT}-Setup-0.1.0.exe`)
  })

  it('缺绿色版 → 中文错误点名期望文件名', () => {
    const r = collectArtifacts(makeDist([`${ARTIFACT}-Setup-0.1.0.exe`]), VERSION)
    expect(r.errors.join('\n')).toContain(`未找到绿色版 ${ARTIFACT}-Portable-0.1.0.exe`)
  })

  it('版本不一致(残留旧版本产物)→ 拒绝上传并列出冲突文件', () => {
    const r = collectArtifacts(
      makeDist([`${ARTIFACT}-Setup-0.1.0.exe`, `${ARTIFACT}-Portable-0.2.0.exe`]),
      VERSION
    )
    const text = r.errors.join('\n')
    expect(text).toContain('与 package.json 版本(0.1.0)不一致')
    expect(text).toContain(`${ARTIFACT}-Portable-0.2.0.exe`)
    expect(text).toContain('0.2.0')
    // 版本不符的文件不会进上传清单
    expect(r.files.map((f) => f.name)).not.toContain(`${ARTIFACT}-Portable-0.2.0.exe`)
  })

  it('缺 latest.yml → **默认硬错误**(中止发布,并点名"用户将收不到更新"与开关)', () => {
    const r = collectArtifacts(
      makeDist([`${ARTIFACT}-Setup-0.1.0.exe`, `${ARTIFACT}-Portable-0.1.0.exe`]),
      VERSION
    )
    const text = r.errors.join('\n')
    expect(r.errors.length).toBe(1)
    expect(text).toContain('缺少 latest.yml')
    expect(text).toContain('用户将收不到更新')
    expect(text).toContain('--allow-missing-metadata')
    // 生成命令仍在(给"按提示构建"这条出路),但不再只是警告
    expect(text).toContain('--publish never')
    expect(r.warnings.join('\n')).not.toContain('缺少 latest.yml')
  })

  it('缺 latest.yml + allowMissingMetadata → 降级为警告(显式放行,旧行为得以保留)', () => {
    const r = collectArtifacts(
      makeDist([`${ARTIFACT}-Setup-0.1.0.exe`, `${ARTIFACT}-Portable-0.1.0.exe`]),
      VERSION,
      { allowMissingMetadata: true }
    )
    expect(r.errors).toEqual([])
    expect(r.warnings.join('\n')).toContain('缺少 latest.yml')
    expect(r.warnings.join('\n')).toContain('--allow-missing-metadata 显式放行')
    expect(r.warnings.join('\n')).toContain('--publish never')
    // 其余校验不受开关影响:安装包/绿色版仍进上传清单
    expect(r.files.map((f) => f.kind).sort()).toEqual(['nsis', 'portable'])
  })

  it('latest.yml 在场时开关无副作用(有元数据就没有这条错误/警告)', () => {
    const withMeta = makeDist(FULL)
    expect(collectArtifacts(withMeta, VERSION).errors).toEqual([])
    const r = collectArtifacts(withMeta, VERSION, { allowMissingMetadata: true })
    expect(r.errors).toEqual([])
    expect(r.warnings.join('\n')).not.toContain('latest.yml')
  })

  it('硬错误优先于其它软性提示:同时缺 blockmap 时 errors/warnings 各归各位', () => {
    const r = collectArtifacts(
      makeDist([`${ARTIFACT}-Setup-0.1.0.exe`, `${ARTIFACT}-Portable-0.1.0.exe`]),
      VERSION
    )
    expect(r.errors.join('\n')).toContain('缺少 latest.yml')
    expect(r.warnings.join('\n')).toContain('.blockmap')
  })

  it('缺 blockmap → 警告(能装但不能增量更新)', () => {
    const r = collectArtifacts(
      makeDist([`${ARTIFACT}-Setup-0.1.0.exe`, `${ARTIFACT}-Portable-0.1.0.exe`, 'latest.yml']),
      VERSION
    )
    expect(r.warnings.join('\n')).toContain('.blockmap')
  })

  it('白名单外的文件(builder-debug.yml 等)明确"不上传"', () => {
    const r = collectArtifacts(
      makeDist([...FULL, 'builder-debug.yml', 'builder-effective-config.yaml']),
      VERSION
    )
    expect(r.errors).toEqual([])
    expect(r.warnings.join('\n')).toContain('不属于发布物白名单')
    expect(r.files.map((f) => f.name)).not.toContain('builder-debug.yml')
  })
})

// ===========================================================================
describe('uploadAssets:API 通道的覆盖语义(等价 gh --clobber:先删同名再上传)', () => {
  /** 造两个真实存在的产物文件(上传要 readFileSync)。 */
  function makeFiles() {
    const dir = mkdtempSync(join(tmpdir(), 'release-upload-'))
    const names = [`${ARTIFACT}-Setup-0.1.0.exe`, 'latest.yml']
    return names.map((name) => {
      const path = join(dir, name)
      writeFileSync(path, `fake ${name}`)
      return { name, path, size: 10, kind: 'nsis', required: true }
    })
  }

  const HEADERS = { Authorization: 'Bearer ***', Accept: 'application/vnd.github+json' }

  /** 记录调用序列的假 fetch;`assets` = 该 Release 上"已存在"的 asset 列表。 */
  function fakeFetch(assets) {
    const calls = []
    const fetchImpl = async (url, init = {}) => {
      const method = init.method ?? 'GET'
      calls.push({ method, url: String(url) })
      if (method === 'GET' && String(url).includes('/assets')) {
        return { ok: true, status: 200, json: async () => assets, text: async () => '' }
      }
      if (method === 'DELETE') {
        return { ok: true, status: 204, json: async () => ({}), text: async () => '' }
      }
      return { ok: true, status: 201, json: async () => ({}), text: async () => '' }
    }
    return { fetchImpl, calls }
  }

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('同名 asset 已存在 → 调用序列 GET → DELETE(旧 id) → POST(上传)', async () => {
    const files = makeFiles()
    const setup = files[0].name
    const { fetchImpl, calls } = fakeFetch([
      { id: 777, name: setup }, // 上一轮发布留下的同名产物
      { id: 888, name: 'unrelated.zip' } // 无关产物:不该被动
    ])
    vi.stubGlobal('fetch', fetchImpl)

    const result = await uploadAssets(
      { id: 42, tag_name: 'v0.1.0' },
      { owner: 'mohe-org', name: 'mohe-releases', headers: HEADERS, files, secrets: [] }
    )
    expect(result.ok).toBe(true)
    expect(result.message).toContain('mohe-org/mohe-releases@v0.1.0')

    const methods = calls.map((c) => c.method)
    // 每个文件:先 GET 一次清单(整个上传只列一次),同名则 DELETE 再 POST
    expect(methods).toEqual(['GET', 'DELETE', 'POST', 'POST'])
    expect(calls[1].url).toBe(
      'https://api.github.com/repos/mohe-org/mohe-releases/releases/assets/777'
    )
    expect(calls[2].url).toContain(
      'uploads.github.com/repos/mohe-org/mohe-releases/releases/42/assets'
    )
    expect(calls[3].url).toContain('name=latest.yml')
    // 无关的 asset 不动(不是"清空重传")
    expect(calls.some((c) => c.url.includes('/assets/888'))).toBe(false)
    // 覆盖顺序:删除必须发生在上传之前
    expect(methods.indexOf('DELETE')).toBeLessThan(methods.lastIndexOf('POST'))
  })

  it('Release 上没有任何 asset(首次发布)→ 只 GET 一次 + 逐文件 POST,不发 DELETE', async () => {
    const files = makeFiles()
    const { fetchImpl, calls } = fakeFetch([])
    vi.stubGlobal('fetch', fetchImpl)

    const result = await uploadAssets(
      { id: 42, tag_name: 'v0.1.0' },
      { owner: 'mohe-org', name: 'mohe-releases', headers: HEADERS, files, secrets: [] }
    )
    expect(result.ok).toBe(true)
    expect(calls.map((c) => c.method)).toEqual(['GET', 'POST', 'POST'])
  })

  it('读取已有清单失败 → 中止(不盲发,免得撞上 422 already_exists)', async () => {
    const files = makeFiles()
    const calls = []
    vi.stubGlobal('fetch', async (url, init = {}) => {
      calls.push({ method: init.method ?? 'GET', url: String(url) })
      return { ok: false, status: 403, json: async () => ({}), text: async () => 'forbidden' }
    })

    const result = await uploadAssets(
      { id: 42, tag_name: 'v0.1.0' },
      { owner: 'mohe-org', name: 'mohe-releases', headers: HEADERS, files, secrets: [] }
    )
    expect(result.ok).toBe(false)
    expect(result.message).toContain('读取已有产物列表失败(HTTP 403)')
    expect(calls.map((c) => c.method)).toEqual(['GET']) // 一个上传都没发
  })
})

// ===========================================================================
describe('planUpload:命令计划(dry-run 打印的就是它)', () => {
  const files = [
    { name: 'a.exe', path: '/x/a.exe', size: 1, kind: 'nsis', required: true },
    { name: 'latest.yml', path: '/x/latest.yml', size: 1, kind: 'metadata', required: false }
  ]
  const base = {
    tag: 'v0.1.0',
    repo: 'mohe-org/mohe-releases',
    title: '墨河 v0.1.0',
    notes: '说明首行\n尾巴'
  }

  it('gh 可用 → 通道 gh;命令含 tag / 仓库 / 全部文件', () => {
    const plan = planUpload({ ...base, files, ghAvailable: true, tokenPresent: false })
    expect(plan.channel).toBe('gh')
    expect(plan.ghSteps[0].command).toBe('gh release view v0.1.0 --repo mohe-org/mohe-releases')
    expect(plan.ghSteps[1].command).toContain('gh release create v0.1.0 a.exe latest.yml')
    expect(plan.ghSteps[1].command).toContain('--latest')
    expect(plan.ghSteps[2].command).toContain('gh release upload v0.1.0 a.exe latest.yml')
    expect(plan.ghSteps[2].command).toContain('--clobber')
  })

  it('无 gh 但有 token → 通道 api;计划里给出 REST 端点、同名清理与逐文件上传地址', () => {
    const plan = planUpload({ ...base, files, ghAvailable: false, tokenPresent: true })
    expect(plan.channel).toBe('api')
    expect(plan.apiSteps[0].command).toContain(
      'POST https://api.github.com/repos/mohe-org/mohe-releases/releases'
    )
    // 新增的一步:API 通道没有 --clobber,必须"先删同名再传"(与 gh 通道语义对齐)
    expect(plan.apiSteps[1].command).toContain(
      'GET  https://api.github.com/repos/mohe-org/mohe-releases/releases/<release_id>/assets'
    )
    expect(plan.apiSteps[1].command).toContain(
      'DELETE https://api.github.com/repos/mohe-org/mohe-releases/releases/assets/<asset_id>'
    )
    expect(plan.apiSteps[1].label).toContain('--clobber')
    expect(plan.apiSteps[2].command).toContain('uploads.github.com/repos/mohe-org/mohe-releases')
    expect(plan.apiSteps[2].command).toContain('name=a.exe')
    // 只提环境变量名,绝不出现 token 值
    expect(plan.apiSteps[0].label).toContain('$GITHUB_TOKEN')
    expect(plan.apiSteps[2].label).toContain('$GITHUB_TOKEN')
  })

  it('两者都没有 → 通道 none;仓库缺失时用占位符(便于先看清单)', () => {
    const plan = planUpload({ ...base, repo: '', files, ghAvailable: false, tokenPresent: false })
    expect(plan.channel).toBe('none')
    expect(plan.ghSteps[1].command).toContain('--repo <owner>/<repo>')
  })
})

// ===========================================================================
describe('defaultNotes:Release 说明模板', () => {
  it('带版本与两种安装方式,并说明未签名与自动更新适用范围', () => {
    const notes = defaultNotes(VERSION)
    expect(notes).toContain(`墨河 v${VERSION}`)
    expect(notes).toContain(`${ARTIFACT}-Setup-${VERSION}.exe`)
    expect(notes).toContain(`${ARTIFACT}-Portable-${VERSION}.exe`)
    expect(notes).toContain('SmartScreen')
    expect(notes).toContain('绿色版')
  })
})

// ===========================================================================
describe('redact:凭据清洗(借鉴 M3 gitpublisher)', () => {
  const TOKEN = 'ghp_AbCd1234EfGh5678IjKl'

  it('清掉字面量、URL 编码、base64 三种形态', () => {
    const b64a = Buffer.from(`x-access-token:${TOKEN}`, 'utf8').toString('base64')
    const b64b = Buffer.from(`${TOKEN}:`, 'utf8').toString('base64')
    const text = `token=${TOKEN} enc=${encodeURIComponent(TOKEN)} a=${b64a} b=${b64b}`
    const out = redact(text, [TOKEN])
    expect(out).not.toContain(TOKEN)
    expect(out).not.toContain(b64a)
    expect(out).not.toContain(b64b)
    expect(out).toContain('***')
  })

  it('兜底清洗:未传 secret 也能挡住 URL userinfo / 已知前缀 / GitHub token 形态', () => {
    expect(redact('https://user:secret@github.com/o/r.git')).toBe('https://***@github.com/o/r.git')
    expect(redact(`fatal: x-access-token:${TOKEN}@github.com`)).not.toContain(TOKEN)
    expect(redact(`Authorization: Bearer ${TOKEN}`)).not.toContain(TOKEN)
    expect(redact('Authorization: Basic Z2h1c2VyOnNlY3JldA==')).toContain('Basic ***')
    expect(redact('token=github_pat_11ABCDEFG0123456789')).not.toContain('github_pat_11ABCDEFG')
  })

  it('secretsFromEnv:只收集已设置的 token 环境变量(值不打印)', () => {
    const secrets = secretsFromEnv({ GH_TOKEN: 'a'.repeat(20), GITHUB_TOKEN: '' })
    expect(secrets).toEqual(['a'.repeat(20)])
    expect(secretsFromEnv({})).toEqual([])
  })
})

// ===========================================================================
describe('detectGh:本机探测(不联网)', () => {
  it('探测失败(没有 gh / 命令报错)→ available:false,不会抛', () => {
    const fakeSpawn = () => ({ error: new Error('ENOENT'), status: null })
    expect(detectGh(fakeSpawn)).toEqual({ available: false, shell: false })
  })

  it('第一次直接可执行;否则退到 shell 方式(Windows 上 gh.cmd 需要 shell)', () => {
    const direct = (cmd, args, opts) => (opts.shell === false ? { status: 0 } : { status: 1 })
    expect(detectGh(direct)).toEqual({ available: true, shell: false })
    const viaShell = (cmd, args, opts) =>
      opts.shell === true ? { status: 0 } : { error: new Error('x') }
    expect(detectGh(viaShell)).toEqual({ available: true, shell: true })
  })

  it('探测参数固定为 `gh --version`(只读)且隐藏窗口', () => {
    const calls = []
    detectGh((cmd, args, opts) => {
      calls.push({ cmd, args, windowsHide: opts.windowsHide })
      return { status: 1 }
    })
    expect(calls[0]).toEqual({ cmd: 'gh', args: ['--version'], windowsHide: true })
  })
})

// ===========================================================================
describe('一致性:环境变量名与产物命名口径', () => {
  it(`目标仓库环境变量为 ${RELEASE_REPO_ENV}`, () => {
    expect(RELEASE_REPO_ENV).toBe('MOHE_RELEASE_REPO')
  })

  it('产物命名与 electron-builder.yml 的 artifactName 一致(改名要同步两处)', () => {
    // 显示名仍是中文(界面 / 快捷方式 / 卸载项),**文件名**必须 ASCII
    expect(PRODUCT_NAME).toBe('墨河')
    expect(ARTIFACT_BASENAME).toBe('mohe')
    const names = [`${ARTIFACT}-Setup-${VERSION}.exe`, `${ARTIFACT}-Portable-${VERSION}.exe`]
    const r = collectArtifacts(makeDist([...names, 'latest.yml']), VERSION)
    expect(r.errors).toEqual([])
    expect(r.files).toHaveLength(3)
  })

  it('中文产物名不再被认作发布物(旧名残留不会被误当成新版本上传)', () => {
    const r = collectArtifacts(
      makeDist([
        `墨河-Setup-${VERSION}.exe`,
        `墨河-Portable-${VERSION}.exe`,
        `${ARTIFACT}-Setup-${VERSION}.exe`,
        `${ARTIFACT}-Portable-${VERSION}.exe`,
        'latest.yml'
      ]),
      VERSION
    )
    expect(r.files.map((f) => f.name)).not.toContain(`墨河-Setup-${VERSION}.exe`)
    expect(r.warnings.join('\n')).toContain('不属于发布物白名单')
  })

  it('产物目录是文件(而非目录)时也只看文件:子目录(win-unpacked)不入清单', () => {
    const dir = makeDist([
      `${ARTIFACT}-Setup-${VERSION}.exe`,
      `${ARTIFACT}-Portable-${VERSION}.exe`,
      'latest.yml'
    ])
    mkdirSync(join(dir, 'win-unpacked'))
    const r = collectArtifacts(dir, VERSION)
    expect(r.files.map((f) => f.name)).not.toContain('win-unpacked')
    expect(r.errors).toEqual([])
  })
})

// ===========================================================================
describe('checkLatestYmlConsistency:latest.yml 的产物名必须与实际产物逐字符一致', () => {
  /** 造一个含真实 latest.yml 内容的产物目录(electron-builder 的实际格式)。 */
  function makeDistWithMeta(metaNames, actualNames) {
    const dir = makeDist(actualNames)
    writeFileSync(
      join(dir, 'latest.yml'),
      [
        `version: ${VERSION}`,
        'files:',
        `  - url: ${metaNames[0]}`,
        '    sha512: AAAA',
        '    size: 1',
        `path: ${metaNames[0]}`,
        'sha512: AAAA',
        'releaseDate: 2026-01-01T00:00:00.000Z',
        ''
      ].join('\n')
    )
    return dir
  }

  it('一致 → 无错误(ASCII 名 = 产物名 = latest.yml 的 path)', () => {
    const setup = `${ARTIFACT}-Setup-${VERSION}.exe`
    const dir = makeDistWithMeta(
      [setup],
      [setup, `${ARTIFACT}-Portable-${VERSION}.exe`, 'latest.yml']
    )
    const files = collectArtifacts(dir, VERSION).files
    expect(checkLatestYmlConsistency(dir, files).errors).toEqual([])
  })

  it('**复现原缺陷**:artifactName 中文时 electron-builder 写 ASCII 安全名 → 报错且点名 404', () => {
    // 实际产物是中文名(旧 artifactName),latest.yml 里却是 electron-builder 自己推的 ASCII 安全名
    const dir = makeDistWithMeta(
      [`${ARTIFACT}-setup-${VERSION}.exe`],
      [`墨河-Setup-${VERSION}.exe`, `墨河-Portable-${VERSION}.exe`, 'latest.yml']
    )
    const files = collectArtifacts(dir, VERSION).files
    const text = checkLatestYmlConsistency(dir, files).errors.join('\n')
    expect(text).toContain('404')
    expect(text).toContain('latest.yml')
    // 报错要同时点出「latest.yml 声明的名字」与「实际上传的名字」,让人一眼看出是哪个名字对不上
    expect(text).toContain(`${ARTIFACT}-setup-${VERSION}.exe`)
    expect(text).toContain(`墨河-Setup-${VERSION}.exe`)
    // 并给出本仓库的 ASCII 修法口径(注意 `\${version}` 是字面量:这里是给人看的模板名,不是插值)
    expect(text).toContain(`${ARTIFACT}-Setup-`)
  })

  it('latest.yml 声明的名字在 dist/ 里不存在(哪怕名字是 ASCII)→ 同样报错', () => {
    const dir = makeDistWithMeta(
      [`${ARTIFACT}-Setup-9.9.9.exe`],
      [`${ARTIFACT}-Setup-${VERSION}.exe`, `${ARTIFACT}-Portable-${VERSION}.exe`, 'latest.yml']
    )
    const files = collectArtifacts(dir, VERSION).files
    expect(checkLatestYmlConsistency(dir, files).errors.join('\n')).toContain('404')
  })

  it('无 latest.yml(collectArtifacts 已负责报"缺少 latest.yml")→ 本函数不重复报错', () => {
    const dir = makeDist([
      `${ARTIFACT}-Setup-${VERSION}.exe`,
      `${ARTIFACT}-Portable-${VERSION}.exe`
    ])
    const files = collectArtifacts(dir, VERSION).files
    expect(checkLatestYmlConsistency(dir, files).errors).toEqual([])
  })
})
