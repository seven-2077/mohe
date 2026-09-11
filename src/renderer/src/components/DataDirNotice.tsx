import { useEffect, useState } from 'react'
import { api } from '../lib/api'

interface DataDirNoticeProps {
  /** 打开设置弹窗(数据目录区在那里,含迁移入口) */
  onOpenSettings: () => void
}

/**
 * 首启「数据目录沿用」提示条(M4 Task 1 ④)。
 *
 * 只在**继承了改名前的数据目录、且新目录还没被占用**时出现一次(状态来源 = 主进程
 * app:dataDirInfo 的决策,reason='legacy-exists' && canMigrate):告诉用户"书库/设置完好、
 * 只是沿用了旧目录名",并给一个直达设置里迁移入口的按钮。点「知道了」本次会话内不再显示
 * (不落盘:数据目录状态本身由主进程判定,不需要渲染层记状态)。其余状态(已迁移 / 首次安装 /
 * 新旧并存)一条也不显示,避免打扰写作。
 */
function DataDirNotice({ onOpenSettings }: DataDirNoticeProps): React.JSX.Element | null {
  const [show, setShow] = useState(false)
  const [info, setInfo] = useState<{ currentDir: string; newDir: string } | null>(null)

  useEffect(() => {
    let alive = true
    api.app
      .dataDirInfo()
      .then((v) => {
        if (!alive) return
        if (v.reason === 'legacy-exists' && v.canMigrate) {
          setInfo({ currentDir: v.currentDir, newDir: v.newDir })
          setShow(true)
        }
      })
      .catch(() => {
        // 提示条是"锦上添花":读不到就静默不显示,绝不打扰写作(设置里另有入口)
      })
    return () => {
      alive = false
    }
  }, [])

  if (!show || info === null) return null

  return (
    <div className="data-dir-banner" role="status">
      <span className="data-dir-banner-text">
        已沿用改名前的数据目录(书库 / 设置完好,未搬动):<code>{info.currentDir}</code>
        ;可在设置里迁移到新目录 <code>{info.newDir}</code>(旧目录会保留为备份)。
      </span>
      <button type="button" className="btn btn-mini" onClick={onOpenSettings}>
        打开设置
      </button>
      <button
        type="button"
        className="btn btn-mini"
        onClick={() => setShow(false)}
        title="本次运行不再提示"
      >
        知道了
      </button>
    </div>
  )
}

export default DataDirNotice
