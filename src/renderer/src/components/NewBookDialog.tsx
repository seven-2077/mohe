import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import type { CreateBookInput } from '../lib/api'

interface NewBookDialogProps {
  open: boolean
  onClose: () => void
  onCreate: (input: CreateBookInput) => Promise<unknown>
}

const GENRE_SUGGESTIONS = ['言情', '玄幻', '悬疑', '科幻', '都市', '历史', '武侠', '其他']

function NewBookDialog({ open, onClose, onCreate }: NewBookDialogProps): React.JSX.Element | null {
  const [title, setTitle] = useState('')
  const [genre, setGenre] = useState('')
  const [synopsis, setSynopsis] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // 每次打开重置表单
  useEffect(() => {
    if (open) {
      setTitle('')
      setGenre('')
      setSynopsis('')
      setBusy(false)
      setError(null)
    }
  }, [open])

  if (!open) return null

  const canSubmit = title.trim() !== '' && !busy

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (!canSubmit) return
    setBusy(true)
    setError(null)
    try {
      await onCreate({ title: title.trim(), genre: genre.trim(), synopsis: synopsis.trim() })
      onClose()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="modal-overlay"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <form className="modal-card" onSubmit={submit}>
        <h2 className="modal-title">新建小说</h2>

        <label className="form-field">
          <span className="form-label">标题(必填)</span>
          <input
            className="form-input"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="例如:山河故人"
            autoFocus
          />
        </label>

        <label className="form-field">
          <span className="form-label">类型(可选)</span>
          <input
            className="form-input"
            value={genre}
            onChange={(event) => setGenre(event.target.value)}
            placeholder="例如:言情、玄幻、悬疑"
            list="genre-suggestions"
          />
          <datalist id="genre-suggestions">
            {GENRE_SUGGESTIONS.map((g) => (
              <option key={g} value={g} />
            ))}
          </datalist>
        </label>

        <label className="form-field">
          <span className="form-label">梗概(可选)</span>
          <textarea
            className="form-input form-textarea"
            value={synopsis}
            onChange={(event) => setSynopsis(event.target.value)}
            placeholder="一句话讲清你要写的故事"
            rows={3}
          />
        </label>

        {error ? (
          <div className="form-error" role="alert">
            {error}
          </div>
        ) : null}

        <div className="form-actions">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="submit" className="btn btn-primary" disabled={!canSubmit}>
            {busy ? '创建中…' : '创建'}
          </button>
        </div>
      </form>
    </div>
  )
}

export default NewBookDialog
