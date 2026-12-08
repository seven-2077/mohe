import { useMemo, useState } from 'react'
import type { CSSProperties, RefObject } from 'react'
import type { ChapterInfo } from '../lib/api'
import Preview from './Preview'

export type SaveState = 'idle' | 'saving' | 'saved' | 'error'

interface EditorPaneProps {
  bookTitle: string
  chapter: ChapterInfo
  content: string
  saveState: SaveState
  saveErrorText: string | null
  savedAtLabel: string | null
  dirty: boolean
  loading: boolean
  preview: boolean
  zenMode?: boolean
  onToggleZen?: () => void
  textareaRef: RefObject<HTMLTextAreaElement | null>
  onDraftChange: (next: string) => void
  onDraftBlur: () => void
  onTogglePreview: () => void
  onSaveNow: () => void
}

export function countWords(md: string): number {
  return Array.from(md.replace(/\s/g, '')).length
}

function fmtCount(n: number): string {
  return n.toLocaleString('en-US')
}

const CHAPTER_TARGET = 2500

function EditorPane({
  bookTitle,
  chapter,
  content,
  saveState,
  saveErrorText,
  savedAtLabel,
  dirty,
  loading,
  preview,
  zenMode = false,
  onToggleZen,
  textareaRef,
  onDraftChange,
  onDraftBlur,
  onTogglePreview,
  onSaveNow
}: EditorPaneProps): React.JSX.Element {
  const wordCount = useMemo(() => countWords(content), [content])
  const readMins = Math.max(1, Math.round(wordCount / 420))
  const pacePct = Math.min(100, Math.round((wordCount / CHAPTER_TARGET) * 100))

  const [fontSize, setFontSize] = useState<number>(() => {
    const v = Number(window.localStorage.getItem('mohe.editorFontPx'))
    return Number.isFinite(v) && v >= 14 && v <= 24 ? v : 17
  })

  const adjustFont = (delta: number): void => {
    const next = Math.min(24, Math.max(14, fontSize + delta))
    setFontSize(next)
    try {
      window.localStorage.setItem('mohe.editorFontPx', String(next))
    } catch {
      /* 忽略 */
    }
  }

  const statusText = ((): string => {
    if (saveState === 'saving') return '正在落盘…'
    if (saveState === 'error') return `保存失败${saveErrorText ? ` · ${saveErrorText}` : ''}`
    if (saveState === 'saved') return `已落盘 ${savedAtLabel ?? ''}`
    return dirty ? '● 未保存改动（停笔 1.5 秒自动存档）' : '已同步本地书稿'
  })()

  return (
    <main className="editor-pane" style={{ '--editor-fs': `${fontSize}px` } as CSSProperties}>
      <header className="editor-toolbar">
        <div className="editor-toolbar-left">
          <span className="editor-book-mini">《{bookTitle}》</span>
          <span className="editor-crumb-sep">/</span>
          <span className="editor-chapter-mini">第 {Number.parseInt(chapter.sortKey, 10) || chapter.sortKey} 章</span>
        </div>
        <div className="editor-toolbar-actions">
          <div className="tool-group">
            <button type="button" className="tool-chip" onClick={() => adjustFont(-1)} title="缩小正文字号">
              A-
            </button>
            <span className="tool-val">{fontSize}</span>
            <button type="button" className="tool-chip" onClick={() => adjustFont(1)} title="放大正文字号">
              A+
            </button>
          </div>
          {onToggleZen ? (
            <button
              type="button"
              className={'btn btn-mini' + (zenMode ? ' btn-cinnabar' : '')}
              onClick={onToggleZen}
              title={zenMode ? '退出专注模式 (Esc)' : '隐藏侧栏，沉浸稿纸'}
            >
              {zenMode ? '退出专注' : '专注书案'}
            </button>
          ) : null}
          <button
            type="button"
            className={'btn btn-mini' + (dirty ? ' btn-primary' : '')}
            disabled={loading || saveState === 'saving'}
            onClick={onSaveNow}
            title="立即保存 (Ctrl+S)"
          >
            保存
          </button>
          <button
            type="button"
            className={'btn btn-mini' + (preview ? ' btn-celadon' : '')}
            disabled={loading}
            onClick={onTogglePreview}
            title={preview ? '返回编辑' : '排版成书预览'}
          >
            {preview ? '编辑' : '成书预览'}
          </button>
        </div>
      </header>

      <div className="editor-desk">
        <article className="manuscript-sheet">
          <div className="sheet-corner-mark" aria-hidden="true" />
          <header className="sheet-head">
            <div className="sheet-meta-row">
              <span className="sheet-seal-tag">卷章 · {chapter.sortKey}</span>
              <span className="sheet-read-meta">
                约 {readMins} 分钟阅读 · 本章节奏 {pacePct}%
              </span>
            </div>
            <h1 className="sheet-title">{chapter.title}</h1>
            <div className="sheet-pace-bar" title={`本章目标参考 ${CHAPTER_TARGET} 字，当前 ${wordCount} 字`}>
              <i style={{ width: `${pacePct}%` }} />
            </div>
          </header>

          <div className="sheet-body">
            {preview ? (
              <Preview markdown={content} />
            ) : loading ? (
              <div className="editor-loading">正在展开书稿…</div>
            ) : (
              <textarea
                ref={textareaRef}
                className="editor-textarea"
                value={content}
                spellCheck={false}
                placeholder="展卷落笔……（支持 Markdown，停笔 1.5 秒自动落盘）"
                onChange={(event) => onDraftChange(event.target.value)}
                onBlur={onDraftBlur}
              />
            )}
          </div>
        </article>
      </div>

      <footer className="editor-statusbar">
        <span className="editor-status-word">
          本章 <b>{fmtCount(wordCount)}</b> 字 · 约 {readMins} 分钟通读
        </span>
        <span
          className={'editor-status-state' + (saveState === 'error' ? ' error' : '')}
          role={saveState === 'error' ? 'alert' : undefined}
        >
          {statusText}
        </span>
      </footer>
    </main>
  )
}

export default EditorPane
