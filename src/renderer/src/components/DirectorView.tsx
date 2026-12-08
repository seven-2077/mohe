import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../lib/api'
import MenuStage from './MenuStage'
import PlanStage from './PlanStage'
import PrefsPanel from './PrefsPanel'
import ReviewPoint from './ReviewPoint'

interface DirectorViewProps {
  bookId: string
  bookTitle: string
  onDirtyChange?: (dirty: boolean) => void
  onChaptersChanged?: () => void
  onOpenSettings?: () => void
}

type Phase = 'loading' | 'menu' | 'plan' | 'chapters'

const STEPS: ReadonlyArray<{ id: Exclude<Phase, 'loading'>; num: string; label: string }> = [
  { id: 'menu', num: '01', label: '定方向' },
  { id: 'plan', num: '02', label: '全书规划' },
  { id: 'chapters', num: '03', label: '逐章创作' }
]

function msgOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/**
 * AI 导演台（精简清晰版）：
 * 顶部单行极简三步导航，03 逐章创作采用「左轨控制 + 右台聚焦」双栏排版。
 */
export default function DirectorView({
  bookId,
  bookTitle,
  onDirtyChange,
  onChaptersChanged,
  onOpenSettings
}: DirectorViewProps): React.JSX.Element {
  const [phase, setPhase] = useState<Phase>('loading')
  const [planApproved, setPlanApproved] = useState(false)
  const [initError, setInitError] = useState<string | null>(null)
  const [opsBusy, setOpsBusy] = useState(false)
  const [showPrefs, setShowPrefs] = useState(false)
  const seqRef = useRef(0)

  const init = useCallback(async (): Promise<void> => {
    const seq = ++seqRef.current
    setPhase('loading')
    setInitError(null)
    try {
      const st = await api.director.status(bookId)
      if (seq !== seqRef.current) return
      setPlanApproved(st.planApproved)
      if (st.planApproved) {
        setPhase('chapters')
      } else if (st.step.step === 'plan-review' || st.step.step === 'menu') {
        setPhase('plan')
      } else {
        setPhase('menu')
      }
    } catch (cause) {
      if (seq !== seqRef.current) return
      setInitError(`导演台初始化失败 · ${msgOf(cause)}`)
      setPhase('loading')
    }
  }, [bookId])

  useEffect(() => {
    void init()
    return () => {
      seqRef.current += 1
    }
  }, [init])

  return (
    <div className="dir-shell">
      <header className="dir-header">
        <div className="dir-header-left">
          <span className="dir-kicker">导演台</span>
          <h1 className="dir-book-title">《{bookTitle}》</h1>
        </div>

        <nav className="dir-stepper" aria-label="导演阶段切换">
          {STEPS.map((s) => {
            const disabled = opsBusy || (s.id === 'chapters' && !planApproved)
            return (
              <button
                key={s.id}
                type="button"
                className={'dir-step-btn' + (phase === s.id ? ' on' : '')}
                disabled={disabled}
                onClick={() => setPhase(s.id)}
                title={s.id === 'chapters' && !planApproved ? '请先批准全书规划' : `切换到${s.label}`}
              >
                <span className="dir-step-num">{s.num}</span>
                <span>{s.label}</span>
              </button>
            )
          })}
        </nav>

        <button
          type="button"
          className={'btn btn-mini' + (showPrefs ? ' btn-celadon' : '')}
          onClick={() => setShowPrefs((v) => !v)}
        >
          {showPrefs ? '收起偏好' : '偏好记录'}
        </button>
      </header>

      {showPrefs ? (
        <div className="dir-prefs-wrap">
          <PrefsPanel bookId={bookId} opsLocked={opsBusy} />
        </div>
      ) : null}

      <div className="dir-body">
        {phase === 'loading' ? (
          initError ? (
            <div className="dir-empty-box">
              <div className="dir-alert">{initError}</div>
              <button type="button" className="btn btn-primary" onClick={() => void init()}>
                重试
              </button>
            </div>
          ) : (
            <div className="dir-loading">正在读取导演状态…</div>
          )
        ) : phase === 'menu' ? (
          <MenuStage
            bookId={bookId}
            onChosen={() => setPhase('plan')}
            onSkip={() => setPhase('plan')}
          />
        ) : phase === 'plan' ? (
          <PlanStage
            bookId={bookId}
            onBack={() => setPhase('menu')}
            onApproved={() => {
              setPlanApproved(true)
              setPhase('chapters')
            }}
          />
        ) : (
          <ReviewPoint
            bookId={bookId}
            onDirtyChange={onDirtyChange}
            onActivityChange={setOpsBusy}
            onChaptersChanged={onChaptersChanged}
            onOpenSettings={onOpenSettings}
          />
        )}
      </div>
    </div>
  )
}
