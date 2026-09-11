import { useMemo } from 'react'
import type { RefObject } from 'react'
import type { ChapterInfo } from '../lib/api'
import Preview from './Preview'

/** 存档状态机(计划约定):'idle' | 'saving' | 'saved' | 'error' */
export type SaveState = 'idle' | 'saving' | 'saved' | 'error'

interface EditorPaneProps {
  bookTitle: string
  chapter: ChapterInfo
  /** 当前草稿(受控,state 在 App/useLibrary,EditorPane 仅展示与上抛变化) */
  content: string
  saveState: SaveState
  /** error 态的具体原因 */
  saveErrorText: string | null
  /** 最近一次成功保存时间,格式 HH:mm */
  savedAtLabel: string | null
  /** 是否有未保存改动(决定 idle 态文案) */
  dirty: boolean
  /** 章节内容载入中(切换章节时) */
  loading: boolean
  /** 预览模式(true 时正文区渲染 Preview,textarea 卸载) */
  preview: boolean
  /** AI 写作用:textarea DOM 引用(选区读取/可用性由 useLibrary 经此拿到;卸载时为 null) */
  textareaRef: RefObject<HTMLTextAreaElement | null>
  onDraftChange: (next: string) => void
  onDraftBlur: () => void
  onTogglePreview: () => void
  onSaveNow: () => void
}

/** 与领域层 wordCount 同规则:非空白字符数(中文按字),前端实时统计 */
export function countWords(md: string): number {
  return Array.from(md.replace(/\s/g, '')).length
}

function fmtCount(n: number): string {
  return n.toLocaleString('en-US')
}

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
  textareaRef,
  onDraftChange,
  onDraftBlur,
  onTogglePreview,
  onSaveNow
}: EditorPaneProps): React.JSX.Element {
  const wordCount = useMemo(() => countWords(content), [content])

  const statusText = ((): string => {
    if (saveState === 'saving') return '保存中…'
    if (saveState === 'error') return `保存失败${saveErrorText ? ` · ${saveErrorText}` : ''}`
    if (saveState === 'saved') return `已保存 ${savedAtLabel ?? ''}`
    // idle:区别"刚载入/已同步"与"还有改动未落盘"
    return dirty ? '未保存改动(等待自动保存)' : '就绪'
  })()

  return (
    <main className="editor-pane">
      <header className="editor-toolbar">
        <div className="editor-toolbar-left">
          <span className="editor-book-mini">《{bookTitle}》</span>
          <span className="editor-chapter-label">
            <span className="editor-chapter-num">{chapter.sortKey}</span>
            {chapter.title}
          </span>
        </div>
        <div className="editor-toolbar-actions">
          <button
            type="button"
            className="btn"
            disabled={loading || saveState === 'saving'}
            onClick={onSaveNow}
            title="立即保存当前草稿"
          >
            保存
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={loading}
            onClick={onTogglePreview}
            title={preview ? '返回编辑' : '预览渲染效果'}
          >
            {preview ? '编辑' : '预览'}
          </button>
        </div>
      </header>

      <div className="editor-work">
        {preview ? (
          <Preview markdown={content} />
        ) : loading ? (
          <div className="editor-loading">正在载入章节…</div>
        ) : (
          <textarea
            ref={textareaRef}
            className="editor-textarea"
            value={content}
            spellCheck={false}
            placeholder="开始写作…(支持 Markdown;停止输入约 1.5 秒自动保存)"
            onChange={(event) => onDraftChange(event.target.value)}
            onBlur={onDraftBlur}
          />
        )}
      </div>

      <footer className="editor-statusbar">
        <span className="editor-status-word">字数 {fmtCount(wordCount)}</span>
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
