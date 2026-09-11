import { useState } from 'react'
import BookSidebar from './components/BookSidebar'
import BookHeader from './components/BookHeader'
import NewBookDialog from './components/NewBookDialog'
import SearchDialog from './components/SearchDialog'
import StyleDistillDialog from './components/StyleDistillDialog'
import BackupDialog from './components/BackupDialog'
import PublishDialog from './components/PublishDialog'
import SettingsModal from './components/SettingsModal'
import DataDirNotice from './components/DataDirNotice'
import EditorPane from './components/EditorPane'
import ContextPanel from './components/ContextPanel'
import DirectorView from './components/DirectorView'
import ConfirmHost from './components/ConfirmHost'
import { askConfirm } from './lib/confirm'
import { useLibrary } from './hooks/useLibrary'

/** 中栏顶部视图:编辑(手写正文)/ 导演台(AI 整本生产)。 */
type CenterMode = 'edit' | 'director'

function App(): React.JSX.Element {
  const {
    books,
    booksError,
    activeBook,
    activeBookId,
    chapters,
    chaptersError,
    loading,
    error,
    selectBook,
    createBook,
    updateBook,
    deleteBook,
    reloadBooks,
    activeChapter,
    draft,
    dirty,
    chapterLoading,
    saveState,
    saveErrorText,
    savedAtLabel,
    snapshots,
    snapshotsFailed,
    preview,
    selectChapter,
    createChapter,
    renameChapter,
    deleteChapter,
    reloadChapters,
    restoreSnapshot,
    handleDraftChange,
    handleDraftBlur,
    togglePreview,
    saveNow,
    // AI 写作会话(Task 8)
    editorTextareaRef,
    aiSel,
    aiDraft,
    aiOpError,
    runAi,
    stopAi,
    keepPartialAi,
    adoptAi,
    discardAi
  } = useLibrary()
  const [dialogOpen, setDialogOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  /**
   * 数据目录提示条的刷新计数(M4 Task 1):关闭设置弹窗时自增 → DataDirNotice 重挂载重取现状
   * (刚在设置里迁移过 / 目录被手工改动过,提示条不该停在旧结论上)。
   */
  const [dataDirVersion, setDataDirVersion] = useState(0)
  /** 书库搜索弹窗(M2b Task 2)开关 */
  const [searchOpen, setSearchOpen] = useState(false)
  /** 风格蒸馏弹窗(M2b Task 4:粘贴样本 → 生成 style 草稿 → 采纳为正式风格)开关 */
  const [styleOpen, setStyleOpen] = useState(false)
  /** 整书备份弹窗(M2b Task 5:手动备份 txt+json / 上次备份时间与结果)开关 */
  const [backupOpen, setBackupOpen] = useState(false)
  /** 一键发布弹窗(M3 Task 4:档位切换 / 发布配置 / 内容清单确认 / 发布与撤销)开关 */
  const [publishOpen, setPublishOpen] = useState(false)
  /** 中栏当前视图(编辑/导演台);导演台操作只落在选中的书 */
  const [centerMode, setCenterMode] = useState<CenterMode>('edit')
  /** 离开编辑前落盘脏草稿的进行中标记(期间切换按钮禁用,防连点) */
  const [modeSwitching, setModeSwitching] = useState(false)
  /** 导演台「正文编辑未保存」脏稿标记(离开导演台/换书时确认放弃;不自动保存 AI 正文) */
  const [directorDirty, setDirectorDirty] = useState(false)

  /**
   * 离开导演台(切编辑/换书)时若在编辑且未保存:应用内确认(T10-A,替代原生
   * window.confirm —— sandbox 下原生确认 CDP 不可应答)→ 放弃才放行。
   */
  const confirmLeaveDirector = async (): Promise<boolean> => {
    if (centerMode !== 'director' || !directorDirty) return true
    const ok = await askConfirm({
      title: '离开导演台',
      message: '导演台正文编辑有未保存的修改,确定放弃?',
      confirmText: '放弃修改',
      cancelText: '保留修改'
    })
    if (ok) setDirectorDirty(false)
    return ok
  }

  /**
   * 切换「编辑 / 导演台」:离开编辑前先把脏草稿落盘一次(与切章节/换书同源不变式
   * —— 失败不切换,错误留在编辑器状态栏可见);离开导演台(带未保存正文编辑)先确认放弃。
   */
  const changeCenterMode = async (mode: CenterMode): Promise<void> => {
    if (mode === centerMode || modeSwitching || !activeBook) return
    if (mode === 'director' && dirty) {
      setModeSwitching(true)
      try {
        const ok = await saveNow()
        if (!ok) return
      } finally {
        setModeSwitching(false)
      }
    }
    if (mode === 'edit' && !(await confirmLeaveDirector())) return
    setCenterMode(mode)
  }

  const tabsLocked = !activeBook || modeSwitching

  const handleSelectBook = async (bookId: string): Promise<void> => {
    // 切书会卸载当前导演台(脏稿编辑未保存):先确认放弃;同一本书不弹
    if (bookId !== activeBookId && !(await confirmLeaveDirector())) return
    void selectBook(bookId)
  }
  const handleSelectChapter = (chapterId: string): void => {
    if (!activeBookId) return
    void selectChapter(activeBookId, chapterId)
  }

  /**
   * 从搜索结果打开「某书某章」(M2b Task 2:粗定位到章,片段仅在结果里展示):
   * - 导演台若带未保存正文编辑 → 先确认放弃(与切书同语义),放行后切回编辑视图;
   * - 非当前书先 selectBook(内含脏稿 flush),再 selectChapter(同样先 flush 当前草稿);
   * - 任一环节被拒绝(如保存失败)→ 返回 false,搜索弹窗保留并提示。
   */
  const openSearchHit = async (bookId: string, chapterId: string): Promise<boolean> => {
    if (centerMode === 'director' && !(await confirmLeaveDirector())) return false
    if (centerMode !== 'edit') setCenterMode('edit')
    const okBook = activeBookId === bookId ? true : await selectBook(bookId)
    if (!okBook) return false
    return selectChapter(bookId, chapterId)
  }

  /** 中栏空态:标题/说明/可选的重试动作(书库或章节加载失败时给出终态,不再无限"加载中") */
  const centerEmpty = (): { title: string; sub: string; retry: (() => void) | null } => {
    if (booksError) {
      return {
        title: '书库加载失败',
        sub: '无法读取本机书库数据',
        retry: () => {
          void reloadBooks()
        }
      }
    }
    if (loading) {
      return { title: '正在加载书库…', sub: '', retry: null }
    }
    if (activeBook) {
      if (chaptersError) {
        return {
          title: '章节加载失败',
          sub: `未能加载《${activeBook.title}》的章节列表`,
          retry: () => {
            void reloadChapters()
          }
        }
      }
      if (chapters === null) {
        return { title: '请选择要编辑的章节', sub: '正在加载章节…', retry: null }
      }
      if (chapters.length === 0) {
        return {
          title: '本书还没有章节',
          sub: '点左侧「＋新建章节」写下第一个故事',
          retry: null
        }
      }
      return { title: '请选择要编辑的章节', sub: '在左侧章节列表中选中一章开始写作', retry: null }
    }
    return {
      title: '欢迎使用墨河',
      sub: '点击左侧「新建小说」,写下你的第一个故事',
      retry: null
    }
  }

  const centerContent = ((): React.JSX.Element => {
    if (activeBook && activeChapter) {
      return (
        <EditorPane
          bookTitle={activeBook.title}
          chapter={activeChapter}
          content={draft}
          saveState={saveState}
          saveErrorText={saveErrorText}
          savedAtLabel={savedAtLabel}
          dirty={dirty}
          loading={chapterLoading}
          preview={preview}
          textareaRef={editorTextareaRef}
          onDraftChange={handleDraftChange}
          onDraftBlur={handleDraftBlur}
          onTogglePreview={togglePreview}
          onSaveNow={() => void saveNow()}
        />
      )
    }
    const empty = centerEmpty()
    return (
      <main className="editor-pane">
        <div className="pane-empty">
          <div className="pane-empty-title">{empty.title}</div>
          {empty.sub ? <div className="pane-empty-sub">{empty.sub}</div> : null}
          {empty.retry ? (
            <button type="button" className="btn pane-empty-btn" onClick={empty.retry}>
              重试
            </button>
          ) : null}
        </div>
      </main>
    )
  })()

  return (
    <div className="app">
      <BookHeader
        book={activeBook}
        onUpdate={updateBook}
        onOpenSettings={() => setSettingsOpen(true)}
        onOpenSearch={() => setSearchOpen(true)}
        onOpenStyle={() => setStyleOpen(true)}
        onOpenBackup={() => setBackupOpen(true)}
        onOpenPublish={() => setPublishOpen(true)}
      />

      {/* M4 Task 1 ④:沿用旧数据目录时的首启提示条(仅在 legacy-exists && 可迁移 时出现) */}
      <DataDirNotice key={dataDirVersion} onOpenSettings={() => setSettingsOpen(true)} />

      <div className="app-row">
        <BookSidebar
          books={books}
          activeBookId={activeBookId}
          activeBook={activeBook}
          loading={loading}
          booksError={booksError}
          error={error}
          onSelectBook={handleSelectBook}
          onNewBook={() => setDialogOpen(true)}
          onRetryBooks={() => {
            void reloadBooks()
          }}
          onDeleteBook={deleteBook}
          chapters={chapters}
          chaptersError={chaptersError}
          activeChapterId={activeChapter?.id ?? null}
          onSelectChapter={handleSelectChapter}
          onCreateChapter={createChapter}
          onRenameChapter={renameChapter}
          onDeleteChapter={deleteChapter}
          onRetryChapters={() => {
            void reloadChapters()
          }}
        />

        <div className="center-column">
          <div className="mode-tabs" role="tablist" aria-label="中栏视图切换">
            <button
              type="button"
              role="tab"
              aria-selected={centerMode === 'edit' && activeBook !== null}
              className={'mode-tab' + (centerMode === 'edit' ? ' active' : '')}
              disabled={tabsLocked}
              onClick={() => {
                void changeCenterMode('edit')
              }}
            >
              编辑
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={centerMode === 'director' && activeBook !== null}
              className={'mode-tab' + (centerMode === 'director' ? ' active' : '')}
              disabled={tabsLocked}
              onClick={() => {
                void changeCenterMode('director')
              }}
              title="AI 导演台:从方向提案到整本自动生产(需先选中一本书)"
            >
              导演台
            </button>
          </div>

          {activeBook && centerMode === 'director' ? (
            <DirectorView
              key={activeBook.id}
              bookId={activeBook.id}
              bookTitle={activeBook.title}
              onDirtyChange={setDirectorDirty}
              onOpenSettings={() => setSettingsOpen(true)}
            />
          ) : (
            centerContent
          )}
        </div>

        <aside className="context-pane">
          <ContextPanel
            book={activeBook}
            chapter={activeChapter}
            chapterText={draft}
            snapshots={snapshots}
            snapshotsFailed={snapshotsFailed}
            onRestoreSnapshot={restoreSnapshot}
            aiSel={aiSel}
            aiDraft={aiDraft}
            aiOpError={aiOpError}
            onRunAi={runAi}
            onStopAi={stopAi}
            onKeepPartialAi={keepPartialAi}
            onAdoptAi={adoptAi}
            onDiscardAi={discardAi}
            onOpenSettings={() => setSettingsOpen(true)}
          />
        </aside>
      </div>

      <NewBookDialog open={dialogOpen} onClose={() => setDialogOpen(false)} onCreate={createBook} />
      <SettingsModal
        open={settingsOpen}
        onClose={() => {
          setSettingsOpen(false)
          setDataDirVersion((v) => v + 1) // 关闭设置后重查数据目录现状(可能刚迁移过)
        }}
      />
      <SearchDialog
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        onOpenHit={openSearchHit}
      />
      <StyleDistillDialog open={styleOpen} book={activeBook} onClose={() => setStyleOpen(false)} />
      <BackupDialog open={backupOpen} book={activeBook} onClose={() => setBackupOpen(false)} />
      <PublishDialog
        open={publishOpen}
        book={activeBook}
        onUpdate={updateBook}
        onClose={() => setPublishOpen(false)}
      />
      <ConfirmHost />
    </div>
  )
}

export default App
