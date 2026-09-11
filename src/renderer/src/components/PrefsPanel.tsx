import { useEffect, useState } from 'react'
import { api } from '../lib/api'
import { askConfirm } from '../lib/confirm'

interface PrefsPanelProps {
  bookId: string
  /**
   * 导演台是否正在跑 AI 长操作(逐章生成/自动续写/审阅提交等,M2a Task 7 并发修复的 UI 侧):
   * 为 true 时禁用【清空偏好】,避免清空与正在发生的 review/append 偏好写入交错
   * (planfiles 侧另有 per-book 串行队列兜底,这里是体验层防护)。
   */
  opsLocked?: boolean
}

/** 错误文案兜底。 */
function msgOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/** 非空偏好行数(展示「N 条记录」;空串/无记录 → 0)。 */
function countLines(text: string): number {
  return text.split('\n').filter((line) => line.trim() !== '').length
}

/**
 * 导演台顶部「偏好记录」小入口(M2c Task 5 偏好清理 UI):
 * - 【偏好记录】展开/收起:展开时经 director:preferences 读取 偏好.md 全文(只读展示,
 *   每次展开刷新,清空后再次展开读回空态);
 * - 【清空偏好】危险操作,先弹应用内确认 Modal(askConfirm,复用 ConfirmHost;danger 红色确认)
 *   再调 director:preferencesClear(主进程写回空串、保留文件),确认取消则不动作。
 * 仅涉及本组件的展开/清空交互状态,不放导演编排状态机里(与档位/进度解耦)。
 */
export default function PrefsPanel({
  bookId,
  opsLocked = false
}: PrefsPanelProps): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [loading, setLoading] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [doneTip, setDoneTip] = useState<string | null>(null)

  // 展开时(重新)读取偏好全文;折叠/换书时不做(避免无关 IPC)。书切换经 App key 重挂载,
  // 组件态随之复位,首展开即新书内容。加载/清错/提示等前置状态在 toggle(事件处理器)内同步
  // 复位;effect 内只在请求回调(setState)里落地 —— 数据获取模式,避免 effect 同步 setState
  // 触发级联渲染(react-hooks/set-state-in-effect)。
  useEffect(() => {
    if (!open) return
    let alive = true
    api.director
      .preferences(bookId)
      .then(({ text: t }) => {
        if (!alive) return
        setText(t)
        setLoading(false)
      })
      .catch((cause: unknown) => {
        if (!alive) return
        setError(`偏好读取失败 · ${msgOf(cause)}`)
        setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [open, bookId])

  /** 展开/收起:展开即置加载态并清旧提示(事件处理器内同步 setState,合法)。 */
  const toggle = (): void => {
    const next = !open
    setOpen(next)
    if (next) {
      setLoading(true)
      setError(null)
      setDoneTip(null)
    }
  }

  /** 【清空偏好】:先应用内确认 Modal(取消不动作),确认后清空并刷新本地态。 */
  const clearPrefs = async (): Promise<void> => {
    if (clearing || loading || text === '') return
    const n = countLines(text)
    const ok = await askConfirm({
      title: '清空偏好记录',
      message:
        n > 0
          ? `将清空全部 ${n} 条审阅偏好记录(偏好.md 写回空文件),后续写作不再自动沿用。确定清空?`
          : '偏好.md 将写回空文件,后续写作不再自动沿用。确定清空?',
      confirmText: '清空',
      cancelText: '取消',
      danger: true
    })
    if (!ok) return
    setClearing(true)
    setError(null)
    setDoneTip(null)
    try {
      await api.director.clearPreferences(bookId)
      setText('')
      setDoneTip('已清空偏好记录(偏好.md 已写空)')
    } catch (cause) {
      setError(`清空失败 · ${msgOf(cause)}`)
    } finally {
      setClearing(false)
    }
  }

  return (
    <section className="prefs-panel" aria-label="偏好记录">
      <div className="prefs-bar">
        <button
          type="button"
          className="prefs-toggle"
          aria-expanded={open}
          onClick={toggle}
          title="展开查看历次审阅反馈(自动注入后续写作);可在此清空"
        >
          <span className="prefs-name">偏好记录</span>
          <span className="prefs-caret" aria-hidden="true">
            {open ? '收起 ▲' : '展开 ▼'}
          </span>
        </button>
      </div>
      {open ? (
        <div className="prefs-body">
          {loading ? (
            <p className="prefs-note" role="status">
              正在读取偏好记录…
            </p>
          ) : text === '' ? (
            <p className="prefs-empty">
              暂无偏好记录:逐章审阅时填写的反馈(裁决/要求)会追加记录于此,并自动注入后续写作。
            </p>
          ) : (
            <>
              <p className="prefs-cap">
                {countLines(text)} 条记录(按时间追加;以下全文会在生成时自动注入)
              </p>
              <pre className="prefs-text">{text}</pre>
            </>
          )}
          <div className="prefs-ops">
            <button
              type="button"
              className="btn btn-mini btn-danger"
              disabled={clearing || loading || text === '' || opsLocked}
              onClick={() => {
                void clearPrefs()
              }}
              title={
                opsLocked
                  ? '导演台正在生成/续写中,暂时不能清空偏好(等当前操作结束再清空)'
                  : '清空全部偏好记录(需确认;后续写作不再沿用旧反馈)'
              }
            >
              {opsLocked ? '生成中…暂不可清空' : clearing ? '清空中…' : '清空偏好'}
            </button>
            {doneTip !== null ? (
              <span className="prefs-tip prefs-tip-ok" role="status">
                {doneTip}
              </span>
            ) : null}
          </div>
          {error !== null ? (
            <p className="director-error prefs-error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
