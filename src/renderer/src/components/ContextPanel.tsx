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
  /** 当前书(决定风格档案卡内容);null = 未打开书/书库为空 */
  book: BookMeta | null
  /** 当前选中章;null = 未选择章节(此时不展示章节状态与快照) */
  chapter: ChapterInfo | null
  /** 编辑器当前最新正文(App 的 draft;质检【去 AI 味检测】按此整章文本实时计算) */
  chapterText: string
  snapshots: SnapshotInfo[] | null
  /** 快照列表最近一次加载失败(null 快照 ≠ 暂无快照) */
  snapshotsFailed: boolean
  onRestoreSnapshot: (name: string) => Promise<boolean>
  // ---- AI 写作(Task 8)----
  /** 编辑器当前选区(有文本选中时非 null;供默认动作与可用性) */
  aiSel: AiRange | null
  /** AI 草稿缓冲状态机(useLibrary 持有,此处只读渲染) */
  aiDraft: AiDraftState
  /** AI 区一次性操作错误(红字,下次动作清除) */
  aiOpError: string | null
  /** 发起生成(动作 + 说明);Promise<void> */
  onRunAi: (action: AiActionName, instruction: string) => Promise<void>
  /** 停止在途生成(→ cancel) */
  onStopAi: () => void
  /** 中断半成品「保留为草稿」 */
  onKeepPartialAi: () => void
  /** 采纳(返回是否成功;失败原因经 aiOpError 回显) */
  onAdoptAi: () => Promise<boolean>
  /** 放弃本次结果 */
  onDiscardAi: () => void
  /** 打开 AI 服务商设置弹窗(未配置时引导) */
  onOpenSettings: () => void
}

/** 错误文案是否属于「未配置服务商」类(引导去设置) */
function isConfigHint(text: string | null): boolean {
  return text !== null && (text.includes('服务商') || text.includes('API Key'))
}

/**
 * 右栏 320px 上下文面板:
 * ① 风格档案卡(占位:「风格档案 · M2 开放」;引用 meta.styleNote,为空则提示通用文风)
 * ② 当前章节卡(标题/字数/最近保存时间;内含章节快照与恢复)
 * ②½ 质检卡(M2a Task 7:QualityPanel —— 去 AI 味检测/章节摘要/一致性检查;当前章选中时可用)
 * ③ AI 写作卡(Task 8 启用):动作四选 + 说明输入 + 生成/停止 → 流式预览 → 采纳/放弃。
 */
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
  onOpenSettings
}: ContextPanelProps): React.JSX.Element {
  /**
   * 用户手动点过的动作(null = 尚未手动选择)。展示用「有效动作」:
   * picked 优先;未手动选择时按选区取默认(有选中 → 局部重写,否则续写)。
   * 换章时外层以 key={chapter.id} 重挂本节,全部本地状态(含说明输入)随之复位。
   */
  const [picked, setPicked] = useState<AiActionName | null>(null)
  const [instruction, setInstruction] = useState('')
  const [adoptBusy, setAdoptBusy] = useState(false)
  const resultRef = useRef<HTMLDivElement | null>(null)

  const running = aiDraft.phase === 'running'
  const hasSel = aiSel !== null
  const effectiveAction: AiActionName = picked ?? (hasSel ? 'rewrite' : 'continue')

  // 流式输出自动滚到底部
  useEffect(() => {
    if (running && resultRef.current !== null) {
      resultRef.current.scrollTop = resultRef.current.scrollHeight
    }
  }, [aiDraft.buffer, running])

  if (!book) {
    return (
      <div className="pane-empty">
        <div className="pane-empty-title">上下文面板</div>
        <div className="pane-empty-sub">打开一本书后,此处展示风格档案、章节状态与 AI 动作。</div>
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

  /** AI 草稿正文(结果/流式)只读滚动区 */
  const draftScroll = (
    <div className="ai-result-scroll" ref={resultRef}>
      <pre className="ai-result-text">{aiDraft.buffer || ' '}</pre>
    </div>
  )

  return (
    <div className="context-pane-body">
      <div className="context-cards">
        {/* ① 风格档案 */}
        <section className="context-card">
          <header className="context-card-head">
            <span className="context-card-title">风格档案</span>
            <span className="context-card-tag">M2</span>
          </header>
          <div className="context-card-body">
            <div className="style-state">风格档案 · M2 开放</div>
            {styleNote ? (
              <blockquote className="style-note-quote">{styleNote}</blockquote>
            ) : (
              <div className="context-card-hint">暂无风格参考,使用通用文风</div>
            )}
          </div>
        </section>

        {/* ② 当前章节 */}
        <section className="context-card">
          <header className="context-card-head">
            <span className="context-card-title">当前章节</span>
          </header>
          <div className="context-card-body">
            {selected ? (
              <>
                <dl className="chapter-state-rows">
                  <div className="cs-row">
                    <dt>标题</dt>
                    <dd title={`${chapter.sortKey} ${chapter.title}`}>
                      {chapter.sortKey} {chapter.title}
                    </dd>
                  </div>
                  <div className="cs-row">
                    <dt>字数</dt>
                    <dd>{fmtCount(chapter.wordCount)}</dd>
                  </div>
                  <div className="cs-row">
                    <dt>最近保存时间</dt>
                    <dd>{fmtStamp(chapter.updatedAt)}</dd>
                  </div>
                </dl>
                <div className="context-card-divider">章节快照</div>
                <SnapshotPanel
                  snapshots={snapshots}
                  failed={snapshotsFailed}
                  chapterTitle={`${chapter.sortKey} ${chapter.title}`}
                  onRestore={onRestoreSnapshot}
                />
              </>
            ) : (
              <>
                <div className="context-card-hint">
                  未选择章节。选中章节后,此处显示标题、字数、最近保存时间与历史快照。
                </div>
              </>
            )}
          </div>
        </section>

        {/* ②½ 质检(M2a Task 7):编辑模式、当前章选中时可用 —— 去 AI 味检测 / 章节摘要 / 一致性检查。
            key=章节 id:换章即整体重挂,deai/一致性旧结论与摘要态随之复位;
            getText 点击时取值 → 检测按编辑器最新正文(未保存改动在内) */}
        {selected ? (
          <QualityPanel
            key={chapter.id}
            bookId={book.id}
            sortKey={chapter.sortKey}
            getText={() => chapterText}
            onOpenSettings={onOpenSettings}
          />
        ) : null}

        {/* ③ AI 写作 */}
        <section className="context-card">
          <header className="context-card-head">
            <span className="context-card-title">AI 写作</span>
            <span className="context-card-tag">M1</span>
          </header>
          <div className="context-card-body" key={chapter?.id ?? 'no-chapter'}>
            {!selected ? (
              <div className="context-card-hint">
                选中章节后,可对当前章执行续写 / 扩写 / 润色 / 局部重写。
              </div>
            ) : (
              <>
                {/* 动作四选 */}
                <div className="ai-actions">
                  {ACTION_ORDER.map((a) => {
                    const isRewrite = a === 'rewrite'
                    const disabled = running || adoptBusy || (isRewrite && !hasSel)
                    const disabledTitle = isRewrite && !hasSel ? '先选中文本' : ''
                    return (
                      <span key={a} className="ai-action" title={disabledTitle}>
                        <button
                          type="button"
                          className={
                            'ai-action-btn' + (effectiveAction === a ? ' ai-action-btn-sel' : '')
                          }
                          disabled={disabled}
                          onClick={() => pickAction(a)}
                        >
                          {ACTION_LABELS[a]}
                        </button>
                      </span>
                    )
                  })}
                </div>

                {hasSel ? (
                  <div className="ai-sel-hint">
                    已选中 {fmtCount(countWords(aiSel.text))} 字 · 扩写 / 局部重写将作用于选中片段
                  </div>
                ) : null}

                {/* 说明输入 */}
                <textarea
                  className="ai-instr"
                  rows={2}
                  placeholder="补充你的要求,可留空"
                  value={instruction}
                  disabled={running || adoptBusy}
                  onChange={(event) => setInstruction(event.target.value)}
                />

                {/* 生成 / 停止 */}
                <div className="ai-run-row">
                  {running ? (
                    <button type="button" className="btn ai-stop-btn" onClick={onStopAi}>
                      停止
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-primary ai-run-btn"
                      disabled={!canGenerate}
                      onClick={handleGenerate}
                    >
                      生成
                    </button>
                  )}
                  {running ? <span className="ai-running-text">正在{runningLabel}…</span> : null}
                </div>

                {/* 结果区:运行中流式 / 完成后采纳·放弃 / 失败红字 */}
                {showResultZone ? (
                  <div className="ai-result">
                    {aiDraft.phase === 'running' ? (
                      <>
                        <div className="ai-result-head">
                          正在{runningLabel} — 结果将显示于此,完成后需人工采纳或放弃;
                          生成期间仍可编辑正文
                        </div>
                        {draftScroll}
                      </>
                    ) : null}

                    {aiDraft.phase === 'ready' ? (
                      <>
                        <div className="ai-result-head">
                          {aiDraft.note !== null ? (
                            <span className="ai-note">{aiDraft.note}</span>
                          ) : (
                            '生成完成 — 预览如下,采纳后写回本章正文'
                          )}
                        </div>
                        {draftScroll}
                        <div className="ai-adopt-actions">
                          <button
                            type="button"
                            className="btn btn-primary"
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
                        <div className="ai-err" role="alert">
                          {aiDraft.error}
                        </div>
                        {aiDraft.buffer.trim() !== '' ? (
                          <>
                            <div className="ai-interrupt">
                              生成中断,已保留以上已生成的部分。是否保留为草稿?
                            </div>
                            {draftScroll}
                            <div className="ai-adopt-actions">
                              <button type="button" className="btn" onClick={onKeepPartialAi}>
                                保留为草稿
                              </button>
                              <button type="button" className="btn" onClick={onDiscardAi}>
                                丢弃
                              </button>
                            </div>
                          </>
                        ) : null}
                        {isConfigHint(aiDraft.error) ? (
                          <div className="ai-settings-hint">
                            请先配置 AI 服务商后再试。
                            <button type="button" className="btn btn-mini" onClick={onOpenSettings}>
                              去设置
                            </button>
                          </div>
                        ) : null}
                      </>
                    ) : null}

                    {aiOpError !== null ? (
                      <div className="ai-err" role="alert">
                        {aiOpError}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </>
            )}
          </div>
        </section>
      </div>
    </div>
  )
}

export default ContextPanel
