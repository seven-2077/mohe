import { useState } from 'react'
import type { BookMeta, ChapterInfo } from '../lib/api'
import ChapterList from './ChapterList'
import SettingsPanel from './SettingsPanel' // M2b Task 3:设定管理(角色/世界观分组)

interface BookSidebarProps {
  books: BookMeta[] | null
  activeBookId: string | null
  activeBook: BookMeta | null
  /** 书库列表加载中(books===null 且无 booksError) */
  loading: boolean
  /** 书库列表加载失败的原因(null = 正常);置位时展示失败终态 + 重试 */
  booksError: string | null
  /** 章节操作(增删改名)后台刷新的共享错误提示 */
  error: string | null
  onSelectBook: (bookId: string) => void
  onNewBook: () => void
  onRetryBooks: () => void
  /** 删除书(行内确认后触发);失败时 reject,由本组件就地提示 */
  onDeleteBook: (bookId: string) => Promise<void>
  // 章节管理区(Task 8:ChapterList,挂载于书列表下方)
  chapters: ChapterInfo[] | null
  /** 章节列表加载失败的原因(null = 正常) */
  chaptersError: string | null
  activeChapterId: string | null
  onSelectChapter: (chapterId: string) => void
  onCreateChapter: (title: string) => Promise<void>
  onRenameChapter: (chapterId: string, title: string) => Promise<void>
  onDeleteChapter: (chapterId: string) => Promise<void>
  onRetryChapters: () => void
}

function BookSidebar({
  books,
  activeBookId,
  activeBook,
  loading,
  booksError,
  error,
  onSelectBook,
  onNewBook,
  onRetryBooks,
  onDeleteBook,
  chapters,
  chaptersError,
  activeChapterId,
  onSelectChapter,
  onCreateChapter,
  onRenameChapter,
  onDeleteChapter,
  onRetryChapters
}: BookSidebarProps): React.JSX.Element {
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [opError, setOpError] = useState<string | null>(null)

  const clickBook = (id: string): void => {
    if (busy || deleteTarget) return
    onSelectBook(id)
  }

  const beginDelete = (id: string): void => {
    if (busy) return
    setOpError(null)
    setDeleteTarget(id)
  }

  const confirmDeleteBook = async (): Promise<void> => {
    if (!deleteTarget || busy) return
    setBusy(true)
    setOpError(null)
    try {
      await onDeleteBook(deleteTarget)
      setDeleteTarget(null)
    } catch (cause) {
      setOpError(`删除失败 · ${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      setBusy(false)
    }
  }

  const listBody = (): React.JSX.Element => {
    if (loading) {
      return <div className="sidebar-hint">正在加载书库…</div>
    }
    if (booksError) {
      return (
        <div className="sidebar-failed">
          <div className="sidebar-failed-title">书库加载失败</div>
          <div className="sidebar-failed-sub">无法读取本机书库数据</div>
          <button type="button" className="btn btn-mini sidebar-failed-btn" onClick={onRetryBooks}>
            重试
          </button>
        </div>
      )
    }
    if (books === null) {
      return <div className="sidebar-hint">书库暂不可用</div>
    }
    if (books.length === 0) {
      return (
        <div className="sidebar-empty">
          <div className="sidebar-empty-title">书库还是空的</div>
          <div className="sidebar-empty-sub">点击上方「新建小说」,创建你的第一本书</div>
        </div>
      )
    }
    return (
      <ul className="book-list">
        {books.map((book) => {
          if (deleteTarget === book.id) {
            return (
              <li key={book.id} className="book-item-wrap">
                <div className="book-row-confirm">
                  <div className="book-confirm-text">
                    删除《{book.title}》将同时删除其全部章节、设定与快照,且不可恢复
                  </div>
                  <div className="book-confirm-actions">
                    <button
                      type="button"
                      className="btn btn-mini btn-danger"
                      disabled={busy}
                      onClick={() => void confirmDeleteBook()}
                    >
                      删除
                    </button>
                    <button
                      type="button"
                      className="btn btn-mini"
                      disabled={busy}
                      onClick={() => setDeleteTarget(null)}
                    >
                      取消
                    </button>
                  </div>
                </div>
              </li>
            )
          }
          const active = book.id === activeBookId
          return (
            <li key={book.id} className="book-item-wrap">
              <div className={'book-item' + (active ? ' active' : '')}>
                <div
                  className="book-item-main"
                  role="button"
                  tabIndex={0}
                  title={book.title}
                  onClick={() => clickBook(book.id)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      clickBook(book.id)
                    }
                  }}
                >
                  <span className="book-title">{book.title}</span>
                  {book.genre ? <span className="book-genre">{book.genre}</span> : null}
                </div>
                <span className="book-ops">
                  <button
                    type="button"
                    className="icon-btn book-del-btn"
                    aria-label={`删除 ${book.title}`}
                    title="删除此书"
                    disabled={busy}
                    onClick={() => beginDelete(book.id)}
                  >
                    ✕
                  </button>
                </span>
              </div>
            </li>
          )
        })}
      </ul>
    )
  }

  return (
    <aside className="book-sidebar">
      <header className="sidebar-header">书库</header>
      <button type="button" className="btn btn-new" onClick={onNewBook}>
        ＋ 新建小说
      </button>

      {error ? (
        <div className="sidebar-error" role="alert">
          {error}
        </div>
      ) : null}

      {opError ? (
        <div className="book-op-error" role="alert">
          {opError}
        </div>
      ) : null}

      {listBody()}

      <ChapterList
        book={activeBook}
        chapters={chapters}
        chaptersError={chaptersError}
        activeChapterId={activeChapterId}
        onSelect={onSelectChapter}
        onCreate={onCreateChapter}
        onRename={onRenameChapter}
        onDelete={onDeleteChapter}
        onRetry={onRetryChapters}
      />

      {/* key=书 id:换书重挂载 → 设定整表重载 + 弹窗复位(不跨书残留) */}
      <SettingsPanel key={activeBook?.id ?? 'none'} book={activeBook} />

      <footer className="sidebar-footer">本地书库 · 数据保存在本机</footer>
    </aside>
  )
}

export default BookSidebar
