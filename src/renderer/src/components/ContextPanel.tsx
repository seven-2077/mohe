import { useEffect, useRef, useState } from 'react'
import SnapshotPanel from './SnapshotPanel'
import QualityPanel from './QualityPanel'
import { countWords } from './EditorPane'
import type { BookMeta, ChapterInfo, SnapshotInfo } from '../lib/api'
import type { AiActionName, AiDraftState, AiRange } from '../lib/aiWriter'

/** 时间显示:MM-DD HH:mm(本地时区) */
function fmtStamp(iso: string): string {
  const d = new Date(iso)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** 与编辑器底部字数栏一致的千分位格式 */
function fmtCount(n: number): string {
  return n.toLocaleString('en-US')
}

/** M1 动作集(与 main/ai/prompts 的 AiAction 一一对应);中文标签固定顺序 */
const ACTION_ORDER: AiActionName[] = ['continue', 'expand', 'polish', 'rewrite']
const ACTION_LABELS: Record<AiActionName, string> = {
  continue: '续写',
  expand: '扩写',
  polish: '润色',
  rewrite: '局部重写'
}

interface ContextPanelProps {
  book: BookMeta | null
  chapter: ChapterInfo | null
  chapterText: string
  snapshots: SnapshotInfo[] | null
  snapshotsFailed: boolean
  onRestoreSnapshot: (name: string) => Promise<boolean>
  aiSel: AiRange | null
  aiDraft: AiDraftState
  aiOpError: string | null
  onRunAi: (action: AiActionName, instruction: string) => Promise<void>
  onStopAi: () => void
  onKeepPartialAi: () => void
  onAdoptAi: () => Promise<boolean>
  onDiscardAi: () => void
  onOpenSettings: () => void
  /** 可选:只展示右栏某一分栏(收口信息密度,默认 all 兼容旧用法) */
  section?: 'all' | 'ai' | 'quality' | 'snapshots'
  /** 可选:打开风格蒸馏弹窗 */
  onOpenStyleDistill?: () => void
}

function isConfigHint(text: string | null): boolean {
  return text !== null && (text.includes('服务商') || text.includes('API Key'))
}

function ContextPanel({
  book,
  chapter,
  chapterText,
  snapshots,
  snapshotsFailed,
  onRestoreSnapshot,
  aiSel,
  aiDraft,
  aiOpError,
  onRunAi,
  onStopAi,
  onKeepPartialAi,
  onAdoptAi,
  onDiscardAi,
  onOpenSettings,
  section = 'all',
  onOpenStyleDistill
}: ContextPanelProps): React.JSX.Element {
  const [picked, setPicked] = useState<AiActionName | null>(null)
  const [instruction, setInstruction] = useState('')
  const [adoptBusy, setAdoptBusy] = useState(false)
  const resultRef = useRef<HTMLDivElement | null>(null)

  const running = aiDraft.phase === 'running'
  const hasSel = aiSel !== null
  const effectiveAction: AiActionName = picked ?? (hasSel ? 'rewrite' : 'continue')

  useEffect(() => {
    if (running && resultRef.current !== null) {
      resultRef.current.scrollTop = resultRef.current.scrollHeight
    }
  }, [aiDraft.buffer, running])

  if (!book) {
    return (
      <div className="rpanel">
        <div className="rhead">上下文面板</div>
        <div className="context-card-hint">打开一本书后，此处展示 AI 写作、质检与快照。</div>
      </div>
    )
  }

  const styleNote = book.styleNote.trim()
  const selected = chapter !== null
  const runningLabel = aiDraft.action !== null ? ACTION_LABELS[aiDraft.action] : ''

  const pickAction = (a: AiActionName): void => {
    setPicked(a)
  }

  const canGenerate =
    selected && !running && !adoptBusy && (effectiveAction !== 'rewrite' || hasSel)

  const handleGenerate = (): void => {
    if (!canGenerate) return
    void onRunAi(effectiveAction, instruction)
  }

  const handleAdopt = async (): Promise<void> => {
    if (adoptBusy || running) return
    setAdoptBusy(true)
    try {
      await onAdoptAi()
    } finally {
      setAdoptBusy(false)
    }
  }

  const showResultZone = aiDraft.phase !== 'idle' || aiOpError !== null
  const showAi = section === 'all' || section === 'ai'
  const showQuality = section === 'all' || section === 'quality'
  const showSnapshots = section === 'all' || section === 'snapshots'

  const draftScroll = (
    <div className="ai-result-scroll" ref={resultRef}>
      <pre className="ai-result-text">{aiDraft.buffer || ' '}</pre>
    </div>
  )

  return (
    <div className="context-pane-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {/* AI 写作 + 风格档案入口 */}
      {showAi ? (
        <>
          <section className="context-card">
            <header className="context-card-head">
              <span className="context-card-title">AI 写作</span>
              <span className="context-card-tag">已接入设定与前情</span>
            </header>
            <div className="context-card-body" key={chapter?.id ?? 'no-chapter'}>
              {!selected ? (
                <div className="context-card-hint">
                  先在「章节」中选中一章，即可执行续写、扩写、润色或局部重写。
                </div>
              ) : (
                <>
                  <div className="ai-actions">
                    {ACTION_ORDER.map((a) => {
                      const isRewrite = a === 'rewrite'
                      const disabled = running || adoptBusy || (isRewrite && !hasSel)
                      const disabledTitle = isRewrite && !hasSel ? '先在正文中选中片段' : ''
                      return (
                        <button
                          key={a}
                          type="button"
                          title={disabledTitle}
                          className={'ai-action-btn' + (effectiveAction === a ? ' active' : '')}
                          disabled={disabled}
                          onClick={() => pickAction(a)}
                        >
                          {ACTION_LABELS[a]}
                        </button>
                      )
                    })}
                  </div>

                  {hasSel ? (
                    <div className="ai-sel-hint" style={{ fontSize: 11.5, color: 'var(--accent)', marginBottom: 8 }}>
                      已选中 {fmtCount(countWords(aiSel.text))} 字 · 扩写 / 局部重写将作用于选区
                    </div>
                  ) : null}

                  <textarea
                    className="ai-instruction"
                    style={{ width: '100%', resize: 'vertical', marginBottom: 8 }}
                    rows={2}
                    placeholder="补充具体写法或情绪要求（可留空）"
                    value={instruction}
                    disabled={running || adoptBusy}
                    onChange={(event) => setInstruction(event.target.value)}
                  />

                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    {running ? (
                      <button type="button" className="btn btn-danger" style={{ flex: 1 }} onClick={onStopAi}>
                        停止生成
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-primary"
                        style={{ flex: 1 }}
                        disabled={!canGenerate}
                        onClick={handleGenerate}
                      >
                        开始{ACTION_LABELS[effectiveAction]}
                      </button>
                    )}
                    {running ? <span style={{ fontSize: 12, color: 'var(--ink-3)' }}>正在{runningLabel}…</span> : null}
                  </div>

                  {showResultZone ? (
                    <div className="ai-result" style={{ marginTop: 10 }}>
                      {aiDraft.phase === 'running' ? (
                        <>
                          <div style={{ fontSize: 11.5, color: 'var(--ink-3)' }}>
                            流式预览中（采纳后才写入正文）
                          </div>
                          {draftScroll}
                        </>
                      ) : null}

                      {aiDraft.phase === 'ready' ? (
                        <>
                          <div style={{ fontSize: 11.5, color: 'var(--ink-2)' }}>
                            {aiDraft.note !== null ? aiDraft.note : '生成完成，审阅后可采纳到正文'}
                          </div>
                          {draftScroll}
                          <div style={{ display: 'flex', gap: 8 }}>
                            <button
                              type="button"
                              className="btn btn-primary"
                              style={{ flex: 1 }}
                              disabled={adoptBusy}
                              onClick={() => void handleAdopt()}
                            >
                              {adoptBusy ? '正在采纳…' : '采纳到正文'}
                            </button>
                            <button
                              type="button"
                              className="btn"
                              disabled={adoptBusy}
                              onClick={onDiscardAi}
                            >
                              放弃
                            </button>
                          </div>
                        </>
                      ) : null}

                      {aiDraft.phase === 'failed' ? (
                        <>
                          <div style={{ fontSize: 12, color: 'var(--danger)', marginBottom: 6 }} role="alert">
                            {aiDraft.error}
                          </div>
                          {aiDraft.buffer.trim() !== '' ? (
                            <>
                              <div style={{ fontSize: 11.5, color: 'var(--ink-3)' }}>
                                生成中断，已保留已输出片段：
                              </div>
                              {draftScroll}
                              <div style={{ display: 'flex', gap: 8 }}>
                                <button type="button" className="btn" style={{ flex: 1 }} onClick={onKeepPartialAi}>
                                  保留草稿
                                </button>
                                <button type="button" className="btn" onClick={onDiscardAi}>
                                  丢弃
                                </button>
                              </div>
                            </>
                          ) : null}
                          {isConfigHint(aiDraft.error) ? (
                            <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
                              <span>请先配置 AI 服务商</span>
                              <button type="button" className="btn btn-mini" onClick={onOpenSettings}>
                                去设置
                              </button>
                            </div>
                          ) : null}
                        </>
                      ) : null}

                      {aiOpError !== null ? (
                        <div style={{ fontSize: 12, color: 'var(--danger)', marginTop: 6 }} role="alert">
                          {aiOpError}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </>
              )}
            </div>
          </section>

          <section className="context-card">
            <header className="context-card-head">
              <span className="context-card-title">文风与记忆</span>
              {onOpenStyleDistill ? (
                <button type="button" className="btn btn-mini" onClick={onOpenStyleDistill}>
                  风格蒸馏
                </button>
              ) : null}
            </header>
            <div className="context-card-body">
              {styleNote ? (
                <div style={{ fontSize: 12.5, color: 'var(--ink-2)', lineHeight: 1.6 }}>{styleNote}</div>
              ) : (
                <div className="context-card-hint">
                  写作时已自动注入本书角色/世界观档案、前章摘要与 style.md 风格档案。
                </div>
              )}
            </div>
          </section>
        </>
      ) : null}

      {/* 写后质量层 */}
      {showQuality ? (
        selected ? (
          <QualityPanel
            key={chapter.id}
            bookId={book.id}
            sortKey={chapter.sortKey}
            getText={() => chapterText}
            onOpenSettings={onOpenSettings}
          />
        ) : (
          <section className="context-card">
            <header className="context-card-head">
              <span className="context-card-title">质检</span>
            </header>
            <div className="context-card-hint">选中章节后，可进行去 AI 味评分、章节摘要与设定一致性检查。</div>
          </section>
        )
      ) : null}

      {/* 当前章节信息与历史快照 */}
      {showSnapshots ? (
        <section className="context-card">
          <header className="context-card-head">
            <span className="context-card-title">章节快照</span>
          </header>
          <div className="context-card-body">
            {selected ? (
              <>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12.5 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span style={{ color: 'var(--ink-3)' }}>当前章</span>
                    <span style={{ color: 'var(--ink)' }}>{chapter.sortKey} {chapter.title}</span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span style={{ color: 'var(--ink-3)' }}>已落盘字数</span>
                    <span style={{ fontFamily: 'var(--mono)' }}>{fmtCount(chapter.wordCount)}</span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span style={{ color: 'var(--ink-3)' }}>最近保存</span>
                    <span style={{ fontFamily: 'var(--mono)' }}>{fmtStamp(chapter.updatedAt)}</span>
                  </div>
                </div>
                <div className="context-card-divider">历史回滚点</div>
                <SnapshotPanel
                  snapshots={snapshots}
                  failed={snapshotsFailed}
                  chapterTitle={`${chapter.sortKey} ${chapter.title}`}
                  onRestore={onRestoreSnapshot}
                />
              </>
            ) : (
              <div className="context-card-hint">选中章节后可查看历史快照并一键回滚。</div>
            )}
          </div>
        </section>
      ) : null}
    </div>
  )
}

export default ContextPanel
