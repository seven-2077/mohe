import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../lib/api'
import type { DirectorMenuCard } from '../lib/api'

interface MenuStageProps {
  bookId: string
  /** 某张方向卡被选定成功后回调(父级据此切到规划审阅阶段)。 */
  onChosen: () => void
}

/** 错误文案兜底(IPC invoke 抛错统一转中文文案)。 */
function msgOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/**
 * 导演台 · 冷启动菜单(M1.5 Task 7):
 * 进入即让 AI 先上一批「方向菜」(自动 propose 一次);输入框可空,填了再
 * 【换一批 / 重新提案】即按新指令重提;每张方向卡展示 题材+卖点 chips+一句话,
 * 点【选这个】→ api.director.choose 落盘选定方向 → 回调进入规划审阅。
 */
export default function MenuStage({ bookId, onChosen }: MenuStageProps): React.JSX.Element {
  const [卡, set卡] = useState<DirectorMenuCard[] | null>(null)
  const [输入, set输入] = useState('')
  const [error, setError] = useState<string | null>(null)
  /** propose 在途(初始 true = 首屏自动一批;期间按钮禁用) */
  const [proposing, setProposing] = useState(true)
  /** 正在选定中的方向卡下标(null = 无;一张在选时其余卡按钮全禁用) */
  const [choosing, setChoosing] = useState<number | null>(null)
  /** 请求序号:换一批/换书使在途响应失效(防旧批覆盖新批) */
  const seqRef = useRef(0)

  /**
   * 向 AI 要一批方向卡;输入可空(空则让 AI 自由发挥)。
   * auto=true 供挂载自动调用:首屏不重复置忙碌态(初始值已就位),避免在 effect 内同步 setState;
   * 手动换一批(auto=false)才同步置忙碌/清错误。
   */
  const proposeCards = useCallback(
    async (auto: boolean, keyword: string): Promise<void> => {
      const seq = ++seqRef.current
      if (!auto) {
        setProposing(true)
        setError(null)
      }
      try {
        const trimmed = keyword.trim()
        const res = await api.director.propose(bookId, trimmed === '' ? undefined : trimmed)
        if (seq !== seqRef.current) return
        set卡(res.卡)
      } catch (cause) {
        if (seq !== seqRef.current) return
        setError(`方向提案失败 · ${msgOf(cause)}`)
      } finally {
        if (seq === seqRef.current) setProposing(false)
      }
    },
    [bookId]
  )

  // 冷启动:进入菜单自动先上第一批菜(卸载/换书时作废在途响应);
  // 经 await 悬挂后调用,effect 同步段不触碰任何 setState(react-hooks/set-state-in-effect)
  useEffect(() => {
    void (async (): Promise<void> => {
      await proposeCards(true, '')
    })()
    return () => {
      seqRef.current += 1
    }
  }, [proposeCards])

  /** 圈定第 index 张方向卡 → choose 落盘 → 进入规划审阅。 */
  const chooseCard = async (index: number): Promise<void> => {
    const card = 卡?.[index]
    if (!card || choosing !== null || proposing) return
    const seq = ++seqRef.current
    setChoosing(index)
    setError(null)
    try {
      await api.director.choose(bookId, card)
      if (seq !== seqRef.current) return
      onChosen()
    } catch (cause) {
      if (seq !== seqRef.current) return
      setError(`选定方向失败 · ${msgOf(cause)}`)
      setChoosing(null)
    }
  }

  const busy = proposing || choosing !== null

  return (
    <div className="menu-stage">
      <div className="menu-hero">
        <h2 className="menu-title">AI 先给你上几道菜</h2>
        <p className="menu-sub">
          挑一道合口味的,或输入你的想法让 AI 换个方向。选定后我会把它做成整本书的规划。
        </p>
      </div>

      <div className="menu-ask-row">
        <input
          className="form-input menu-input"
          value={输入}
          disabled={busy}
          placeholder="灵感(可空):例如「失忆侦探回到故乡小镇」;留空让 AI 自由发挥"
          onChange={(event) => set输入(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !busy) void proposeCards(false, 输入)
          }}
        />
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => {
            void proposeCards(false, 输入)
          }}
          title="用上面的灵感(或留空)重新向 AI 要一批方向"
        >
          {proposing ? '生成中…' : '换一批 / 重新提案'}
        </button>
      </div>

      {error ? (
        <p className="director-error" role="alert">
          {error}
        </p>
      ) : null}

      {卡 === null ? (
        proposing ? (
          <div className="director-busy">AI 正在备菜…</div>
        ) : null
      ) : 卡.length === 0 ? (
        <div className="director-empty">没有拿到方向,换个说法再试一次。</div>
      ) : (
        <ul className="dish-grid">
          {卡.map((card, index) => {
            const picking = choosing === index
            return (
              <li key={`${card.题材}-${index}`} className="dish-card">
                <div className="dish-card-head">
                  <span className="dish-genre">{card.题材}</span>
                  <span className="dish-index">候选 {index + 1}</span>
                </div>
                <div className="dish-chips">
                  {card.卖点.map((selling) => (
                    <span key={selling} className="dish-chip">
                      {selling}
                    </span>
                  ))}
                </div>
                <p className="dish-one">{card.一句话}</p>
                <div className="dish-foot">
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={busy}
                    onClick={() => {
                      void chooseCard(index)
                    }}
                    title="选定这个方向,开始生成全书规划"
                  >
                    {picking ? '选定中…' : '选这个'}
                  </button>
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
