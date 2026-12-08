import { useEffect, useRef, useState } from 'react'
import { api } from '../lib/api'
import type { DirectorMenuCard } from '../lib/api'

interface MenuStageProps {
  bookId: string
  /** 某张方向卡被选定成功后回调(父级据此切到规划阶段)。 */
  onChosen: () => void
  /** 跳过方向卡,直接去全书规划/手写大纲 */
  onSkip?: () => void
}

function msgOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/**
 * 导演台 · 阶段 1：定方向（零静默烧 Token，显式触发 + 可随时中止 + 可跳过）。
 */
export default function MenuStage({ bookId, onChosen, onSkip }: MenuStageProps): React.JSX.Element {
  const [savedCard, setSavedCard] = useState<DirectorMenuCard | null>(null)
  const [cards, setCards] = useState<DirectorMenuCard[] | null>(null)
  const [prompt, setPrompt] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [proposing, setProposing] = useState(false)
  const [choosing, setChoosing] = useState<number | null>(null)
  const seqRef = useRef(0)

  // 挂载只读磁盘上已选定的方向卡，绝不自动调用 AI
  useEffect(() => {
    let alive = true
    void api.director
      .getMenu(bookId)
      .then((m) => {
        if (alive) setSavedCard(m)
      })
      .catch(() => undefined)
    return () => {
      alive = false
      seqRef.current += 1
    }
  }, [bookId])

  const proposeCards = async (): Promise<void> => {
    if (proposing || choosing !== null) return
    const seq = ++seqRef.current
    setProposing(true)
    setError(null)
    try {
      const trimmed = prompt.trim()
      const res = await api.director.propose(bookId, trimmed === '' ? undefined : trimmed)
      if (seq !== seqRef.current) return
      setCards(res.卡)
    } catch (cause) {
      if (seq !== seqRef.current) return
      setError(`方向提案失败 · ${msgOf(cause)}`)
    } finally {
      if (seq === seqRef.current) setProposing(false)
    }
  }

  const cancelPropose = (): void => {
    seqRef.current += 1
    setProposing(false)
    void api.director.cancel(bookId)
  }

  const chooseCard = async (index: number): Promise<void> => {
    const card = cards?.[index]
    if (!card || choosing !== null || proposing) return
    const seq = ++seqRef.current
    setChoosing(index)
    setError(null)
    try {
      await api.director.choose(bookId, card)
      if (seq !== seqRef.current) return
      setSavedCard(card)
      onChosen()
    } catch (cause) {
      if (seq !== seqRef.current) return
      setError(`选定方向失败 · ${msgOf(cause)}`)
      setChoosing(null)
    }
  }

  const busy = proposing || choosing !== null

  return (
    <div className="dir-stage">
      <div className="dir-stage-head">
        <div>
          <h2 className="dir-h2">定题材方向</h2>
          <p className="dir-desc">
            输入一句模糊想法让 AI 扩展成 3–5 个可执行方向卡，也可以直接跳过、自己写大纲。
          </p>
        </div>
        {onSkip ? (
          <button type="button" className="btn" onClick={onSkip}>
            跳过，去全书规划 →
          </button>
        ) : null}
      </div>

      {savedCard ? (
        <div className="dir-saved-banner">
          <div className="dir-saved-label">当前已选定方向</div>
          <div className="dir-saved-title">{savedCard.题材}</div>
          <p className="dir-saved-one">{savedCard.一句话}</p>
          <div className="dir-saved-actions">
            <button type="button" className="btn btn-primary btn-mini" onClick={onChosen}>
              使用此方向，前往全书规划 →
            </button>
          </div>
        </div>
      ) : null}

      <div className="dir-input-bar">
        <input
          className="binput"
          style={{ flex: 1 }}
          value={prompt}
          disabled={busy}
          placeholder="输入灵感（可留空自由发散），例如：民国法医雨夜连环悬案"
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !busy) void proposeCards()
          }}
        />
        {proposing ? (
          <button type="button" className="btn btn-danger" onClick={cancelPropose}>
            停止生成
          </button>
        ) : (
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void proposeCards()}>
            {cards ? '换一批方向' : '生成方向卡'}
          </button>
        )}
      </div>

      {error ? (
        <div className="dir-alert" role="alert">
          {error}
        </div>
      ) : null}

      {proposing ? <div className="dir-loading">AI 正在构思方向卡…</div> : null}

      {cards && cards.length > 0 ? (
        <div className="dir-card-grid">
          {cards.map((card, index) => (
            <article key={`${card.题材}-${index}`} className="dir-idea-card">
              <div className="dir-idea-top">
                <span className="dir-idea-genre">{card.题材}</span>
                <span className="dir-idea-idx">0{index + 1}</span>
              </div>
              <div className="dir-chip-row">
                {card.卖点.map((s) => (
                  <span key={s} className="dir-chip">
                    {s}
                  </span>
                ))}
              </div>
              <p className="dir-idea-one">{card.一句话}</p>
              <button
                type="button"
                className="btn btn-primary"
                style={{ width: '100%' }}
                disabled={busy}
                onClick={() => void chooseCard(index)}
              >
                {choosing === index ? '选定中…' : '选定这个方向'}
              </button>
            </article>
          ))}
        </div>
      ) : !proposing && !savedCard ? (
        <div className="dir-empty-box">
          点击上方「生成方向卡」获取灵感提案，或直接点右上角跳过、手写全书规划。
        </div>
      ) : null}
    </div>
  )
}
