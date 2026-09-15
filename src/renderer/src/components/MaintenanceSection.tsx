import { useEffect, useState } from 'react'
import { api } from '../lib/api'
import { askConfirm } from '../lib/confirm'

/**
 * 设置弹窗里的「卸载与目录」区(挂 SettingsModal):
 * - 打开安装目录 / 打开数据目录(零风险,先让用户看得见);
 * - 卸载墨河(仅 NSIS 安装版显示;绿色版 portable 没有卸载器,自动隐藏)。
 *
 * 卸载交互(三层防护):二次确认 Modal 明确写「不会删除书库与设置」→ 主进程拉起 NSIS 卸载器
 * (不加 /S,让它弹自己的确认页)→ app.quit() 释放文件占用。deleteAppDataOnUninstall=false,
 * 数据目录(userData)不会被卸载器删除。
 */
function msgOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

interface MaintenanceInfo {
  installed: boolean
  portable: boolean
  uninstallerPath: string | null
  installDir: string
  dataDir: string
}

function MaintenanceSection(): React.JSX.Element {
  const [info, setInfo] = useState<MaintenanceInfo | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    api.app
      .maintenanceInfo()
      .then((v) => {
        if (alive) setInfo(v)
      })
      .catch((cause: unknown) => {
        if (alive) setError(msgOf(cause))
      })
    return () => {
      alive = false
    }
  }, [])

  const openInstallDir = (): void => {
    api.app.openInstallDir().catch((cause: unknown) => setError(msgOf(cause)))
  }
  const openDataDir = (): void => {
    api.app.openDataDir().catch((cause: unknown) => setError(msgOf(cause)))
  }

  const uninstall = async (): Promise<void> => {
    const ok = await askConfirm({
      title: '卸载墨河',
      message:
        '将启动系统的卸载程序。卸载只会移除应用程序本体,**不会删除你的书库、设置(含 API Key)和账本**——' +
        '这些数据都在数据目录里保留。\n\n卸载器会自己弹一个确认窗口,请在它的窗口里完成卸载。' +
        '本应用随后会自动关闭。确定开始吗?',
      confirmText: '开始卸载',
      cancelText: '取消',
      danger: true
    })
    if (!ok) return
    try {
      await api.app.uninstall() // 成功即 app.quit(),本进程随之退出
    } catch (cause) {
      setError(msgOf(cause))
    }
  }

  return (
    <div className="data-dir-section">
      <div className="data-dir-head">
        <span className="data-dir-title">卸载与目录</span>
        <span className="data-dir-note">数据保留 · 不采集</span>
      </div>

      {error !== null ? (
        <div className="form-error" role="alert">
          {error}
        </div>
      ) : null}

      {info !== null ? (
        <>
          <div className="data-dir-actions">
            <button type="button" className="btn btn-mini" onClick={openInstallDir}>
              打开安装目录
            </button>
            <button type="button" className="btn btn-mini" onClick={openDataDir}>
              打开数据目录(书库/设置)
            </button>
          </div>
          <div className="data-dir-hint">数据目录:<code className="data-dir-path-text">{info.dataDir}</code></div>

          {!info.installed ? (
            <div className="data-dir-status">
              {info.portable ? '当前是绿色版(portable),没有独立卸载程序 —— 直接删除文件夹即可。' : '开发/未打包环境不支持应用内卸载。'}
            </div>
          ) : (
            <div className="data-dir-actions">
              <button type="button" className="btn btn-mini chapter-btn-danger" onClick={() => void uninstall()}>
                卸载墨河
              </button>
              <span className="data-dir-note">卸载不删除书库与设置数据</span>
            </div>
          )}
        </>
      ) : null}
    </div>
  )
}

export default MaintenanceSection
