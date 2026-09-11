// singleInstance.ts 单测(M4 Task 1 ⑤;评审 P1「并发实例同时迁移/写同一目录」修复)。
//
// 可测部分是"第二实例启动时把主实例窗口拉到前台"的策略(纯逻辑,窗口按最小接口注入):
// - 取第一个未销毁窗口(跳过已销毁的);
// - 目标窗口最小化时先 restore 再 focus;
// - 没有可用窗口 → 返回 false 且不碰任何窗口(主实例没窗口时不报错);
// - 空窗口列表 → false;
// - **M4 Task 2 评审 P1:无窗口模式(`--headless`)下聚焦整体 no-op** —— 不调 restore、不调 focus
//   (Windows 上对不可见窗口 focus 会先 Show,违反「禁止打开窗口」的硬约束);
//   缺省判定读当前进程的开关(注入 true/false 覆盖,便于单测)。
// 注:`app.requestSingleInstanceLock()` 本身必须在启动入口(index.ts)调用,属 Electron 运行时行为,
// 不在单测范围内(见 task-1-report.md「未做 GUI 冒烟」说明;index.ts 的 headless 分支由 `pnpm smoke`
// 的第二实例断言端到端覆盖 —— 第二实例被忽略聚焦时主进程日志里有 `[headless] 忽略 second-instance`)。
import { afterEach, describe, expect, it, vi } from 'vitest'
import { focusPrimaryWindow, isFocusSuppressed, pickFocusTarget } from '../singleInstance'

/** 假窗口:记录 restore/focus 调用顺序,便于断言。 */
function fakeWindow(opts: { destroyed?: boolean; minimized?: boolean } = {}): {
  isDestroyed(): boolean
  isMinimized(): boolean
  restore(): void
  focus(): void
  calls: string[]
} {
  const calls: string[] = []
  return {
    calls,
    isDestroyed: () => opts.destroyed === true,
    isMinimized: () => opts.minimized === true,
    restore: () => calls.push('restore'),
    focus: () => calls.push('focus')
  }
}

describe('单实例:第二实例聚焦主实例窗口', () => {
  it('pickFocusTarget 跳过已销毁窗口,取第一个可用的', () => {
    const dead = fakeWindow({ destroyed: true })
    const alive = fakeWindow()
    expect(pickFocusTarget([dead, alive])).toBe(alive)
    expect(pickFocusTarget([])).toBeNull()
    expect(pickFocusTarget([dead])).toBeNull()
  })

  it('focusPrimaryWindow:普通窗口直接 focus', () => {
    const win = fakeWindow()
    expect(focusPrimaryWindow([win])).toBe(true)
    expect(win.calls).toEqual(['focus'])
  })

  it('focusPrimaryWindow:最小化窗口先 restore 再 focus', () => {
    const win = fakeWindow({ minimized: true })
    expect(focusPrimaryWindow([win])).toBe(true)
    expect(win.calls).toEqual(['restore', 'focus'])
  })

  it('focusPrimaryWindow:没有可用窗口 → false,且不碰任何窗口', () => {
    const dead = fakeWindow({ destroyed: true })
    expect(focusPrimaryWindow([dead])).toBe(false)
    expect(dead.calls).toEqual([])
    expect(focusPrimaryWindow([])).toBe(false)
  })
})

// ---- M4 Task 2 评审 P1:无窗口模式下的聚焦保护 --------------------------------
describe('单实例:无窗口模式(headless)禁止聚焦', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('headless 下普通窗口:false 且**零调用**(不 focus)', () => {
    const win = fakeWindow()
    expect(focusPrimaryWindow([win], { headless: true })).toBe(false)
    expect(win.calls).toEqual([])
  })

  it('headless 下最小化窗口:false 且**不 restore**(restore 在 Windows 上会先把窗口 Show 出来)', () => {
    const win = fakeWindow({ minimized: true })
    expect(focusPrimaryWindow([win], { headless: true })).toBe(false)
    expect(win.calls).toEqual([])
  })

  it('headless 下多窗口:一个都不碰(不是"跳过第一个再试下一个")', () => {
    const a = fakeWindow({ minimized: true })
    const b = fakeWindow()
    expect(focusPrimaryWindow([a, b], { headless: true })).toBe(false)
    expect(a.calls).toEqual([])
    expect(b.calls).toEqual([])
  })

  it('显式 headless:false 仍按原语义聚焦(选项可覆盖 → 有窗口启动不受影响)', () => {
    const win = fakeWindow({ minimized: true })
    expect(focusPrimaryWindow([win], { headless: false })).toBe(true)
    expect(win.calls).toEqual(['restore', 'focus'])
  })

  it('缺省判定读当前进程开关:MOHE_HEADLESS=1 时**不传选项**也一律不聚焦', () => {
    vi.stubEnv('MOHE_HEADLESS', '1')
    expect(isFocusSuppressed()).toBe(true)
    const win = fakeWindow({ minimized: true })
    expect(focusPrimaryWindow([win])).toBe(false)
    expect(win.calls).toEqual([])

    vi.stubEnv('MOHE_HEADLESS', '')
    expect(isFocusSuppressed()).toBe(false)
    const win2 = fakeWindow()
    expect(focusPrimaryWindow([win2])).toBe(true)
    expect(win2.calls).toEqual(['focus'])
  })
})
