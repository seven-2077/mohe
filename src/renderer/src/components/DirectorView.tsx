import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../lib/api'
import type { DirectorPlanDoc } from '../lib/api'
import MenuStage from './MenuStage'
import PlanStage from './PlanStage'
import PrefsPanel from './PrefsPanel'
import ReviewPoint from './ReviewPoint'

interface DirectorViewProps {
  bookId: string
  bookTitle: string
  /** 导演台内「编辑模式未保存」脏稿上报(App 在离开导演台时确认放弃)。 */
  onDirtyChange?: (dirty: boolean) => void
  /** 打开 AI 服务商设置弹窗(M2a Task 8:审阅点质检卡的「去设置」入口,经 ReviewPoint 透传)。 */
  onOpenSettings?: () => void
}

/** 本会话导演阶段(本地推进;进入时以 director.status 的一次快照初始化)。 */
type Phase = 'loading' | 'menu' | 'plan' | 'approved'

/** 步骤条文案:批准完成后进入「逐章审阅」(T8 起点亮)。 */
const STEPS = ['方向提案', '规划审阅', '批准启动', '逐章审阅'] as const

/** 错误文案兜底。 */
function msgOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/**
 * 导演台容器(M1.5 Task 7 + Task 8):
 * 按书的导演状态渲染步骤 —— 冷启动菜单(MenuStage)→ 规划审阅(PlanStage)
 * → 批准后进入逐章审阅(ReviewPoint:章纲→正文→反馈循环;步骤条第 4 格点亮)。
 * 状态推进以本会话 useState 为主;进入时调一次 director.status 初始化
 * (approved/plan-review/awaiting-review 等已落盘进度据此续上)。
 */
export default function DirectorView({
  bookId,
  bookTitle,
  onDirtyChange,
  onOpenSettings
}: DirectorViewProps): React.JSX.Element {
  const [phase, setPhase] = useState<Phase>('loading')
  const [initError, setInitError] = useState<string | null>(null)
  /** 已批准的规划(批准瞬间本地留存;再次进入时来自 director.status) */
  const [approvedDoc, setApprovedDoc] = useState<DirectorPlanDoc | null>(null)
  /** 初始化请求序号:换书/卸载使在途 status 响应失效 */
  const seqRef = useRef(0)
  /** 导演台正在跑 AI 操作(ReviewPoint 上报;PrefsPanel 清空按钮据此禁用,M2a Task 7) */
  const [opsBusy, setOpsBusy] = useState(false)

  const init = useCallback(
    async (auto: boolean): Promise<void> => {
      const seq = ++seqRef.current
      // auto=true(挂载自动):初始 phase/initError 已就位,不在此同步 setState(react-hooks 规范);
      // 手动重试(auto=false)才同步回忙碌态并清错误。
      if (!auto) {
        setPhase('loading')
        setInitError(null)
      }
      try {
        const st = await api.director.status(bookId)
        if (seq !== seqRef.current) return
        if (st.planApproved) {
          // 已批准(含已开跑/等待审阅等后续进度):进入逐章审阅(ReviewPoint 自续断点)
          setApprovedDoc(st.plan ?? null)
          setPhase('approved')
        } else if (st.step.step === 'plan-review') {
          // 曾进到规划审阅但未批准(引擎只在批准时落盘 plan.json):PlanStage 会重新生成一批
          setPhase('plan')
        } else {
          // idle / menu / 侧车缺失 → 从冷启动菜单开始
          setPhase('menu')
        }
      } catch (cause) {
        if (seq !== seqRef.current) return
        setInitError(`导演台初始化失败 · ${msgOf(cause)}`)
        setPhase('loading')
      }
    },
    [bookId]
  )

  useEffect(() => {
    // 挂载即按 director.status 初始化阶段(经 await 悬挂调用,effect 同步段不触碰 setState)
    void (async (): Promise<void> => {
      await init(true)
    })()
    return () => {
      seqRef.current += 1
    }
  }, [init])

  /** 步骤条当前格(menu=0 / plan=1 / approved=3,逐章审阅在批准后点亮)。 */
  const currentStep = ((): number => {
    if (phase === 'plan') return 1
    if (phase === 'approved') return 3
    return 0
  })()

  const stepClass = (index: number): string => {
    if (index < currentStep) return 'done'
    if (index === currentStep) return 'current'
    return 'pending'
  }

  let body: React.JSX.Element
  if (phase === 'loading') {
    body = initError ? (
      <div className="director-stage-box">
        <p className="director-error" role="alert">
          {initError}
        </p>
        <button
          type="button"
          className="btn"
          onClick={() => {
            void init(false)
          }}
        >
          重试
        </button>
      </div>
    ) : (
      <div className="director-busy director-stage-box">正在读取导演状态…</div>
    )
  } else if (phase === 'menu') {
    body = (
      <MenuStage
        bookId={bookId}
        onChosen={() => {
          setPhase('plan')
        }}
      />
    )
  } else if (phase === 'plan') {
    body = (
      <PlanStage
        bookId={bookId}
        onApproved={(doc) => {
          setApprovedDoc(doc)
          setPhase('approved')
        }}
      />
    )
  } else {
    body = (
      <div className="approved-stage">
        <div className="approved-hero">
          <div className="approved-badge" aria-hidden="true">
            ✓
          </div>
          <div className="approved-title">规划已批准</div>
          <div className="approved-sub">《{bookTitle}》逐章生成与审阅已就绪</div>
        </div>

        {approvedDoc ? (
          <section className="approved-summary">
            <div className="approved-summary-head">已定稿的规划</div>
            <div className="approved-chips">
              <span className="approved-chip">{approvedDoc.题材 || '(未填题材)'}</span>
              <span className="approved-chip">人物 {approvedDoc.人物.length} 位</span>
              <span className="approved-chip">共 {approvedDoc.卷.length} 卷</span>
            </div>
            {approvedDoc.卖点.length > 0 ? (
              <div className="dish-chips">
                {approvedDoc.卖点.map((selling) => (
                  <span key={selling} className="dish-chip">
                    {selling}
                  </span>
                ))}
              </div>
            ) : null}
          </section>
        ) : null}

        <ReviewPoint
          bookId={bookId}
          onDirtyChange={onDirtyChange}
          onActivityChange={setOpsBusy}
          onOpenSettings={onOpenSettings}
        />

        <p className="approved-tip">
          逐章循环:章纲 → 正文 → 你的反馈(写入偏好,下章沿用)。可随时暂停。
        </p>
      </div>
    )
  }

  return (
    <div className="director-pane">
      <header className="director-head">
        <div className="director-head-main">
          <span className="director-title">AI 导演台</span>
          <span className="director-book">《{bookTitle}》</span>
        </div>
        {phase !== 'loading' ? (
          <div className="dstep" aria-label="导演流程进度">
            {STEPS.map((label, index) => (
              <span className="dstep-seg" key={label}>
                <span className={`dstep-item ${stepClass(index)}`}>
                  <span className="dstep-num" aria-hidden="true">
                    {index + 1}
                  </span>
                  <span className="dstep-label">{label}</span>
                </span>
                {index < STEPS.length - 1 ? (
                  <span className="dstep-line" aria-hidden="true" />
                ) : null}
              </span>
            ))}
          </div>
        ) : null}
      </header>

      {/* 偏好记录查看/清空入口(M2c Task 5):导演台全局可展开,各阶段共用;
          导演 AI 操作忙时(逐章生成/自动续写/审阅提交)禁用清空(M2a Task 7 并发防护) */}
      <PrefsPanel bookId={bookId} opsLocked={opsBusy} />

      <div className="director-scroll">{body}</div>
    </div>
  )
}
