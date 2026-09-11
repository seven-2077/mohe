import { useRef, type KeyboardEvent } from 'react'
import { mapConfirmKey, type ConfirmAsk } from '../lib/confirm'

interface ConfirmDialogProps {
  data: ConfirmAsk
  /** 点确认(继续)。 */
  onConfirm: () => void
  /** 点取消 / 点遮罩 / 按 Esc(保留,不继续)。 */
  onCancel: () => void
}

/**
 * 应用内确认弹窗(T10-A,替代原生 window.confirm):
 * 纯展示组件 —— 内容/文案由 data 注入,确认/取消经回调上抛
 * (ConfirmHost 订阅全局服务后统一应答 Promise,见 lib/confirm.ts)。
 * 复用既有弹窗款式(modal-overlay/modal-card/form-actions)与 .confirm-* 扩展类。
 * 键盘与焦点(M2c Task 3):
 * - Esc=取消(安全默认;按键语义经 lib/confirm.ts 的 mapConfirmKey 纯函数映射,node 单测覆盖);
 * - 初始焦点落在「取消」:Enter/空格不会误触发破坏性确认,须刻意点「确定」;
 * - 轻量焦点陷阱:Tab/Shift+Tab 在「取消/确定」两按钮间循环,焦点不逃逸到背景
 *   (容器 onKeyDown + 按钮 ref 管理,不引入焦点库)。
 */
function ConfirmDialog({ data, onConfirm, onCancel }: ConfirmDialogProps): React.JSX.Element {
  const cancelRef = useRef<HTMLButtonElement | null>(null)
  const okRef = useRef<HTMLButtonElement | null>(null)

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    // Esc=取消:与点「取消」/点遮罩同语义(关闭并应答 false)
    if (mapConfirmKey(event) === 'cancel') {
      event.preventDefault()
      onCancel()
      return
    }
    if (event.key !== 'Tab') return
    // 轻量焦点陷阱:容器内仅「取消/确定」两枚按钮;焦点在尾部 Tab → 回头部,
    // 头部 Shift+Tab → 到尾部;焦点若不在容器内(理论上的背景)也被拉回,不逃逸
    const first = cancelRef.current
    const last = okRef.current
    if (first === null || last === null) return
    const active = document.activeElement
    const inside = active !== null && event.currentTarget.contains(active)
    if (event.shiftKey) {
      if (!inside || active === first) {
        event.preventDefault()
        last.focus()
      }
    } else if (!inside || active === last) {
      event.preventDefault()
      first.focus()
    }
  }

  return (
    <div
      className="modal-overlay confirm-overlay"
      onMouseDown={(event) => {
        // 点遮罩(非卡片区域)= 取消(与原生 confirm 点窗口外无效应答语义对齐)
        if (event.target === event.currentTarget) onCancel()
      }}
      onKeyDown={handleKeyDown}
    >
      <div
        className="modal-card confirm-card"
        role="dialog"
        aria-modal="true"
        aria-label={data.title}
        aria-describedby="confirm-msg"
      >
        <h2 className="modal-title confirm-title">{data.title}</h2>
        <p className="confirm-text" id="confirm-msg">
          {data.message}
        </p>
        <div className="form-actions confirm-actions">
          <button
            type="button"
            className="btn confirm-cancel"
            autoFocus
            ref={cancelRef}
            onClick={onCancel}
          >
            {data.cancelText}
          </button>
          <button
            type="button"
            className={'btn confirm-ok' + (data.danger ? ' btn-danger' : ' btn-primary')}
            ref={okRef}
            onClick={onConfirm}
          >
            {data.confirmText}
          </button>
        </div>
      </div>
    </div>
  )
}

export default ConfirmDialog
