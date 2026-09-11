import { useEffect, useState } from 'react'
import type { BackupRunResult, BackupStatusView } from '../lib/api'
import { api } from '../lib/api'
import { autoBackupHint, backupFileOf, backupStatsText, formatBackupTime } from '../lib/backupView'

interface BackupDialogProps {
  open: boolean
  /** 目标书(备份落在书库根 `_backup/`,文件名含该书书名);null = 未选中书(弹窗不渲染) */
  book: { id: string; title: string } | null
  onClose: () => void
}

/**
 * 整书备份弹窗(M2b Task 5):
 * - 打开时经 api.backup.status 读回「上次备份时间/路径」与本次将写入的目录、自动备份节流口径;
 * - 【立即备份】→ api.backup.run(不受节流限制):把整书导出为
 *   `{书名}-备份-{YYYYMMDD-HHmmss}.txt`(分章标题 + 正文顺序拼接)与同名 `.json`
 *   (meta/风格/角色·世界观设定/章节[+摘要]/plan),成功后展示目录、两个文件路径与统计
 *   (章节数 / 字数),并刷新状态行;
 * - 进行中整表禁用(防连点重复备份);失败红字提示(中文文案来自主进程),不影响书稿本身。
 */
function BackupDialog({ open, book, onClose }: BackupDialogProps): React.JSX.Element | null {
  const bookId = book?.id ?? null
  const [status, setStatus] = useState<BackupStatusView | null>(null)
  const [result, setResult] = useState<BackupRunResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  // 打开/换书时(render 期)复位上一轮结果(React 官方「render 期调整 state」模式,
  // 与 StyleDistillDialog / SearchDialog 同法),避免换书后仍显示上一本书的备份结果。
  const key = open ? bookId : null
  const [prevKey, setPrevKey] = useState<string | null>(null)
  if (key !== prevKey) {
    setPrevKey(key)
    setStatus(null)
    setResult(null)
    setError(null)
    setBusy(false)
  }

  // 读回备份状态(冷启动即有「上次备份时间」;失败不喧哗,状态行回落为「从未备份」+ 错误提示)。
  // 读取中的占位态不用 state 表达(派生自 status===null 且无错误),避免在 effect 体内同步 setState。
  useEffect(() => {
    if (key === null) return
    let alive = true
    void api.backup
      .status(key)
      .then((s) => {
        if (alive) setStatus(s)
      })
      .catch((cause: unknown) => {
        if (alive) setError(cause instanceof Error ? cause.message : String(cause))
      })
    return () => {
      alive = false
    }
  }, [key])

  /** 【立即备份】:执行整书备份 → 展示结果与统计 → 刷新状态行 */
  const runNow = async (): Promise<void> => {
    if (bookId === null || busy) return
    setBusy(true)
    setError(null)
    try {
      const r = await api.backup.run(bookId)
      setResult(r)
      const s = await api.backup.status(bookId).catch(() => null)
      if (s !== null) setStatus(s)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  if (!open || book === null) return null

  const txt = result === null ? null : backupFileOf(result.文件, 'txt')
  const json = result === null ? null : backupFileOf(result.文件, 'json')

  return (
    <div
      className="modal-overlay"
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onClose()
      }}
    >
      <div
        className="modal-card bk-card"
        role="dialog"
        aria-modal="true"
        aria-label="整书备份"
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !busy) onClose()
        }}
      >
        <h2 className="modal-title bk-title">整书备份 · {book.title || '未命名'}</h2>
        <p className="bk-intro">
          把整本书导出为两份文件:<code>.txt</code>(书名 + 各章标题与正文,按章节顺序拼接,便于阅读
          与外部导入)与同名 <code>.json</code>(结构化:元信息 / 风格档案 / 角色·世界观设定 /
          章节正文与摘要 / 全书规划)。备份只读书稿、只写入书库根的 <code>_backup/</code>
          目录,不改动任何章节文件。
        </p>

        <section className="bk-section">
          <h3 className="bk-section-title">备份状态</h3>
          <dl className="bk-status">
            <div className="bk-status-row">
              <dt className="bk-status-label">上次备份</dt>
              <dd className="bk-status-value">
                {status === null && error === null
                  ? '读取中…'
                  : formatBackupTime(status?.上次备份时间 ?? null)}
              </dd>
            </div>
            <div className="bk-status-row">
              <dt className="bk-status-label">上次备份目录</dt>
              <dd className="bk-status-value bk-path">{status?.上次备份目录 ?? '——'}</dd>
            </div>
            <div className="bk-status-row">
              <dt className="bk-status-label">备份目录</dt>
              <dd className="bk-status-value bk-path">{status?.目录 ?? '——'}</dd>
            </div>
            <div className="bk-status-row">
              <dt className="bk-status-label">自动备份</dt>
              <dd className="bk-status-value">{autoBackupHint(status?.节流分钟 ?? 5)}</dd>
            </div>
          </dl>
        </section>

        <div className="bk-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={() => void runNow()}
          >
            {busy ? '备份中…' : '立即备份'}
          </button>
          <span className="bk-hint">
            手动备份不受节流限制;文件名含时间戳,同一秒内连点会自动加 -2/-3
            后缀,不会覆盖旧备份(每本书只保留最近 20 份,更旧的自动清理)。
          </span>
        </div>

        {error !== null ? (
          <div className="form-error bk-error" role="alert">
            {error}
          </div>
        ) : null}

        {result !== null ? (
          <section className="bk-section">
            <h3 className="bk-section-title">本次备份结果</h3>
            <div className="bk-notice" role="status">
              备份完成:{backupStatsText(result.章节数, result.字数)}
            </div>
            <dl className="bk-status">
              <div className="bk-status-row">
                <dt className="bk-status-label">目录</dt>
                <dd className="bk-status-value bk-path">{result.目录}</dd>
              </div>
              <div className="bk-status-row">
                <dt className="bk-status-label">txt</dt>
                <dd className="bk-status-value bk-path">{txt ?? '——'}</dd>
              </div>
              <div className="bk-status-row">
                <dt className="bk-status-label">json</dt>
                <dd className="bk-status-value bk-path">{json ?? '——'}</dd>
              </div>
            </dl>
          </section>
        ) : null}

        <div className="bk-footer">
          <button type="button" className="btn" disabled={busy} onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  )
}

export default BackupDialog
