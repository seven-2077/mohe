import { useState } from 'react'
import type { KeyboardEvent } from 'react'
import type { BookMeta, ChapterInfo } from '../lib/api'

interface ChapterListProps {
  /** 当前选中的书;为 null 时不渲染章节区 */
  book: BookMeta | null
  /** null = 章节列表加载中 */
  chapters: ChapterInfo[] | null
  /** 章节列表加载失败的原因(null = 正常);chapters 为 null 且置位时展示失败终态 */
  chaptersError: string | null
  activeChapterId: string | null
  onSelect: (chapterId: string) => void
  onCreate: (title: string) => Promise<void>
  onRename: (chapterId: string, title: string) => Promise<void>
  onDelete: (chapterId: string) => Promise<void>
  /** 章节列表重试(加载失败终态) */
  onRetry: () => void
}

/** 千分位:3,591 */
function fmtCount(n: number): string {
  return n.toLocaleString('en-US')
}

/**
 * 章节管理区(书库侧栏下方):
 * 新建(行内输入标题,编号由服务端 create 决定)、点击载入、改名/删除(行内确认)。
 * 改名/删除失败只回滚本区 UI 并就地提示,不触碰编辑器内容。
 */
function ChapterList({
  book,
  chapters,
  chaptersError,
  activeChapterId,
  onSelect,
  onCreate,
  onRename,
  onDelete,
  onRetry
}: ChapterListProps): React.JSX.Element | null {
  const [creating, setCreating] = useState(false)
  const [createTitle, setCreateTitle] = useState('')
  const [renameTarget, setRenameTarget] = useState<{ id: string; value: string } | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [opError, setOpError] = useState<string | null>(null)

  if (!book) return null

  const fail = (cause: unknown): void => {
    setOpError(cause instanceof Error ? cause.message : String(cause))
  }

  const beginCreate = (): void => {
    if (busy) return
    setOpError(null)
    setCreating(true)
    setCreateTitle('')
  }

  const commitCreate = async (): Promise<void> => {
    const title = createTitle.trim()
    if (title === '' || busy) return
    setBusy(true)
    setOpError(null)
    try {
      await onCreate(title)
      setCreating(false)
      setCreateTitle('')
    } catch (cause) {
      fail(cause)
    } finally {
      setBusy(false)
    }
  }

  const cancelCreate = (): void => {
    if (busy) return
    setCreating(false)
    setCreateTitle('')
  }

  const beginRename = (chapter: ChapterInfo): void => {
    if (busy) return
    setOpError(null)
    setRenameTarget({ id: chapter.id, value: chapter.title })
  }

  const commitRename = async (): Promise<void> => {
    if (!renameTarget || busy) return
    const title = renameTarget.value.trim()
    if (title === '') return
    setBusy(true)
    setOpError(null)
    try {
      await onRename(renameTarget.id, title)
      setRenameTarget(null)
    } catch (cause) {
      fail(cause)
    } finally {
      setBusy(false)
    }
  }

  const cancelRename = (): void => {
    if (busy) return
    setRenameTarget(null)
  }

  const onKey = (event: KeyboardEvent<HTMLInputElement>, commit: () => void, cancel: () => void): void => {
    if (event.key === 'Enter') {
      event.preventDefault()
      void commit()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      cancel()
    }
  }

  const confirmDelete = async (): Promise<void> => {
    if (!deleteTarget || busy) return
    setBusy(true)
    setOpError(null)
    try {
      await onDelete(deleteTarget)
      setDeleteTarget(null)
    } catch (cause) {
      fail(cause)
    } finally {
      setBusy(false)
    }
  }

  const clickRow = (id: string): void => {
    if (busy || creating || renameTarget) return
    onSelect(id)
  }

  const listBody = (): React.JSX.Element => {
    if (chapters === null) {
      if (chaptersError) {
        return (
          <div className="chapter-load-failed">
            <span>章节加载失败</span>
            <button type="button" className="btn btn-mini" onClick={onRetry}>
              重试
            </button>
          </div>
        )
      }
      return <div className="chapter-hint">加载章节…</div>
    }
    if (chapters.length === 0 && !creating) {
      return (
        <div className="chapter-hint">
          暂无章节 —— 点「＋新建章节」开始
        </div>
      )
    }
    return (
      <ul className="chapter-list">
        {creating ? (
          <li className="chapter-row chapter-row-editing">
            <span className="chapter-num">新建</span>
            <input
              className="chapter-input"
              value={createTitle}
              autoFocus
              placeholder="章节标题"
              onChange={(event) => setCreateTitle(event.target.value)}
              onKeyDown={(event) => onKey(event, commitCreate, cancelCreate)}
              onBlur={() => {
                if (!busy && createTitle.trim() === '') cancelCreate()
              }}
              disabled={busy}
            />
            <span className="chapter-hint-btn" onClick={cancelCreate} role="button" aria-label="取消新建">
              ✕
            </span>
          </li>
        ) : null}
        {chapters.map((chapter) => {
          if (deleteTarget === chapter.id) {
            return (
              <li key={chapter.id} className="chapter-row chapter-row-confirm">
                <span className="chapter-confirm-text">删除「{chapter.title}」?</span>
                <span className="chapter-confirm-actions">
                  <button
                    type="button"
                    className="btn chapter-btn-danger"
                    disabled={busy}
                    onClick={() => void confirmDelete()}
                  >
                    删除
                  </button>
                  <button type="button" className="btn" disabled={busy} onClick={() => setDeleteTarget(null)}>
                    取消
                  </button>
                </span>
              </li>
            )
          }
          if (renameTarget && renameTarget.id === chapter.id) {
            return (
              <li key={chapter.id} className="chapter-row chapter-row-editing">
                <span className="chapter-num">{chapter.sortKey}</span>
                <input
                  className="chapter-input"
                  value={renameTarget.value}
                  autoFocus
                  onChange={(event) =>
                    setRenameTarget({ id: chapter.id, value: event.target.value })
                  }
                  onKeyDown={(event) => onKey(event, commitRename, cancelRename)}
                  onBlur={() => {
                    if (!busy && renameTarget.value.trim() === '') cancelRename()
                  }}
                  disabled={busy}
                />
              </li>
            )
          }
          const active = chapter.id === activeChapterId
          return (
            <li key={chapter.id} className={'chapter-row' + (active ? ' active' : '')}>
              <div
                className="chapter-row-main"
                role="button"
                tabIndex={0}
                title={`${chapter.sortKey} ${chapter.title} · ${fmtCount(chapter.wordCount)} 字`}
                onClick={() => clickRow(chapter.id)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    clickRow(chapter.id)
                  }
                }}
              >
                <span className="chapter-num">{chapter.sortKey}</span>
                <span className="chapter-name">{chapter.title}</span>
                <span className="chapter-count">{fmtCount(chapter.wordCount)} 字</span>
              </div>
              <span className="chapter-ops">
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`改名 ${chapter.title}`}
                  title="改名"
                  disabled={busy}
                  onClick={() => beginRename(chapter)}
                >
                  ✎
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`删除 ${chapter.title}`}
                  title="删除"
                  disabled={busy}
                  onClick={() => {
                    setOpError(null)
                    setDeleteTarget(chapter.id)
                  }}
                >
                  ✕
                </button>
              </span>
            </li>
          )
        })}
      </ul>
    )
  }

  return (
    <section className="chapter-section" aria-label="章节管理">
      <header className="chapter-section-head">
        <span className="chapter-section-title">章节 · 《{book.title}》</span>
        <button type="button" className="btn btn-mini" disabled={busy} onClick={beginCreate}>
          ＋新建章节
        </button>
      </header>
      {opError ? (
        <div className="chapter-op-error" role="alert">
          {opError}
        </div>
      ) : null}
      <div className="chapter-list-scroll">{listBody()}</div>
    </section>
  )
}

export default ChapterList
