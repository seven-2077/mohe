import { useEffect, useState } from 'react'
import { api } from '../lib/api'
import type { DataDirInfo } from '../lib/api'
import { askConfirm } from '../lib/confirm'

/**
 * 设置弹窗里的「数据目录」区(M4 Task 1 ④;挂在 SettingsModal 内,随弹窗开关挂载/卸载)。
 *
 * 为什么需要它:更名「墨河」后 `app.getPath('userData')` 默认会换成 `%APPDATA%\墨河`,而用户既有
 * 书库/设置(含 API Key)/账本/索引都在旧的 `%APPDATA%\AI写作助手`。主进程的策略是**启动即沿用旧目录**
 * (零丢失),这里把「当前用的是哪个目录、为什么、能不能迁到新目录」摆给用户看,并提供一次性迁移入口。
 *
 * 迁移交互:二次确认 Modal(说明会复制+校验、旧目录改名保留为备份、**迁移期间请勿写入**、迁移后需
 * 重启)→ api.app.migrateData() → 成功显示新目录与备份路径并要求重启;失败显示中文错误
 * (主进程保证:旧目录原样保留、部分复制的新目录已回滚删除)。
 */
function statusText(info: DataDirInfo): string {
  switch (info.reason) {
    case 'legacy-exists':
      return info.canMigrate
        ? '当前沿用改名前的目录(书库 / 设置 / 账本都在这里,数据完好未搬动)。可以迁移到新目录,也可继续沿用。'
        : '当前沿用改名前的目录(数据完好)。新目录已存在,为避免覆盖或合并,未提供迁移入口。'
    case 'migrated':
      return '新目录是迁移完成后的正式数据目录(旧目录已备份保留)。'
    case 'new-exists':
      return '当前使用新目录。'
    default:
      return '首次安装,使用新目录。'
  }
}

function msgOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

function DataDirSection(): React.JSX.Element {
  const [info, setInfo] = useState<DataDirInfo | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** 迁移成功的回执(新目录 + 旧目录备份路径);显示后请用户重启应用 */
  const [done, setDone] = useState<{ newDir: string; backupDir: string; books: number } | null>(
    null
  )

  useEffect(() => {
    // 组件随设置弹窗开关挂载/卸载,首次挂载时状态即初始值,这里只取一次现状
    let alive = true
    api.app
      .dataDirInfo()
      .then((v) => {
        if (alive) setInfo(v)
      })
      .catch((cause: unknown) => {
        if (alive) setLoadError(msgOf(cause))
      })
    return () => {
      alive = false
    }
  }, [])

  const migrate = async (): Promise<void> => {
    if (busy || info === null) return
    const ok = await askConfirm({
      title: '迁移数据目录',
      message:
        `将把当前数据目录里的全部内容(书库、设置含 API Key、AI 账本、检索索引)复制到新目录:\n${info.newDir}\n\n` +
        `复制后会校验 settings.json 逐字节相等、书库本数一致,并抽样比对章节正文与导演进度(_plan/状态.json、偏好.md);` +
        `通过后把旧目录改名为「${info.legacyDir}.bak-时间戳」保留备份(不会删除)。\n` +
        '校验或复制任一步失败:新目录里复制出来的内容会被回滚删除,旧目录原样保留。\n\n' +
        '⚠️ 迁移期间请勿写入:保存章节 / 导演写章 / 备份 / 发布等写操作会被暂时拒绝(提示「正在迁移数据,请稍候」),' +
        `请先保存好当前稿子。\n\n迁移完成后需要**重启应用**才完全切换。确定现在迁移吗?`,
      confirmText: '开始迁移',
      cancelText: '取消'
    })
    if (!ok) return
    setBusy(true)
    setError(null)
    try {
      const res = await api.app.migrateData()
      if (res.ok) {
        setDone({ newDir: res.newDir, backupDir: res.backupDir, books: res.books })
      } else {
        setError(`迁移失败:${res.error}`)
      }
      // 无论成败都刷新一次现状(失败时目录没变,成功时主进程已切换写入目标)
      setInfo(await api.app.dataDirInfo())
    } catch (cause) {
      setError(`迁移失败:${msgOf(cause)}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="data-dir-section">
      <div className="data-dir-head">
        <span className="data-dir-title">数据目录</span>
        <span className="data-dir-note">本机存储 · 不采集不上传</span>
      </div>

      {loadError !== null ? (
        <div className="form-error" role="alert">
          读取数据目录失败 · {loadError}
        </div>
      ) : null}

      {info !== null ? (
        <>
          <div className="data-dir-path" title={info.currentDir}>
            当前目录:<code className="data-dir-path-text">{info.currentDir}</code>
          </div>
          <div className="data-dir-status">{statusText(info)}</div>
          {info.legacyExists && info.reason !== 'legacy-exists' ? (
            <div className="data-dir-hint">旧目录仍存在(迁移后残留或手工拷贝):{info.legacyDir}</div>
          ) : null}
          {info.canMigrate ? (
            <div className="data-dir-actions">
              <button
                type="button"
                className="btn btn-mini"
                disabled={busy}
                onClick={() => void migrate()}
              >
                {busy ? '迁移中…' : `迁移到新目录(${info.newDir})`}
              </button>
              <span className="data-dir-note">旧目录会保留为备份,不会删除任何数据</span>
            </div>
          ) : null}
          {done !== null ? (
            <div className="data-dir-ok" role="status">
              ✓ 迁移完成:数据已在 {done.newDir}(校验通过 {done.books} 本书);旧目录已备份为{' '}
              {done.backupDir}。<strong>请重启应用</strong>以完全切换(重启前请先保存当前稿子)。
            </div>
          ) : null}
          {error !== null ? (
            <div className="form-error" role="alert">
              {error}
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  )
}

export default DataDirSection
