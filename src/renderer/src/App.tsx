import { useEffect, useMemo, useState } from 'react'
import NewBookDialog from './components/NewBookDialog'
import SettingsModal from './components/SettingsModal'
import SearchDialog from './components/SearchDialog'
import StyleDistillDialog from './components/StyleDistillDialog'
import BackupDialog from './components/BackupDialog'
import { Glyph } from './components/Glyph'
import type { GlyphName } from './components/Glyph'
import DirectorView from './components/DirectorView'
import PlanStage from './components/PlanStage'
import { CastPanel, WorldPanel } from './components/BiblePanels'
import EditorPane from './components/EditorPane'
import ContextPanel from './components/ContextPanel'
import PublishDialog from './components/PublishDialog'
import ConfirmHost from './components/ConfirmHost'
import { useLibrary } from './hooks/useLibrary'
import { api } from './lib/api'
import { askConfirm } from './lib/confirm'

/** 四大极简创作空间：写作 / 导演 / 设定集 / 管理 */
type Space = 'write' | 'director' | 'bible' | 'studio'
type BibleTab = 'cast' | 'world' | 'outline' | 'style'
type StudioTab = 'overview' | 'settings'
type CopilotTab = 'ai' | 'quality' | 'snapshots'
type ThemeMode = 'ink' | 'paper'

function fmtWord(n: number): string {
  if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, '') + ' 万'
  if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k'
  return String(n)
}

function App(): React.JSX.Element {
  const {
    books, activeBook, activeBookId, chapters, chaptersError,
    selectBook, createBook, updateBook,
    activeChapter, draft, dirty, chapterLoading, saveState, saveErrorText, savedAtLabel,
    snapshots, snapshotsFailed, preview,
    selectChapter, createChapter, reloadChapters,
    restoreSnapshot, handleDraftChange, handleDraftBlur, togglePreview, saveNow,
    editorTextareaRef, aiSel, aiDraft, aiOpError,
    runAi, stopAi, keepPartialAi, adoptAi, discardAi
  } = useLibrary()

  const [space, setSpace] = useState<Space>('write')
  const [bibleTab, setBibleTab] = useState<BibleTab>('cast')
  const [studioTab, setStudioTab] = useState<StudioTab>('overview')
  const [copilotOpen, setCopilotOpen] = useState(true)
  const [copilotTab, setCopilotTab] = useState<CopilotTab>('ai')

  const [theme, setTheme] = useState<ThemeMode>(() => {
    const saved = window.localStorage.getItem('mohe.theme')
    return saved === 'paper' ? 'paper' : 'ink'
  })
  const [zenMode, setZenMode] = useState(false)
  const [directorDirty, setDirectorDirty] = useState(false)

  const [libOpen, setLibOpen] = useState(false)
  const [newBookOpen, setNewBookOpen] = useState(false)
  const [publishOpen, setPublishOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [styleOpen, setStyleOpen] = useState(false)
  const [backupOpen, setBackupOpen] = useState(false)

  const [asstOpen, setAsstOpen] = useState(false)
  const [chatMsgs, setChatMsgs] = useState<{ role: 'user' | 'assistant'; content: string }[]>([])
  const [chatInput, setChatInput] = useState('')
  const [chatBusy, setChatBusy] = useState(false)

  const [exportBusy, setExportBusy] = useState(false)
  const [exportMsg, setExportMsg] = useState<string | null>(null)
  const [coverUrl, setCoverUrl] = useState<string | null>(null)
  const [markNotice, setMarkNotice] = useState<string | null>(null)

  const GLYPH_CHOICES: readonly GlyphName[] = ['nib', 'nodes', 'wave', 'crosshair', 'bracket', 'chevron', 'arrow']
  const [asst, setAsst] = useState<{ name: string; glyph: GlyphName }>(() => {
    try {
      const raw = window.localStorage.getItem('mohe.assistant')
      if (raw !== null) {
        const o = JSON.parse(raw) as { name?: unknown; glyph?: unknown }
        if (
          typeof o.name === 'string' &&
          o.name.trim() !== '' &&
          typeof o.glyph === 'string' &&
          (GLYPH_CHOICES as readonly string[]).includes(o.glyph)
        ) {
          return { name: o.name.trim(), glyph: o.glyph as GlyphName }
        }
      }
    } catch {
      /* 忽略 */
    }
    return { name: '墨小助', glyph: 'nib' }
  })

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try {
      window.localStorage.setItem('mohe.theme', theme)
    } catch {
      /* 忽略 */
    }
  }, [theme])

  useEffect(() => {
    try {
      window.localStorage.setItem('mohe.assistant', JSON.stringify(asst))
    } catch {
      /* 忽略 */
    }
  }, [asst])

  useEffect(() => {
    if (!activeBookId) { setCoverUrl(null); return }
    void api.book.cover(activeBookId).then((r) => setCoverUrl(r.cover)).catch(() => setCoverUrl(null))
  }, [activeBookId])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault()
        void saveNow()
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setSearchOpen(true)
      } else if (e.key === 'Escape') {
        if (zenMode) setZenMode(false)
        else if (asstOpen) setAsstOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [saveNow, zenMode, asstOpen])

  const bookList = books ?? []
  const chapterList = chapters ?? []

  const stats = useMemo(() => {
    const ws = chapterList.map((c) => Number(c.wordCount ?? 0))
    const total = ws.reduce((a, b) => a + b, 0)
    return {
      chapters: ws.length,
      total,
      avg: ws.length > 0 ? Math.round(total / ws.length) : 0,
      longest: ws.length > 0 ? Math.max(...ws) : 0
    }
  }, [chapterList])

  /** 切空间前检查导演台未保存正文，彻底杜绝静默丢稿 */
  const switchSpace = async (next: Space): Promise<void> => {
    if (next === space) return
    if (space === 'director' && directorDirty) {
      const ok = await askConfirm({
        title: '离开导演台',
        message: '导演台中有未保存的正文修改，确定放弃并切换页面吗？',
        confirmText: '放弃并离开',
        cancelText: '留在这里',
        danger: true
      })
      if (!ok) return
      setDirectorDirty(false)
    }
    setSpace(next)
    setLibOpen(false)
  }

  const handleSelectBook = async (id: string): Promise<void> => {
    if (space === 'director' && directorDirty) {
      const ok = await askConfirm({
        title: '切换作品',
        message: '导演台中有未保存的正文修改，确定放弃并切换作品吗？',
        confirmText: '放弃并切换',
        cancelText: '取消',
        danger: true
      })
      if (!ok) return
      setDirectorDirty(false)
    }
    setLibOpen(false)
    await selectBook(id)
  }

  const handleDeleteChapter = async (c: { id: string; title: string }): Promise<void> => {
    if (!activeBookId) return
    const ok = await askConfirm({
      title: '删除章节',
      message: `确定删除「${c.title}」？该章正文与历史快照将被移除，无法撤销。`,
      confirmText: '删除',
      cancelText: '取消',
      danger: true
    })
    if (!ok) return
    await api.chapters.remove(activeBookId, c.id)
    await reloadChapters()
  }

  const markChapterDone = async (): Promise<void> => {
    if (!activeBook || !activeChapter) return
    const ok = await saveNow()
    if (!ok) { setMarkNotice('保存失败，未标记定稿'); return }
    try {
      await api.snapshots.force(activeBook.id, activeChapter.id)
      await api.director.review(activeBook.id, activeChapter.sortKey, { verdict: '继续', note: '工作台定稿' })
      const t = new Date()
      setMarkNotice(`已定稿 ${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`)
      setTimeout(() => setMarkNotice(null), 4000)
    } catch (e) {
      setMarkNotice('定稿失败：' + (e instanceof Error ? e.message : String(e)))
    }
  }

  const doExport = async (kind: 'epub' | 'txt'): Promise<void> => {
    if (!activeBook) return
    setExportBusy(true)
    setExportMsg(null)
    try {
      const res = kind === 'epub'
        ? await api.publish.exportEpub(activeBook.id)
        : await api.publish.exportTxt(activeBook.id)
      setExportMsg(`已导出：${(res as { path?: string }).path ?? ''}`)
    } catch (e) {
      setExportMsg('导出失败：' + (e instanceof Error ? e.message : String(e)))
    } finally {
      setExportBusy(false)
    }
  }

  const handleOpenSearchHit = async (bookId: string, chapterId: string): Promise<boolean> => {
    try {
      if (bookId !== activeBookId) await selectBook(bookId)
      await selectChapter(bookId, chapterId)
      setSpace('write')
      return true
    } catch {
      return false
    }
  }

  const sendChat = async (): Promise<void> => {
    const text = chatInput.trim()
    if (!text || chatBusy || !activeBook) return
    setChatInput('')
    setChatMsgs((m) => [...m, { role: 'user', content: text }])
    setChatBusy(true)
    try {
      const sys = `你是《${activeBook.title}》的本地写作助手「${asst.name}」。当前全书共 ${stats.chapters} 章、${stats.total} 字${activeChapter ? `，作者正在编辑第 ${activeChapter.sortKey} 章「${activeChapter.title}」` : ''}。请结合系统注入的本书权威档案，直接、具体地回答作者。`
      const history = [...chatMsgs, { role: 'user', content: text }]
      const res = await api.assistant.chat(activeBook.id, [{ role: 'system', content: sys }, ...history])
      setChatMsgs((m) => [...m, { role: 'assistant', content: res.text }])
    } catch (e) {
      setChatMsgs((m) => [...m, { role: 'assistant', content: '出错了：' + (e instanceof Error ? e.message : String(e)) }])
    } finally {
      setChatBusy(false)
    }
  }

  const emptyBookGuide = (
    <div className="studio-empty">
      <h2>还没有选定作品</h2>
      <p>在左上角书库选择一本小说，或立即创建一部新作品开始创作。</p>
      <button type="button" className="btn btn-primary" onClick={() => setNewBookOpen(true)}>
        ＋ 新建小说
      </button>
    </div>
  )

  return (
    <>
      <div className={'mohe-shell' + (zenMode ? ' zen' : '')} onClick={() => { if (libOpen) setLibOpen(false) }}>
        {/* 顶部极简导航栏：左书库 · 中四空间 · 右轻工具 */}
        <header className="mohe-topbar">
          <div className="tb-left">
            <div className="tb-brand">
              <span className="tb-seal">墨</span>
              <span className="tb-name">墨河</span>
            </div>

            <div className={'lib' + (libOpen ? ' open' : '')}>
              <button
                className="lib-trigger"
                type="button"
                onClick={(e) => { e.stopPropagation(); setLibOpen((o) => !o) }}
              >
                <span className="lib-trigger-title">{activeBook ? activeBook.title : '选择作品'}</span>
                <span className="lib-trigger-caret">▾</span>
              </button>
              <div className="lib-menu" onClick={(e) => e.stopPropagation()}>
                {bookList.map((b) => (
                  <div
                    key={b.id}
                    className={'lib-item' + (b.id === activeBookId ? ' on' : '')}
                    onClick={() => void handleSelectBook(b.id)}
                  >
                    <div className="lib-name">
                      <span>{b.title}</span>
                      <span className="lib-word">{b.genre || '作品'}</span>
                    </div>
                    <div className="lib-meta">{b.synopsis ? b.synopsis.slice(0, 26) : '暂无梗概'}</div>
                  </div>
                ))}
                <div className="lib-new" onClick={() => { setLibOpen(false); setNewBookOpen(true) }}>
                  ＋ 新建作品
                </div>
              </div>
            </div>
          </div>

          <nav className="tb-spaces" aria-label="主空间切换">
            {([
              ['write', '写作'],
              ['director', '导演'],
              ['bible', '设定集'],
              ['studio', '管理']
            ] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={'tb-space' + (space === id ? ' on' : '')}
                onClick={() => void switchSpace(id)}
              >
                {label}
              </button>
            ))}
          </nav>

          <div className="tb-right">
            <button type="button" className="tb-icon-btn" onClick={() => setSearchOpen(true)} title="全文检索 (Ctrl+K)">
              搜索 <kbd>⌘K</kbd>
            </button>
            <button
              type="button"
              className={'tb-icon-btn' + (asstOpen ? ' on' : '')}
              onClick={() => setAsstOpen((v) => !v)}
              title="打开作品对话助手"
            >
              <Glyph name={asst.glyph} size={13} /> {asst.name}
            </button>
            <button
              type="button"
              className="tb-icon-btn"
              onClick={() => setTheme((t) => (t === 'ink' ? 'paper' : 'ink'))}
              title="切换松烟暗色 / 素笺浅色"
            >
              {theme === 'ink' ? '素笺' : '松烟'}
            </button>
            {space === 'write' ? (
              <button
                type="button"
                className={'tb-icon-btn' + (copilotOpen ? ' on' : '')}
                onClick={() => setCopilotOpen((v) => !v)}
                title="展开或收起右侧 AI 协作者面板"
              >
                {copilotOpen ? '收起右栏' : 'AI 协助'}
              </button>
            ) : null}
          </div>
        </header>

        {/* 主内容区 */}
        <div className="mohe-main">
          {/* 空间 1：写作（章节目录 + 居中书稿编辑器 + 可收起 AI 协作者） */}
          {space === 'write' ? (
            !activeBook ? (
              emptyBookGuide
            ) : (
              <div className="write-layout">
                <aside className="chapter-rail">
                  {/* 典藏书脊封面卡 + SVG 进度环 */}
                  <div className="book-spine-card">
                    <div className="spine-stripe" aria-hidden="true" />
                    <div className="spine-body">
                      <div className="spine-top">
                        <span className="spine-genre">{activeBook.genre || '长篇创作'}</span>
                        <svg className="spine-ring" viewBox="0 0 36 36" aria-hidden="true">
                          <circle className="ring-bg" cx="18" cy="18" r="15" />
                          <circle
                            className="ring-fg"
                            cx="18"
                            cy="18"
                            r="15"
                            strokeDasharray={`${Math.min(94, Math.max(12, Math.round((stats.chapters / 20) * 94)))} 94`}
                          />
                        </svg>
                      </div>
                      <div className="spine-title">{activeBook.title}</div>
                      <div className="spine-metrics">
                        <span><b>{stats.chapters}</b> 章</span>
                        <span><b>{fmtWord(stats.total)}</b> 字</span>
                      </div>
                    </div>
                  </div>

                  <div className="rail-head">
                    <div className="rail-title">卷章目录</div>
                    <button
                      type="button"
                      className="btn btn-primary btn-mini"
                      onClick={() => { if (activeBookId) void createChapter('新章节') }}
                    >
                      ＋ 新章
                    </button>
                  </div>

                  <div className="chapter-list">
                    {chapterList.map((c, i) => (
                      <div
                        key={c.id}
                        className={'ch-row' + (activeChapter?.id === c.id ? ' on' : '')}
                        onClick={() => { if (activeBookId) void selectChapter(activeBookId, c.id) }}
                      >
                        <span className="ch-idx">{String(i + 1).padStart(2, '0')}</span>
                        <span className="ch-name">{c.title}</span>
                        <span className="ch-words">{fmtWord(c.wordCount ?? 0)}</span>
                        <span
                          className="ch-del"
                          title="删除本章"
                          onClick={(e) => { e.stopPropagation(); void handleDeleteChapter(c) }}
                        >
                          ×
                        </span>
                      </div>
                    ))}
                    {chapterList.length === 0 ? (
                      <div className="rail-empty">还没有章节，点右上角「＋ 新章」开始，或切到「导演」生成整书。</div>
                    ) : null}
                  </div>

                  {chaptersError ? (
                    <div className="rail-err">
                      {chaptersError}
                      <button type="button" className="btn btn-mini" onClick={() => void reloadChapters()}>重试</button>
                    </div>
                  ) : null}

                  {activeChapter ? (
                    <div className="rail-foot">
                      <button type="button" className="btn" style={{ width: '100%' }} onClick={() => void markChapterDone()}>
                        标记本章定稿
                      </button>
                      {markNotice ? <div className="rail-notice">{markNotice}</div> : null}
                    </div>
                  ) : null}
                </aside>

                <section className="write-canvas">
                  {activeChapter ? (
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
                      zenMode={zenMode}
                      onToggleZen={() => setZenMode((z) => !z)}
                      textareaRef={editorTextareaRef}
                      onDraftChange={handleDraftChange}
                      onDraftBlur={handleDraftBlur}
                      onTogglePreview={togglePreview}
                      onSaveNow={() => { void saveNow() }}
                    />
                  ) : (
                    <div className="studio-empty">
                      <h2>准备落笔</h2>
                      <p>在左侧目录选择一章继续写作，或新建一章。</p>
                      <div style={{ display: 'flex', gap: 10 }}>
                        <button type="button" className="btn btn-primary" onClick={() => { if (activeBookId) void createChapter('第一章') }}>
                          ＋ 新建第一章
                        </button>
                        <button type="button" className="btn" onClick={() => void switchSpace('director')}>
                          去导演台规划全书 →
                        </button>
                      </div>
                    </div>
                  )}
                </section>

                {copilotOpen ? (
                  <aside className="copilot-rail">
                    <div className="seg-bar">
                      {([
                        ['ai', 'AI 写作'],
                        ['quality', '质检'],
                        ['snapshots', '快照']
                      ] as const).map(([id, label]) => (
                        <button
                          key={id}
                          type="button"
                          className={'seg-item' + (copilotTab === id ? ' on' : '')}
                          onClick={() => setCopilotTab(id)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    <div className="copilot-body">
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
                        onOpenSettings={() => { setSpace('studio'); setStudioTab('settings') }}
                        section={copilotTab}
                        onOpenStyleDistill={() => setStyleOpen(true)}
                      />
                    </div>
                  </aside>
                ) : null}
              </div>
            )
          ) : null}

          {/* 空间 2：导演（AI 整本生产流水线） */}
          {space === 'director' ? (
            !activeBook ? (
              emptyBookGuide
            ) : (
              <div className="centered-page">
                <DirectorView
                  key={activeBook.id}
                  bookId={activeBook.id}
                  bookTitle={activeBook.title}
                  onDirtyChange={setDirectorDirty}
                  onChaptersChanged={() => { void reloadChapters() }}
                  onOpenSettings={() => { void switchSpace('studio'); setStudioTab('settings') }}
                />
              </div>
            )
          ) : null}

          {/* 空间 3：设定集（人物 / 世界观 / 全书大纲 / 风格档案 一处维护） */}
          {space === 'bible' ? (
            !activeBook ? (
              emptyBookGuide
            ) : (
              <div className="centered-page">
                <header className="page-head">
                  <div>
                    <div className="page-kicker">作品设定集 · 《{activeBook.title}》</div>
                    <h1 className="page-title">人物、世界与大纲</h1>
                  </div>
                  <div className="subtabs">
                    {([
                      ['cast', '人物档案'],
                      ['world', '世界观'],
                      ['outline', '全书大纲'],
                      ['style', '风格档案']
                    ] as const).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        className={'subtab' + (bibleTab === id ? ' on' : '')}
                        onClick={() => setBibleTab(id)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </header>

                <div className="page-content">
                  {bibleTab === 'cast' ? <CastPanel book={activeBook} /> : null}
                  {bibleTab === 'world' ? <WorldPanel book={activeBook} /> : null}
                  {bibleTab === 'outline' ? (
                    <PlanStage bookId={activeBook.id} onApproved={() => void switchSpace('director')} />
                  ) : null}
                  {bibleTab === 'style' ? (
                    <section className="dir-section">
                      <div className="dir-section-head">
                        <div>
                          <div className="dir-section-title">风格蒸馏与文风档案</div>
                          <p className="dir-desc" style={{ marginTop: 4 }}>
                            粘贴数段你喜欢的作家样章，提炼量化节奏与文风要点写入本书 `style.md`，工作台与导演台会自动遵循。
                          </p>
                        </div>
                        <button type="button" className="btn btn-primary" onClick={() => setStyleOpen(true)}>
                          打开风格蒸馏工具
                        </button>
                      </div>
                    </section>
                  ) : null}
                </div>
              </div>
            )
          ) : null}

          {/* 空间 4：管理（概览与发布导出 / 模型与偏好设置） */}
          {space === 'studio' ? (
            <div className="centered-page">
              <header className="page-head">
                <div>
                  <div className="page-kicker">工作室管理</div>
                  <h1 className="page-title">{studioTab === 'overview' ? '书稿数据与发布' : '模型与偏好设置'}</h1>
                </div>
                <div className="subtabs">
                  <button
                    type="button"
                    className={'subtab' + (studioTab === 'overview' ? ' on' : '')}
                    onClick={() => setStudioTab('overview')}
                  >
                    概览与发布
                  </button>
                  <button
                    type="button"
                    className={'subtab' + (studioTab === 'settings' ? ' on' : '')}
                    onClick={() => setStudioTab('settings')}
                  >
                    模型与设置
                  </button>
                </div>
              </header>

              <div className="page-content">
                {studioTab === 'overview' ? (
                  !activeBook ? (
                    emptyBookGuide
                  ) : (
                    <div className="dir-form-stack">
                      <div className="stat-grid">
                        <div className="stat-box"><span>已写章节</span><b>{stats.chapters}</b></div>
                        <div className="stat-box"><span>全书总字数</span><b>{stats.total.toLocaleString()}</b></div>
                        <div className="stat-box"><span>章均字数</span><b>{stats.avg.toLocaleString()}</b></div>
                        <div className="stat-box"><span>最长单章</span><b>{stats.longest.toLocaleString()}</b></div>
                      </div>

                      <section className="dir-section">
                        <div className="dir-section-title" style={{ marginBottom: 12 }}>发布、导出与整书备份</div>
                        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                          <button type="button" className="btn btn-primary" onClick={() => setPublishOpen(true)}>
                            一键发布（GitHub Pages / 私密包）
                          </button>
                          <button type="button" className="btn" disabled={exportBusy} onClick={() => void doExport('epub')}>
                            导出 EPUB 电子书
                          </button>
                          <button type="button" className="btn" disabled={exportBusy} onClick={() => void doExport('txt')}>
                            导出纯文本 TXT
                          </button>
                          <button type="button" className="btn" onClick={() => setBackupOpen(true)}>
                            整书备份管理
                          </button>
                        </div>
                        {exportMsg ? <div className="dir-ok" style={{ marginTop: 12 }}>{exportMsg}</div> : null}
                      </section>
                    </div>
                  )
                ) : (
                  <div className="dir-form-stack">
                    {activeBook ? (
                      <section className="dir-section">
                        <div className="dir-section-title" style={{ marginBottom: 12 }}>本书封面</div>
                        <div style={{ display: 'flex', gap: 16, alignItems: 'center' }}>
                          <div className="cover-preview">
                            {coverUrl ? <img src={coverUrl} alt="封面" /> : <span>无封面</span>}
                          </div>
                          <div>
                            <button
                              className="btn"
                              type="button"
                              onClick={async () => {
                                const r = await api.book.pickCover(activeBook.id)
                                setCoverUrl(r.cover)
                              }}
                            >
                              导入封面图片
                            </button>
                            <div className="dir-muted" style={{ marginTop: 6 }}>
                              支持 png / jpg / webp，保存至本书目录 cover.png
                            </div>
                          </div>
                        </div>
                      </section>
                    ) : null}

                    <section className="dir-section">
                      <div className="dir-section-title" style={{ marginBottom: 12 }}>对话助手外观</div>
                      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
                        <input
                          className="binput"
                          style={{ maxWidth: 200 }}
                          value={asst.name}
                          placeholder="助手名字"
                          onChange={(e) => setAsst({ ...asst, name: e.target.value })}
                        />
                        {GLYPH_CHOICES.map((g) => (
                          <button
                            key={g}
                            type="button"
                            className={'bchip' + (asst.glyph === g ? ' on' : '')}
                            onClick={() => setAsst({ ...asst, glyph: g })}
                          >
                            <Glyph name={g} size={13} />
                          </button>
                        ))}
                      </div>
                    </section>

                    <SettingsModal open={true} onClose={() => {}} />
                  </div>
                )}
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {/* 弹窗组 */}
      <NewBookDialog open={newBookOpen} onClose={() => setNewBookOpen(false)} onCreate={createBook} />
      <PublishDialog open={publishOpen} book={activeBook} onUpdate={updateBook} onClose={() => setPublishOpen(false)} />
      <SearchDialog open={searchOpen} onClose={() => setSearchOpen(false)} onOpenHit={handleOpenSearchHit} />
      <StyleDistillDialog open={styleOpen} book={activeBook} onClose={() => setStyleOpen(false)} />
      <BackupDialog open={backupOpen} book={activeBook} onClose={() => setBackupOpen(false)} />

      {/* 优雅的侧滑作品助手抽屉 */}
      {asstOpen ? (
        <div className="drawer-mask" onClick={() => setAsstOpen(false)}>
          <aside className="asst-drawer" onClick={(e) => e.stopPropagation()}>
            <header className="asst-drawer-head">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <span className="asst-avatar"><Glyph name={asst.glyph} size={16} /></span>
                <div>
                  <div style={{ fontWeight: 600, fontSize: 14 }}>{asst.name}</div>
                  <div style={{ fontSize: 11.5, color: 'var(--ink-3)' }}>
                    {activeBook ? `已接入《${activeBook.title}》规划、设定与摘要` : '请先选定一部作品'}
                  </div>
                </div>
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
                <button type="button" className="btn btn-mini" onClick={() => setChatMsgs([])}>清空</button>
                <button type="button" className="btn btn-mini" onClick={() => setAsstOpen(false)}>×</button>
              </div>
            </header>

            <div className="asst-drawer-body">
              {chatMsgs.length === 0 ? (
                <div className="asst-welcome">
                  可以直接问我关于人物关系、剧情漏洞、下一章冲突设计，或者帮你想一句更有张力的结尾钩子。
                </div>
              ) : null}
              {chatMsgs.map((m, i) => (
                <div key={i} className={'asst-bubble-row' + (m.role === 'user' ? ' me' : '')}>
                  <div className="asst-bubble">{m.content}</div>
                </div>
              ))}
              {chatBusy ? <div className="dir-muted">{asst.name}正在翻阅设定思考中…</div> : null}
            </div>

            <div className="asst-drawer-foot">
              <input
                className="binput"
                style={{ flex: 1 }}
                value={chatInput}
                disabled={chatBusy || !activeBook}
                placeholder={activeBook ? '问问剧情、人物或卡文思路…' : '先选一本书'}
                onChange={(e) => setChatInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') void sendChat() }}
              />
              <button
                type="button"
                className="btn btn-primary"
                disabled={chatBusy || !chatInput.trim() || !activeBook}
                onClick={() => void sendChat()}
              >
                发送
              </button>
            </div>
          </aside>
        </div>
      ) : null}

      <ConfirmHost />
    </>
  )
}

export default App