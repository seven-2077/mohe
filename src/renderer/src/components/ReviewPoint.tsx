import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../lib/api'
import type {
  ChapterInfo,
  DirectorChapterPlan,
  DirectorPlanDoc,
  DirectorWriteResult
} from '../lib/api'
import QualityPanel from './QualityPanel'
import Preview from './Preview'
import { askConfirm } from '../lib/confirm'
import { AUTO_MAX_CHAPTERS, autoStopMessage } from '../lib/autoStop'

type View = 'boot' | 'ready' | 'outline' | 'reading'
type 写作档位 = '每章' | '每卷' | '全自动'

interface ReviewPointProps {
  bookId: string
  onDirtyChange?: (dirty: boolean) => void
  onActivityChange?: (active: boolean) => void
  onChaptersChanged?: () => void
  onOpenSettings?: () => void
}

const GEARS: ReadonlyArray<{ value: 写作档位; label: string; hint: string }> = [
  { value: '每章', label: '逐章', hint: '每章写完暂停，审阅确认后再推进' },
  { value: '每卷', label: '连写本卷', hint: '自动写完当前卷剩余章节后停下' },
  { value: '全自动', label: '全自动', hint: '连续写至全书计划完成，可随时中止' }
]

function msgOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

function chapterLabel(key: string | null): string {
  if (key === null) return ''
  const n = Number.parseInt(key, 10)
  return Number.isNaN(n) ? key : `第 ${n} 章`
}

function keyNum(key: string | null): number {
  if (key === null) return 0
  const n = Number.parseInt(key, 10)
  return Number.isNaN(n) ? 0 : n
}

function nextSortKeyOf(chapters: ChapterInfo[]): string {
  const max = chapters.reduce((m, c) => {
    const n = Number.parseInt(c.sortKey, 10)
    return Number.isNaN(n) ? m : Math.max(m, n)
  }, 0)
  return String(max + 1).padStart(3, '0')
}

function volSize(v: number): number {
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0
}

function planTotal(plan: DirectorPlanDoc | null): number {
  if (plan === null) return 0
  return plan.卷.reduce((acc, v) => acc + volSize(v.章数建议), 0)
}

function volumeEndNum(plan: DirectorPlanDoc | null, n: number): number {
  if (plan === null) return 0
  let acc = 0
  for (const v of plan.卷) {
    acc += volSize(v.章数建议)
    if (n <= acc) return acc
  }
  return acc
}

function volumePlanSize(plan: DirectorPlanDoc | null, n: number): number {
  if (plan === null) return 0
  let acc = 0
  for (const v of plan.卷) {
    const size = volSize(v.章数建议)
    if (size === 0) continue
    acc += size
    if (n <= acc) return size
  }
  return 0
}

/**
 * 导演台 · 逐章创作（左轨控制 + 右台聚焦 双栏排版）。
 * 左轨集中管理「分卷进度、写作模式、已写章节列表」，右台只聚焦当前一步（章纲 / 审阅），告别多层横条堆叠。
 */
export default function ReviewPoint({
  bookId,
  onDirtyChange,
  onActivityChange,
  onChaptersChanged,
  onOpenSettings
}: ReviewPointProps): React.JSX.Element {
  const [view, setView] = useState<View>('boot')
  const [busy, setBusy] = useState<string | null>('正在读取进度…')
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const [planDoc, setPlanDoc] = useState<DirectorPlanDoc | null>(null)
  const [chapters, setChapters] = useState<ChapterInfo[]>([])
  const [gear, setGear] = useState<写作档位>('每章')

  const [key, setKey] = useState<string | null>(null)
  const [outline, setOutline] = useState<DirectorChapterPlan | null>(null)
  const [outlineEdit, setOutlineEdit] = useState(false)
  const [chosenTitle, setChosenTitle] = useState<string | null>(null)

  const [chapter, setChapter] = useState<ChapterInfo | null>(null)
  const [body, setBody] = useState('')
  const [result, setResult] = useState<DirectorWriteResult | null>(null)
  const [editMode, setEditMode] = useState(false)
  const [editText, setEditText] = useState('')
  const [savingEdit, setSavingEdit] = useState(false)

  const [feedbackNote, setFeedbackNote] = useState('')
  const [showQuality, setShowQuality] = useState(false)

  const autoCtlRef = useRef({ paused: false, alive: true })
  const seqRef = useRef(0)

  const isDirty = editMode && editText !== body

  useEffect(() => {
    onDirtyChange?.(isDirty)
  }, [isDirty, onDirtyChange])

  useEffect(() => {
    onActivityChange?.(busy !== null || running)
  }, [busy, running, onActivityChange])

  const allowDiscardIfDirty = async (): Promise<boolean> => {
    if (!isDirty) return true
    return askConfirm({
      title: '放弃未保存修改',
      message: '当前正文有未保存的改动，确定放弃并继续吗？',
      confirmText: '放弃修改',
      cancelText: '保留修改',
      danger: true
    })
  }

  const openChapterReading = useCallback(
    async (ch: ChapterInfo, res: DirectorWriteResult | null, seq: number): Promise<void> => {
      const text = await api.chapters.read(bookId, ch.id)
      if (seq !== seqRef.current) return
      setKey(ch.sortKey)
      setChapter(ch)
      setBody(text)
      setResult(res)
      setEditMode(false)
      setEditText('')
      setFeedbackNote('')
      setError(null)
      setView('reading')
      setBusy(null)
    },
    [bookId]
  )

  const boot = useCallback(async (): Promise<void> => {
    const seq = ++seqRef.current
    setBusy('正在读取进度…')
    setError(null)
    try {
      const [st, list] = await Promise.all([
        api.director.status(bookId),
        api.chapters.list(bookId)
      ])
      if (seq !== seqRef.current) return
      setPlanDoc(st.plan ?? null)
      setChapters(list)
      setGear(st.step.档位 ?? '每章')

      if (st.awaitingKey) {
        const ch = list.find((c) => c.sortKey === st.awaitingKey) ?? null
        if (ch) {
          await openChapterReading(ch, null, seq)
          return
        }
      }

      if (st.step.step === 'rolling' && st.step.currentKey) {
        const savedOutline = await api.director.getOutline(bookId, st.step.currentKey).catch(() => null)
        if (seq !== seqRef.current) return
        if (savedOutline !== null) {
          setKey(st.step.currentKey)
          setOutline(savedOutline)
          setOutlineEdit(false)
          setChosenTitle(savedOutline.标题候选[0] ?? null)
          setView('outline')
          setBusy(null)
          return
        }
      }

      const nextKey = nextSortKeyOf(list)
      setKey(nextKey)
      setOutline(null)
      setChapter(null)
      setView('ready')
      setBusy(null)
    } catch (cause) {
      if (seq !== seqRef.current) return
      setError(`进度读取失败 · ${msgOf(cause)}`)
      setBusy(null)
      setView('boot')
    }
  }, [bookId, openChapterReading])

  useEffect(() => {
    const ctl = autoCtlRef.current
    ctl.alive = true
    void boot()
    return () => {
      seqRef.current += 1
      ctl.alive = false
    }
  }, [boot])

  const stopNow = (): void => {
    autoCtlRef.current.paused = true
    seqRef.current += 1
    void api.director.cancel(bookId)
    setRunning(false)
    setBusy(null)
    setNotice('已中止当前 AI 任务。')
  }

  const generateOutlineFor = async (targetKey: string): Promise<void> => {
    if (busy !== null || running) return
    if (!(await allowDiscardIfDirty())) return
    const seq = ++seqRef.current
    setBusy(`AI 正在构思${chapterLabel(targetKey)}章纲…`)
    setError(null)
    setNotice(null)
    try {
      const cp = await api.director.next(bookId, targetKey)
      if (seq !== seqRef.current) return
      setKey(targetKey)
      setOutline(cp)
      setOutlineEdit(false)
      setChosenTitle(cp.标题候选[0] ?? null)
      setView('outline')
      setBusy(null)
    } catch (cause) {
      if (seq !== seqRef.current) return
      setError(`章纲生成失败 · ${msgOf(cause)}`)
      setBusy(null)
    }
  }

  const saveEditedOutline = async (): Promise<void> => {
    if (key === null || outline === null || busy !== null) return
    setBusy('正在保存章纲修改…')
    setError(null)
    try {
      const saved = await api.director.saveOutline(bookId, key, outline)
      setOutline(saved)
      setOutlineEdit(false)
      setNotice('章纲已保存，生成正文将严格按此执行。')
    } catch (cause) {
      setError(`章纲保存失败 · ${msgOf(cause)}`)
    } finally {
      setBusy(null)
    }
  }

  const writeChapterBody = async (
    targetKey: string,
    seq: number,
    opts: { auto?: boolean; repairNote?: string } = {}
  ): Promise<ChapterInfo> => {
    setBusy(
      opts.repairNote
        ? `AI 正在按意见修订${chapterLabel(targetKey)}…`
        : `AI 正在写作${chapterLabel(targetKey)}正文并自审…`
    )
    setError(null)
    const before = await api.chapters.list(bookId)
    if (seq !== seqRef.current) throw new Error('已取消')
    const existed = before.some((c) => c.sortKey === targetKey)

    const res = await api.director.write(bookId, targetKey, opts.repairNote)
    if (seq !== seqRef.current) throw new Error('已取消')

    const after = await api.chapters.list(bookId)
    if (seq !== seqRef.current) throw new Error('已取消')
    let ch = after.find((c) => c.sortKey === targetKey) ?? null
    if (ch === null) throw new Error('正文已生成，但未找到章节文件')

    if (!existed && !opts.auto && chosenTitle && chosenTitle !== ch.title) {
      const renamed = await api.chapters.rename(bookId, ch.id, chosenTitle).catch(() => null)
      if (renamed) ch = renamed
    }

    const latest = await api.chapters.list(bookId)
    setChapters(latest)
    onChaptersChanged?.()
    await openChapterReading(ch, res, seq)
    return ch
  }

  const handleGenerateBody = async (): Promise<void> => {
    if (key === null || busy !== null || running) return
    if (outlineEdit && outline !== null) {
      await api.director.saveOutline(bookId, key, outline).catch(() => undefined)
      setOutlineEdit(false)
    }
    const seq = ++seqRef.current
    try {
      await writeChapterBody(key, seq)
    } catch (cause) {
      if (seq !== seqRef.current) return
      setError(`正文生成失败 · ${msgOf(cause)}`)
      setBusy(null)
    }
  }

  const handleApproveAndNext = async (): Promise<void> => {
    if (key === null || busy !== null || running) return
    if (!(await allowDiscardIfDirty())) return
    const seq = ++seqRef.current
    setBusy('正在记录审阅并推进到下一章…')
    setError(null)
    try {
      await api.director.review(bookId, key, {
        verdict: feedbackNote.trim() ? '自定义' : '继续',
        note: feedbackNote.trim() || undefined
      })
      if (seq !== seqRef.current) return
      const list = await api.chapters.list(bookId)
      if (seq !== seqRef.current) return
      setChapters(list)
      const nextKey = nextSortKeyOf(list)
      setKey(nextKey)
      setOutline(null)
      setChapter(null)
      setFeedbackNote('')
      setNotice(`已通过 ${chapterLabel(key)}，准备进入 ${chapterLabel(nextKey)}。`)
      setView('ready')
      setBusy(null)
    } catch (cause) {
      if (seq !== seqRef.current) return
      setError(`提交审阅失败 · ${msgOf(cause)}`)
      setBusy(null)
    }
  }

  const handleRepairCurrent = async (overrideNote?: string): Promise<void> => {
    if (key === null || busy !== null || running) return
    const note = (overrideNote ?? feedbackNote).trim()
    if (!note) {
      setError('请先填写返修意见（例如：压缩开头铺垫、增强对话张力）。')
      return
    }
    if (!(await allowDiscardIfDirty())) return
    const seq = ++seqRef.current
    try {
      await writeChapterBody(key, seq, { repairNote: note })
      if (seq !== seqRef.current) return
      setNotice('已按意见修订完成（旧稿已自动快照留底）。')
    } catch (cause) {
      if (seq !== seqRef.current) return
      setError(`返修失败 · ${msgOf(cause)}`)
      setBusy(null)
    }
  }

  const handleSaveBodyEdit = async (): Promise<void> => {
    if (chapter === null || savingEdit) return
    setSavingEdit(true)
    setError(null)
    try {
      const res = await api.chapters.save(bookId, chapter.id, editText)
      setChapter((prev) => (prev ? { ...prev, wordCount: res.wordCount } : prev))
      setResult((prev) => (prev ? { ...prev, wordCount: res.wordCount } : prev))
      setBody(editText)
      setEditMode(false)
      setNotice('正文修改已保存。')
      onChaptersChanged?.()
    } catch (cause) {
      setError(`保存失败 · ${msgOf(cause)}`)
    } finally {
      setSavingEdit(false)
    }
  }

  const changeGear = async (g: 写作档位): Promise<void> => {
    if (running || busy !== null || g === gear) return
    try {
      await api.director.setGear(bookId, g)
      setGear(g)
    } catch (cause) {
      setError(`模式切换失败 · ${msgOf(cause)}`)
    }
  }

  const runAuto = async (): Promise<void> => {
    if (running || busy !== null || gear === '每章') return
    const g = gear
    setRunning(true)
    setError(null)
    setNotice(null)
    autoCtlRef.current.paused = false

    try {
      const list0 = await api.chapters.list(bookId)
      const nextNum0 = keyNum(nextSortKeyOf(list0))
      const endNum =
        g === '每卷'
          ? volumeEndNum(planDoc, nextNum0)
          : planDoc !== null
            ? planTotal(planDoc)
            : nextNum0

      if (endNum === 0) {
        setNotice('全书规划未设定章节数，请先在「02 全书规划」补全分卷章数。')
        return
      }
      if (nextNum0 > endNum) {
        setNotice(`已到达计划末尾（共 ${endNum} 章）。`)
        return
      }

      let pausedStop = false
      let targetDone = false
      let guard = 0

      while (autoCtlRef.current.alive) {
        if (autoCtlRef.current.paused) {
          pausedStop = true
          break
        }
        const curList = await api.chapters.list(bookId)
        if (!autoCtlRef.current.alive) return
        const nextKey = nextSortKeyOf(curList)
        if (keyNum(nextKey) > endNum) {
          targetDone = true
          break
        }
        if (guard >= AUTO_MAX_CHAPTERS) break
        guard += 1

        const seq = ++seqRef.current
        setBusy(`自动连写：正在构思 ${chapterLabel(nextKey)} 章纲…`)
        const cp = await api.director.next(bookId, nextKey)
        if (!autoCtlRef.current.alive || autoCtlRef.current.paused) {
          pausedStop = true
          break
        }
        setOutline(cp)
        await writeChapterBody(nextKey, seq, { auto: true })
        if (!autoCtlRef.current.alive || autoCtlRef.current.paused) {
          pausedStop = true
          break
        }
        await api.director.review(bookId, nextKey, { verdict: '继续', note: '自动' })
      }

      setNotice(
        autoStopMessage({
          paused: pausedStop,
          targetDone,
          volumeMode: g === '每卷',
          endNum,
          volumePlanSize: volumePlanSize(planDoc, endNum)
        })
      )
    } catch (cause) {
      if (!autoCtlRef.current.alive) return
      if (msgOf(cause).includes('已取消')) {
        setNotice('已中止自动连写。')
      } else {
        setError(`自动连写中断 · ${msgOf(cause)}`)
      }
    } finally {
      autoCtlRef.current.paused = false
      setRunning(false)
      setBusy(null)
    }
  }

  const handleSelectHistoryChapter = async (ch: ChapterInfo): Promise<void> => {
    if (busy !== null || running) return
    if (!(await allowDiscardIfDirty())) return
    const seq = ++seqRef.current
    setBusy(`正在载入 ${chapterLabel(ch.sortKey)}…`)
    try {
      await openChapterReading(ch, null, seq)
    } catch (cause) {
      setError(`载入章节失败 · ${msgOf(cause)}`)
      setBusy(null)
    }
  }

  const handleJumpToNextNew = async (): Promise<void> => {
    if (busy !== null || running) return
    if (!(await allowDiscardIfDirty())) return
    const nextKey = nextSortKeyOf(chapters)
    const saved = await api.director.getOutline(bookId, nextKey).catch(() => null)
    setKey(nextKey)
    setChapter(null)
    if (saved) {
      setOutline(saved)
      setChosenTitle(saved.标题候选[0] ?? null)
      setView('outline')
    } else {
      setOutline(null)
      setView('ready')
    }
  }

  const totalPlanned = planTotal(planDoc)
  const nextUnwrittenKey = nextSortKeyOf(chapters)

  return (
    <div className="dir-workspace">
      {/* 左轨：集中收口「模式控制 / 分卷进度 / 章节列表」 */}
      <aside className="dir-rail">
        <div className="dir-rail-block">
          <div className="dir-rail-label">写作模式</div>
          <div className="dir-mode-stack" role="radiogroup" aria-label="写作模式">
            {GEARS.map((g) => (
              <button
                key={g.value}
                type="button"
                role="radio"
                aria-checked={gear === g.value}
                className={'dir-mode-btn' + (gear === g.value ? ' on' : '')}
                disabled={running || busy !== null}
                title={g.hint}
                onClick={() => void changeGear(g.value)}
              >
                {g.label}
              </button>
            ))}
          </div>
          {busy !== null || running ? (
            <button type="button" className="btn btn-danger" style={{ width: '100%', marginTop: 10 }} onClick={stopNow}>
              停止当前任务
            </button>
          ) : gear !== '每章' ? (
            <button type="button" className="btn btn-primary" style={{ width: '100%', marginTop: 10 }} onClick={() => void runAuto()}>
              {gear === '每卷' ? '连写本卷' : '开始自动连写'}
            </button>
          ) : null}
        </div>

        {planDoc && planDoc.卷.length > 0 ? (
          <div className="dir-rail-block">
            <div className="dir-rail-head">
              <span className="dir-rail-label">分卷进度</span>
              <span className="dir-rail-stat">{chapters.length}/{totalPlanned}</span>
            </div>
            <div className="dir-vol-list">
              {planDoc.卷.map((v, vi) => {
                const segColors = ['seg-celadon', 'seg-gold', 'seg-indigo', 'seg-cinnabar'] as const
                const segColor = segColors[vi % segColors.length]
                const size = volSize(v.章数建议) || 1
                const prevSum = planDoc.卷.slice(0, vi).reduce((a, x) => a + (volSize(x.章数建议) || 1), 0)
                const doneInVol = Math.max(0, Math.min(size, chapters.length - prevSum))
                const pct = Math.round((doneInVol / size) * 100)
                return (
                  <div key={vi} className={`dir-vol-mini ${segColor}`}>
                    <div className="dir-vol-mini-top">
                      <span>{v.标题}</span>
                      <b>{doneInVol}/{size}</b>
                    </div>
                    <div className="dir-vol-bar">
                      <i style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        ) : null}

        <div className="dir-rail-block dir-rail-chapters">
          <div className="dir-rail-head">
            <span className="dir-rail-label">章节轨</span>
            <button
              type="button"
              className="btn btn-mini btn-celadon"
              disabled={busy !== null || running}
              onClick={() => void handleJumpToNextNew()}
            >
              写 {chapterLabel(nextUnwrittenKey)}
            </button>
          </div>
          <div className="dir-ch-list">
            {chapters.map((c) => {
              const active = view === 'reading' && chapter?.id === c.id
              return (
                <button
                  key={c.id}
                  type="button"
                  className={'dir-ch-item' + (active ? ' on' : '')}
                  disabled={busy !== null || running}
                  onClick={() => void handleSelectHistoryChapter(c)}
                >
                  <span className="dir-ch-num">{c.sortKey}</span>
                  <span className="dir-ch-title">{c.title}</span>
                </button>
              )
            })}
            <button
              type="button"
              className={'dir-ch-item next' + (view === 'outline' || view === 'ready' ? ' on' : '')}
              disabled={busy !== null || running}
              onClick={() => void handleJumpToNextNew()}
            >
              <span className="dir-ch-num">{nextUnwrittenKey}</span>
              <span className="dir-ch-title">待写新章</span>
            </button>
          </div>
        </div>
      </aside>

      {/* 右主舞台：只聚焦当前这一步，视野开阔无堆叠 */}
      <div className="dir-main-stage">
        {busy !== null ? <div className="dir-loading">{busy}</div> : null}
        {error ? <div className="dir-alert" role="alert">{error}</div> : null}
        {notice ? <div className="dir-ok" role="status">{notice}</div> : null}

        {view === 'boot' && busy === null ? (
          <div className="dir-empty-box">
            <button type="button" className="btn btn-primary" onClick={() => void boot()}>
              重试读取
            </button>
          </div>
        ) : null}

        {view === 'ready' && key !== null ? (
          <div className="dir-ready-card">
            <div className="dir-ready-eyebrow">下一步 · {chapterLabel(key)}</div>
            <h3 className="dir-ready-title">拟定本章章纲</h3>
            <p className="dir-desc">
              AI 会结合全书规划、角色与世界观档案、前情摘要和你的偏好，先出章纲供你确认或微调。
            </p>
            <div style={{ display: 'flex', gap: 12, justifyContent: 'center', marginTop: 22 }}>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy !== null || running}
                onClick={() => void generateOutlineFor(key)}
              >
                生成 {chapterLabel(key)} 章纲
              </button>
            </div>
          </div>
        ) : null}

        {view === 'outline' && outline !== null && key !== null ? (
          <section className="dir-section">
            <div className="dir-section-head">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <span className="sheet-seal-tag">{chapterLabel(key)} · 章纲</span>
                <span className="dir-muted">预计 {outline.预计字数} 字</span>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                {outlineEdit ? (
                  <>
                    <button type="button" className="btn btn-primary btn-mini" onClick={() => void saveEditedOutline()}>
                      保存章纲
                    </button>
                    <button type="button" className="btn btn-mini" onClick={() => setOutlineEdit(false)}>
                      取消
                    </button>
                  </>
                ) : (
                  <>
                    <button type="button" className="btn btn-mini" disabled={busy !== null} onClick={() => setOutlineEdit(true)}>
                      编辑章纲
                    </button>
                    <button type="button" className="btn btn-mini" disabled={busy !== null} onClick={() => void generateOutlineFor(key)}>
                      换一版
                    </button>
                  </>
                )}
              </div>
            </div>

            {outlineEdit ? (
              <div className="dir-form-stack" style={{ marginTop: 16 }}>
                <label className="dir-field">
                  <span>本章目的</span>
                  <textarea rows={2} value={outline.目的} onChange={(e) => setOutline({ ...outline, 目的: e.target.value })} />
                </label>
                <div className="dir-grid-2">
                  <label className="dir-field">
                    <span>开头钩子</span>
                    <textarea rows={2} value={outline.开头钩子} onChange={(e) => setOutline({ ...outline, 开头钩子: e.target.value })} />
                  </label>
                  <label className="dir-field">
                    <span>章末钩子</span>
                    <textarea rows={2} value={outline.章末钩子} onChange={(e) => setOutline({ ...outline, 章末钩子: e.target.value })} />
                  </label>
                </div>
                <div className="dir-grid-2">
                  <label className="dir-field">
                    <span>情绪基调</span>
                    <input className="binput" value={outline.情绪} onChange={(e) => setOutline({ ...outline, 情绪: e.target.value })} />
                  </label>
                  <label className="dir-field">
                    <span>预计字数</span>
                    <input
                      className="binput"
                      type="number"
                      value={outline.预计字数}
                      onChange={(e) => setOutline({ ...outline, 预计字数: Number.parseInt(e.target.value, 10) || 2000 })}
                    />
                  </label>
                </div>
                <div className="dir-field">
                  <span>节拍推进</span>
                  {outline.节拍.map((b, i) => (
                    <div key={i} className="dir-row-card" style={{ marginTop: 6 }}>
                      <div className="dir-grid-3">
                        <input className="binput" value={b.目标} placeholder="目标"
                          onChange={(e) => setOutline({ ...outline, 节拍: outline.节拍.map((x, xi) => (xi === i ? { ...x, 目标: e.target.value } : x)) })} />
                        <input className="binput" value={b.障碍} placeholder="障碍"
                          onChange={(e) => setOutline({ ...outline, 节拍: outline.节拍.map((x, xi) => (xi === i ? { ...x, 障碍: e.target.value } : x)) })} />
                        <input className="binput" value={b.悬念} placeholder="悬念"
                          onChange={(e) => setOutline({ ...outline, 节拍: outline.节拍.map((x, xi) => (xi === i ? { ...x, 悬念: e.target.value } : x)) })} />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="dir-storyboard">
                <div className="sb-summary-band">
                  <div className="sb-summary-item">
                    <span className="sb-tag tag-celadon">目的</span>
                    <p>{outline.目的}</p>
                  </div>
                  <div className="sb-summary-item">
                    <span className="sb-tag tag-indigo">情绪</span>
                    <p>{outline.情绪}</p>
                  </div>
                </div>

                <div className="sb-beats-wrap">
                  <div className="sb-beats-rail">
                    {outline.节拍.map((b, i) => (
                      <div key={i} className="sb-beat-card">
                        <div className="sb-beat-no">0{i + 1}</div>
                        <div className="sb-beat-cols">
                          <div className="sb-beat-item"><em className="em-celadon">目标</em><span>{b.目标}</span></div>
                          <div className="sb-beat-item"><em className="em-cinnabar">障碍</em><span>{b.障碍}</span></div>
                          <div className="sb-beat-item"><em className="em-indigo">悬念</em><span>{b.悬念}</span></div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="sb-hooks-band">
                  <div className="sb-callout sb-hook-open">
                    <span className="sb-tag tag-cinnabar">开头钩子</span>
                    <p>{outline.开头钩子}</p>
                  </div>
                  <div className="sb-callout sb-hook-end">
                    <span className="sb-tag tag-gold">章末钩子</span>
                    <p>{outline.章末钩子}</p>
                  </div>
                </div>
              </div>
            )}

            <div className="dir-outline-foot">
              <div className="dir-chip-row">
                {outline.标题候选.map((t) => (
                  <button
                    key={t}
                    type="button"
                    className={'dir-title-opt' + (chosenTitle === t ? ' on' : '')}
                    onClick={() => setChosenTitle(t)}
                  >
                    {t}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy !== null || running}
                onClick={() => void handleGenerateBody()}
              >
                按此章纲生成正文 →
              </button>
            </div>
          </section>
        ) : null}

        {view === 'reading' && chapter !== null && key !== null ? (
          <div className="dir-reading-stack">
            <section className="dir-section">
              <div className="dir-section-head">
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span className="sheet-seal-tag">{chapter.sortKey}</span>
                  <span className="dir-section-title">{chapter.title}</span>
                  <span className="dir-muted">{(result?.wordCount ?? chapter.wordCount).toLocaleString()} 字</span>
                  {result !== null ? (
                    <span className={'dir-badge ' + (result.selfCheckPass ? 'ok' : 'warn')}>
                      {result.selfCheckPass ? '自审通过' : `已修订 (${result.issues.length})`}
                    </span>
                  ) : null}
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  {editMode ? (
                    <>
                      <button type="button" className="btn btn-primary btn-mini" disabled={savingEdit} onClick={() => void handleSaveBodyEdit()}>
                        {savingEdit ? '保存中…' : '保存正文'}
                      </button>
                      <button type="button" className="btn btn-mini" onClick={() => { setEditMode(false); setEditText('') }}>
                        取消
                      </button>
                    </>
                  ) : (
                    <>
                      <button type="button" className="btn btn-mini" disabled={busy !== null || running} onClick={() => { setEditText(body); setEditMode(true) }}>
                        直接编辑
                      </button>
                      <button type="button" className={'btn btn-mini' + (showQuality ? ' btn-celadon' : '')} onClick={() => setShowQuality((v) => !v)}>
                        {showQuality ? '收起质检' : '质检 / 摘要'}
                      </button>
                    </>
                  )}
                </div>
              </div>

              {editMode ? (
                <textarea className="dir-body-editor" value={editText} onChange={(e) => setEditText(e.target.value)} rows={16} />
              ) : (
                <div className="dir-body-preview">
                  <Preview markdown={body} />
                </div>
              )}
            </section>

            {showQuality ? (
              <QualityPanel
                key={`qp-${key}`}
                bookId={bookId}
                sortKey={key}
                place="review"
                getText={() => (editMode ? editText : body)}
                locked={busy !== null || running}
                onOpenSettings={onOpenSettings ?? ((): void => {})}
                onRepair={(note) => { void handleRepairCurrent(note) }}
              />
            ) : null}

            <section className="dir-section">
              <textarea
                rows={2}
                style={{ width: '100%' }}
                value={feedbackNote}
                disabled={busy !== null || running || editMode}
                placeholder="写下你的修改意见或下一章偏好（可留空直接通过）"
                onChange={(e) => setFeedbackNote(e.target.value)}
              />
              <div className="dir-review-actions">
                <button type="button" className="btn btn-primary" disabled={busy !== null || running || editMode} onClick={() => void handleApproveAndNext()}>
                  通过，写下一章 →
                </button>
                <button type="button" className="btn btn-celadon" disabled={busy !== null || running || editMode || feedbackNote.trim() === ''} onClick={() => void handleRepairCurrent()}>
                  按意见返修本章
                </button>
                <button type="button" className="btn" disabled={busy !== null || running || editMode} onClick={() => void generateOutlineFor(key)}>
                  推倒重起本章
                </button>
              </div>
            </section>
          </div>
        ) : null}
      </div>
    </div>
  )
}
