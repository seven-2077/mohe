import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../lib/api'

type UpdateStatusView = Awaited<ReturnType<typeof api.update.status>>

/**
 * 设置弹窗里的「软件更新」区(挂 SettingsModal;随弹窗开关挂载/卸载)。
 *
 * 后端内核早就在(main/updater.ts 纯逻辑 + updaterRuntime 接线 + 每日节流自动检查 +
 * autoInstallOnAppQuit),这里补上一直缺的**界面入口**:
 * - status:只读当前版本 / 是否启用及原因 / 阶段 / 上次与下次自动检查时刻;
 * - check:手动检查(不受每日节流);
 * - download:发现新版本后手动下载(autoDownload=false,不自动下);
 * - install:下载完成后立刻退出并安装(此前只能等退出应用时自动装)。
 *
 * 渲染层不维护自己的状态机 —— 一切以上面 status() 为准;download 后短轮询直到 phase 收敛。
 */
function msgOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

function UpdateSection(): React.JSX.Element {
  const [st, setSt] = useState<UpdateStatusView | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const s = await api.update.status()
      setSt(s)
      // 下载中就短轮询,直到阶段收敛(downloaded / error / 回到 available)
      if (timerRef.current !== null) clearInterval(timerRef.current)
      if (s.phase === 'downloading' || s.phase === 'checking') {
        timerRef.current = setInterval(async () => {
          try {
            const cur = await api.update.status()
            setSt(cur)
            if (cur.phase !== 'downloading' && cur.phase !== 'checking') {
              if (timerRef.current !== null) clearInterval(timerRef.current)
            }
          } catch {
            /* 单次轮询失败忽略,下一拍继续 */
          }
        }, 1500)
      }
    } catch (cause) {
      setLoadError(msgOf(cause))
    }
  }, [])

  useEffect(() => {
    void refresh()
    return () => {
      if (timerRef.current !== null) clearInterval(timerRef.current)
    }
  }, [refresh])

  const run = async (label: string, task: () => Promise<unknown>): Promise<void> => {
    if (busy !== null) return
    setBusy(label)
    setErr(null)
    try {
      await task()
      await refresh()
    } catch (cause) {
      setErr(msgOf(cause))
    } finally {
      setBusy(null)
    }
  }

  const check = (): void => void run('检查更新中…', () => api.update.check())
  const download = (): void => void run('下载中…', () => api.update.download())
  const install = (): void => void run('即将重启…', () => api.update.install())

  const phase = st?.phase ?? 'idle'
  const downloading = phase === 'downloading'
  const checking = phase === 'checking'
  const canCheck = busy === null && !checking && !downloading
  const canDownload = canCheck && phase === 'available'
  const canInstall = canCheck && phase === 'downloaded'

  return (
    <div className="data-dir-section">
      <div className="data-dir-head">
        <span className="data-dir-title">软件更新</span>
        <span className="data-dir-note">检查 GitHub Release · 每日自动检查一次</span>
      </div>

      {loadError !== null ? (
        <div className="form-error" role="alert">
          读取更新状态失败 · {loadError}
        </div>
      ) : null}

      {st !== null ? (
        <>
          <div className="data-dir-path">
            当前版本:<code className="data-dir-path-text">v{st.currentVersion || '?'}</code>
            {st.repo ? <span className="data-dir-note"> · 更新源 {st.repo}</span> : null}
          </div>
          {!st.enabled ? (
            <div className="data-dir-status">{st.reasonText}(开发版/未打包或未配置仓库时不自动检查)</div>
          ) : (
            <div className="data-dir-status" role="status">
              {st.message ||
                (phase === 'available'
                  ? `发现新版本 v${st.availableVersion ?? ''}`
                  : phase === 'downloaded'
                    ? `新版本 v${st.availableVersion ?? ''} 已下载完成,重启即可安装`
                    : phase === 'up-to-date'
                      ? '当前已是最新版本'
                      : '就绪')}
              {downloading && st.percent > 0 ? ` · 下载 ${st.percent}%` : ''}
            </div>
          )}
          {st.error ? <div className="form-error" role="alert">{st.error}</div> : null}
          {err ? <div className="form-error" role="alert">{err}</div> : null}

          <div className="data-dir-actions">
            <button type="button" className="btn btn-mini" disabled={!canCheck} onClick={check}>
              {checking ? '检查中…' : '检查更新'}
            </button>
            {canDownload ? (
              <button type="button" className="btn btn-mini" disabled={busy !== null} onClick={download}>
                {busy === '下载中…' ? '下载中…' : `下载 v${st.availableVersion ?? ''}`}
              </button>
            ) : null}
            {canInstall ? (
              <button type="button" className="btn btn-mini btn-primary" disabled={busy !== null} onClick={install}>
                立即重启并安装
              </button>
            ) : null}
            {downloading ? <span className="data-dir-note">正在下载新版本…</span> : null}
          </div>
        </>
      ) : null}
    </div>
  )
}

export default UpdateSection
