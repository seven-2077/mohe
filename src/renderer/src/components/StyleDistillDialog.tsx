import { useCallback, useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import type { StyleStats } from '../lib/api'
import { api } from '../lib/api'
import { askConfirm } from '../lib/confirm'
import { canAdoptDraft, canSaveDraft, isDraftDirty } from '../lib/styleDraft'

interface StyleDistillDialogProps {
  open: boolean
  /** 目标书(蒸馏与草稿都落在该书目录内);null = 未选中书(弹窗不渲染) */
  book: { id: string; title: string } | null
  onClose: () => void
}

/** 阶段:idle 未生成 / generating 生成中 / draft 已出草稿(可编辑、可采纳) */
type Phase = 'idle' | 'generating' | 'draft'

/** 百分比展示(0-1 → 'xx.x%');虚词率量级小,展示 2 位小数。 */
function pct(x: number, digits = 1): string {
  return `${(x * 100).toFixed(digits)}%`
}

/** 统计摘要的展示行(标签 → 数值文本);口径与 main/quality/distill.ts 的注释一致。 */
function statRows(s: StyleStats): Array<[string, string]> {
  return [
    ['样本字数', `${s.样本字数} 字`],
    ['段落数', `${s.段落数}`],
    ['句数', `${s.句数}`],
    ['句长均值', `${s.句长均值.toFixed(1)} 字/句`],
    ['句长离散度(CV)', s.句长离散度.toFixed(2)],
    ['对话占比', pct(s.对话占比)],
    ['虚词率', pct(s.虚词率, 2)],
    ['第一人称比例', pct(s.第一人称比例)]
  ]
}

/**
 * 风格蒸馏弹窗(M2b Task 4):粘贴作家样本 → 生成风格档案草稿 → 编辑 → 采纳为正式风格。
 *
 * 语义(见计划 Task 4 与 domain/stylefile):
 * - 【生成草稿】走 api.style.distill:量化统计(确定性)+ AI 提炼要点 → 组装 Markdown 落盘
 *   style.draft.md,并回传统计与草稿全文;生成中禁用交互,失败红字提示(中文,来自主进程);
 * - 草稿可整篇编辑;【保存草稿】把编辑结果写回 style.draft.md(采纳复制的是文件内容,故编辑后须先保存);
 *   脏判定 = 与磁盘草稿不一致(含整篇清空),故「清空草稿」可保存、关闭时会按脏稿确认(见 lib/styleDraft);
 * - 【采纳为正式风格】经 ConfirmDialog 二次确认(明示「旧 style.md 会先备份为 style.md.bak-时间戳」),
 *   确认后保存草稿 + adoptDraft(主进程备份旧档案再覆盖 style.md);成功后提示并保留草稿以便对照;
 *   空/纯空白草稿不可采纳(与 stylefile 的拒绝口径一致),但可以保存。
 * - 【放弃】丢弃当前草稿编辑(有未保存改动时确认),不触碰 style.md;
 * - 打开时读回既有草稿(api.style.getDraft),重开弹窗/换书都能恢复上次编辑;
 * - 草稿只在人工采纳后才影响写作(采纳前 AI 上下文仍读旧 style.md)。
 */
function StyleDistillDialog({
  open,
  book,
  onClose
}: StyleDistillDialogProps): React.JSX.Element | null {
  const bookId = book?.id ?? null

  const [sample, setSample] = useState('')
  const [phase, setPhase] = useState<Phase>('idle')
  const [stats, setStats] = useState<StyleStats | null>(null)
  const [draft, setDraft] = useState('')
  /** 磁盘上的草稿内容(打开时的读回值 / 最近一次保存成功值);用于判「有未保存改动」 */
  const [saved, setSaved] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  /** 进行中的操作(整表禁用,防连点/防并发采纳) */
  const [busy, setBusy] = useState<'generate' | 'save' | 'adopt' | null>(null)

  // 打开/换书时(render 期)复位上一轮状态,再由下方 effect 读回该书既有草稿
  // (React 官方「render 期调整 state」模式,与 SearchDialog 同法;避免 effect 级联重置)。
  const key = open ? bookId : null
  const [prevKey, setPrevKey] = useState<string | null>(null)
  if (key !== prevKey) {
    setPrevKey(key)
    setSample('')
    setPhase('idle')
    setStats(null)
    setDraft('')
    setSaved('')
    setError(null)
    setNotice(null)
    setBusy(null)
  }

  // 读回既有草稿(冷启动恢复上次编辑);无草稿(新书)→ 保持空白
  useEffect(() => {
    if (key === null) return
    let alive = true
    void api.style
      .getDraft(key)
      .then((text) => {
        if (!alive) return
        const content = text ?? ''
        setDraft(content)
        setSaved(content)
        if (content !== '') setPhase('draft')
      })
      .catch((cause: unknown) => {
        if (!alive) return
        setError(cause instanceof Error ? cause.message : String(cause))
      })
    return () => {
      alive = false
    }
  }, [key])

  /**
   * 有未保存的草稿改动:与磁盘草稿**不一致即脏**,含「由非空整篇清空为空」。
   * (旧判定 `draft !== saved && draft.trim() !== ''` 把清空当成不脏 → 保存/采纳禁用、关闭不确认,
   * 清空意图静默丢失;空草稿是合法状态,见 lib/styleDraft 注释。)
   */
  const dirtyDraft = isDraftDirty(draft, saved)

  const fail = useCallback((cause: unknown): void => {
    setError(cause instanceof Error ? cause.message : String(cause))
  }, [])

  /** 【生成草稿】:统计 + AI 提炼 → 落盘 style.draft.md → 展示统计与草稿 */
  const generate = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (bookId === null || busy !== null) return
    if (sample.trim() === '') {
      setError('请先粘贴要蒸馏的作家样本文本')
      return
    }
    setBusy('generate')
    setError(null)
    setNotice(null)
    try {
      const res = await api.style.distill(bookId, sample)
      setStats(res.stats)
      setDraft(res.draft)
      setSaved(res.draft)
      setPhase('draft')
      setNotice('草稿已生成并保存为 style.draft.md;可编辑后「采纳为正式风格」,或「放弃」丢弃。')
    } catch (cause) {
      fail(cause)
    } finally {
      setBusy(null)
    }
  }

  /** 【保存草稿】:把编辑结果写回 style.draft.md(采纳复制的是文件内容) */
  const saveDraft = async (): Promise<void> => {
    if (bookId === null || busy !== null) return
    setBusy('save')
    setError(null)
    try {
      await api.style.saveDraft(bookId, draft)
      setSaved(draft)
      setNotice(
        draft.trim() === ''
          ? '已保存:style.draft.md 现为空草稿(清空已落盘);采纳为正式风格需要非空内容。'
          : '草稿已保存。'
      )
    } catch (cause) {
      fail(cause)
    } finally {
      setBusy(null)
    }
  }

  /** 【采纳为正式风格】:确认后先保存草稿,再备份旧 style.md 并以草稿覆盖 */
  const adopt = async (): Promise<void> => {
    if (bookId === null || busy !== null) return
    setError(null)
    const ok = await askConfirm({
      title: '采纳为正式风格',
      message:
        '将以当前草稿覆盖本书的正式风格档案 style.md,覆盖前旧档案会自动备份为 style.md.bak-时间戳(可手动恢复)。采纳后写作即按新档案执行,确定采纳吗?',
      confirmText: '采纳',
      cancelText: '取消',
      danger: true
    })
    if (!ok) return
    setBusy('adopt')
    setNotice(null)
    try {
      // 采纳读的是磁盘草稿:先保存当前编辑,避免「所见非所采纳」
      await api.style.saveDraft(bookId, draft)
      setSaved(draft)
      const res = await api.style.adoptDraft(bookId)
      setNotice(
        res.ok
          ? '已采纳为正式风格:style.md 已更新(旧档案已备份为 style.md.bak-时间戳)。'
          : '已采纳为正式风格。'
      )
    } catch (cause) {
      fail(cause)
    } finally {
      setBusy(null)
    }
  }

  /** 【放弃】:丢弃草稿编辑(未保存改动先确认);不触碰 style.md */
  const discard = async (): Promise<void> => {
    if (busy !== null) return
    if (dirtyDraft) {
      const ok = await askConfirm({
        title: '放弃草稿编辑',
        message: '当前草稿有未保存的修改,放弃后这些修改会丢失(磁盘上的草稿与 style.md 不受影响)。',
        confirmText: '放弃修改',
        cancelText: '继续编辑',
        danger: true
      })
      if (!ok) return
    }
    setDraft(saved)
    setError(null)
    setNotice(saved.trim() === '' ? '已放弃:该书暂无草稿。' : '已放弃修改,恢复为磁盘上的草稿。')
  }

  /** 关闭:有未保存改动时先确认(与【放弃】同语义,避免误关丢编辑) */
  const requestClose = async (): Promise<void> => {
    if (busy !== null) return
    if (dirtyDraft) {
      const ok = await askConfirm({
        title: '关闭风格蒸馏',
        message: '当前草稿有未保存的修改,关闭后这些修改会丢失(磁盘上的草稿与 style.md 不受影响)。',
        confirmText: '关闭并丢弃',
        cancelText: '继续编辑',
        danger: true
      })
      if (!ok) return
    }
    onClose()
  }

  if (!open || book === null) return null

  const locked = busy !== null

  return (
    <div
      className="modal-overlay"
      onClick={(event) => {
        if (event.target === event.currentTarget && !locked) void requestClose()
      }}
    >
      <div
        className="modal-card sd-card"
        role="dialog"
        aria-modal="true"
        aria-label="风格蒸馏"
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !locked) void requestClose()
        }}
      >
        <h2 className="modal-title sd-title">风格蒸馏 · {book.title || '未命名'}</h2>
        <p className="sd-intro">
          粘贴一段作家样本(样章/喜欢的段落),由 AI 提炼风格要点,并附确定性量化统计,生成
          <code> style.draft.md </code>
          草稿。草稿不会影响写作;<strong>人工「采纳为正式风格」后</strong>才覆盖
          style.md(覆盖前自动备份旧档案)。
        </p>

        <form className="sd-form" onSubmit={(event) => void generate(event)}>
          <label className="sd-field">
            <span className="sd-label">作家样本(粘贴文本;超 12000 字自尾部截去)</span>
            <textarea
              className="form-input form-textarea sd-sample"
              value={sample}
              onChange={(event) => setSample(event.target.value)}
              placeholder="粘贴要拆解的作家样章正文……"
              disabled={locked}
              autoFocus
            />
          </label>
          <div className="sd-actions">
            <button type="submit" className="btn btn-primary" disabled={locked}>
              {busy === 'generate' ? '蒸馏中…' : '生成草稿'}
            </button>
            <span className="sd-hint">
              {phase === 'draft'
                ? '重新生成会覆盖当前草稿(磁盘与编辑框同时更新)'
                : '生成后可编辑草稿再采纳'}
            </span>
          </div>
        </form>

        {error !== null ? (
          <div className="form-error sd-error" role="alert">
            {error}
          </div>
        ) : null}
        {notice !== null ? <div className="sd-notice">{notice}</div> : null}

        {stats !== null ? (
          <section className="sd-section">
            <h3 className="sd-section-title">统计摘要(生成依据)</h3>
            <dl className="sd-stats">
              {statRows(stats).map(([label, value]) => (
                <div className="sd-stat" key={label}>
                  <dt className="sd-stat-label">{label}</dt>
                  <dd className="sd-stat-value">{value}</dd>
                </div>
              ))}
            </dl>
          </section>
        ) : null}

        {phase === 'draft' ? (
          <section className="sd-section">
            <h3 className="sd-section-title">
              草稿(style.draft.md)
              {dirtyDraft ? <span className="sd-dirty"> · 有未保存修改</span> : null}
            </h3>
            <textarea
              className="form-input form-textarea sd-draft"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              aria-label="风格档案草稿(可编辑)"
              disabled={locked}
            />
            <div className="sd-actions">
              <button
                type="button"
                className="btn btn-mini"
                disabled={!canSaveDraft(draft, saved, locked)}
                onClick={() => void saveDraft()}
              >
                {busy === 'save' ? '保存中…' : '保存草稿'}
              </button>
              <button
                type="button"
                className="btn btn-mini btn-primary"
                disabled={!canAdoptDraft(draft, locked)}
                onClick={() => void adopt()}
              >
                {busy === 'adopt' ? '采纳中…' : '采纳为正式风格'}
              </button>
              <button
                type="button"
                className="btn btn-mini"
                disabled={locked}
                onClick={() => void discard()}
              >
                放弃
              </button>
            </div>
            {draft.trim() === '' ? (
              <p className="sd-hint sd-hint-empty">
                草稿当前为空:【保存草稿】会落盘一份空草稿(清空意图得以保存);采纳需要非空内容。
              </p>
            ) : null}
          </section>
        ) : null}

        <div className="sd-footer">
          <button
            type="button"
            className="btn"
            disabled={locked}
            onClick={() => void requestClose()}
          >
            关闭
          </button>
        </div>
      </div>
    </div>
  )
}

export default StyleDistillDialog
