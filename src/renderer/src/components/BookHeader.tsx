import { useState } from 'react'
import type { FormEvent } from 'react'
import type { BookMeta } from '../lib/api'
import type { BookPatch } from '../hooks/useLibrary'

interface BookHeaderProps {
  /** 当前选中书;null = 书库为空/未选中 */
  book: BookMeta | null
  /** 保存书信息(标题/类型/梗概),走 api.library.update 并刷新列表;失败时 reject */
  onUpdate: (patch: BookPatch) => Promise<void>
  /** 打开 AI 服务商设置弹窗(顶栏右侧齿轮入口) */
  onOpenSettings: () => void
  /** 打开书库搜索弹窗(M2b Task 2:书库级全文检索,点击结果打开章节) */
  onOpenSearch: () => void
  /** 打开风格蒸馏弹窗(M2b Task 4:粘贴样本 → 生成 style 草稿 → 采纳为正式风格) */
  onOpenStyle: () => void
  /** 打开整书备份弹窗(M2b Task 5:手动备份 txt+json / 查看上次备份时间与结果) */
  onOpenBackup: () => void
  /** 打开一键发布弹窗(M3 Task 4:档位切换 / 发布配置 / 内容清单确认 / 发布与撤销) */
  onOpenPublish: () => void
}

/**
 * 顶栏:当前书的 标题/类型/梗概。
 * 双击书名(或点「编辑」)进入行内编辑 → 保存走 api.library.update → 左栏与状态随列表刷新。
 * 标题不可为空:提交前 UI 兜底校验(呼应 Task 2 挂账:服务端只对目录名消毒,meta.title 可被写空)。
 * 右侧常驻「🚀 发布」「✎ 风格」「🔍 搜索」「💾 备份」「⚙ 设置」入口
 * (一键发布 / 风格蒸馏 / 书库检索 / 整书备份 / AI 服务商配置)。
 */
function BookHeader({
  book,
  onUpdate,
  onOpenSettings,
  onOpenSearch,
  onOpenStyle,
  onOpenBackup,
  onOpenPublish
}: BookHeaderProps): React.JSX.Element {
  const [editing, setEditing] = useState(false)
  const [draftTitle, setDraftTitle] = useState('')
  const [draftGenre, setDraftGenre] = useState('')
  const [draftSynopsis, setDraftSynopsis] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // 换书(或书被删除/未选中)时退出编辑态,丢弃旧草稿。
  // render 期检测 bookId 变化后调整 state(React「render 期 setState」官方模式;
  // 挂载首帧 bookId 与 prevBookId 相等,无需复位——初始 state 本就是默认值)。
  const bookId = book?.id ?? null
  const [prevBookId, setPrevBookId] = useState<string | null>(bookId)
  if (bookId !== prevBookId) {
    setPrevBookId(bookId)
    setEditing(false)
    setError(null)
  }

  const enterEdit = (): void => {
    if (!book) return
    setDraftTitle(book.title)
    setDraftGenre(book.genre)
    setDraftSynopsis(book.synopsis)
    setError(null)
    setEditing(true)
  }

  const cancelEdit = (): void => {
    setEditing(false)
    setError(null)
  }

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (busy) return
    // UI 层兜底:标题不可为空(trim 后);类型/梗概可留空
    if (draftTitle.trim() === '') {
      setError('书名不能为空,请填写后再保存')
      return
    }
    setBusy(true)
    setError(null)
    try {
      await onUpdate({
        title: draftTitle.trim(),
        genre: draftGenre.trim(),
        synopsis: draftSynopsis.trim()
      })
      setEditing(false)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  if (!book) {
    return (
      <header className="book-header">
        <span className="book-header-name">墨河</span>
        <span className="book-header-sub">本地书库 · 双击书名可编辑书籍信息</span>
        <button
          type="button"
          className="settings-entry"
          onClick={onOpenSearch}
          title="书库全文检索:检索全部书的章节正文与标题"
        >
          <span aria-hidden>🔍</span> 搜索
        </button>
        <button
          type="button"
          className="settings-entry"
          onClick={onOpenSettings}
          title="AI 服务商设置(API Key 仅存本机)"
        >
          <span aria-hidden>⚙</span> 设置
        </button>
      </header>
    )
  }

  if (editing) {
    return (
      <header className="book-header">
        <form className="book-header-form" onSubmit={(e) => void submit(e)}>
          <div className="bhf-row">
            <label className="bhf-field">
              <span className="bhf-label">书名(必填)</span>
              <input
                className="form-input bhf-input"
                value={draftTitle}
                onChange={(event) => setDraftTitle(event.target.value)}
                placeholder="书名"
                disabled={busy}
                autoFocus
              />
            </label>
            <label className="bhf-field bhf-field-genre">
              <span className="bhf-label">类型(可选)</span>
              <input
                className="form-input bhf-input"
                value={draftGenre}
                onChange={(event) => setDraftGenre(event.target.value)}
                placeholder="例如:言情、玄幻、悬疑"
                disabled={busy}
              />
            </label>
            <div className="bhf-actions">
              <button type="button" className="btn btn-mini" onClick={cancelEdit} disabled={busy}>
                取消
              </button>
              <button type="submit" className="btn btn-mini btn-primary" disabled={busy}>
                {busy ? '保存中…' : '保存'}
              </button>
            </div>
          </div>
          <div className="bhf-row">
            <label className="bhf-field bhf-field-full">
              <span className="bhf-label">梗概(可选)</span>
              <input
                className="form-input bhf-input"
                value={draftSynopsis}
                onChange={(event) => setDraftSynopsis(event.target.value)}
                placeholder="一句话讲清你要写的故事"
                disabled={busy}
              />
            </label>
          </div>
          {error ? (
            <div className="form-error bhf-error" role="alert">
              {error}
            </div>
          ) : null}
        </form>
        <button
          type="button"
          className="settings-entry"
          onClick={onOpenPublish}
          title="一键发布:选择发布档位(不发布/公开/私密)、确认将公开的内容清单后发布或撤销"
        >
          <span aria-hidden>🚀</span> 发布
        </button>
        <button
          type="button"
          className="settings-entry"
          onClick={onOpenBackup}
          title="整书备份:导出整本书为 txt(阅读)与 json(结构化),并查看上次备份时间"
        >
          <span aria-hidden>💾</span> 备份
        </button>
        <button
          type="button"
          className="settings-entry"
          onClick={onOpenStyle}
          title="风格蒸馏:粘贴作家样本生成风格档案草稿,采纳后覆盖 style.md"
        >
          <span aria-hidden>✎</span> 风格
        </button>
        <button
          type="button"
          className="settings-entry"
          onClick={onOpenSearch}
          title="书库全文检索:检索全部书的章节正文与标题"
        >
          <span aria-hidden>🔍</span> 搜索
        </button>
        <button
          type="button"
          className="settings-entry"
          onClick={onOpenSettings}
          title="AI 服务商设置(API Key 仅存本机)"
        >
          <span aria-hidden>⚙</span> 设置
        </button>
      </header>
    )
  }

  return (
    <header className="book-header">
      <div className="book-header-view">
        <div
          className="book-header-main"
          onDoubleClick={enterEdit}
          title="双击书名或点「编辑」修改书籍信息"
        >
          <span className="book-header-name">{book.title || '未命名'}</span>
          {book.genre ? <span className="book-header-chip">{book.genre}</span> : null}
        </div>
        <div
          className="book-header-synopsis"
          onDoubleClick={enterEdit}
          title={book.synopsis || '暂无梗概 —— 双击补充'}
        >
          {book.synopsis || '暂无梗概 —— 双击书名或点「编辑」补充书籍信息'}
        </div>
      </div>
      <button
        type="button"
        className="btn btn-mini"
        onClick={enterEdit}
        title="编辑书名 / 类型 / 梗概"
      >
        编辑
      </button>
      <button
        type="button"
        className="settings-entry"
        onClick={onOpenPublish}
        title="一键发布:选择发布档位(不发布/公开/私密)、确认将公开的内容清单后发布或撤销"
      >
        <span aria-hidden>🚀</span> 发布
      </button>
      <button
        type="button"
        className="settings-entry"
        onClick={onOpenBackup}
        title="整书备份:导出整本书为 txt(阅读)与 json(结构化),并查看上次备份时间"
      >
        <span aria-hidden>💾</span> 备份
      </button>
      <button
        type="button"
        className="settings-entry"
        onClick={onOpenStyle}
        title="风格蒸馏:粘贴作家样本生成风格档案草稿,采纳后覆盖 style.md"
      >
        <span aria-hidden>✎</span> 风格
      </button>
      <button
        type="button"
        className="settings-entry"
        onClick={onOpenSearch}
        title="书库全文检索:检索全部书的章节正文与标题"
      >
        <span aria-hidden>🔍</span> 搜索
      </button>
      <button
        type="button"
        className="settings-entry"
        onClick={onOpenSettings}
        title="AI 服务商设置(API Key 仅存本机)"
      >
        <span aria-hidden>⚙</span> 设置
      </button>
    </header>
  )
}

export default BookHeader
