import { useEffect, useRef, useState, type RefObject } from 'react'
import type { SaveState } from '../components/EditorPane'
import { api } from '../lib/api'
import type { BookMeta, ChapterInfo, CreateBookInput, SnapshotInfo } from '../lib/api'
import {
  appendAiChunk,
  applyAiText,
  emptyAiDraft,
  finishAiRun,
  keepPartialAsDraft,
  rangeStillValid,
  readTextareaSelection,
  startAiRun
} from '../lib/aiWriter'
import type { AiActionName, AiDraftState, AiRange } from '../lib/aiWriter'
import { askConfirm } from '../lib/confirm'

/** 自动保存防抖时长(与计划一致:停止输入 1.5s 后落盘) */
const AUTOSAVE_MS = 1500

/** 书库树默认顺序:最近更新的书排最前(列表稳定、易读) */
function sortByRecent(list: BookMeta[]): BookMeta[] {
  return [...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

function msgOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

function timeNowLabel(): string {
  return new Date().toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  })
}

interface ChapterAnchor {
  bookId: string | null
  chapterId: string | null
}

/** 已落盘内容基线(最近一次载入/保存成功的内容);null = 尚无基线(载入中/载入失败) */
interface SavedBaseline {
  bookId: string
  chapterId: string
  content: string
}

/**
 * 书信息编辑的可写字段(Task 9;标题 UI 层保证非空,呼应 T2 挂账)。
 * M3 Task 4:字段全部改为可选,并补 `publish`(发布档位:不发布/公开/私密)——
 * 发布弹窗切档位走的就是这条既有通路(api.library.update 写 meta.json 后整表重拉),
 * 不再另开一条只写 meta 的 IPC。BookHeader 仍按老样子传齐 title/genre/synopsis。
 */
export interface BookPatch {
  title?: string
  genre?: string
  synopsis?: string
  publish?: BookMeta['publish']
}

/**
 * useLibrary 对外 API 面(显式返回类型,取代原先对推断返回类型的规则豁免)。
 * 字段与下方 return 的对象一一对应:多写/漏写/类型漂移会在 return 处的
 * 「对象字面量多余属性 / 缺失属性」检查中即时报错,不会静默分叉。
 */
export interface UseLibraryApi {
  // 书库级
  books: BookMeta[] | null
  booksError: string | null
  activeBookId: string | null
  activeBook: BookMeta | null
  chapters: ChapterInfo[] | null
  chaptersError: string | null
  /** books===null 且无 booksError = 加载中;booksError 置位 = 加载失败终态 */
  loading: boolean
  error: string | null
  selectBook: (bookId: string) => Promise<boolean>
  createBook: (input: CreateBookInput) => Promise<BookMeta>
  updateBook: (patch: BookPatch) => Promise<void>
  deleteBook: (bookId: string) => Promise<void>
  reloadBooks: () => Promise<void>
  // 章节/编辑器级
  activeChapterId: string | null
  activeChapter: ChapterInfo | null
  draft: string
  dirty: boolean
  chapterLoading: boolean
  saveState: SaveState
  saveErrorText: string | null
  savedAtLabel: string | null
  snapshots: SnapshotInfo[] | null
  snapshotsFailed: boolean
  preview: boolean
  selectChapter: (bookId: string, chapterId: string) => Promise<boolean>
  createChapter: (title: string) => Promise<void>
  renameChapter: (chapterId: string, newTitle: string) => Promise<void>
  deleteChapter: (chapterId: string) => Promise<void>
  reloadChapters: () => Promise<void>
  restoreSnapshot: (name: string) => Promise<boolean>
  handleDraftChange: (next: string) => void
  handleDraftBlur: () => void
  togglePreview: () => void
  saveNow: () => Promise<boolean>
  // AI 写作会话
  editorTextareaRef: RefObject<HTMLTextAreaElement | null>
  aiSel: AiRange | null
  aiDraft: AiDraftState
  aiOpError: string | null
  runAi: (action: AiActionName, instruction: string) => Promise<void>
  stopAi: () => void
  keepPartialAi: () => void
  adoptAi: () => Promise<boolean>
  discardAi: () => void
}

/**
 * 应用状态机(books/chapters/编辑器会话/AI 写作,state 全部在此,经 props 下发):
 * - 书库级:books / activeBook / chapters(选中书的章节列表)
 * - 编辑器会话:activeChapter + 草稿 draft + 存档状态机 idle/saving/saved/error
 *   + 快照列表 + 预览开关;防抖 1.5s 自动保存,切换章节/书前先 flush(失败阻止切换)。
 * - AI 写作会话(Task 8):aiSel(编辑器选区)/ aiDraft(idle/running/failed/ready 状态机,
 *   纯逻辑见 lib/aiWriter)/ aiOpError;runAi/stopAi/keepPartialAi/adoptAi/discardAi。
 *   采纳 = flush → snapshots.force → applyAiText → persist;切换章节/书即取消在途 run 并丢弃结果。
 */
export function useLibrary(): UseLibraryApi {
  // ---------- 书库级 ----------
  const [books, setBooks] = useState<BookMeta[] | null>(null)
  /** 书库列表加载失败的原因(null = 正常);books===null 且无此错误 = 加载中 */
  const [booksError, setBooksError] = useState<string | null>(null)
  const [activeBookId, setActiveBookId] = useState<string | null>(null)
  const [chapters, setChapters] = useState<ChapterInfo[] | null>(null)
  /** 章节列表加载失败的原因(null = 正常);chapters===null 且无此错误 = 加载中 */
  const [chaptersError, setChaptersError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const chapterReq = useRef(0)
  const activeBookIdRef = useRef<string | null>(null)

  /**
   * 整表重拉成功的统一落地:books 就位并同步清 booksError。
   * 收敛不变式「凡 setBooks(整表成功) 处必须清加载失败态」——建书/改书/删书/重试/首载共用,
   * 避免出现列表已刷新但 booksError 残留导致侧栏停留失败态、新书被隐藏(评审发现 1)。
   */
  const commitBooks = (sorted: BookMeta[]): void => {
    setBooks(sorted)
    setBooksError(null)
  }

  // ---------- 编辑器会话级 ----------
  const [activeChapterId, setActiveChapterId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [chapterLoading, setChapterLoading] = useState(false)
  const [saveState, setSaveState] = useState<SaveState>('idle')
  const [saveErrorText, setSaveErrorText] = useState<string | null>(null)
  const [savedAtLabel, setSavedAtLabel] = useState<string | null>(null)
  const [snapshots, setSnapshots] = useState<SnapshotInfo[] | null>(null)
  /** 快照列表最近一次加载失败(区分"暂无快照"与"加载失败",勿把失败当空态) */
  const [snapshotsFailed, setSnapshotsFailed] = useState(false)
  const [preview, setPreview] = useState(false)

  // ---------- AI 写作会话(Task 8):见文件头注释;全部状态在此,ContextPanel 只读渲染 ----------
  /** 编辑器 textarea 的 DOM 引用(EditorPane 通过 props 挂到 textarea;预览/切章卸载时为 null) */
  const editorTextareaRef = useRef<HTMLTextAreaElement | null>(null)
  /** 编辑器当前选区快照(仅 textarea 聚焦且有选中时更新;供动作默认/局部重写可用性/扩写联动) */
  const [aiSel, setAiSel] = useState<AiRange | null>(null)
  /** AI 草稿缓冲状态机:idle / running / failed / ready(详见 lib/aiWriter) */
  const [aiDraft, setAiDraft] = useState<AiDraftState>(emptyAiDraft())
  /** AI 区操作类错误(采纳/生成失败等一次性提示,红字;下次动作清除) */
  const [aiOpError, setAiOpError] = useState<string | null>(null)
  /** 进行中 run 的 runId(与 'ai:chunk'/'ai:done' 事件比对;null = 无在途 run) */
  const runIdRef = useRef<string | null>(null)
  /** 乐观运行锁:click 生成即上锁,直到 ai:done / 切换会话 / invoke 失败才释放(防双击重复 run) */
  const aiRunningRef = useRef(false)
  /** 本 run 对应的选区(rewrite 必有;expand 有选区时才有;其余 null);采纳替换用 */
  const aiRangeRef = useRef<AiRange | null>(null)
  /** 发起生成那一刻的正文(采纳冲突检测基线) */
  const aiContentAtStartRef = useRef('')

  /** 编辑锚点:草稿/自动保存当前对应哪一章(与 state 同步,供定时器/回调取最新值) */
  const anchorRef = useRef<ChapterAnchor>({ bookId: null, chapterId: null })
  const draftRef = useRef('')
  /** 已落盘基线(ref 版:事件/定时器/异步流程同步取最新值;经 commitLastSaved 与 state 同步) */
  const lastSavedRef = useRef<SavedBaseline | null>(null)
  /** 已落盘基线(state 版:渲染期 dirty 推导读它,避免渲染期读 ref 触发 react-hooks/refs) */
  const [lastSaved, setLastSavedState] = useState<SavedBaseline | null>(null)
  const savingRef = useRef(false)
  const savePromiseRef = useRef<Promise<boolean> | null>(null)
  const debounceRef = useRef<number | null>(null)
  const readSeq = useRef(0)
  const snapSeq = useRef(0)

  /** 更新已落盘基线:ref 立即写(命令式读取最新),state 触发重渲染(渲染期 dirty 推导) */
  const commitLastSaved = (v: SavedBaseline | null): void => {
    lastSavedRef.current = v
    setLastSavedState(v)
  }

  const clearDebounce = (): void => {
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current)
      debounceRef.current = null
    }
  }

  // ---------- AI 写作会话辅助(Task 8) ----------

  /**
   * 同步编辑器选区到 aiSel。只在 textarea 处于焦点时读取——避免把
   * 其他区域(右栏/预览)的 DOM 选中误当成正文选区;文本框失焦后选区保留在元素上,
   * 发起生成时(runAi)会直接对 DOM 重读,不依赖本 state 的实时性。
   */
  const syncEditorSelection = (): void => {
    const el = editorTextareaRef.current
    if (el === null || document.activeElement !== el) return
    const next = readTextareaSelection(el)
    setAiSel((prev) => {
      if (prev === null && next === null) return prev
      if (
        prev !== null &&
        next !== null &&
        prev.start === next.start &&
        prev.end === next.end &&
        prev.text === next.text
      ) {
        return prev
      }
      return next
    })
  }

  /** 复位 AI 面板(不含取消在途 run;采纳成功/放弃/保留丢弃后调用)。 */
  const resetAiPanel = (): void => {
    runIdRef.current = null
    aiRunningRef.current = false
    aiRangeRef.current = null
    aiContentAtStartRef.current = ''
    setAiDraft(emptyAiDraft())
    setAiOpError(null)
  }

  /**
   * 清空整个 AI 会话(章节/书切换、删除当前章、会话复位时):
   * 在途 run 一律先 cancel(主进程幂等),随后事件(runId 已清空)全部被忽略;
   * 结果区同章内保留、跨章丢弃(采纳目标章节已变,语义不成立,报告已说明取舍)。
   */
  const clearAiSession = (): void => {
    const rid = runIdRef.current
    resetAiPanel()
    if (rid !== null) {
      void api.ai.cancel(rid).catch(() => undefined)
    }
    setAiSel(null)
  }

  /** 是否有未保存改动(lastSaved 基线比较;无基线时只要草稿非空即视为有改动) */
  const isDirty = (): boolean => {
    if (!anchorRef.current.chapterId) return false
    const last = lastSavedRef.current
    if (last) return last.content !== draftRef.current
    return draftRef.current !== ''
  }

  const loadSnapshots = async (bookId: string, chapterId: string): Promise<void> => {
    const seq = ++snapSeq.current
    try {
      const list = await api.snapshots.list(bookId, chapterId)
      if (seq === snapSeq.current) {
        setSnapshots(list)
        setSnapshotsFailed(false)
      }
    } catch {
      // 失败 ≠ 空列表:置错误态让 UI 显示"快照加载失败"而非"暂无快照"
      if (seq === snapSeq.current) {
        setSnapshots([])
        setSnapshotsFailed(true)
      }
    }
  }

  /**
   * 把当前草稿写盘一次。
   * - 已在途保存:等待其结束,若期间又有新输入则再存一轮
   * - 已干净:直接返回 true(不产生空写)
   * 返回 false 仅当写盘失败(状态置 error,草稿原样保留)。
   */
  const persist = (): Promise<boolean> => {
    const anchor = anchorRef.current
    if (!anchor.bookId || !anchor.chapterId) return Promise.resolve(true)

    if (savingRef.current) {
      const inflight = savePromiseRef.current
      if (!inflight) return Promise.resolve(true)
      return inflight.then((ok) => {
        if (!ok) return false
        return isDirty() ? persist() : true
      })
    }
    if (!isDirty()) return Promise.resolve(true)

    const bookId = anchor.bookId
    const chapterId = anchor.chapterId
    const content = draftRef.current
    setSaveState('saving')
    setSaveErrorText(null)

    const task = (async (): Promise<boolean> => {
      try {
        const res = await api.chapters.save(bookId, chapterId, content)
        const cur = anchorRef.current
        if (cur.bookId === bookId && cur.chapterId === chapterId) {
          commitLastSaved({ bookId, chapterId, content })
          setSaveState('saved')
          setSavedAtLabel(timeNowLabel())
        }
        // 同步章节列表的字数/时间(同一本书),列表来自服务端 list,此处仅本地修正
        setChapters((prev) =>
          prev
            ? prev.map((c) =>
                c.id === chapterId
                  ? { ...c, wordCount: res.wordCount, updatedAt: res.updatedAt }
                  : c
              )
            : prev
        )
        // 本次保存可能刚触发自动快照(save 时服务端按 ≥10min 窗口把旧内容先存档)
        void loadSnapshots(bookId, chapterId)
        return true
      } catch (cause) {
        const cur = anchorRef.current
        if (cur.bookId === bookId && cur.chapterId === chapterId) {
          setSaveState('error')
          setSaveErrorText(msgOf(cause))
        }
        return false
      } finally {
        savingRef.current = false
        // 无并发:finally 与下一次保存之间不会插入其他任务,可安全清空
        savePromiseRef.current = null
      }
    })()
    savingRef.current = true
    savePromiseRef.current = task
    return task
  }

  /** 手动保存 / 防抖保存的入口 */
  const saveNow = (): Promise<boolean> => {
    clearDebounce()
    return persist()
  }

  /**
   * 切换(章节/书)前的兜底:等在途保存 → 补存剩余改动 → 干净才放行。
   * 返回 false 表示保存失败,调用方必须中止切换(计划约束)。
   */
  const flushDirty = async (): Promise<boolean> => {
    clearDebounce()
    for (let i = 0; i < 4; i++) {
      if (savingRef.current || isDirty()) {
        const ok = await persist()
        if (!ok) return false
      } else {
        return true
      }
    }
    return !isDirty() && !savingRef.current
  }

  const scheduleAutosave = (): void => {
    if (!anchorRef.current.chapterId) return
    clearDebounce()
    debounceRef.current = window.setTimeout(() => {
      debounceRef.current = null
      void saveNow()
    }, AUTOSAVE_MS)
  }

  /** 编辑器输入(受控上抛) */
  const handleDraftChange = (next: string): void => {
    draftRef.current = next
    setDraft(next)
    // 输入即失效"已保存"文案,转为 idle(等待防抖);error 态保留红字直至下一次尝试
    setSaveState((prev) => (prev === 'saved' ? 'idle' : prev))
    scheduleAutosave()
    syncEditorSelection() // 打字会清掉原选区,同步最新(可能为 null)
  }

  /** 失焦兜底保存 */
  const handleDraftBlur = (): void => {
    if (isDirty()) void saveNow()
  }

  const togglePreview = (): void => {
    // 进出预览:进预览时 textarea 卸载,选区不可再读 → 立即清空;出预览由选区事件重新同步
    if (!preview) setAiSel(null)
    setPreview((p) => !p)
  }

  /** 载入某章:先 flush,再 read → 进 textarea;read 失败置 error 且不放行旧草稿 */
  const selectChapter = async (bookId: string, chapterId: string): Promise<boolean> => {
    const cur = anchorRef.current
    if (cur.bookId === bookId && cur.chapterId === chapterId && !chapterLoading) return true

    clearAiSession() // AI 结果属于旧章:切章即取消在途 run 并丢弃(报告已说明取舍)
    const ok = await flushDirty()
    if (!ok) return false

    const seq = ++readSeq.current
    clearDebounce()
    anchorRef.current = { bookId, chapterId }
    commitLastSaved(null)
    draftRef.current = ''
    setActiveChapterId(chapterId)
    setDraft('')
    setChapterLoading(true)
    setSaveState('idle')
    setSaveErrorText(null)
    setSavedAtLabel(null)
    setPreview(false)
    setSnapshots(null)
    setSnapshotsFailed(false)

    try {
      const text = await api.chapters.read(bookId, chapterId)
      if (seq !== readSeq.current) return true // 已被更新的选择/换书取代
      draftRef.current = text
      commitLastSaved({ bookId, chapterId, content: text })
      setDraft(text)
      setChapterLoading(false)
      void loadSnapshots(bookId, chapterId)
      return true
    } catch (cause) {
      if (seq === readSeq.current) {
        setChapterLoading(false)
        setSaveState('error')
        setSaveErrorText(`读取章节失败 · ${msgOf(cause)}`)
      }
      return false
    }
  }

  /** 换书:先 flush(把旧书当前章兜底),再拉新书章节;编辑器会话整体复位 */
  const selectBook = async (bookId: string): Promise<boolean> => {
    if (bookId === activeBookIdRef.current) return true
    clearAiSession() // 换书 = 离开当前章节的 AI 会话
    const ok = await flushDirty()
    if (!ok) return false

    readSeq.current += 1 // 使在途章节读取失效
    clearDebounce()
    anchorRef.current = { bookId: null, chapterId: null }
    commitLastSaved(null)
    draftRef.current = ''
    setActiveChapterId(null)
    setDraft('')
    setChapterLoading(false)
    setSaveState('idle')
    setSaveErrorText(null)
    setSavedAtLabel(null)
    setPreview(false)
    setSnapshots(null)
    setSnapshotsFailed(false)

    const req = ++chapterReq.current
    activeBookIdRef.current = bookId
    setActiveBookId(bookId)
    setChapters(null)
    setChaptersError(null)
    setError(null)
    try {
      const list = await api.chapters.list(bookId)
      if (chapterReq.current === req) setChapters(list)
    } catch (cause) {
      // 章节列表失败须给出终态(UI 显示"章节加载失败"+重试),而非永远"加载章节…"
      if (chapterReq.current === req) setChaptersError(msgOf(cause))
    }
    return true
  }

  const createBook = async (input: CreateBookInput): Promise<BookMeta> => {
    const created = await api.library.create(input)
    // 建书成功 = 整表重拉落地:必须同步清 booksError(首载失败后不点重试直接建书也能自愈失败态)
    commitBooks(sortByRecent(await api.library.list()))
    setError(null)
    // 新书自动选中并拉取章节(新书目录为空,chapters 归 [])
    const switched = await selectBook(created.id)
    if (!switched) throw new Error('新书已创建,但切换到新书失败,请手动点击该书')
    return created
  }

  /** 书信息编辑(Task 9):写 meta 成功后整表重拉(标题/更新时间回流左栏与 activeBook)。
   *  失败向上抛出(如书名占用等),由调用方就地提示;标题非空已由 UI 兜底校验(T2 挂账)。 */
  const updateBook = async (patch: BookPatch): Promise<void> => {
    const bookId = activeBookIdRef.current
    if (!bookId) throw new Error('未选择书')
    await api.library.update(bookId, patch)
    // updateBook 同为整表重拉成功赋值点,统一经 commitBooks 清 booksError(与 createBook 同型)
    commitBooks(sortByRecent(await api.library.list()))
    setError(null)
  }

  /**
   * 章节增删改名后的列表整表刷新(不置空当前列表,保留旧内容直到新结果落地;
   * 失败只走共享 error 提示,不打断编辑会话)。
   */
  const refreshChapters = async (bookId: string): Promise<void> => {
    const req = ++chapterReq.current
    try {
      const list = await api.chapters.list(bookId)
      if (chapterReq.current === req) {
        setChapters(list)
        setChaptersError(null)
      }
    } catch (cause) {
      if (chapterReq.current === req) setError(msgOf(cause))
    }
  }

  /** 新建章节:编号由服务端 create 决定;建后自动选中载入(空正文) */
  const createChapter = async (title: string): Promise<void> => {
    const bookId = activeBookIdRef.current
    if (!bookId) return
    const created = await api.chapters.create(bookId, title)
    await refreshChapters(bookId)
    await selectChapter(bookId, created.id)
  }

  /** 改名:rename 会改变 chapter.id(旧 id 失效)→ 刷新列表,并把选中态跟随到新 id */
  const renameChapter = async (chapterId: string, newTitle: string): Promise<void> => {
    const bookId = activeBookIdRef.current
    if (!bookId) return
    const updated = await api.chapters.rename(bookId, chapterId, newTitle)
    await refreshChapters(bookId)
    const anchor = anchorRef.current
    if (anchor.bookId === bookId && anchor.chapterId === chapterId) {
      anchorRef.current = { bookId, chapterId: updated.id }
      if (lastSavedRef.current) {
        commitLastSaved({ ...lastSavedRef.current, chapterId: updated.id })
      }
      setActiveChapterId(updated.id)
      // 改名后按新 id 前缀取快照(旧前缀快照不迁移,见 M2a 报告取舍)
      void loadSnapshots(bookId, updated.id)
    }
  }

  /** 删除章节:删的是当前编辑章则清选中;文件即将删除,无需先 flush */
  const deleteChapter = async (chapterId: string): Promise<void> => {
    const bookId = activeBookIdRef.current
    if (!bookId) return
    const anchor = anchorRef.current
    const wasActive = anchor.bookId === bookId && anchor.chapterId === chapterId
    if (wasActive) {
      clearAiSession() // 删除当前编辑章:会话随章节销毁
      clearDebounce()
      readSeq.current += 1
    }
    await api.chapters.remove(bookId, chapterId)
    await refreshChapters(bookId)
    if (wasActive) {
      anchorRef.current = { bookId: null, chapterId: null }
      commitLastSaved(null)
      draftRef.current = ''
      setActiveChapterId(null)
      setDraft('')
      setChapterLoading(false)
      setSaveState('idle')
      setSaveErrorText(null)
      setSavedAtLabel(null)
      setPreview(false)
      setSnapshots(null)
      setSnapshotsFailed(false)
    }
  }

  /**
   * 完全清空会话与选中态(书被删除/重试后发现选中书已不存在时):
   * 作废在途的章节读取/列表/快照请求,停止自动保存,编辑器回落"未选中书"的空态。
   */
  const resetSessionState = (): void => {
    clearAiSession() // 会话整体复位:一并取消在途 AI run
    readSeq.current += 1
    chapterReq.current += 1
    snapSeq.current += 1
    clearDebounce()
    anchorRef.current = { bookId: null, chapterId: null }
    commitLastSaved(null)
    draftRef.current = ''
    activeBookIdRef.current = null
    setActiveBookId(null)
    setActiveChapterId(null)
    setChapters(null)
    setChaptersError(null)
    setDraft('')
    setChapterLoading(false)
    setSaveState('idle')
    setSaveErrorText(null)
    setSavedAtLabel(null)
    setPreview(false)
    setSnapshots(null)
    setSnapshotsFailed(false)
  }

  /**
   * 删除书(渲染层入口;删除语义含其全部章节/设定/快照,由主进程 domain 保证):
   * 若删的是当前选中书,先复位会话与选中(不得让已删内容残留在编辑器或触发写回),
   * 再调用 api.library.delete,最后整表刷新;刷新失败则本地剔除该书保证 UI 一致。
   * 删除本身失败(如 IO 错误)时向上抛出,由调用方就地提示。
   */
  const deleteBook = async (bookId: string): Promise<void> => {
    const wasActive = activeBookIdRef.current === bookId
    if (wasActive) resetSessionState()
    await api.library.delete(bookId)
    try {
      const remaining = sortByRecent(await api.library.list())
      commitBooks(remaining)
      // 评审发现 2:删的恰是当前选中书(会话已复位)且书库仍有书 → 自动选中剩余第一本并正常拉章节,
      // 避免中栏空态误导为"点击新建小说";书库已空才保持未选态,由空库引导文案承接
      if (wasActive && remaining.length > 0) {
        await selectBook(remaining[0].id)
      }
    } catch {
      // 删除已生效、仅刷新失败:本地剔除该书,避免书单残留已删除的书
      setBooks((prev) => (prev ? prev.filter((b) => b.id !== bookId) : prev))
    }
  }

  /** 书库重试(加载失败终态的【重试】按钮):重新列书,并自愈选中态 */
  const reloadBooks = async (): Promise<void> => {
    setBooksError(null)
    try {
      const sorted = sortByRecent(await api.library.list())
      commitBooks(sorted)
      const cur = activeBookIdRef.current
      if (cur && !sorted.some((b) => b.id === cur)) resetSessionState()
      if (!activeBookIdRef.current && sorted.length > 0) await selectBook(sorted[0].id)
    } catch (cause) {
      setBooksError(msgOf(cause))
    }
  }

  /** 章节列表重试(章节加载失败终态):对当前选中的书重新 list */
  const reloadChapters = async (): Promise<void> => {
    const bookId = activeBookIdRef.current
    if (!bookId) return
    const req = ++chapterReq.current
    setChaptersError(null)
    setChapters(null)
    try {
      const list = await api.chapters.list(bookId)
      if (chapterReq.current === req) setChapters(list)
    } catch (cause) {
      if (chapterReq.current === req) setChaptersError(msgOf(cause))
    }
  }

  /**
   * 恢复快照:confirm 后先 flush 当前输入(可能再留一份快照),restore 内容写回草稿
   * 并立即触发一次保存(选"写回草稿并触发一次保存":恢复内容只存内存不可靠)。
   */
  const restoreSnapshot = async (name: string): Promise<boolean> => {
    const anchor = anchorRef.current
    if (!anchor.bookId || !anchor.chapterId) return false
    const okFlush = await flushDirty()
    if (!okFlush) return false
    try {
      const text = await api.snapshots.restore(anchor.bookId, anchor.chapterId, name)
      draftRef.current = text
      setDraft(text)
      setPreview(false) // 回到编辑态便于核对/继续修改
      const ok = await persist() // 基线(lastSaved)与 text 不同 → 必触发一次保存
      return ok
    } catch (cause) {
      setSaveState('error')
      setSaveErrorText(`恢复快照失败 · ${msgOf(cause)}`)
      return false
    }
  }

  // ---------- AI 写作执行(Task 8) ----------

  /**
   * 发起一次 AI 写作(动作由 ContextPanel 四选传入):
   * 1) 运行锁防重复;无 provider/无可用 Key → 提示去设置(不发起请求);
   * 2) 先 flush 当前草稿,保证主进程 assembleContext 读到的是用户看到的正文;
   * 3) 读取 textarea 实时选区:rewrite 必有选区;expand 有选区时随请求(采纳走占位替换);
   * 4) api.ai.run → 记录 runId/选区/正文基线 → 状态机进入 running,后续 chunk/done 按 runId 路由。
   * 执行期间不锁编辑器:用户可继续写,采纳时以编辑器最新内容为准并做冲突确认。
   */
  const runAi = async (action: AiActionName, instruction: string): Promise<void> => {
    const anchor = anchorRef.current
    if (!anchor.bookId || !anchor.chapterId) {
      setAiOpError('请先选择要操作的章节')
      return
    }
    if (aiRunningRef.current) return
    aiRunningRef.current = true
    let started = false // 是否已拿到 runId(拿到后锁保持到 ai:done / clearAiSession;否则在 finally 释放)
    try {
      // 无 provider(或 Key 全空)预检:直接引导去设置,不发请求
      try {
        const s = await api.settings.get()
        if (s.providers.length === 0 || !s.providers.some((p) => p.hasKey)) {
          setAiDraft({
            phase: 'failed',
            action,
            buffer: '',
            error: '尚未配置 AI 服务商或 API Key 为空,请先到「设置」中配置',
            note: null
          })
          return
        }
      } catch {
        // settings 读取失败不阻断:让 runner 给出更具体的错误
      }

      // flush 当前正文(失败则中止——上下文与磁盘必须一致)
      const okPersist = await persist()
      if (!okPersist) {
        setAiDraft({
          phase: 'failed',
          action,
          buffer: '',
          error: '正文保存失败,无法开始 AI 写作,请检查存档状态',
          note: null
        })
        return
      }
      // 基线 = flush 后正文(与主进程 assembleContext 读到的磁盘一致);此后改动触发采纳冲突提示
      aiContentAtStartRef.current = draftRef.current

      // 选区:rewrite 必填;expand 有选区时改为局部扩写(采纳时占位替换)
      const liveSel = readTextareaSelection(editorTextareaRef.current)
      let range: AiRange | null = null
      if (action === 'rewrite') {
        if (liveSel === null) {
          setAiDraft({
            phase: 'failed',
            action,
            buffer: '',
            error: '请先在正文中选中要重写的片段',
            note: null
          })
          return
        }
        range = liveSel
      } else if (action === 'expand' && liveSel !== null) {
        range = liveSel
      }

      const payload = {
        action,
        bookId: anchor.bookId,
        chapterId: anchor.chapterId,
        ...(range !== null ? { selection: range.text } : {}),
        ...(instruction.trim() !== '' ? { instruction: instruction.trim() } : {})
      }
      const { runId } = await api.ai.run(payload)
      started = true
      runIdRef.current = runId
      aiRangeRef.current = range
      setAiDraft(startAiRun(action))
      setAiOpError(null)
    } catch (cause) {
      // invoke 本身失败(无 runId,不会收到 done)
      setAiDraft({
        phase: 'failed',
        action,
        buffer: '',
        error: `启动 AI 写作失败 · ${msgOf(cause)}`,
        note: null
      })
    } finally {
      if (!started) aiRunningRef.current = false
    }
  }

  /** 停止:对在途 run 发 cancel;状态保持 running,等 ai:done(已取消)按挂账 2 收尾。 */
  const stopAi = (): void => {
    const rid = runIdRef.current
    if (rid === null) return
    void api.ai.cancel(rid).catch(() => undefined)
  }

  /** 中断半成品「保留为草稿」:failed(带 buffer)转 ready,可继续采纳/放弃。 */
  const keepPartialAi = (): void => {
    setAiDraft((s) => keepPartialAsDraft(s))
    setAiOpError(null)
  }

  /** 丢弃本次结果(ready / failed 带半成品均可)。 */
  const discardAi = (): void => {
    resetAiPanel()
  }

  /**
   * 采纳 AI 结果:
   * 1) 冲突检测:正文相对生成起点有改动 → 应用内确认 Modal「仍要应用吗?」(T10-A;
   *    取消则保留结果不落盘);
   * 2) 占位替换前校验选区原文仍在原位置(被改动 → 拒绝并提示重新生成);
   * 3) 先 flush 当前正文 → api.snapshots.force 强制快照(采纳前回滚点,失败中止);
   * 4) applyAiText 应用(continue 追加 / polish、整章 expand 替换 / rewrite、选区 expand 占位替换)
   *    → 写盘(persist 自动刷新字数/章节列表/保存态)→ 复位面板 → 重拉快照列表。
   * 写盘失败:回滚到采纳前正文(快照已生成,回滚点仍在),AI 结果保留供重试。
   */
  const adoptAi = async (): Promise<boolean> => {
    const anchor = anchorRef.current
    const draft = aiDraft
    if (!anchor.bookId || !anchor.chapterId) {
      setAiOpError('当前章节已不可用,无法采纳')
      return false
    }
    if (draft.phase !== 'ready' || draft.action === null) {
      setAiOpError('当前没有可采纳的 AI 结果')
      return false
    }
    const action = draft.action
    const contentNow = draftRef.current
    // 生成期间正文被修改 → 弹应用内确认(采纳仍以编辑器最新内容为基准;取消保留结果)
    if (contentNow !== aiContentAtStartRef.current) {
      const okConfirm = await askConfirm({
        title: '正文已变更',
        message: '正文已在你生成期间被修改,仍要应用 AI 结果吗?',
        confirmText: '仍要应用',
        cancelText: '取消'
      })
      if (!okConfirm) return false
    }
    const range = aiRangeRef.current
    if (range !== null && !rangeStillValid(contentNow, range)) {
      setAiOpError(
        '选中片段已在你生成期间被改动,无法安全替换。请放弃当前结果、重新选中片段后再生成。'
      )
      return false
    }

    // flush 使磁盘 = 编辑器当前内容,forceSnapshot 才能存下「采纳前用户所见」的回滚点
    const okFlush = await persist()
    if (!okFlush) {
      setAiOpError('采纳前保存正文失败,请检查存档状态后重试')
      return false
    }
    try {
      await api.snapshots.force(anchor.bookId, anchor.chapterId)
    } catch (cause) {
      setAiOpError(`创建快照失败,已中止采纳 · ${msgOf(cause)}`)
      return false
    }

    const base = draftRef.current
    const applied = applyAiText({ action, buffer: draft.buffer, content: base, range })
    const prev = draftRef.current
    draftRef.current = applied
    setDraft(applied)
    setPreview(false) // 回到编辑态展示应用后的正文

    const okSave = await persist()
    if (!okSave) {
      // 写盘失败:回滚(磁盘/基线未动,快照已是回滚点),结果保留供重试
      draftRef.current = prev
      setDraft(prev)
      setAiOpError('写盘失败,已回滚未采纳。请根据保存错误处理后再试。')
      return false
    }
    resetAiPanel()
    void loadSnapshots(anchor.bookId, anchor.chapterId) // 展示刚生成的采纳前快照
    return true
  }

  // ai:chunk / ai:done 订阅(挂载一次):按 runIdRef 路由,忽略过期/跨章 run 的事件
  useEffect(() => {
    const offChunk = api.ai.onChunk((e) => {
      if (runIdRef.current !== e.runId) return
      setAiDraft((s) => appendAiChunk(s, e.text))
    })
    const offDone = api.ai.onDone((e) => {
      if (runIdRef.current !== e.runId) return
      runIdRef.current = null
      aiRunningRef.current = false
      setAiDraft((s) =>
        finishAiRun(s, { ok: e.ok, error: e.error ?? null, fullText: e.fullText ?? '' })
      )
    })
    return () => {
      offChunk()
      offDone()
    }
  }, [])

  // 编辑器选区同步:selectionchange(拖选/光标移动)+ mouseup/keyup 兜底;同步函数本身只在
  // textarea 聚焦时生效。挂载一次;StrictMode 双挂载由清理函数兜住。
  useEffect(() => {
    const sync = (): void => syncEditorSelection()
    document.addEventListener('selectionchange', sync)
    window.addEventListener('mouseup', sync)
    window.addEventListener('keyup', sync)
    return () => {
      document.removeEventListener('selectionchange', sync)
      window.removeEventListener('mouseup', sync)
      window.removeEventListener('keyup', sync)
    }
  }, [])

  // 每次提交后对齐一次选区状态(切章载入/进出预览后 textarea 状态可能已变)
  useEffect(() => {
    syncEditorSelection()
  })

  // 首启 effect 只跑一次却能调到最新实现:每次渲染后把当前 commitBooks/selectBook 灌进 ref
  // (写 ref 放在 effect 内,不触 react-hooks/refs;读取只在异步回调里发生)
  const commitBooksRef = useRef<typeof commitBooks>(commitBooks)
  const selectBookRef = useRef<typeof selectBook>(selectBook)
  useEffect(() => {
    commitBooksRef.current = commitBooks
    selectBookRef.current = selectBook
  })

  // 首次加载:列书 → 自动选中第一本并拉章节(编辑器无选中章,留待用户点选)。
  // 仅首启执行一次;经 ref 取最新实现,规避 exhaustive-deps 且行为与完整依赖一致
  useEffect(() => {
    let disposed = false
    void (async () => {
      try {
        const sorted = sortByRecent(await api.library.list())
        if (disposed) return
        commitBooksRef.current(sorted)
        setError(null)
        if (sorted.length > 0 && !disposed) {
          await selectBookRef.current(sorted[0].id)
        }
      } catch (cause) {
        // 书库加载失败:进入失败终态(books 保持 null 但 booksError 置位),
        // 由 UI 显示"书库加载失败 + 重试",而非无限"正在加载书库…"
        if (!disposed) setBooksError(msgOf(cause))
      }
    })()
    return () => {
      disposed = true
    }
  }, [])

  // 窗口关闭前兜底保存(尽力而为):真正兜底是 1.5s 自动存档与失焦保存
  useEffect(() => {
    const onUnload = (): void => {
      const anchor = anchorRef.current
      if (!anchor.bookId || !anchor.chapterId) return
      const last = lastSavedRef.current
      if (last && last.content === draftRef.current) return
      void api.chapters.save(anchor.bookId, anchor.chapterId, draftRef.current).catch(() => {})
    }
    window.addEventListener('beforeunload', onUnload)
    window.addEventListener('pagehide', onUnload)
    return () => {
      window.removeEventListener('beforeunload', onUnload)
      window.removeEventListener('pagehide', onUnload)
      clearDebounce()
    }
  }, [])

  const activeChapter = chapters?.find((c) => c.id === activeChapterId) ?? null
  // 渲染期 dirty:基线读 state(lastSaved,commitLastSaved 保证与 ref 同步),不再渲染期读 ref;
  // 语义与原 ref 版本一致:有基线比 content;无基线时只要草稿非空即视为脏
  const dirty =
    activeChapterId !== null && (lastSaved === null ? draft !== '' : lastSaved.content !== draft)

  return {
    // 书库级
    books,
    booksError,
    activeBookId,
    activeBook: books?.find((b) => b.id === activeBookId) ?? null,
    chapters,
    chaptersError,
    // 三态:books===null 且无 booksError = 加载中;booksError 置位 = 加载失败终态
    loading: books === null && booksError === null,
    error,
    selectBook,
    createBook,
    updateBook,
    deleteBook,
    reloadBooks,
    // 章节/编辑器级
    activeChapterId,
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
  }
}
