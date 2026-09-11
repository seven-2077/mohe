/**
 * 应用内确认服务(T10-A):以 Promise 承接「是否继续」的异步确认,
 * 取代 window.confirm。Electron `sandbox: true` 下 window.confirm 走
 * 系统原生对话框,CDP `Page.javascriptDialogOpening` 不派发 → 自动化无法应答、
 * 手动弹窗易挂起;改为渲染层 Modal(ConfirmHost 在 App 根部挂载一次订阅本服务,
 * 见 components/ConfirmDialog.tsx)后,DOM 可断言可点击,手动语义不变:
 * 确认=true(继续),取消=false(保留)。
 *
 * 使用:调用方(任意组件或 hook)直接 `const ok = await askConfirm({...})`,
 * 无需在调用组件内再维护 open/msg 状态;同一时刻至多一个未决确认,
 * 新 ask 会先以 false 关闭上一个(防御性,正常交互不会重叠)。
 */

export interface ConfirmAsk {
  /** 弹窗标题(默认「确认」)。 */
  title?: string
  /** 正文说明。 */
  message: string
  /** 确认按钮文案(默认「确定」)。 */
  confirmText?: string
  /** 取消按钮文案(默认「取消」)。 */
  cancelText?: string
  /** 危险操作样式(确认按钮红色,默认 false)。 */
  danger?: boolean
}

interface PendingConfirm extends ConfirmAsk {
  resolve: (ok: boolean) => void
}

let pending: PendingConfirm | null = null
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

/** 弹出一个确认,用户应答前 resolve 的 Promise 挂起;取消=false,确认=true。 */
export function askConfirm(ask: ConfirmAsk): Promise<boolean> {
  if (pending !== null) {
    // 并发防御:正常交互同一时刻只有一个未决确认;若出现则旧请求按「取消」关闭
    pending.resolve(false)
    pending = null
  }
  return new Promise<boolean>((resolve) => {
    pending = {
      title: ask.title ?? '确认',
      message: ask.message,
      confirmText: ask.confirmText ?? '确定',
      cancelText: ask.cancelText ?? '取消',
      danger: ask.danger ?? false,
      resolve
    }
    emit()
  })
}

/** 应答当前未决确认(ConfirmHost 按钮调用);无未决请求时空操作。 */
export function settleConfirm(ok: boolean): void {
  if (pending === null) return
  const current = pending
  pending = null
  emit()
  current.resolve(ok)
}

/** 确认弹窗键盘动作:onKeyDown 按键语义的映射结果。 */
export type ConfirmKeyAction = 'cancel'

/**
 * 按键 → 确认弹窗动作的纯映射(M2c Task 3;node 环境可直接单测,
 * ConfirmDialog 的 onKeyDown 取 { key } 形状调用):
 * - Escape = 取消(安全默认,与点「取消」/点遮罩同语义,关闭并应答 false);
 * - 其余按键返回 null(不拦截,保留默认行为,如焦点按钮上 Enter 触发点击)。
 * 若未来增加其它快捷键映射(如 Enter=确认),在本函数扩展并补测即可。
 */
export function mapConfirmKey(event: { key: string }): ConfirmKeyAction | null {
  return event.key === 'Escape' ? 'cancel' : null
}

/** 当前未决确认内容(供 ConfirmHost 订阅渲染;无 → null)。 */
export function getPendingConfirm(): ConfirmAsk | null {
  return pending
}

/** 订阅未决确认变化(返回退订函数;ConfirmHost 经 useSyncExternalStore 使用)。 */
export function subscribeConfirm(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
