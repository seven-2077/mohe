// 单实例策略(M4 Task 1 ⑤;评审 P1「并发实例同时迁移/写同一目录」修复)。
//
// **问题**:应用没有单实例约束时,用户可以启动两个实例同时指向同一个数据目录:
//   ① 两个实例各自持有编辑器状态,先后保存同一章 → 后写的覆盖先写的(静默丢稿);
//   ② 更危险的是**迁移**:两个实例可能同时对同一对目录做「复制 → 改名」,互相踩出半成品;
//   ③ Chromium 的 userData(缓存/会话)被两个进程同时使用本身也不受支持。
//
// **对策**:进程启动极早期(app.whenReady() 之前、注册任何 IPC 之前)调 `app.requestSingleInstanceLock()`:
//   - 拿到锁 → 正常启动,并监听 `second-instance`:把已有窗口从最小化恢复并聚焦(用户看得见的反馈);
//   - 拿不到锁 → 说明已有主实例在跑:**立即 app.quit()**,不注册 IPC、不建窗口、不做迁移、不写任何数据。
//
// 本文件只放"第二实例把主实例窗口拉到前台"这段**纯逻辑**(窗口对象按最小接口注入,零 Electron 依赖
// → 可单测);`app.requestSingleInstanceLock()` 本身必须在 index.ts 的启动入口调用(见该文件注释)。
//
// M4 Task 2 评审 P1:**无窗口模式(`--headless`)下聚焦必须是 no-op** —— 见下面的 `FocusOptions`;
// 判定复用 `./headless` 的纯函数(与 index.ts 的启动判定同源),不另立一套口径。
//
// 残留边界(如实说明,见 Task 1 报告「担忧」):Electron 的单实例锁按其 ProcessSingleton 实现与
// **进程启动时**的 userData 路径绑定;迁移成功会 app.setPath 切到新目录 —— 若用户在"迁移完成但尚未
// 重启"的窗口里再启动一个实例,新实例按新目录取锁,可能与旧实例互不阻塞。窗口很窄(迁移成功后 UI
// 已明确要求立即重启),且**严格优于修复前**(此前完全没有单实例约束)。

import { isHeadlessRun } from './headless'

/** 聚焦所需的最小窗口接口(Electron 的 BrowserWindow 结构兼容;单测用假窗口)。 */
export interface FocusableWindow {
  isDestroyed(): boolean
  isMinimized(): boolean
  restore(): void
  focus(): void
}

/**
 * 聚焦调用的开关(M4 Task 2 评审 P1)。
 *
 * **为什么需要它**:无窗口模式(`--headless`)下窗口是"只在内存里存在"的,但 Electron 在 Windows 上
 * 对**不可见窗口**调 `focus()`(以及 `restore()`)会先把窗口 `Show` 出来 —— 一次 `second-instance`
 * 聚焦请求就能把本该永不可见的窗口弹到屏幕上,直接违反「禁止打开应用窗口」的硬约束。
 * 故无窗口模式下一律**不 restore、不 focus**(index.ts 的 `second-instance` 处理器另有显式分支)。
 */
export interface FocusOptions {
  /**
   * 无窗口模式:聚焦整体 no-op。
   * 缺省 = 按**当前进程**判定(`headless.isHeadlessRun(argv, env)`,与 index.ts 的启动判定同源)——
   * 即"无窗口模式下自动失效":调用方忘了传也不会把不可见窗口 Show 出来;
   * 显式传值只为单测(注入 true/false)与特殊调用点。
   */
  headless?: boolean
}

/** 本次聚焦是否应被抑制(纯函数:选项优先,缺省按当前进程的 `--headless` / `MOHE_HEADLESS` 判定)。 */
export function isFocusSuppressed(opts: FocusOptions = {}): boolean {
  return opts.headless ?? isHeadlessRun({ argv: process.argv, env: process.env })
}

/**
 * 选出应当被聚焦的窗口(纯函数):列表里第一个**未销毁**的窗口;没有 → null。
 * 语义:主实例有窗口就聚焦它;窗口已全部关闭(macOS 上 dock 点击等场景)则由调用方决定重建。
 */
export function pickFocusTarget<T extends FocusableWindow>(windows: readonly T[]): T | null {
  for (const win of windows) {
    if (!win.isDestroyed()) return win
  }
  return null
}

/**
 * 把主实例窗口拉到前台(第二实例启动时调用):最小化 → 先 restore,再 focus。
 * 返回是否真的操作了窗口(无可用窗口 → false,调用方只记日志、不报错);
 * **无窗口模式下恒返回 false 且一个窗口方法都不调**(见 `FocusOptions.headless` —— P1)。
 */
export function focusPrimaryWindow<T extends FocusableWindow>(
  windows: readonly T[],
  opts: FocusOptions = {}
): boolean {
  // M4 Task 2 评审 P1:无窗口模式 = 整体 no-op **在最前面**(先于 pickFocusTarget / restore / focus),
  // 故不存在"先 restore 再发现不该聚焦"的窗口 —— Windows 上那一步就已经把窗口 Show 出来了。
  if (isFocusSuppressed(opts)) return false
  const target = pickFocusTarget(windows)
  if (target === null) return false
  if (target.isMinimized()) target.restore()
  target.focus()
  return true
}
