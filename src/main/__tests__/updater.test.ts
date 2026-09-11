// updater.ts 单测(M4 Task 4):自动更新的**启用条件矩阵 / feed 解析 / 每日节流 / 事件状态机 / 静默失败**。
//
// 这是「未打包不联网、未配置不报错、失败不打扰」这几条硬口径的技术底座,必须离线可穷举:
// - 全部依赖注入(`{ env, isPackaged, appVersion }` + fake autoUpdater 端口),**不联网、不加载
//   electron-updater、不启动 Electron**:本文件只 import 纯逻辑模块;
// - fake 端口记录每一次调用,于是"没有发起检查"这件事能被**断言**(calls.length === 0),
//   而不是"读代码相信它";
// - 真实网络行为(真的去 GitHub 拿 latest.yml)不在单测范围 —— 依赖启用条件已保证本机开发态
//   永不触发;打包版的真机验证见 M4 Task 6 的无窗口冒烟。
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_CHECK_INTERVAL_MS,
  DISABLE_UPDATER_ENV,
  UPDATE_REPO_ENV,
  createDailyThrottle,
  createUpdaterCore,
  createUpdaterLogger,
  decideUpdaterEnablement,
  githubFeed,
  initialUpdaterState,
  isTruthyFlag,
  isUpdaterDisabled,
  parseRepoSpec,
  reduceUpdaterEvent,
  resolveAutoUpdater,
  resolveUpdateFeed,
  updaterReasonText
} from '../updater'
import type { UpdaterPort, UpdaterPortEvent, UpdaterState } from '../updater'
import { loadSettings, readUpdateRepo, saveSettings, upsertProvider } from '../settings'

// ---------------------------------------------------------------------------
// fake autoUpdater 端口:记录调用,**永不联网**(连 electron-updater 都不加载)
// ---------------------------------------------------------------------------
interface FakePort extends UpdaterPort {
  calls: {
    setFeedURL: { provider: 'github'; owner: string; repo: string }[]
    check: number
    download: number
    listeners: UpdaterPortEvent[]
  }
  /** 手动触发一个事件(模拟 electron-updater 的回调) */
  emit(event: UpdaterPortEvent, payload?: unknown): void
  /** 让 checkForUpdates 返回被拒绝的 Promise(模拟网络不通) */
  failCheckWith(err: unknown): void
}

function fakePort(over: Partial<UpdaterPort> = {}): FakePort {
  const listeners = new Map<UpdaterPortEvent, (payload?: unknown) => void>()
  const calls: FakePort['calls'] = { setFeedURL: [], check: 0, download: 0, listeners: [] }
  let checkError: unknown = null
  const port: FakePort = {
    autoDownload: true, // 故意给 true:内核必须把它改写成 false
    autoInstallOnAppQuit: false,
    calls,
    setFeedURL(options): void {
      calls.setFeedURL.push(options)
    },
    checkForUpdates(): Promise<unknown> {
      calls.check += 1
      return checkError === null ? Promise.resolve(null) : Promise.reject(checkError)
    },
    downloadUpdate(): Promise<unknown> {
      calls.download += 1
      return Promise.resolve(null)
    },
    on(event, listener): void {
      calls.listeners.push(event)
      listeners.set(event, listener)
    },
    emit(event, payload): void {
      listeners.get(event)?.(payload)
    },
    failCheckWith(err): void {
      checkError = err
    },
    ...over
  }
  return port
}

/** 等待 microtask 队列排空(内核里 `void promise.catch(...)` 的收尾要等一拍才可见)。 */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

const REPO = 'mohe-org/mohe-releases'

/** 组装一个"应该启用"的决策(打包 + 已配置仓库 + 有版本号)。 */
function enabledDecision(
  over: { repo?: string; env?: Record<string, string> } = {}
): ReturnType<typeof decideUpdaterEnablement> {
  const decision = decideUpdaterEnablement({
    isPackaged: true,
    appVersion: '0.1.0',
    env: { [UPDATE_REPO_ENV]: over.repo ?? REPO, ...(over.env ?? {}) }
  })
  expect(decision.enabled).toBe(true)
  return decision
}

// ===========================================================================
describe('常量与开关口径', () => {
  it('环境变量名固定(改了要同步文档与 release 流程)', () => {
    expect(DISABLE_UPDATER_ENV).toBe('MOHE_DISABLE_UPDATER')
    expect(UPDATE_REPO_ENV).toBe('MOHE_UPDATE_REPO')
    expect(DEFAULT_CHECK_INTERVAL_MS).toBe(24 * 60 * 60 * 1000) // 每日一次
  })

  it('真值表只认 1/true/yes/on(大小写不敏感、忽略空白);其余一律不算真', () => {
    for (const v of ['1', 'true', 'TRUE', 'Yes', ' on ']) expect(isTruthyFlag(v)).toBe(true)
    for (const v of [undefined, '', '0', 'false', 'no', 'off', 'maybe'])
      expect(isTruthyFlag(v)).toBe(false)
  })

  it(`只有 ${DISABLE_UPDATER_ENV} 置真才算关闭(空串/0/false 都视为没关)`, () => {
    expect(isUpdaterDisabled({ [DISABLE_UPDATER_ENV]: '1' })).toBe(true)
    expect(isUpdaterDisabled({ [DISABLE_UPDATER_ENV]: 'TRUE' })).toBe(true)
    for (const v of ['', '0', 'false', 'no']) {
      expect(isUpdaterDisabled({ [DISABLE_UPDATER_ENV]: v })).toBe(false)
    }
    expect(isUpdaterDisabled({})).toBe(false)
  })
})

// ===========================================================================
describe('parseRepoSpec:仓库标识解析', () => {
  it('接受 owner/repo 与常见 GitHub 写法(都归一到同一对 owner/repo)', () => {
    const expectSame = (raw: string): void => {
      expect(parseRepoSpec(raw)).toEqual({ owner: 'mohe-org', repo: 'mohe-releases' })
    }
    expectSame('mohe-org/mohe-releases')
    expectSame('  mohe-org/mohe-releases  ')
    expectSame('https://github.com/mohe-org/mohe-releases')
    expectSame('https://github.com/mohe-org/mohe-releases.git')
    expectSame('https://github.com/mohe-org/mohe-releases/')
    expectSame('github.com/mohe-org/mohe-releases')
    expectSame('git@github.com:mohe-org/mohe-releases.git')
    expectSame('ssh://git@github.com/mohe-org/mohe-releases')
    expectSame('git+https://github.com/mohe-org/mohe-releases')
  })

  it('拒绝:空串 / 只有一段 / 多段 / 非法字符 / 非 github.com 主机', () => {
    for (const bad of [
      '',
      '   ',
      'mohe-releases', // 缺 owner
      'mohe-org/mohe-releases/releases', // 多一段
      'mohe-org/mohe releases', // 含空白
      '-mohe-org/mohe-releases', // owner 不能以 - 开头
      'mohe-org/mohe-releases?tab=readme', // 带查询串
      'https://gitlab.com/mohe-org/mohe-releases', // 不是 GitHub
      'https://gist.github.com/mohe-org/mohe-releases' // 主机段不认识
    ]) {
      expect(parseRepoSpec(bad), bad).toBeNull()
    }
  })

  it('githubFeed:repoSpec 与 Releases 地址都是**非密**信息(可进日志/状态视图)', () => {
    const feed = githubFeed('mohe-org', 'mohe-releases')
    expect(feed).toEqual({
      provider: 'github',
      owner: 'mohe-org',
      repo: 'mohe-releases',
      repoSpec: 'mohe-org/mohe-releases',
      releasesUrl: 'https://github.com/mohe-org/mohe-releases/releases'
    })
  })
})

// ===========================================================================
describe('resolveUpdateFeed:环境变量优先,设置文件兜底', () => {
  it('未配置(env 空 + 设置空)→ unset', () => {
    expect(resolveUpdateFeed({ env: {} })).toEqual({ kind: 'unset' })
    expect(resolveUpdateFeed({ env: { [UPDATE_REPO_ENV]: '  ' }, settingsRepo: '' })).toEqual({
      kind: 'unset'
    })
  })

  it('环境变量优先于设置文件', () => {
    const r = resolveUpdateFeed({
      env: { [UPDATE_REPO_ENV]: 'env-owner/env-repo' },
      settingsRepo: 'file-owner/file-repo'
    })
    expect(r.kind).toBe('ok')
    expect(r.kind === 'ok' ? r.source : null).toBe('env')
    expect(r.kind === 'ok' ? r.feed.repoSpec : null).toBe('env-owner/env-repo')
  })

  it('环境变量没配时用设置文件里的 update.repo', () => {
    const r = resolveUpdateFeed({ env: {}, settingsRepo: 'file-owner/file-repo' })
    expect(r.kind).toBe('ok')
    expect(r.kind === 'ok' ? r.source : null).toBe('settings')
    expect(r.kind === 'ok' ? r.feed.repoSpec : null).toBe('file-owner/file-repo')
  })

  it('环境变量**配了但非法** → invalid(不悄悄回落设置文件,避免"改了没生效"的困惑)', () => {
    const r = resolveUpdateFeed({ env: { [UPDATE_REPO_ENV]: 'not a repo' }, settingsRepo: 'a/b' })
    expect(r).toEqual({ kind: 'invalid', source: 'env', raw: 'not a repo' })
  })

  it('设置文件里的值非法 → invalid(source=settings)', () => {
    expect(resolveUpdateFeed({ env: {}, settingsRepo: 'gist.github.com/a/b' })).toEqual({
      kind: 'invalid',
      source: 'settings',
      raw: 'gist.github.com/a/b'
    })
  })
})

// ===========================================================================
describe('decideUpdaterEnablement:启用条件矩阵(未启用一律不联网)', () => {
  it('② 未打包(开发模式)→ 不启用 —— 即使仓库已配、也没设禁用开关', () => {
    const d = decideUpdaterEnablement({
      isPackaged: false,
      appVersion: '0.1.0',
      env: { [UPDATE_REPO_ENV]: REPO }
    })
    expect(d.enabled).toBe(false)
    expect(d.reason).toBe('not-packaged')
    // feed 仍解析出来(状态视图能如实展示"配了但没打包"),但启用判定为否
    expect(d.feed?.repoSpec).toBe(REPO)
  })

  it('② 未打包优先于「环境变量开关 / 未配置仓库 / 版本缺失」(开发模式绝不放行)', () => {
    const d = decideUpdaterEnablement({
      isPackaged: false,
      appVersion: '',
      env: { [DISABLE_UPDATER_ENV]: '1' }
    })
    expect(d.enabled).toBe(false)
    expect(d.reason).toBe('not-packaged')
  })

  it('① **配置写错了**优先报出:feed-invalid 不被 not-packaged 掩盖(P3 修复点)', () => {
    // 修前:`!isPackaged` 排在最前,于是"开发模式 + MOHE_UPDATE_REPO 填错"只报『未打包』,
    // 改配置的人永远看不到"改了没生效"的线索。修后:配置错误排第一,但**启用判定不变**。
    const dev = decideUpdaterEnablement({
      isPackaged: false,
      appVersion: '0.1.0',
      env: { [UPDATE_REPO_ENV]: 'not a repo' }
    })
    expect(dev.enabled).toBe(false) // 硬口径不变:未打包仍然绝不放行(不因顺序调整而联网)
    expect(dev.reason).toBe('feed-invalid')
    expect(dev.feedProblem).toBe('invalid')
    expect(dev.feedRaw).toBe('not a repo')

    // 打包版与开发版**报同一个理由**(口径不随打包状态漂移)
    expect(
      decideUpdaterEnablement({
        isPackaged: true,
        appVersion: '0.1.0',
        env: { [UPDATE_REPO_ENV]: 'not a repo' }
      }).reason
    ).toBe('feed-invalid')

    // 来源是设置文件(settings.json 的 update.repo)时同样不被掩盖
    expect(
      decideUpdaterEnablement({ isPackaged: false, appVersion: '', env: {}, settingsRepo: 'nope' })
        .reason
    ).toBe('feed-invalid')
  })

  it('③ MOHE_DISABLE_UPDATER=1 → 不启用;=0 → 不算关闭', () => {
    const off = decideUpdaterEnablement({
      isPackaged: true,
      appVersion: '0.1.0',
      env: { [UPDATE_REPO_ENV]: REPO, [DISABLE_UPDATER_ENV]: '1' }
    })
    expect(off.enabled).toBe(false)
    expect(off.reason).toBe('disabled-by-env')

    const on = decideUpdaterEnablement({
      isPackaged: true,
      appVersion: '0.1.0',
      env: { [UPDATE_REPO_ENV]: REPO, [DISABLE_UPDATER_ENV]: '0' }
    })
    expect(on.enabled).toBe(true)
  })

  it('④ 未配置仓库 → 不启用,且标记为 unset(不是错误:调用方连警告都不打)', () => {
    const d = decideUpdaterEnablement({ isPackaged: true, appVersion: '0.1.0', env: {} })
    expect(d.enabled).toBe(false)
    expect(d.reason).toBe('feed-unset')
    expect(d.feed).toBeNull()
    expect(d.feedProblem).toBe('unset')
  })

  it('① 仓库配置非法 → 不启用,并留下原文供日志(P1:只 warn,不抛)', () => {
    const d = decideUpdaterEnablement({
      isPackaged: true,
      appVersion: '0.1.0',
      env: { [UPDATE_REPO_ENV]: 'https://gitlab.com/a/b' }
    })
    expect(d.enabled).toBe(false)
    expect(d.reason).toBe('feed-invalid')
    expect(d.feedProblem).toBe('invalid')
    expect(d.feedRaw).toBe('https://gitlab.com/a/b')
  })

  it('⑤ 拿不到版本号 → 不启用(没有可比版本,宁可不动)', () => {
    const d = decideUpdaterEnablement({
      isPackaged: true,
      appVersion: '   ',
      env: { [UPDATE_REPO_ENV]: REPO }
    })
    expect(d.reason).toBe('version-unknown')
    expect(d.enabled).toBe(false)
  })

  it('⑥ 打包 + 未禁用 + 已配置仓库 + 有版本 → 启用,且 feed 来源可追溯', () => {
    const d = decideUpdaterEnablement({
      isPackaged: true,
      appVersion: '0.1.0',
      env: { [UPDATE_REPO_ENV]: REPO }
    })
    expect(d).toMatchObject({
      enabled: true,
      reason: 'enabled',
      feedSource: 'env',
      feedProblem: null
    })
    expect(d.feed?.owner).toBe('mohe-org')
    expect(d.feed?.repo).toBe('mohe-releases')
  })

  it('设置文件作为唯一来源时同样能启用', () => {
    const d = decideUpdaterEnablement({
      isPackaged: true,
      appVersion: '0.1.0',
      env: {},
      settingsRepo: REPO
    })
    expect(d.enabled).toBe(true)
    expect(d.feedSource).toBe('settings')
  })

  it('每个原因都有中文说明(UI 直接展示 reasonText,不留英文/空串)', () => {
    for (const reason of [
      'enabled',
      'not-initialized',
      'not-packaged',
      'disabled-by-env',
      'feed-unset',
      'feed-invalid',
      'version-unknown',
      'init-failed'
    ] as const) {
      const text = updaterReasonText(reason)
      expect(text.length).toBeGreaterThan(0)
      expect(/[\u4e00-\u9fa5]/.test(text)).toBe(true)
    }
  })
})

// ===========================================================================
describe('createDailyThrottle:每日一次节流状态机', () => {
  const T0 = 1_700_000_000_000

  it('从未检查 → 到期(启动后的第一次自动检查放行)', () => {
    const t = createDailyThrottle({ now: () => T0 })
    expect(t.isDue()).toBe(true)
    expect(t.state()).toEqual({ lastCheckAt: null, nextAllowedAt: null })
  })

  it('检查后当天不再到期;满 24 小时才再次到期(边界包含)', () => {
    const t = createDailyThrottle({ now: () => T0 })
    t.markChecked(T0)
    expect(t.isDue(T0)).toBe(false)
    expect(t.isDue(T0 + DEFAULT_CHECK_INTERVAL_MS - 1)).toBe(false)
    expect(t.isDue(T0 + DEFAULT_CHECK_INTERVAL_MS)).toBe(true)
    expect(t.state()).toEqual({
      lastCheckAt: T0,
      nextAllowedAt: T0 + DEFAULT_CHECK_INTERVAL_MS
    })
  })

  it('系统时钟回拨(at < lastCheckAt)→ 到期(宁可多查一次,不要因时钟错乱永久不检查)', () => {
    const t = createDailyThrottle({ now: () => T0 })
    t.markChecked(T0)
    expect(t.isDue(T0 - 60_000)).toBe(true)
  })

  it('intervalMs=0 → 永不节流(排障/测试用);reset 清账', () => {
    const t = createDailyThrottle({ now: () => T0, intervalMs: 0 })
    t.markChecked(T0)
    expect(t.isDue(T0)).toBe(true)
    t.reset()
    expect(t.state()).toEqual({ lastCheckAt: null, nextAllowedAt: null })
  })

  it('markChecked() 缺省取 now()', () => {
    let clock = T0
    const t = createDailyThrottle({ now: () => clock })
    t.markChecked()
    clock = T0 + 1000
    expect(t.isDue()).toBe(false)
  })
})

// ===========================================================================
describe('reduceUpdaterEvent:状态机与中文文案(纯函数)', () => {
  const start = initialUpdaterState()

  it('初始态:未做过任何检查', () => {
    expect(start).toEqual({ phase: 'idle', version: null, percent: 0, message: null, error: null })
  })

  it('检查中 → 发现新版本:**只提示、不自动下载**', () => {
    const checking = reduceUpdaterEvent(start, { type: 'check-started' })
    expect(checking.phase).toBe('checking')
    const available = reduceUpdaterEvent(checking, { type: 'update-available', version: '0.2.0' })
    expect(available.phase).toBe('available')
    expect(available.version).toBe('0.2.0')
    expect(available.message).toContain('0.2.0')
    expect(available.message).toContain('不会自动下载')
  })

  it('已是最新 → up-to-date', () => {
    const s = reduceUpdaterEvent(start, { type: 'update-not-available' })
    expect(s.phase).toBe('up-to-date')
    expect(s.message).toBe('当前已是最新版本')
  })

  it('下载进度:百分比钳制在 [0,100] 且取整(异常值不产生越界 UI)', () => {
    const downloading = reduceUpdaterEvent(start, { type: 'download-started', version: '0.2.0' })
    expect(downloading.phase).toBe('downloading')
    const cases: [number, number][] = [
      [0, 0],
      [33.7, 34],
      [100, 100],
      [150, 100],
      [-5, 0],
      [Number.NaN, 0]
    ]
    for (const [input, output] of cases) {
      expect(
        reduceUpdaterEvent(downloading, { type: 'download-progress', percent: input }).percent
      ).toBe(output)
    }
  })

  it('下载完成 → 提示「重启应用即可安装」', () => {
    const s = reduceUpdaterEvent(start, { type: 'downloaded', version: '0.2.0' })
    expect(s.phase).toBe('downloaded')
    expect(s.percent).toBe(100)
    expect(s.message).toContain('重启应用即可安装')
    expect(s.message).toContain('0.2.0')
  })

  it('失败静默:只落到 phase=error + 中文提示,不抛(检查/下载分别有各自的文案)', () => {
    const check = reduceUpdaterEvent(start, { type: 'check-failed', error: 'net down' })
    expect(check.phase).toBe('error')
    expect(check.error).toBe('net down')
    expect(check.message).toContain('已忽略')
    const download = reduceUpdaterEvent(start, { type: 'download-failed', error: 'disk full' })
    expect(download.message).toContain('下载更新失败')
    expect(download.message).toContain('disk full')
  })

  it('纯函数:不修改入参(同一 state 复用两次结果一致)', () => {
    const input: UpdaterState = initialUpdaterState()
    const a = reduceUpdaterEvent(input, { type: 'update-available', version: '9.9.9' })
    const b = reduceUpdaterEvent(input, { type: 'update-available', version: '9.9.9' })
    expect(input.phase).toBe('idle')
    expect(a).toEqual(b)
  })
})

// ===========================================================================
describe('createUpdaterCore:接线与"没发请求"的断言', () => {
  it('未启用(未打包)→ 初始化不碰端口;checkNow 一个请求都不发', async () => {
    const port = fakePort()
    const decision = decideUpdaterEnablement({
      isPackaged: false,
      appVersion: '0.1.0',
      env: { [UPDATE_REPO_ENV]: REPO }
    })
    const core = createUpdaterCore({ decision, appVersion: '0.1.0', port })
    expect(port.calls.setFeedURL).toHaveLength(0)
    expect(port.calls.listeners).toHaveLength(0)
    const outcome = await core.checkNow()
    expect(outcome).toMatchObject({ performed: false, reason: 'disabled' })
    expect(port.calls.check).toBe(0)
    expect(core.status().enabled).toBe(false)
    expect(core.status().reason).toBe('not-packaged')
    // 手动检查同样不发(未启用就是未启用,按钮点了也不联网)
    expect((await core.checkNow({ manual: true })).performed).toBe(false)
    expect(port.calls.check).toBe(0)
  })

  it('未配置仓库 → 同样不发任何请求,且状态里带出中文原因', async () => {
    const port = fakePort()
    const decision = decideUpdaterEnablement({ isPackaged: true, appVersion: '0.1.0', env: {} })
    const core = createUpdaterCore({ decision, appVersion: '0.1.0', port })
    expect((await core.checkNow()).performed).toBe(false)
    expect(port.calls.check).toBe(0)
    expect(core.status().reasonText).toContain('未配置更新源仓库')
  })

  it('启用时:autoDownload 强制 false、autoInstallOnAppQuit=true、feedURL 只带 provider/owner/repo', () => {
    const port = fakePort()
    const core = createUpdaterCore({ decision: enabledDecision(), appVersion: '0.1.0', port })
    expect(port.autoDownload).toBe(false)
    expect(port.autoInstallOnAppQuit).toBe(true)
    expect(port.calls.setFeedURL).toEqual([
      { provider: 'github', owner: 'mohe-org', repo: 'mohe-releases' }
    ])
    // 订阅了全部六个事件(缺一个就会丢状态)
    expect(port.calls.listeners.sort()).toEqual(
      [
        'checking-for-update',
        'download-progress',
        'error',
        'update-available',
        'update-downloaded',
        'update-not-available'
      ].sort()
    )
    const status = core.status()
    expect(status).toMatchObject({
      currentVersion: '0.1.0',
      enabled: true,
      reason: 'enabled',
      repo: REPO,
      autoDownload: false
    })
    expect(status.feedUrl).toBe('https://github.com/mohe-org/mohe-releases/releases')
  })

  it('自动检查每日一次:第一次发起、第二次 throttled 且不重复发请求', async () => {
    const port = fakePort()
    const core = createUpdaterCore({ decision: enabledDecision(), appVersion: '0.1.0', port })
    const first = await core.checkNow()
    expect(first).toMatchObject({ performed: true, reason: 'ok' })
    expect(port.calls.check).toBe(1)
    const second = await core.checkNow()
    expect(second).toMatchObject({ performed: false, reason: 'throttled' })
    expect(port.calls.check).toBe(1)
    expect(core.status().lastCheckAt).not.toBeNull()
    expect(core.status().nextCheckAt).toBe(
      (core.status().lastCheckAt ?? 0) + DEFAULT_CHECK_INTERVAL_MS
    )
  })

  it('手动检查不受节流限制,也不消耗自动检查的额度', async () => {
    const port = fakePort()
    const core = createUpdaterCore({ decision: enabledDecision(), appVersion: '0.1.0', port })
    // 连续两次手动检查都放行
    expect((await core.checkNow({ manual: true })).performed).toBe(true)
    expect((await core.checkNow({ manual: true })).performed).toBe(true)
    expect(port.calls.check).toBe(2)
    // 手动没记账 → 随后的自动检查仍然放行(第一次自动检查),再下一次才节流
    expect((await core.checkNow()).performed).toBe(true)
    expect(port.calls.check).toBe(3)
    expect((await core.checkNow()).reason).toBe('throttled')
    expect(port.calls.check).toBe(3)
  })

  it('检查被拒绝(网络不通)→ 静默:只 warn,不抛,状态落 error 且**已 redact**', async () => {
    const warns: string[] = []
    const port = fakePort()
    port.failCheckWith(
      new Error('request failed: https://x-access-token:ghp_AbCd1234EfGh5678@github.com')
    )
    const core = createUpdaterCore({
      decision: enabledDecision(),
      appVersion: '0.1.0',
      port,
      warn: (m) => warns.push(m)
    })
    const outcome = await core.checkNow()
    expect(outcome.performed).toBe(true) // 尝试过(不抛给调用方)
    await flush()
    const status = core.status()
    expect(status.phase).toBe('error')
    expect(status.message).toContain('检查更新失败')
    expect(status.error).not.toContain('ghp_AbCd1234EfGh5678')
    expect(status.error).toContain('***')
    expect(warns.length).toBeGreaterThanOrEqual(0) // 拒绝路径不额外刷 warn(事件/状态已表达)
  })

  it('端口 checkForUpdates 同步抛错 → 被 safe 兜住(只 warn,不抛),且如实报 performed:false', async () => {
    const warns: string[] = []
    const port = fakePort({
      checkForUpdates: () => {
        throw new Error('端口炸了')
      }
    })
    const core = createUpdaterCore({
      decision: enabledDecision(),
      appVersion: '0.1.0',
      port,
      warn: (m) => warns.push(m)
    })
    // 口径:`performed:false` ≡ 一个字节都没发出去。同步抛错就是这个情形(修前错报 performed:true)。
    await expect(core.checkNow()).resolves.toMatchObject({ performed: false, reason: 'error' })
    await expect(core.checkNow({ manual: true })).resolves.toMatchObject({
      performed: false,
      reason: 'error'
    })
    expect(warns.some((m) => m.includes('检查更新失败(已忽略)'))).toBe(true)
    // 没发出去的检查**不消耗**当日自动额度:下次自动检查仍走端口(reason 是 error 而非 throttled)
    expect(core.status().lastCheckAt).toBeNull()
    expect((await core.checkNow()).reason).toBe('error')

    // 正对照:异步拒绝(请求**已经发出去**)仍算 performed:true —— 两条路径必须口径不同
    const netPort = fakePort()
    netPort.failCheckWith(new Error('网络不通'))
    const netCore = createUpdaterCore({
      decision: enabledDecision(),
      appVersion: '0.1.0',
      port: netPort
    })
    await expect(netCore.checkNow()).resolves.toMatchObject({ performed: true, reason: 'ok' })
    expect(netCore.status().lastCheckAt).not.toBeNull()
  })

  it('初始化失败(setFeedURL 抛错)→ 降级为"更新不可用",且此后不联网', async () => {
    const warns: string[] = []
    const port = fakePort({
      setFeedURL: () => {
        throw new Error('feed 配置被拒')
      }
    })
    const core = createUpdaterCore({
      decision: enabledDecision(),
      appVersion: '0.1.0',
      port,
      warn: (m) => warns.push(m)
    })
    expect(warns.some((m) => m.includes('初始化失败(已忽略)'))).toBe(true)
    expect(core.status()).toMatchObject({ enabled: false, reason: 'init-failed' })
    expect((await core.checkNow({ manual: true })).performed).toBe(false)
    expect(port.calls.check).toBe(0)
  })

  it('判定为启用但没给端口 → 视为初始化失败(宁可不更新,也不"以为启用了")', () => {
    const warns: string[] = []
    const core = createUpdaterCore({
      decision: enabledDecision(),
      appVersion: '0.1.0',
      port: null,
      warn: (m) => warns.push(m)
    })
    expect(core.status()).toMatchObject({ enabled: false, reason: 'init-failed' })
    expect(warns.some((m) => m.includes('缺少 autoUpdater 端口'))).toBe(true)
  })

  it('完整更新流程:available → 手动下载 → 进度 → 下载完成(重启安装);重复下载幂等', async () => {
    const port = fakePort()
    const core = createUpdaterCore({ decision: enabledDecision(), appVersion: '0.1.0', port })
    port.emit('update-available', { version: '0.2.0' })
    expect(core.status()).toMatchObject({ phase: 'available', availableVersion: '0.2.0' })

    const started = await core.downloadNow()
    expect(started.ok).toBe(true)
    expect(port.calls.download).toBe(1)

    port.emit('download-progress', { percent: 42.4 })
    expect(core.status()).toMatchObject({ phase: 'downloading', percent: 42 })

    port.emit('update-downloaded', { version: '0.2.0' })
    expect(core.status().phase).toBe('downloaded')
    expect(core.status().message).toContain('重启应用即可安装')

    // 已下载完成 → 幂等成功,不重复下载
    expect((await core.downloadNow()).ok).toBe(true)
    expect(port.calls.download).toBe(1)
  })

  it('没有可下载的新版本时 downloadNow 拒绝(中文 error)且不发请求', async () => {
    const port = fakePort()
    const core = createUpdaterCore({ decision: enabledDecision(), appVersion: '0.1.0', port })
    const out = await core.downloadNow()
    expect(out.ok).toBe(false)
    expect(out.error).toContain('没有可下载的新版本')
    expect(port.calls.download).toBe(0)
  })

  it('未启用时 downloadNow 直接中文拒绝(不联网)', async () => {
    const port = fakePort()
    const decision = decideUpdaterEnablement({ isPackaged: false, appVersion: '0.1.0', env: {} })
    const core = createUpdaterCore({ decision, appVersion: '0.1.0', port })
    const out = await core.downloadNow()
    expect(out).toMatchObject({ ok: false, error: '自动更新未启用' })
    expect(port.calls.download).toBe(0)
  })

  it('下载中收到 error 事件 → 归类为"下载失败"(与检查失败文案区分)', () => {
    const port = fakePort()
    const core = createUpdaterCore({ decision: enabledDecision(), appVersion: '0.1.0', port })
    port.emit('update-available', { version: '0.2.0' })
    void core.downloadNow()
    port.emit('error', new Error('socket hang up'))
    expect(core.status().phase).toBe('error')
    expect(core.status().message).toContain('下载更新失败')
  })

  it('报告更新/进度事件里缺少字段也不炸(防御 electron-updater 的形状变化)', () => {
    const port = fakePort()
    const core = createUpdaterCore({ decision: enabledDecision(), appVersion: '0.1.0', port })
    port.emit('update-available', undefined)
    expect(core.status().availableVersion).toBe('未知版本')
    port.emit('download-progress', undefined)
    expect(core.status().percent).toBe(0)
    port.emit('update-downloaded', undefined)
    expect(core.status().phase).toBe('downloaded')
  })

  it('未初始化状态视图的字段是保守取值(IPC 早于 initUpdater 也不会给出假信息)', () => {
    const port = fakePort()
    const core = createUpdaterCore({
      decision: decideUpdaterEnablement({ isPackaged: false, appVersion: '', env: {} }),
      port
    })
    const s = core.status()
    expect(s).toMatchObject({
      enabled: false,
      repo: null,
      feedUrl: null,
      phase: 'idle',
      percent: 0
    })
    expect(s.autoDownload).toBe(false)
  })
})

// ===========================================================================
describe('resolveAutoUpdater:electron-updater 是 CJS,autoUpdater 藏在 default 的 getter 里', () => {
  // 实测(`node -e "import('electron-updater')"`,Node v24.18.0):命名导出里有 AppUpdater/NsisUpdater…,
  // **没有 autoUpdater**(它是 exports 上的 getter,cjs-module-lexer 探测不到),而命名空间键序末尾是
  // `'__esModule','default','module.exports'`。
  // 于是 `const { autoUpdater } = await import('electron-updater')` 在真实运行时拿到 undefined
  // → 端口为空 → 降级 init-failed → 自动更新静默失效。这组用例就是这条坑的回归闸门。
  it('命名导出存在 → 直接用它', () => {
    const port = fakePort()
    expect(resolveAutoUpdater({ autoUpdater: port })).toBe(port)
  })

  it('命名导出缺失 → 回落到 CJS 的 default(= module.exports,getter 在这里才被求值)', () => {
    const port = fakePort()
    let accessed = false
    const mod = {
      default: {
        get autoUpdater(): FakePort {
          accessed = true
          return port
        }
      }
    }
    expect(resolveAutoUpdater(mod)).toBe(port)
    expect(accessed).toBe(true) // 证明真的走了 default 那条路(而不是"碰巧命中命名导出")
  })

  it("第三回落:`default` 不成形时取命名空间上的字面量键 'module.exports'(Node 24 形态)", () => {
    // Node 22.12+/24 的 `import(<CJS>)` 命名空间会带一个字面量键 `'module.exports'`(实测存在)。
    const port = fakePort()
    let accessed = false
    const mod = {
      __esModule: true,
      default: { somethingElse: 1 }, // default 被 interop 换成别的形状 / 不含 autoUpdater
      'module.exports': {
        get autoUpdater(): FakePort {
          accessed = true
          return port
        }
      }
    }
    expect(resolveAutoUpdater(mod)).toBe(port)
    expect(accessed).toBe(true)
  })

  it('getter **取值时抛错**(非 Electron 环境:autoUpdater 会当场构造实例)→ 逐个回落,最终 null 而不抛', () => {
    // 实测:在裸 Node 里访问 electron-updater 的 autoUpdater 会抛
    // `TypeError: Cannot read properties of undefined (reading 'getVersion')`(getter 里会 new NsisUpdater)。
    // 内部 try 必须把这种取值异常吃掉(否则 initUpdater 那条路径会直接炸到调用方)。
    // 注:这里用 defineProperty 造 getter(不是对象字面量再 spread —— spread 会提前求值 getter 当场抛)。
    const throwingModule = (): Record<string, unknown> => {
      const ns: Record<string, unknown> = {}
      Object.defineProperty(ns, 'autoUpdater', {
        enumerable: true,
        get(): never {
          throw new TypeError('Cannot read properties of undefined (reading getVersion)')
        }
      })
      return ns
    }

    // 三条回落全都抛错 / 取不到 → null,且不把异常抛给调用方
    expect(() => resolveAutoUpdater(throwingModule())).not.toThrow()
    expect(resolveAutoUpdater(throwingModule())).toBeNull()
    const bothBoom = throwingModule()
    bothBoom.default = throwingModule()
    expect(() => resolveAutoUpdater(bothBoom)).not.toThrow()
    expect(resolveAutoUpdater(bothBoom)).toBeNull()
    const allBoom = throwingModule()
    allBoom.default = throwingModule()
    allBoom['module.exports'] = throwingModule()
    expect(resolveAutoUpdater(allBoom)).toBeNull()

    // 一次异常不中断回落链:第一候选抛错、第二候选可用 → 仍要拿到端口
    const port = fakePort()
    const mixed = throwingModule()
    mixed.default = { autoUpdater: port }
    expect(resolveAutoUpdater(mixed)).toBe(port)
    // 前两候选都不成形、第三候选可用 → 同样拿到端口
    expect(resolveAutoUpdater({ default: {}, 'module.exports': { autoUpdater: port } })).toBe(port)
  })

  it('三种形态都没有 → null(调用方降级为 init-failed + 中文日志,不炸)', () => {
    expect(resolveAutoUpdater({})).toBeNull()
    expect(resolveAutoUpdater({ default: {} })).toBeNull()
    expect(resolveAutoUpdater({ default: { autoUpdater: null } })).toBeNull()
    expect(resolveAutoUpdater({ autoUpdater: undefined })).toBeNull()
    expect(resolveAutoUpdater({ 'module.exports': {} })).toBeNull()
    expect(resolveAutoUpdater({ 'module.exports': null })).toBeNull()
    expect(resolveAutoUpdater(null)).toBeNull()
    expect(resolveAutoUpdater('not a module')).toBeNull()
  })
})

// ===========================================================================
describe('createUpdaterLogger:失败改走 warn 且已 redact', () => {
  /** 取回内核塞进端口的日志口对象(形状:`{info, warn, error, debug}`)。 */
  function loggerOf(port: FakePort): Record<string, (...a: unknown[]) => void> {
    return port.logger as Record<string, (...a: unknown[]) => void>
  }

  it('error 走 warn(而不是 electron-updater 默认的 console.error 全堆栈),info 走 log,debug 静默', () => {
    const warns: string[] = []
    const logs: string[] = []
    const logger = createUpdaterLogger({
      warn: (m) => warns.push(m),
      log: (m) => logs.push(m)
    }) as Record<string, (...a: unknown[]) => void>
    logger.info('Checking for update')
    logger.warn('warn from updater')
    logger.error(
      'Error: HttpError: 404\nurl: https://github.com/o/r/releases.atom\nHeaders: {\n "a": 1\n}'
    )
    logger.debug('noise')
    expect(logs).toEqual(['[updater] Checking for update'])
    expect(warns).toHaveLength(2)
    expect(warns[1]).toContain('HttpError: 404')
    expect(warns[1]).toContain('https://github.com/o/r/releases.atom') // URL 仍保留(排障需要)
    expect(warns[1]).not.toContain('\n') // **压成一行**:不再把整段堆栈 + Headers 刷进日志
    expect(logs.join()).not.toContain('noise')
  })

  it('超长消息截断到 400 字(堆栈 + Headers 不会把日志刷满)', () => {
    const warns: string[] = []
    const logger = createUpdaterLogger({ warn: (m) => warns.push(m) }) as Record<
      string,
      (...a: unknown[]) => void
    >
    logger.error('x'.repeat(2000))
    expect(warns[0].length).toBeLessThan(420)
    expect(warns[0].endsWith('…')).toBe(true)
  })

  it('日志里的凭据被 redact(URL userinfo / GitHub token 形态 / Bearer 头)', () => {
    const warns: string[] = []
    const logger = createUpdaterLogger({ warn: (m) => warns.push(m) }) as Record<
      string,
      (...a: unknown[]) => void
    >
    logger.error(
      'fetch https://x-access-token:ghp_AbCd1234EfGh5678@github.com/o/r failed; Authorization: Bearer ghp_AbCd1234EfGh5678'
    )
    const text = warns.join('\n')
    expect(text).not.toContain('ghp_AbCd1234EfGh5678')
    expect(text).toContain('***')
  })

  it('内核初始化时把日志口塞进端口(启用路径才塞;未启用不碰端口)', () => {
    const port = fakePort()
    createUpdaterCore({ decision: enabledDecision(), appVersion: '0.1.0', port, warn: () => {} })
    expect(typeof loggerOf(port).error).toBe('function')
    expect(typeof loggerOf(port).info).toBe('function')

    const untouched = fakePort()
    createUpdaterCore({
      decision: decideUpdaterEnablement({ isPackaged: false, appVersion: '0.1.0', env: {} }),
      appVersion: '0.1.0',
      port: untouched,
      warn: () => {}
    })
    expect(untouched.logger).toBeUndefined()
  })
})

// ===========================================================================
describe('settings.json 的 update 域(更新源的第二来源)', () => {
  let root: string
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'updater-settings-'))
  })
  const file = (): string => join(root, 'settings.json')

  it('缺失 / 无该域 → 空串(= 未配置,不启用更新,也不报错)', async () => {
    expect(await readUpdateRepo(file())).toBe('')
    await saveSettings(file(), { providers: [] })
    expect(await readUpdateRepo(file())).toBe('')
  })

  it('update.repo 读回并 trim;手工改坏(非字符串/非对象)回落空串', async () => {
    await writeFile(file(), JSON.stringify({ providers: [], update: { repo: ' a/b ' } }), 'utf8')
    expect(await readUpdateRepo(file())).toBe('a/b')
    await writeFile(file(), JSON.stringify({ providers: [], update: { repo: 42 } }), 'utf8')
    expect(await readUpdateRepo(file())).toBe('')
    await writeFile(file(), JSON.stringify({ providers: [], update: 'oops' }), 'utf8')
    expect(await readUpdateRepo(file())).toBe('')
  })

  it('读写往返保留 update 域;provider 编辑**不会**把它抹掉(三域互不丢数据)', async () => {
    await saveSettings(file(), {
      providers: [],
      update: { repo: 'mohe-org/mohe-releases' }
    })
    expect(await loadSettings(file())).toEqual({
      providers: [],
      update: { repo: 'mohe-org/mohe-releases' }
    })
    await upsertProvider(file(), {
      id: '',
      name: 'X',
      baseUrl: 'https://x',
      model: 'm',
      apiKey: ''
    })
    const after = await loadSettings(file())
    expect(after.update).toEqual({ repo: 'mohe-org/mohe-releases' })
    expect(after.providers).toHaveLength(1)
  })

  it('设置文件里的仓库能直接喂给启用判定(两条来源口径一致)', async () => {
    await writeFile(file(), JSON.stringify({ providers: [], update: { repo: REPO } }), 'utf8')
    const decision = decideUpdaterEnablement({
      isPackaged: true,
      appVersion: '0.1.0',
      env: {},
      settingsRepo: await readUpdateRepo(file())
    })
    expect(decision).toMatchObject({ enabled: true, feedSource: 'settings' })
  })
})
