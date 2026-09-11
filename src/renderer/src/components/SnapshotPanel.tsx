import { useState } from 'react'
import type { SnapshotInfo } from '../lib/api'

/** 快照时间显示:MM-DD HH:mm(本地时区) */
function fmtStamp(iso: string): string {
  const d = new Date(iso)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

function fmtBytes(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`
}

interface SnapshotPanelProps {
  snapshots: SnapshotInfo[] | null
  /** 最近一次快照列表加载失败(失败时 snapshots 被置 [] 但不得当"暂无快照"展示) */
  failed: boolean
  chapterTitle: string
  onRestore: (name: string) => Promise<boolean>
}

/** 右栏:当前章的自动快照列表 + 恢复(行内确认,本地完成) */
function SnapshotPanel({ snapshots, failed, chapterTitle, onRestore }: SnapshotPanelProps): React.JSX.Element {
  const [confirmName, setConfirmName] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  if (snapshots === null) {
    return (
      <div className="pane-empty">
        <div className="pane-empty-title">快照</div>
        <div className="pane-empty-sub">加载快照…</div>
      </div>
    )
  }

  if (failed) {
    return <div className="snapshot-load-error">快照加载失败</div>
  }

  const doRestore = async (name: string): Promise<void> => {
    setBusy(true)
    try {
      const ok = await onRestore(name)
      if (ok) setConfirmName(null)
    } finally {
      setBusy(false)
    }
  }

  if (snapshots.length === 0) {
    return (
      <div className="pane-empty">
        <div className="pane-empty-title">暂无快照</div>
        <div className="pane-empty-sub">
          保存时若磁盘已有旧内容且距上次快照超过 10 分钟,系统会自动把旧版存档于此,可随时恢复。
        </div>
      </div>
    )
  }

  return (
    <ul className="snapshot-list">
      {snapshots.map((snap) => {
        if (confirmName === snap.name) {
          return (
            <li key={snap.name} className="snapshot-row snapshot-confirm">
              <div className="snapshot-confirm-text">
                恢复《{chapterTitle}》为 {fmtStamp(snap.at)} 版本?
              </div>
              <div className="snapshot-confirm-actions">
                <button
                  type="button"
                  className="btn chapter-btn-danger"
                  disabled={busy}
                  onClick={() => void doRestore(snap.name)}
                >
                  恢复
                </button>
                <button type="button" className="btn" disabled={busy} onClick={() => setConfirmName(null)}>
                  取消
                </button>
              </div>
            </li>
          )
        }
        return (
          <li key={snap.name} className="snapshot-row" title={snap.name}>
            <div className="snapshot-meta">
              <span className="snapshot-time">{fmtStamp(snap.at)}</span>
              <span className="snapshot-size">{fmtBytes(snap.bytes)}</span>
            </div>
            <button type="button" className="btn btn-mini" disabled={busy} onClick={() => setConfirmName(snap.name)}>
              恢复
            </button>
          </li>
        )
      })}
    </ul>
  )
}

export default SnapshotPanel
