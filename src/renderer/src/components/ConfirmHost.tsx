import { useSyncExternalStore } from 'react'
import ConfirmDialog from './ConfirmDialog'
import { getPendingConfirm, settleConfirm, subscribeConfirm } from '../lib/confirm'

/**
 * 应用内确认弹窗宿主(T10-A):App 根部挂载一次。
 * 订阅全局确认服务(lib/confirm.ts):有未决确认时渲染 ConfirmDialog,
 * 按钮应答经 settleConfirm 解析对应 Promise —— 调用方 await askConfirm 续行。
 */
function ConfirmHost(): React.JSX.Element | null {
  const data = useSyncExternalStore(subscribeConfirm, getPendingConfirm)
  if (data === null) return null
  return (
    <ConfirmDialog
      data={data}
      onCancel={() => settleConfirm(false)}
      onConfirm={() => settleConfirm(true)}
    />
  )
}

export default ConfirmHost
