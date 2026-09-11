// headless.ts 单测(M4 Task 2):无窗口模式(--headless / MOHE_HEADLESS=1)的判定口径。
//
// 这是「禁止开窗」硬约束的技术底座,判定必须**可预测且偏保守**:
// - 裸 `--headless` 开;`--headless=true|1|yes|on` 开;
// - `--headless=false|0|no|off` 显式关;取值不认识(`--headless=maybe`)不猜(按关,退回有窗口);
// - `MOHE_HEADLESS` 同真值表;空串/未设置 → 关;
// - 两个入口分别生效,任一为真即无窗口(冲突时偏"开",绝不"以为关了其实开了窗");
// - 同一开关出现多次以**最后一个**可识别取值为准(命令行惯例)。
// 注:真正"不显示窗口"的行为属 Electron 运行时(BrowserWindow show:false + 不调 show()),
// 由 index.ts 承载,单测不覆盖 —— 真机证据见 scripts/smoke-headless.mjs。
import { describe, expect, it } from 'vitest'
import {
  HEADLESS_ENV,
  HEADLESS_FLAG,
  headlessFromArgv,
  headlessFromEnv,
  isHeadlessRun
} from '../headless'

/** 组装一次启动判定输入(默认两者都不给 = 正常有窗口启动)。 */
function run(argv: readonly string[], env: Record<string, string | undefined> = {}): boolean {
  return isHeadlessRun({ argv, env })
}

describe('常量口径:开关名与环境变量名固定', () => {
  it('--headless 与 MOHE_HEADLESS(计划约定,改了要同步脚本与文档)', () => {
    expect(HEADLESS_FLAG).toBe('--headless')
    expect(HEADLESS_ENV).toBe('MOHE_HEADLESS')
  })
})

describe('headlessFromArgv:命令行开关', () => {
  it('裸 --headless 开;出现在任意位置都算(electron . 之后的用户参数)', () => {
    expect(headlessFromArgv(['electron', '.', '--headless'])).toBe(true)
    expect(headlessFromArgv(['--headless', '--remote-debugging-port=9222'])).toBe(true)
  })

  it('没有该开关 → 关(普通启动仍然有窗口)', () => {
    expect(headlessFromArgv(['electron', '.'])).toBe(false)
    expect(headlessFromArgv([])).toBe(false)
  })

  it('--headless=<真值表> 开(大小写不敏感)', () => {
    for (const v of ['1', 'true', 'TRUE', 'yes', 'On']) {
      expect(headlessFromArgv([`--headless=${v}`])).toBe(true)
    }
  })

  it('--headless=<假值表> 显式关(便于脚本复用同一条命令行)', () => {
    for (const v of ['0', 'false', 'False', 'no', 'off']) {
      expect(headlessFromArgv([`--headless=${v}`])).toBe(false)
    }
  })

  it('取值不认识 → 不猜(按关处理)且不影响同命令行里的裸开关判定', () => {
    expect(headlessFromArgv(['--headless=maybe'])).toBe(false)
    expect(headlessFromArgv(['--headless', '--headless=maybe'])).toBe(true)
  })

  it('同一开关多次出现:以最后一个可识别取值为准(后者覆盖前者)', () => {
    expect(headlessFromArgv(['--headless', '--headless=false'])).toBe(false)
    expect(headlessFromArgv(['--headless=false', '--headless'])).toBe(true)
    // 不可识别的取值**不**改变已有结论(它不是一次有效覆盖)
    expect(headlessFromArgv(['--headless=false', '--headless=maybe'])).toBe(false)
  })

  it('近似但不同的开关名不误判(--headless-extra / --no-headless)', () => {
    expect(headlessFromArgv(['--headless-extra'])).toBe(false)
    expect(headlessFromArgv(['--no-headless'])).toBe(false)
    expect(headlessFromArgv(['x--headless'])).toBe(false)
  })
})

describe('headlessFromEnv:环境变量入口', () => {
  it('MOHE_HEADLESS=1/true/on(大小写与空白容错)开', () => {
    expect(headlessFromEnv({ MOHE_HEADLESS: '1' })).toBe(true)
    expect(headlessFromEnv({ MOHE_HEADLESS: ' true ' })).toBe(true)
    expect(headlessFromEnv({ MOHE_HEADLESS: 'ON' })).toBe(true)
  })

  it('未设置 / 空串 / false 值 / 不认识的取值 → 关', () => {
    expect(headlessFromEnv({})).toBe(false)
    expect(headlessFromEnv({ MOHE_HEADLESS: '' })).toBe(false)
    expect(headlessFromEnv({ MOHE_HEADLESS: '   ' })).toBe(false)
    expect(headlessFromEnv({ MOHE_HEADLESS: '0' })).toBe(false)
    expect(headlessFromEnv({ MOHE_HEADLESS: 'maybe' })).toBe(false)
  })

  it('环境变量名大小写敏感(只认 MOHE_HEADLESS,不认小写变体)', () => {
    expect(headlessFromEnv({ mohe_headless: '1' })).toBe(false)
  })
})

describe('isHeadlessRun:两个入口的合成', () => {
  it('任一入口为真 → 无窗口模式', () => {
    expect(run(['electron', '.', '--headless'])).toBe(true)
    expect(run(['electron', '.'], { MOHE_HEADLESS: '1' })).toBe(true)
    expect(run([], {})).toBe(false)
  })

  it('两入口冲突时偏「开」:命令行 --headless=false 只否掉命令行那一票,环境变量仍可开', () => {
    expect(run(['--headless=false'], { MOHE_HEADLESS: '1' })).toBe(true)
    expect(run(['--headless=false'], { MOHE_HEADLESS: '0' })).toBe(false)
  })
})
