import { useEffect, useMemo, useState } from 'react'
import NewBookDialog from './components/NewBookDialog'
import SettingsModal from './components/SettingsModal'



import { Glyph } from './components/Glyph'
import type { GlyphName } from './components/Glyph'
import DirectorView from './components/DirectorView'
import MenuStage from './components/MenuStage'
import PlanStage from './components/PlanStage'
import { CastPanel, WorldPanel } from './components/BiblePanels'
import EditorPane from './components/EditorPane'
import ContextPanel from './components/ContextPanel'
import PublishDialog from './components/PublishDialog'
import ConfirmHost from './components/ConfirmHost'
import { useLibrary } from './hooks/useLibrary'
import { api } from './lib/api'

/**
 * 左栏导航 -> 中栏视图。
 *
 * 设计口径(v0.1.3 修):
 *  · **主体为主**:应用铺满窗口(不再有 1380×860 的居中盒子),中栏是唯一的主区;
 *  · **每个视图都挂真组件**,不再有「此模块即将上线」占位 ——
 *    工作台=正文编辑器 / 导演台 / 灵感库=方向卡 / 人物·世界观=设定档案 / 大纲=全书规划 /
 *    数据=真实统计 / 发布·设置=复用既有弹窗。
 */
type View = 'home' | 'director' | 'inspire' | 'cast' | 'world' | 'outline' | 'stats' | 'publish' | 'settings'

const VIEW_TITLE: Record<View, string> = {
  home: '工作台', director: '导演台', inspire: '灵感库', cast: '人物',
  world: '世界观', outline: '大纲', stats: '数据', publish: '发布', settings: '设置'
}
const VIEW_SUB: Record<View, string> = {
  home: '正文写作 · 自动保存 · 右栏是 AI 写作与质检',
  director: 'AI 整本生产:方向 → 规划 → 章纲 → 正文 → 自审',
  inspire: '把一句灵感交给 AI,换一批可执行的方向卡',
  cast: '角色档案:性格 / 身世 / 能力,写作与一致性检查都以它为准',
  world: '世界观档案:规则 / 地理 / 势力,写作与一致性检查都以它为准',
  outline: '全书规划:题材 / 卖点 / 世界观 / 人物 / 卷走向,可编辑后批准',
  stats: '本机真实统计:章节字数 / 平均 / 最长章',
  publish: '一键发布到 GitHub Pages(产物只含站点文件,不含原稿与设定)',
  settings: '服务商 / 数据目录 / 自动更新 / 维护'
}

function fmtWord(n: number): string {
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

  const [view, setView] = useState<View>('home')
  const [libOpen, setLibOpen] = useState(false)
  const [newBookOpen, setNewBookOpen] = useState(false)

  const [publishOpen, setPublishOpen] = useState(false)
  const [asstOpen, setAsstOpen] = useState(false)
  const [chatMsgs, setChatMsgs] = useState<{ role: 'user' | 'assistant'; content: string }[]>([])
  const [chatInput, setChatInput] = useState('')
  const [chatBusy, setChatBusy] = useState(false)
  const [chatFontPx, setChatFontPx] = useState<number>(() => {
    const v = Number(window.localStorage.getItem('mohe.chatFontPx'))
    return Number.isFinite(v) && v >= 12 && v <= 22 ? v : 15
  })
  const [exportBusy, setExportBusy] = useState(false)
  const [exportMsg, setExportMsg] = useState<string | null>(null)
  const [coverUrl, setCoverUrl] = useState<string | null>(null)
  const [markNotice, setMarkNotice] = useState<string | null>(null)

  /** 助手可选头像字形(应用自绘工业字形,零外部素材) */
  const GLYPH_CHOICES: readonly GlyphName[] = ['nib', 'nodes', 'wave', 'crosshair', 'bracket', 'chevron', 'arrow']
  /** 助手身份(名字 + 头像):可定制,存本机 localStorage —— 纯外观,不改 settings.json 的服务商结构 */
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
      /* 坏数据回落默认 */
    }
    return { name: '墨小助', glyph: 'nib' }
  })
  useEffect(() => {
    try {
      window.localStorage.setItem('mohe.assistant', JSON.stringify(asst))
    } catch {
      /* 忽略 */
    }
  }, [asst])

  /**
   * 助手上下文清单:「它现在能看到什么」。
   * 口径:全部来自应用已落盘的数据(规划 / 档案 / 偏好 / 章节),**不发任何网络请求**;
   * 这是"助手懂这部作品"的前提 —— 先让它说清楚自己看了什么,再谈问答。
   */
  const [asstCtx, setAsstCtx] = useState<{
    plan: string; chapter: string; cast: number; world: number
    prefs: number; chapters: number; words: number; planned: number
  } | null>(null)

  const bookList = books ?? []
  const chapterList = chapters ?? []

  const loadAsstCtx = async (): Promise<void> => {
    const words = Array.from(draft.replace(/\s/g, '')).length
    if (activeBook === null) { setAsstCtx(null); return }
    let planTxt = '还没有规划'
    let planned = 0
    try {
      const doc = await api.director.plan(activeBook.id)
      const parts = [doc.plan?.题材, doc.plan?.卖点].filter((x) => typeof x === 'string' && x !== '')
      planTxt = parts.length > 0 ? parts.join(' · ') : '已有规划'
      planned = (doc.plan?.卷 ?? []).reduce((a: number, v: any) => a + Number(v?.章数建议 ?? 0), 0)
    } catch {
      planTxt = '未读取到规划'
    }
    let cast = 0
    let world = 0
    let prefs = 0
    try {
      const [c, w, p] = await Promise.all([
        api.setting.list(activeBook.id, 'char'),
        api.setting.list(activeBook.id, 'world'),
        api.director.preferences(activeBook.id)
      ])
      cast = c.length
      world = w.length
      prefs = p.text.split('\n').filter((l) => l.trim() !== '').length
    } catch {
      /* 单项缺失按 0 处理,不打断 */
    }
    setAsstCtx({
      plan: planTxt,
      chapter: activeChapter !== null ? `${activeChapter.sortKey} · ${words} 字` : '未选章节',
      cast, world, prefs,
      chapters: chapterList.length,
      words: chapterList.reduce((a: number, c: any) => a + Number(c.wordCount ?? 0), 0),
      planned
    })
  }

  /** 发送一条消息给墨小助:拼上 system 项目上下文,调 assistant:chat,追加 AI 回复 */
  const sendChat = async (): Promise<void> => {
    const text = chatInput.trim()
    if (text === '' || chatBusy || activeBook === null) return
    setChatInput('')
    setChatMsgs((m) => [...m, { role: 'user', content: text }])
    setChatBusy(true)
    try {
      const sys = asstCtx !== null
        ? `你是《${activeBook.title}》的本地写作助手,名字叫「${asst.name}」,作者给你起的就是这个名字,自称时用它。当前项目:规划「${asstCtx.plan}」、当前章节 ${asstCtx.chapter}、角色 ${asstCtx.cast} 位、世界观 ${asstCtx.world} 条、偏好 ${asstCtx.prefs} 行、全书 ${asstCtx.chapters} 章 ${asstCtx.words} 字。基于这些信息,简短直接地回答作者。`
        : `你是《${activeBook.title}》的本地写作助手,名字叫「${asst.name}」,自称时用它。请简短直接地回答作者的问题。`
      const history = [...chatMsgs, { role: 'user', content: text }].map((m) => ({ role: m.role, content: m.content }))
      const res = await api.assistant.chat(activeBook.id, [{ role: 'system', content: sys }, ...history])
      setChatMsgs((m) => [...m, { role: 'assistant', content: res.text }])
    } catch (e) {
      setChatMsgs((m) => [...m, { role: 'assistant', content: '出错了:' + (e instanceof Error ? e.message : String(e)) }])
    } finally {
      setChatBusy(false)
    }
  }

  /** 导出整本:epub 走现成 IPC;txt 走新增 exportTxt */
  const doExport = async (kind: 'epub' | 'txt'): Promise<void> => {
    if (activeBook === null) return
    setExportBusy(true); setExportMsg(null)
    try {
      const res = kind === 'epub'
        ? await api.publish.exportEpub(activeBook.id)
        : await api.publish.exportTxt(activeBook.id)
      const path = (res as { path?: string }).path ?? ''
      setExportMsg(`已导出:${path}`)
    } catch (e) {
      setExportMsg('导出失败:' + (e instanceof Error ? e.message : String(e)))
    } finally {
      setExportBusy(false)
    }
  }

  /** 载入当前书封面;点导入后调 pickCover */
  const loadCover = async (bookId: string): Promise<void> => {
    try { const r = await api.book.cover(bookId); setCoverUrl(r.cover) } catch { setCoverUrl(null) }
  }

  /** Ctrl/Cmd+S = 立即保存(桌面应用的肌肉记忆;同时阻止浏览器"另存为"默认行为) */
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault()
        void saveNow()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [saveNow])

  /** 书/章变化时自动刷新助手上下文(规划章数→进度条自动更新) */
  useEffect(() => { void loadAsstCtx() }, [activeBookId, activeChapter?.id, chapterList.length])
  useEffect(() => { if (activeBookId) void loadCover(activeBookId) }, [activeBookId])

  /**
   * 标记本章完成:落盘 → 强制快照(定稿留底)→ 记为已审(写偏好日志)。
   * 三个动作都是既有能力,不新增后端;给出明确完成语义,免得"写完了不知道算不算完成"。
   */
  const markChapterDone = async (): Promise<void> => {
    if (activeBook === null || activeChapter === null) return
    const ok = await saveNow()
    if (!ok) { setMarkNotice('保存失败,未标记完成'); return }
    try {
      await api.snapshots.force(activeBook.id, activeChapter.id)
      await api.director.review(activeBook.id, activeChapter.sortKey, { verdict: '继续', note: '工作台:标记本章完成' })
      const t = new Date()
      setMarkNotice(`已标记完成 ${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')} · 已留快照`)
    } catch (e) {
      setMarkNotice('标记完成失败:' + (e instanceof Error ? e.message : String(e)))
    }
  }

  const navClick = (v: View): void => { setView(v); setLibOpen(false) }

  /* 数据视图:全部来自真实章节(不再写死数字) */
  const stats = useMemo(() => {
    const ws = chapterList.map((c: any) => Number(c.wordCount ?? 0))
    const total = ws.reduce((a: number, b: number) => a + b, 0)
    return {
      chapters: ws.length,
      total,
      avg: ws.length > 0 ? Math.round(total / ws.length) : 0,
      longest: ws.length > 0 ? Math.max(...ws) : 0
    }
  }, [chapterList])

  const needBook = (
    <div className="view show">
      <div className="crumb">{VIEW_TITLE[view]} <b>/</b> 需要先选一本书</div>
      <h1 className="title">{VIEW_TITLE[view]}</h1>
      <div className="title-sub">{VIEW_SUB[view]}</div>
      <div className="title-rule" />
      <p className="empty-tip">先在左上角「书库」选一本书,或新建一本开始。</p>
    </div>
  )

  return (
    <>
      <div className="app">
        {/* 装饰层放【外壳内部】:放外面会被不透明的 .app 盖住(§25 的坑) */}
        <div className="bg inner-bg" aria-hidden="true">
          <div className="rings">
            <svg viewBox="0 0 1380 860" preserveAspectRatio="xMidYMid slice">
              <g fill="none" strokeLinecap="round" transform="rotate(-18 940 660)">
                <ellipse cx="940" cy="660" rx="780" ry="440" stroke="rgba(255,255,255,.05)" strokeWidth="7" />
                <ellipse cx="940" cy="660" rx="540" ry="300" stroke="rgba(255,255,255,.06)" strokeWidth="5" />
                <ellipse cx="940" cy="660" rx="300" ry="162" stroke="rgba(255,244,79,.10)" strokeWidth="4" />
                <ellipse cx="940" cy="660" rx="780" ry="440" stroke="rgba(255,255,255,.18)" strokeWidth="1.2" />
                <ellipse cx="940" cy="660" rx="540" ry="300" stroke="rgba(255,255,255,.16)" strokeWidth="1.1" />
                <ellipse cx="940" cy="660" rx="480" ry="266" stroke="rgba(255,244,79,.18)" strokeWidth="1.2" strokeDasharray="1 22" />
                <ellipse className="ring-flow" cx="940" cy="660" rx="540" ry="300" stroke="#fff44f" strokeWidth="2" strokeDasharray="140 1560" />
              </g>
            </svg>
          </div>
        </div>

        <header className="topbar">
          <div className={'lib' + (libOpen ? ' open' : '')}>
            <button className="lib-btn" type="button" onClick={(e) => { e.stopPropagation(); setLibOpen((o) => !o) }}>
              书库 <span className="caret">v</span>
            </button>
            <span className="lib-cur">{activeBook ? '《' + activeBook.title + '》' : '未选书'}</span>
            <div className="lib-menu" onClick={(e) => e.stopPropagation()}>
              {bookList.map((b: any) => (
                <div key={b.id} className={'lib-item' + (b.id === activeBookId ? ' on' : '')}
                  onClick={() => { void selectBook(b.id); setLibOpen(false) }}>
                  <div className="lib-name">{b.title} <span className="lib-word">{fmtWord(b.wordCount ?? 0)}</span></div>
                  <div className="lib-prog"><i style={{ width: `${b.progress ?? 0}%` }} /></div>
                  <div className="lib-pct">进度 {Math.round(b.progress ?? 0)}%</div>
                </div>
              ))}
              <div className="lib-new" onClick={() => setNewBookOpen(true)}>新建小说</div>
            </div>
          </div>
          <div className="ruler"><i /></div>
          <span className="online"><span className="sq" />SYSTEM ONLINE</span>
        </header>

        <div className="row">
          <aside className="left">
            <nav className="nav">
              <div className="navgroup">WORKSPACE</div>
              <div className={'navitem' + (view === 'home' ? ' on' : '')} onClick={() => navClick('home')}><span>▣</span>工作台<span className="en">HOME</span></div>
              <div className={'navitem' + (view === 'director' ? ' on' : '')} onClick={() => navClick('director')}><span>✦</span>导演台<span className="en">DIRECTOR</span></div>
              <div className={'navitem' + (view === 'inspire' ? ' on' : '')} onClick={() => navClick('inspire')}><span>✧</span>灵感库<span className="en">IDEAS</span></div>
              <div className="navgroup">BIBLE 设定</div>
              <div className={'navitem' + (view === 'cast' ? ' on' : '')} onClick={() => navClick('cast')}><span>☻</span>人物<span className="en">CAST</span></div>
              <div className={'navitem' + (view === 'world' ? ' on' : '')} onClick={() => navClick('world')}><span>◈</span>世界观<span className="en">WORLD</span></div>
              <div className={'navitem' + (view === 'outline' ? ' on' : '')} onClick={() => navClick('outline')}><span>≡</span>大纲<span className="en">OUTLINE</span></div>
              <div className="navgroup">SYSTEM</div>
              <div className={'navitem' + (view === 'stats' ? ' on' : '')} onClick={() => navClick('stats')}><span>∿</span>数据<span className="en">STATS</span></div>
              <div className={'navitem' + (view === 'publish' ? ' on' : '')} onClick={() => navClick('publish')}><span>➤</span>发布<span className="en">PUBLISH</span></div>
              <div className={'navitem' + (view === 'settings' ? ' on' : '')} onClick={() => navClick('settings')}><span>⚙</span>设置<span className="en">SETTINGS</span></div>
            </nav>

            {/* 真实统计替代原来的写死数字 */}
            <div className="lcard">
              <div className="lcap">本书 · CURRENT BOOK</div>
              <div className="stats">
                <div className="stat"><div className="sv">{stats.chapters}</div><div className="sl">已写章</div></div>
                <div className="stat"><div className="sv">{asstCtx && asstCtx.planned > 0 ? asstCtx.planned : '—'}</div><div className="sl">规划章</div></div>
                <div className="stat"><div className="sv">{fmtWord(stats.total)}</div><div className="sl">总字数</div></div>
              </div>
              <div className="goal"><i style={{ width: (asstCtx && asstCtx.planned > 0) ? Math.min(100, stats.chapters / asstCtx.planned * 100) + '%' : (stats.chapters > 0 ? '100%' : '0%') }} /></div>
              <div className="goal-t">
                {activeBook ? `《${activeBook.title}》` : '未选书'}
                {asstCtx && asstCtx.planned > 0 ? ` · ${Math.round(Math.min(100, stats.chapters / asstCtx.planned * 100))}%` : ''}
              </div>
            </div>
            {/* 左下角 AI 助手入口:点击弹出右下角对话窗(不再挤在窄侧栏里) */}
            <button className="assistant asst-entry" type="button" onClick={() => setAsstOpen(true)}>
              <span className="asst-avatar"><Glyph name={asst.glyph} size={16} /></span>
              <span className="asst-info">
                <span className="asst-name">{asst.name}</span>
                <span className="asst-status"><i />在线 · 本项目助理</span>
              </span>
              <span className="asst-btn">聊聊</span>
            </button>
          </aside>

          <main className="center">
            {/* 工作台 = 正文编辑器(主体) */}
            {view === 'home' && activeChapter ? (
              <EditorPane
                bookTitle={activeBook ? activeBook.title : ''}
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
                onSaveNow={() => { void saveNow() }}
              />
            ) : null}
            {view === 'home' && !activeChapter ? (
              <div className="view show">
                <div className="crumb">工作台 <b>/</b> {activeBook ? '选择章节' : '选择书'}</div>
                <h1 className="title">开始写作</h1>
                <div className="title-sub">{VIEW_SUB.home}</div>
                <div className="title-rule" />
                <p className="empty-tip">
                  {activeBook ? '在右栏点一个章节,或「＋ 新建章节」。' : '先在左上角「书库」选一本书,或新建一本。'}
                </p>
              </div>
            ) : null}

            {/* 导演台 */}
            {view === 'director' && activeBook ? (
              <DirectorView key={activeBook.id} bookId={activeBook.id} bookTitle={activeBook.title}
                onDirtyChange={() => {}} onOpenSettings={() => navClick('settings')} />
            ) : null}
            {view === 'director' && !activeBook ? needBook : null}

            {/* 灵感库 = 方向卡(既有实现) */}
            {view === 'inspire' ? (
              activeBook ? (
                <div className="view show">
                  <div className="crumb">灵感库 <b>/</b> 方向卡</div>
                  <h1 className="title">{activeBook.title}</h1>
                  <div className="title-sub">{VIEW_SUB.inspire}</div>
                  <div className="title-rule" />
                  <MenuStage bookId={activeBook.id} onChosen={() => setView('outline')} />
                </div>
              ) : needBook
            ) : null}

            {/* 人物 / 世界观 = 设定档案(既有实现,分 kind 过滤) */}
            {view === 'cast' ? (
              activeBook ? (
                <div className="view show">
                  <div className="crumb">人物 <b>/</b> 角色档案</div>
                  <h1 className="title">人物</h1>
                  <div className="title-sub">{VIEW_SUB.cast}</div>
                  <div className="title-rule" />
                  <CastPanel book={activeBook} />
                </div>
              ) : needBook
            ) : null}
            {view === 'world' ? (
              activeBook ? (
                <div className="view show">
                  <div className="crumb">世界观 <b>/</b> 世界规则</div>
                  <h1 className="title">世界观</h1>
                  <div className="title-sub">{VIEW_SUB.world}</div>
                  <div className="title-rule" />
                  <WorldPanel book={activeBook} />
                </div>
              ) : needBook
            ) : null}

            {/* 大纲 = 全书规划(既有实现) */}
            {view === 'outline' ? (
              activeBook ? (
                <div className="view show">
                  <div className="crumb">大纲 <b>/</b> 全书规划</div>
                  <h1 className="title">大纲</h1>
                  <div className="title-sub">{VIEW_SUB.outline}</div>
                  <div className="title-rule" />
                  <PlanStage bookId={activeBook.id} onApproved={() => setView('director')} />
                </div>
              ) : needBook
            ) : null}

            {/* 数据 = 真实统计 */}
            {view === 'stats' ? (
              <div className="view show">
                <div className="crumb">数据 <b>/</b> 真实统计</div>
                <h1 className="title">数据</h1>
                <div className="title-sub">{VIEW_SUB.stats}</div>
                <div className="title-rule" />
                <div className="meta-rows">
                  <div className="mrow"><span>章节数</span><b>{stats.chapters}</b></div>
                  <div className="mrow"><span>总字数</span><b>{stats.total.toLocaleString()}</b></div>
                  <div className="mrow"><span>平均每章</span><b>{stats.avg.toLocaleString()}</b></div>
                  <div className="mrow"><span>最长章</span><b>{stats.longest.toLocaleString()}</b></div>
                </div>
              </div>
            ) : null}

            {/* 发布 / 设置 = 复用既有弹窗 */}
            {view === 'publish' ? (
              <div className="view show">
                <div className="crumb">发布 <b>/</b> GitHub Pages</div>
                <h1 className="title">发布</h1>
                <div className="title-sub">{VIEW_SUB.publish}</div>
                <div className="title-rule" />
                <button className="btn btn-primary" type="button" disabled={!activeBook}
                  onClick={() => setPublishOpen(true)}>打开一键发布</button>
                {!activeBook ? <p className="empty-tip">先选一本书。</p> : null}
              </div>
            ) : null}
            {view === 'settings' ? (
              <div className="view show">
                <div className="crumb">设置 <b>/</b> 服务商 · 数据 · 更新</div>
                <h1 className="title">设置</h1>
                <div className="title-sub">{VIEW_SUB.settings}</div>
                <div className="title-rule" />
                {/* 设置内容【就地渲染】,不再跳弹窗(用户反馈:为什么还要跳转界面)。
                    只有"编辑服务商与 API Key"仍走弹窗 —— 改密钥这件事适合模态确认。 */}
                {/* 封面:预览 + 导入图片 */}
                <div className="rpanel" style={{ marginBottom: 14 }}>
                  <div className="rhead">封面 · 本书封面</div>
                  <div style={{ display: 'flex', gap: 14, marginTop: 10, alignItems: 'flex-start' }}>
                    <div className="cover-preview">
                      {coverUrl ? <img src={coverUrl} alt="封面" /> : <span>无封面</span>}
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      <button className="btn" type="button" disabled={!activeBook}
                        onClick={async () => { if (activeBook) { const r = await api.book.pickCover(activeBook.id); setCoverUrl(r.cover) } }}>
                        导入图片设为封面
                      </button>
                      <div style={{ fontSize: 10.5, color: 'var(--ink-4)', maxWidth: 220 }}>
                        支持 png/jpg/webp,图片存进本书目录 cover.png。
                      </div>
                    </div>
                  </div>
                </div>
                {/* 助手:名字与头像可定制(头像用应用自绘的工业字形,零外部素材) */}
                <div className="rpanel" style={{ marginBottom: 14 }}>
                  <div className="rhead">助手 · 名字与头像</div>
                  <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginTop: 9, flexWrap: 'wrap' }}>
                    <input className="binput" style={{ maxWidth: 200 }} value={asst.name} placeholder="助手名字"
                      onChange={(e) => setAsst({ ...asst, name: e.target.value })} />
                    <span style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {GLYPH_CHOICES.map((g) => (
                        <button key={g} type="button" className={'bchip' + (asst.glyph === g ? ' on' : '')}
                          style={{ display: 'flex', alignItems: 'center', gap: 6 }}
                          onClick={() => setAsst({ ...asst, glyph: g })}>
                          <Glyph name={g} size={13} />
                        </button>
                      ))}
                    </span>
                  </div>
                  <div style={{ marginTop: 6, fontSize: 10.5, color: 'var(--ink-4)' }}>
                    名字与头像只存在本机;头像用应用自绘字形,不引入任何外部素材。
                  </div>
                </div>
                {/* 设置内容全部就地渲染:连服务商与 API Key 编辑也在页面内(不再弹窗跳转) */}
                <SettingsModal open={true} onClose={() => {}} />
              </div>
            ) : null}
          </main>

          <aside className="right">
            <div className="rpanel">
              <div className="rhead">本章操作</div>
              <button className="btn btn-primary" type="button" style={{ marginTop: 9, width: '100%' }}
                onClick={() => { void markChapterDone() }} title="落盘 + 留快照 + 记为已审">
                标记本章完成
              </button>
              {markNotice !== null ? (
                <div style={{ marginTop: 6, fontSize: 11, color: 'var(--ink-3)' }}>{markNotice}</div>
              ) : null}
              <div style={{ marginTop: 6, fontSize: 10.5, color: 'var(--ink-4)' }}>Ctrl+S 立即保存 · 停止输入约 1.5 秒自动保存</div>
            </div>
            {/* 导出整本 */}
            <div className="rpanel">
              <div className="rhead">导出整本</div>
              <div style={{ display: 'flex', gap: 8, marginTop: 9 }}>
                <button className="btn" type="button" disabled={!activeBook || exportBusy}
                  onClick={() => { void doExport('epub') }}>EPUB</button>
                <button className="btn" type="button" disabled={!activeBook || exportBusy}
                  onClick={() => { void doExport('txt') }}>TXT</button>
              </div>
              {exportMsg !== null ? <div style={{ marginTop: 6, fontSize: 11, color: 'var(--accent)' }}>{exportMsg}</div> : null}
            </div>
            {/* 章节列表:真实数据 + 真操作 */}
            <div className="rpanel">
              <div className="rhead">章节 <span className="rcount">{chapterList.length}</span></div>
              <button className="rnew" type="button" disabled={!activeBook}
                onClick={() => { if (activeBookId) void createChapter('新章节') }}>＋ 新建章节</button>
              <div className="clist">
                {chapterList.map((c: any, i: number) => (
                  <div key={c.id} className={'ch' + (activeChapter?.id === c.id ? ' on' : '')}
                    onClick={() => { if (activeBookId) { void selectChapter(activeBookId, c.id); setView('home') } }}>
                    <span className="cnum">{String(i + 1).padStart(2, '0')}</span>
                    <span className="ctitle">{c.title}</span>
                    <span className="cword">{fmtWord(c.wordCount ?? 0)}</span>
                    <span className="cdel" title="删除本章"
                      onClick={(e) => {
                        e.stopPropagation()
                        if (activeBookId && window.confirm(`确定删除章节「${c.title}」?此操作不可撤销。`)) {
                          void api.chapters.remove(activeBookId, c.id).then(() => { void reloadChapters() })
                        }
                      }}>×</span>
                  </div>
                ))}
              </div>
              {chaptersError !== null ? (
                <div className="qp-error">
                  {chaptersError}
                  <button className="btn btn-mini" type="button" onClick={() => { void reloadChapters() }}>重试</button>
                </div>
              ) : null}
            </div>

            {/* 写作视图:右栏给 AI 写作 + 质检(既有 ContextPanel) */}
            {view === 'home' && activeBook ? (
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
                onOpenSettings={() => navClick('settings')}
              />
            ) : null}
          </aside>
        </div>
      </div>

      <NewBookDialog open={newBookOpen} onClose={() => setNewBookOpen(false)} onCreate={createBook} />

      <PublishDialog open={publishOpen} book={activeBook} onUpdate={updateBook} onClose={() => setPublishOpen(false)} />

      {asstOpen ? (
        <div className="asst-mask" onClick={() => setAsstOpen(false)}>
          <div className="asst-window" style={{ '--chatfs': chatFontPx + 'px' } as React.CSSProperties} onClick={(e) => e.stopPropagation()}>
            <div className="asst-win-head">
              <span className="asst-win-avatar"><Glyph name={asst.glyph} size={18} /></span>
              <div className="asst-win-title">
                <div className="asst-win-name">{asst.name}</div>
                <div className="asst-win-sub"><i />在线 · 只读本机数据</div>
              </div>
              <button className="asst-fs" type="button" title="字体变小"
                onClick={() => { const v = Math.max(12, chatFontPx - 1); setChatFontPx(v); window.localStorage.setItem('mohe.chatFontPx', String(v)) }}>A-</button>
              <button className="asst-fs" type="button" title="字体变大"
                onClick={() => { const v = Math.min(22, chatFontPx + 1); setChatFontPx(v); window.localStorage.setItem('mohe.chatFontPx', String(v)) }}>A+</button>
              <button className="asst-win-close" type="button" onClick={() => setAsstOpen(false)}>×</button>
            </div>

            <div className="asst-win-body">
              {chatMsgs.length === 0 ? (
                <div className="asst-msg-bubble">
                  {asstCtx !== null
                    ? `你好,我是${asst.name}。我已经读完这本书的规划、角色和进度,可以直接聊写作上的事。`
                    : `你好,我是${asst.name}。先选一本书,我就能结合它的设定和你聊写作。`}
                </div>
              ) : null}

              {chatMsgs.map((m, i) => (
                <div key={i} className={'asst-row' + (m.role === 'user' ? ' me' : '')}>
                  <div className="asst-row-bubble">{m.content}</div>
                </div>
              ))}

              {chatBusy ? (
                <div className="asst-row"><div className="asst-row-bubble typing">墨小助正在思考…</div></div>
              ) : null}

              {asstCtx !== null ? (
                <div className="asst-ctx">
                  <div className="asst-ctx-row"><span>规划</span><b>{asstCtx.plan}</b></div>
                  <div className="asst-ctx-row"><span>进度</span><b>{asstCtx.chapters} 章 · {asstCtx.words.toLocaleString()} 字</b></div>
                </div>
              ) : null}

              <div className="asst-quicks">
                <button type="button" className="asst-chip" onClick={() => { void loadAsstCtx() }}>刷新我知道什么</button>
              </div>
            </div>

            <div className="asst-win-input">
              <input
                value={chatInput}
                disabled={chatBusy}
                placeholder={activeBook ? '聊聊这本书…' : '先选一本书'}
                onChange={(e) => setChatInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') void sendChat() }}
              />
              <button type="button" disabled={chatBusy || chatInput.trim() === '' || activeBook === null}
                onClick={() => { void sendChat() }}>发送</button>
            </div>
          </div>
        </div>
      ) : null}

      <ConfirmHost />
    </>
  )
}

export default App