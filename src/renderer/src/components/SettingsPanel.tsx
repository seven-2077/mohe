import { useCallback, useEffect, useState } from 'react'
import type { BookMeta, SettingInfo, SettingKind } from '../lib/api'
import { api } from '../lib/api'
import { askConfirm } from '../lib/confirm'

// 设定管理面板(M2b Task 3):编辑模式左栏书结构下「设定」分组 —— 角色/世界观两组,
// 每组:列表 + 新增;每项:编辑(名称 + 正文 textarea 的 Modal,存盘即写文件)/ 删除
// (ConfirmDialog danger Modal,经全局 ConfirmHost)。独立组件自持 state;选中书变化由
// BookSidebar 以 key={book.id} 重挂载(整表重载 + 弹窗复位),不在 effect 里清 state;
// 渲染层只经 api(../lib/api 的 window.api.setting.*),不直触主进程。

interface SettingEditorState {
  /** 新建/编辑的目标类(char/world) */
  kind: SettingKind
  /** 编辑既有项时的原名称(null = 新建) */
  originalName: string | null
  name: string
  body: string
}

const KIND_LABEL: Record<SettingKind, string> = { char: '角色', world: '世界观' }

function msgOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

interface SettingsPanelProps {
  /** 当前选中的书;null(未选中/书被删)不渲染 */
  book: BookMeta | null
}

function SettingsPanel({ book }: SettingsPanelProps): React.JSX.Element | null {
  const bookId = book?.id ?? null
  const [lists, setLists] = useState<Record<SettingKind, SettingInfo[] | null>>({
    char: null,
    world: null
  })
  const [listFailed, setListFailed] = useState<Record<SettingKind, boolean>>({
    char: false,
    world: false
  })
  /** 行操作(增删改)失败的共享文案;表单内错误走 editorError */
  const [opError, setOpError] = useState<string | null>(null)
  /** 行操作忙碌锁(编辑/删除/新增进行中禁连点) */
  const [busy, setBusy] = useState(false)
  /** 新增/编辑弹窗(null = 收起) */
  const [editor, setEditor] = useState<SettingEditorState | null>(null)
  const [editorBusy, setEditorBusy] = useState(false)
  const [editorError, setEditorError] = useState<string | null>(null)

  const fetchKind = useCallback(
    async (kind: SettingKind): Promise<SettingInfo[]> => {
      if (bookId === null) throw new Error('未选择书')
      return api.setting.list(bookId, kind)
    },
    [bookId]
  )

  /** 单组重拉(事件路径:重试/增删改后;失败落「加载失败」终态) */
  const reloadKind = async (kind: SettingKind): Promise<void> => {
    try {
      const list = await fetchKind(kind)
      setLists((prev) => ({ ...prev, [kind]: list }))
      setListFailed((prev) => ({ ...prev, [kind]: false }))
    } catch {
      setLists((prev) => ({ ...prev, [kind]: null }))
      setListFailed((prev) => ({ ...prev, [kind]: true }))
    }
  }

  /** 加载失败后的组内重试 */
  const retryKind = (kind: SettingKind): void => {
    setListFailed((prev) => ({ ...prev, [kind]: false }))
    void reloadKind(kind)
  }

  // 首次挂载(含换书后的 key 重挂载):整表拉取。状态写入全部在 await 之后(与 useLibrary 首载
  // 同款 async-IIFE 模式,满足 react-hooks/set-state-in-effect);换书由 BookSidebar key 重挂载复位。
  useEffect(() => {
    if (bookId === null) return
    let alive = true
    void (async () => {
      try {
        const [chars, worlds] = await Promise.all([fetchKind('char'), fetchKind('world')])
        if (!alive) return
        setLists({ char: chars, world: worlds })
        setListFailed({ char: false, world: false })
      } catch {
        if (!alive) return
        setLists({ char: null, world: null })
        setListFailed({ char: true, world: true })
      }
    })()
    return () => {
      alive = false // 换书/卸载:丢弃在途结果,防旧书列表覆写
    }
  }, [bookId, fetchKind])

  const runBusy = async <T,>(task: () => Promise<T>): Promise<T | null> => {
    if (busy) return null
    setBusy(true)
    setOpError(null)
    try {
      return await task()
    } catch (cause) {
      setOpError(msgOf(cause))
      return null
    } finally {
      setBusy(false)
    }
  }

  const openNew = (kind: SettingKind): void => {
    if (busy) return
    setOpError(null)
    setEditor({ kind, originalName: null, name: '', body: '' })
    setEditorError(null)
  }

  const openEdit = (kind: SettingKind, item: SettingInfo): void => {
    if (busy) return
    setOpError(null)
    setEditor({ kind, originalName: item.name, name: item.name, body: item.body })
    setEditorError(null)
  }

  const closeEditor = (): void => {
    if (editorBusy) return
    setEditor(null)
    setEditorError(null)
  }

  const commitEditor = async (): Promise<void> => {
    if (editor === null || editorBusy || bookId === null) return
    const name = editor.name.trim()
    if (name === '') {
      setEditorError('名称不能为空')
      return
    }
    setEditorBusy(true)
    setEditorError(null)
    try {
      if (editor.originalName === null) {
        await api.setting.create(bookId, editor.kind, name, editor.body)
      } else {
        const patch: { name?: string; body: string } = { body: editor.body }
        if (name !== editor.originalName) patch.name = name
        await api.setting.update(bookId, editor.kind, editor.originalName, patch)
      }
      const doneKind = editor.kind
      setEditor(null)
      void reloadKind(doneKind) // 存盘即写文件 → 重拉该组
    } catch (cause) {
      setEditorError(msgOf(cause)) // 重名等中文错误保留在表单内,可改后重存
    } finally {
      setEditorBusy(false)
    }
  }

  const beginDelete = (kind: SettingKind, item: SettingInfo): void => {
    if (busy || bookId === null) return
    setOpError(null)
    // 删除走 ConfirmDialog danger Modal(ConfirmHost 全局渲染,与 App 内其它破坏性确认一致)
    void (async () => {
      const ok = await askConfirm({
        title: `删除${KIND_LABEL[kind]}`,
        message: `删除${KIND_LABEL[kind]}「${item.name}」?对应的设定文件将从本书移除,删除后不可恢复。`,
        confirmText: '删除',
        cancelText: '取消',
        danger: true
      })
      if (!ok) return
      const done = await runBusy(async () => {
        await api.setting.remove(bookId, kind, item.name)
        return true
      })
      if (done) void reloadKind(kind)
    })()
  }

  const groupBody = (kind: SettingKind): React.JSX.Element => {
    const items = lists[kind]
    if (items === null) {
      if (listFailed[kind]) {
        return (
          <div className="setting-hint-row">
            <span className="setting-hint">加载失败</span>
            <button type="button" className="btn btn-mini" onClick={() => retryKind(kind)}>
              重试
            </button>
          </div>
        )
      }
      return <div className="setting-hint">加载中…</div>
    }
    if (items.length === 0) {
      return <div className="setting-hint">暂无 —— 点「＋新增」登记第一位</div>
    }
    return (
      <ul className="setting-list">
        {items.map((item) => (
          <li key={item.name} className="setting-row">
            <span className="setting-name" title={`${item.name} · 更新于 ${item.mtime}`}>
              {item.name}
            </span>
            <span className="setting-ops">
              <button
                type="button"
                className="icon-btn"
                aria-label={`编辑${KIND_LABEL[kind]} ${item.name}`}
                title="编辑"
                disabled={busy}
                onClick={() => openEdit(kind, item)}
              >
                ✎
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label={`删除${KIND_LABEL[kind]} ${item.name}`}
                title="删除"
                disabled={busy}
                onClick={() => beginDelete(kind, item)}
              >
                ✕
              </button>
            </span>
          </li>
        ))}
      </ul>
    )
  }

  const canSaveEditor = editor !== null && editor.name.trim() !== '' && !editorBusy

  return (
    <>
      {book === null ? null : (
        <section className="setting-section" aria-label="设定管理">
          <header className="chapter-section-head">
            <span className="chapter-section-title">设定 · 《{book.title}》</span>
          </header>
          {opError ? (
            <div className="chapter-op-error" role="alert">
              {opError}
            </div>
          ) : null}
          <div className="chapter-list-scroll">
            {(['char', 'world'] as const).map((kind) => (
              <div key={kind} className="setting-group">
                <div className="setting-group-head">
                  <span className="setting-group-title">
                    {KIND_LABEL[kind]}
                    {lists[kind] !== null && lists[kind].length > 0
                      ? ` · ${lists[kind].length}`
                      : ''}
                  </span>
                  <button
                    type="button"
                    className="btn btn-mini"
                    disabled={busy}
                    onClick={() => openNew(kind)}
                  >
                    ＋新增
                  </button>
                </div>
                {groupBody(kind)}
              </div>
            ))}
          </div>
        </section>
      )}

      {editor !== null ? (
        <div
          className="modal-overlay"
          onClick={(event) => {
            if (event.target === event.currentTarget) closeEditor()
          }}
        >
          <form
            className="modal-card"
            onSubmit={(event) => {
              event.preventDefault()
              if (canSaveEditor) void commitEditor()
            }}
          >
            <h2 className="modal-title">
              {editor.originalName === null
                ? `新增${KIND_LABEL[editor.kind]}`
                : `编辑${KIND_LABEL[editor.kind]}`}
            </h2>

            <label className="form-field">
              <span className="form-label">名称(必填)</span>
              <input
                className="form-input"
                value={editor.name}
                onChange={(event) => setEditor({ ...editor, name: event.target.value })}
                placeholder={`${KIND_LABEL[editor.kind]}名称(重名会被拒绝)`}
                autoFocus
                disabled={editorBusy}
              />
            </label>

            <label className="form-field">
              <span className="form-label">正文(写正文/章纲时将注入生成上下文)</span>
              <textarea
                className="form-input form-textarea setting-body-input"
                value={editor.body}
                onChange={(event) => setEditor({ ...editor, body: event.target.value })}
                placeholder={
                  editor.kind === 'char'
                    ? '例如:姓名 / 年龄 / 性格 / 身世 / 能力与限制 / 与他人的关系'
                    : '例如:世界规则、地理格局、势力关系、历史沿革、限制与代价'
                }
                rows={10}
                disabled={editorBusy}
              />
            </label>

            {editorError ? (
              <div className="form-error" role="alert">
                {editorError}
              </div>
            ) : null}

            <div className="form-actions">
              <button type="button" className="btn" disabled={editorBusy} onClick={closeEditor}>
                取消
              </button>
              <button type="submit" className="btn btn-primary" disabled={!canSaveEditor}>
                {editorBusy ? '保存中…' : editor.originalName === null ? '创建' : '保存'}
              </button>
            </div>
          </form>
        </div>
      ) : null}
    </>
  )
}

export default SettingsPanel
