import { useState } from 'react'
import type { DirectorReviewInput } from '../../lib/api'

/**
 * 导演台 · 本章审阅反馈栏(M1.5 Task 9 收口①:从 ReviewPoint 拆出)。
 * 职责单一:裁决(继续/整章重写/自定义)+ note + 提交 + 「写下一章/回到章纲」入口;
 * 裁决与 note 为本地表单态(换章由父组件以 key 重挂载复位),提交内容经 onSubmit 上抛
 * 给编排壳执行引擎调用。reviewed 由壳注入(引擎 reviewedKeys):已审时解锁【写下一章】。
 */
export interface FeedbackBarProps {
  busy: boolean
  /** 编辑模式等外部禁用(编辑未保存期间不提交反馈)。 */
  disabled: boolean
  /** 本章是否已提交过反馈(幂等解锁下一章)。 */
  reviewed: boolean
  error: string | null
  notice: string | null
  onSubmit: (input: DirectorReviewInput) => void
  onNext: () => void
  /** 回到本章章纲(重起):弃当前正文流程重新构思(壳内做脏稿确认)。 */
  onReroll: () => void
}

type Verdict = DirectorReviewInput['verdict']

const VERDICTS: ReadonlyArray<{ value: Verdict; label: string; hint: string }> = [
  { value: '继续', label: '继续', hint: '认可本章,继续写下一章' },
  { value: '整章重写', label: '整章重写(换一版)', hint: '推翻重写;旧稿自动存快照' },
  { value: '自定义', label: '自定义指令', hint: '写下具体修改要求,将写入偏好沿用' }
]

export default function FeedbackBar({
  busy,
  disabled,
  reviewed,
  error,
  notice,
  onSubmit,
  onNext,
  onReroll
}: FeedbackBarProps): React.JSX.Element {
  const [verdict, setVerdict] = useState<Verdict>('继续')
  const [note, setNote] = useState('')
  const [localErr, setLocalErr] = useState<string | null>(null)

  // 表单初值即「继续/空 note」;换章由父组件以 key 重挂载复位(不在 effect 里同步 setState)

  const pickVerdict = (v: Verdict): void => {
    setVerdict(v)
    setLocalErr(null)
  }

  const submit = (): void => {
    const trimmed = note.trim()
    if (verdict === '自定义' && trimmed === '') {
      setLocalErr('自定义指令需要填写具体要求内容')
      return
    }
    onSubmit({
      verdict,
      ...(trimmed !== '' ? { note: trimmed } : {})
    })
  }

  const hintText = ((): string => {
    if (verdict === '自定义') return '写下你的具体要求(必填),将记入偏好并沿用'
    if (verdict === '整章重写') return '补充重写要求(可选),如「节奏加快、悬念前置」'
    return '补充说明(可选)'
  })()

  return (
    <section className="rp-card rp-feedback">
      <h3 className="rp-card-title">本章审阅反馈</h3>
      <p className="rp-fb-sub">反馈会写入本书偏好档案,后续章纲与正文将自动沿用。</p>

      {reviewed ? (
        <p className="rp-reviewed-note" role="status">
          ✓ 本章已审(重启后同样解锁下一章);可再次反馈,将作为覆盖式追加记入偏好
        </p>
      ) : null}

      <div className="rp-verdicts" role="radiogroup" aria-label="审阅裁决">
        {VERDICTS.map((v) => {
          const active = verdict === v.value
          return (
            <button
              type="button"
              key={v.value}
              role="radio"
              aria-checked={active}
              className={'rp-verdict' + (active ? ' active' : '')}
              disabled={busy || disabled}
              onClick={() => {
                pickVerdict(v.value)
              }}
            >
              <span className="rp-verdict-label">{v.label}</span>
              <span className="rp-verdict-hint">{v.hint}</span>
            </button>
          )
        })}
      </div>

      <textarea
        className="form-input form-textarea rp-note"
        rows={3}
        value={note}
        disabled={busy || disabled}
        placeholder={hintText}
        onChange={(event) => {
          setNote(event.target.value)
          setLocalErr(null)
        }}
      />

      {localErr !== null ? (
        <p className="director-error" role="alert">
          {localErr}
        </p>
      ) : error !== null ? (
        <p className="director-error" role="alert">
          {error}
        </p>
      ) : null}
      {notice !== null ? (
        <p className="rp-notice" role="status">
          {notice}
        </p>
      ) : null}

      <div className="rp-fb-actions">
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || disabled}
          onClick={submit}
          title="把当前裁决与意见写进偏好档案"
        >
          提交反馈
        </button>
        {reviewed ? (
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={onNext}
            title="本章已审,开始下一章的章纲(编辑未保存改动会先弹确认)"
          >
            写下一章
          </button>
        ) : (
          <span className="rp-hint">提交反馈后可继续写下一章</span>
        )}
      </div>

      <div className="rp-fb-actions rp-fb-actions-alt">
        <button
          type="button"
          className="btn btn-mini"
          disabled={busy}
          onClick={onReroll}
          title="放弃当前正文流程,回到本章章纲重新构思(编辑未保存改动会先弹确认)"
        >
          回到章纲(重起)
        </button>
      </div>

      <p className="rp-pause-tip">可随时暂停:切到「编辑」手写,或稍后回到导演台续接当前进度。</p>
    </section>
  )
}
