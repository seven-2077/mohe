import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../lib/api'
import type {
  ChapterInfo,
  DirectorChapterPlan,
  DirectorPlanDoc,
  DirectorReviewInput,
  DirectorWriteResult
} from '../lib/api'
import ChapterReader from './reader/ChapterReader'
import EditBox from './reader/EditBox'
import FeedbackBar from './reader/FeedbackBar'
import QualityPanel from './QualityPanel'
import { askConfirm } from '../lib/confirm'
import { AUTO_MAX_CHAPTERS, autoStopMessage } from '../lib/autoStop'

/**
 * 导演台 · 逐章审阅点编排壳(M1.5 Task 8 + Task 9 收口):
 * 只做「状态推进编排」;视图渲染拆给 reader/ChapterReader(只读阅读)/reader/EditBox(直改)/
 * reader/FeedbackBar(裁决+note+提交+下一章),本壳不再背负大段视图渲染。
 *
 * Task 9 收口清单落点:
 * ① 拆分:三个 reader/* 子组件(本壳 ≈ 编排状态机 + 档位/进度条);
 * ② 反馈幂等:引擎 DirectorState.reviewedKeys 持久化;boot 续点遇已审章直接解锁【写下一章】
 *    (反馈区显示「本章已审」,再次反馈=覆盖式追加),不强制重审;
 * ③ 脏稿确认:编辑模式有未保存改动时,点【写下一章/回到章纲/离开导演台】→ 应用内确认 Modal
 *    (T10-A,替代原生 window.confirm;取消保留、确认放弃)确认放弃才继续(离开导演台经
 *    onDirtyChange 上报,由 App 侧弹同款 Modal 确认);
 * ④ 错误复位:next/write/review/自动循环任一失败路径都清 busy/running 并展示中文红字;
 * ⑤ 标题采纳失败非静默:rename 失败给红字提示(正文已落盘,仍可继续审阅)。
 *
 * 档位(Task 9,存引擎 DirectorState.档位,UI 顶部选择器):
 * - 每章(默认):每章停在审阅点,人工反馈后解锁下一章;
 * - 每卷:【自动续写】串行 next+write,每章落盘自动记审(裁决=继续,note=「自动」标注来源),写到「当前章
 *   所在卷」的计划章数末尾停(卷末停点);
 * - 全自动:同上但跨卷续写,到全书计划章数(完成)才停;仅错误/暂停/完成停。
 * 自动循环为 UI 层串行 await,显式点【自动续写】启动(切档位不自动开跑,防误耗 token)。
 */
type View = 'boot' | 'outline' | 'reading'
type SaveState = 'idle' | 'saving' | 'saved' | 'error'
type 写作档位 = '每章' | '每卷' | '全自动'

interface ReviewPointProps {
  bookId: string
  /** 脏稿(编辑未保存)状态上报,供 App 在「离开导演台」时确认放弃。 */
  onDirtyChange?: (dirty: boolean) => void
  /**
   * 导演操作忙态上报(M2a Task 7:偏好清空并发防护):busy 或自动续写 running 中 → true,
   * 由 DirectorView 转给 PrefsPanel 禁用【清空偏好】(偏好写入只发生在审阅/续写路径)。
   */
  onActivityChange?: (active: boolean) => void
  /** 打开 AI 服务商设置弹窗(M2a Task 8:审阅点质检卡的「去设置」入口;缺省 = 不提供)。 */
  onOpenSettings?: () => void
}

const GEARS: ReadonlyArray<{
  value: 写作档位
  title: string
  desc: string
}> = [
  { value: '每章', title: '逐章审计', desc: '每章写完就停,你亲自看、提意见,再往下走' },
  { value: '每卷', title: '自动连写', desc: '一章接一章自动写,写到当前卷末尾才停下叫你' },
  { value: '全自动', title: '一键成书', desc: '从头到尾自动写完整本书,中途不停,写完再通读' }
]

/** 错误文案兜底。 */
function msgOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/** 章节显示名:001 → 「第 1 章」;空/非法键回落原文。 */
function chapterLabel(key: string | null): string {
  if (key === null) return ''
  const n = Number.parseInt(key, 10)
  return Number.isNaN(n) ? key : `第 ${n} 章`
}

/** 数字键 → 序号;非法 → 0。 */
function keyNum(key: string | null): number {
  if (key === null) return 0
  const n = Number.parseInt(key, 10)
  return Number.isNaN(n) ? 0 : n
}

/** 下一章 sortKey:现有序号取 max+1、三位补零(无章节 → 001)。 */
function nextSortKeyOf(chapters: ChapterInfo[]): string {
  const max = chapters.reduce((m, c) => {
    const n = Number.parseInt(c.sortKey, 10)
    return Number.isNaN(n) ? m : Math.max(m, n)
  }, 0)
  return String(max + 1).padStart(3, '0')
}

/** 卷章数清洗:非法/非正数按 0(占位卷),返回非负整数。 */
function volSize(v: number): number {
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0
}

/** 全书计划总章数(各卷 章数建议 之和;无卷/全零 → 0)。 */
function planTotal(plan: DirectorPlanDoc | null): number {
  if (plan === null) return 0
  return plan.卷.reduce((acc, v) => acc + volSize(v.章数建议), 0)
}

/** 章节序号 keyNum 所在卷的卷末序号(累计边界);超出全书计划 → 返回全书计划数。 */
function volumeEndNum(plan: DirectorPlanDoc | null, keyNum: number): number {
  if (plan === null) return 0
  let acc = 0
  for (const v of plan.卷) {
    acc += volSize(v.章数建议)
    if (keyNum <= acc) return acc
  }
  return acc
}

/** 卷内进度描述:「卷 x/y · 本卷 a/b」;尚未起章返回 null。 */
function volumeText(plan: DirectorPlanDoc | null, n: number): string | null {
  if (plan === null || plan.卷.length === 0 || n <= 0) return null
  let acc = 0
  for (let i = 0; i < plan.卷.length; i++) {
    const size = volSize(plan.卷[i].章数建议)
    if (size === 0) continue
    if (n <= acc + size) return `卷 ${i + 1}/${plan.卷.length} · 本卷 ${n - acc}/${size}`
    acc += size
  }
  return `卷 ${plan.卷.length}/${plan.卷.length} · 超出全书计划`
}

/**
 * 序号 n 所在卷的「本卷计划章数」(取该卷 章数建议;与 volumeText 同源)。
 * 卷末号 endNum 是全书累计边界(volumeEndNum),多卷时不可当本卷计划数 —— 停点提示须用本值。
 */
function volumePlanSize(plan: DirectorPlanDoc | null, n: number): number {
  if (plan === null) return 0
  let acc = 0
  for (const v of plan.卷) {
    const size = volSize(v.章数建议)
    if (size === 0) continue
    acc += size
    if (n <= acc) return size
  }
  return 0
}

/** step → 状态词(进度条用)。 */
function stepWord(step: string): string {
  switch (step) {
    case 'awaiting-review':
      return '待审'
    case 'rolling':
      return '章纲已起'
    case 'writing':
      return '正文生成中'
    case 'approved':
      return '已批准'
    case 'plan-review':
      return '规划待批'
    default:
      return ''
  }
}

function timeLabel(): string {
  return new Date().toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  })
}

export default function ReviewPoint({
  bookId,
  onDirtyChange,
  onActivityChange,
  onOpenSettings
}: ReviewPointProps): React.JSX.Element {
  const [view, setView] = useState<View>('boot')
  const [busy, setBusy] = useState<string | null>('正在读取导演进度…')
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [key, setKey] = useState<string | null>(null)
  const [outline, setOutline] = useState<DirectorChapterPlan | null>(null)
  const [chosenTitle, setChosenTitle] = useState<string | null>(null)
  const [chapter, setChapter] = useState<ChapterInfo | null>(null)
  const [body, setBody] = useState('')
  const [result, setResult] = useState<DirectorWriteResult | null>(null)
  const [editMode, setEditMode] = useState(false)
  const [editText, setEditText] = useState('')
  const [saveState, setSaveState] = useState<SaveState>('idle')
  const [savedLabel, setSavedLabel] = useState<string | null>(null)
  const [reviewed, setReviewed] = useState(false)
  /** 档位(引擎 DirectorState.档位 持久化;boot 恢复) */
  const [gear, setGear] = useState<写作档位>('每章')
  /** 自动循环运行中(暂停按钮据此出现) */
  const [running, setRunning] = useState(false)
  /** 已批准规划(boot 从 status.plan 取;进度条/卷边界/自动停点用) */
  const [planDoc, setPlanDoc] = useState<DirectorPlanDoc | null>(null)
  /** 进度条状态词(step 中文标签,随推进刷新) */
  const [stepWordState, setStepWordState] = useState<string>('')
  /** 已审章节键缓存(引擎 reviewedKeys 镜像,幂等解锁判断) */
  const reviewedKeysRef = useRef<string[]>([])
  /** 自动循环控制(暂停请求/组件存活) */
  const autoCtlRef = useRef({ paused: false, alive: true })
  const seqRef = useRef(0)

  /** 重置「单章会话」状态(换章/重新起章纲/开始新正文时统一清零)。 */
  const resetChapterSession = useCallback((): void => {
    setOutline(null)
    setChosenTitle(null)
    setChapter(null)
    setBody('')
    setResult(null)
    setEditMode(false)
    setEditText('')
    setSaveState('idle')
    setSavedLabel(null)
    setReviewed(false)
    setError(null)
    setNotice(null)
  }, [])

  /** 编辑模式存在未保存改动?状态单一来源:editText !== body。 */
  const isDirty = editMode && editText !== body

  // 脏稿状态上报(离开导演台确认由 App 弹窗;写下一章/回到章纲走本组件内确认)
  useEffect(() => {
    onDirtyChange?.(isDirty)
  }, [isDirty, onDirtyChange])

  // 导演操作忙态上报(见 props.onActivityChange;busy 与 running 任一为真即锁 PrefsPanel 清空)
  useEffect(() => {
    onActivityChange?.(busy !== null || running)
  }, [busy, running, onActivityChange])

  /**
   * 若有未保存改动:弹应用内确认 Modal(T10-A,替代原生 confirm),用户取消 → false
   * (中断动作);确认放弃/无改动 → true。取消保留、确认放弃,手动语义与原生一致。
   */
  const allowDiscardIfDirty = async (): Promise<boolean> => {
    if (!isDirty) return true
    return askConfirm({
      title: '放弃未保存修改',
      message: '有未保存的修改,确定放弃?',
      confirmText: '放弃修改',
      cancelText: '保留修改'
    })
  }

  /** 丢弃编辑态(清 editText;未保存改动不落盘 = 放弃)。 */
  const discardEdit = (): void => {
    setEditMode(false)
    setEditText('')
    setSaveState('idle')
    setSavedLabel(null)
  }

  /** 把 sortKey 记入本会话已审缓存(与引擎 reviewedKeys 镜像)。 */
  const markReviewed = useCallback((sortKey: string): void => {
    reviewedKeysRef.current = [...new Set([...reviewedKeysRef.current, sortKey])]
  }, [])

  /**
   * 进入某章的章纲态:调 director.next 生成/换一版章纲。
   * seq 由调用方给(boot/换一版/下一章已自增并校验),此处不重复自增。
   */
  const openOutlineFor = useCallback(
    async (targetKey: string, seq: number): Promise<void> => {
      setBusy(`AI 正在构思${chapterLabel(targetKey)}章纲…`)
      setError(null)
      setNotice(null)
      try {
        const cp = await api.director.next(bookId, targetKey)
        if (seq !== seqRef.current) return
        resetChapterSession()
        setKey(targetKey)
        setOutline(cp)
        setStepWordState('章纲已起')
        setView('outline')
        setBusy(null)
      } catch (cause) {
        if (seq !== seqRef.current) return
        setError(`章纲生成失败 · ${msgOf(cause)}`)
        setBusy(null)
      }
    },
    [bookId, resetChapterSession]
  )

  /**
   * 进入正文阅读态(展示已落盘正文+反馈区)。
   * preReviewed = 引擎已记审该章(幂等:直接解锁【写下一章】,不强制重审)。
   */
  const enterReading = useCallback(
    async (
      ch: ChapterInfo,
      res: DirectorWriteResult | null,
      seq: number,
      preReviewed = false
    ): Promise<void> => {
      const text = await api.chapters.read(bookId, ch.id)
      if (seq !== seqRef.current) return
      resetChapterSession()
      setKey(ch.sortKey)
      setChapter(ch)
      setBody(text)
      setResult(res)
      setReviewed(preReviewed)
      setStepWordState('待审')
      setView('reading')
      setBusy(null)
    },
    [bookId, resetChapterSession]
  )

  /**
   * 初始化:读 director.status + 章节列表。
   * - awaitingKey 存在(status=awaiting-review)→ 续到该章正文审阅;该章已在引擎 reviewedKeys
   *   → 解锁【写下一章】,不强制重复反馈(T8 收口②,「重启后回到待审章」同样覆盖);
   * - 否则算下一 sortKey(现有序号 max+1)自动起一张章纲卡。
   */
  const boot = useCallback(
    async (auto: boolean): Promise<void> => {
      const seq = ++seqRef.current
      if (!auto) {
        setBusy('正在读取导演进度…')
        setError(null)
        setNotice(null)
      }
      try {
        const st = await api.director.status(bookId)
        const chapters = await api.chapters.list(bookId)
        if (seq !== seqRef.current) return
        setPlanDoc(st.plan ?? null)
        setGear(st.step.档位 ?? '每章')
        setStepWordState(stepWord(st.step.step))
        reviewedKeysRef.current = Array.isArray(st.step.reviewedKeys)
          ? [...st.step.reviewedKeys]
          : []
        if (st.awaitingKey) {
          const ch = chapters.find((c) => c.sortKey === st.awaitingKey) ?? null
          if (ch) {
            const already = reviewedKeysRef.current.includes(st.awaitingKey)
            await enterReading(ch, null, seq, already)
            if (seq !== seqRef.current) return
            // P3-5:续点章正文为空(脏态,如落盘异常)→ 明确提示并引导回章纲重起,而非无声空白。
            const bodyText = await api.chapters.read(bookId, ch.id).catch(() => '')
            if (seq !== seqRef.current) return
            if (bodyText.trim() === '') {
              setError('续点章节正文为空(可能上次落盘异常):可点「回到章纲(重起)」重新生成该章')
            }
            return
          }
        }
        await openOutlineFor(nextSortKeyOf(chapters), seq)
      } catch (cause) {
        if (seq !== seqRef.current) return
        setError(`逐章审阅初始化失败 · ${msgOf(cause)}`)
        setBusy(null)
        setView('boot')
      }
    },
    [bookId, enterReading, openOutlineFor]
  )

  useEffect(() => {
    const ctl = autoCtlRef.current
    ctl.alive = true
    void (async (): Promise<void> => {
      await boot(true)
    })()
    return () => {
      seqRef.current += 1
      ctl.alive = false
    }
  }, [boot])

  // ---- 编排动作(事件处理器;失败路径一律复位 busy/error,见各自 catch/finally) ----------

  /** 【换一版章纲】(章纲态):对同一 key 重新 next。 */
  const rerollOutline = (): void => {
    if (key === null || busy !== null) return
    const seq = ++seqRef.current
    void openOutlineFor(key, seq)
  }

  /** 【回到章纲(重起)】(阅读态):弃当前正文流程回同章章纲;脏稿先确认。 */
  const backToOutline = async (): Promise<void> => {
    if (key === null || busy !== null) return
    if (!(await allowDiscardIfDirty())) return
    discardEdit()
    const seq = ++seqRef.current
    void openOutlineFor(key, seq)
  }

  /** 写一章正文并按需采纳标题候选(chosenTitle;仅手动+首次新建)。 */
  const writeAndEnter = useCallback(
    async (k: string, seq: number, auto: boolean): Promise<ChapterInfo> => {
      setBusy(
        auto ? `AI 正在自动写作${chapterLabel(k)}正文…` : `AI 正在按章纲写作${chapterLabel(k)}正文…`
      )
      setError(null)
      const before = await api.chapters.list(bookId)
      if (seq !== seqRef.current) throw new Error('操作已过期,已忽略本次结果')
      const existedBefore = before.some((c) => c.sortKey === k)
      const res = await api.director.write(bookId, k)
      if (seq !== seqRef.current) throw new Error('操作已过期,已忽略本次结果')
      const chapters = await api.chapters.list(bookId)
      if (seq !== seqRef.current) throw new Error('操作已过期,已忽略本次结果')
      let ch = chapters.find((c) => c.sortKey === k) ?? null
      if (ch === null) throw new Error('正文已生成,但未找到对应章节文件')
      // 采纳标题候选:引擎按章纲首个候选建名;总编点了别的标题则 rename(仅首次新建、非自动)
      let adoptFailed = false
      if (!existedBefore && !auto && chosenTitle !== null && chosenTitle !== ch.title) {
        const renamed = await api.chapters.rename(bookId, ch.id, chosenTitle).catch(() => null)
        if (renamed !== null) {
          ch = renamed
        } else {
          adoptFailed = true
        }
      }
      await enterReading(ch, res, seq)
      // 收口⑤:采纳失败非静默 —— enterReading 已复位会话错误,须在其后补红字
      // (正文已落盘,仍可继续审阅或在编辑模式手动改名,不阻断流程)。
      if (adoptFailed) {
        setError('标题采纳失败:正文已生成,但未能改名为所选标题(可在编辑模式手动改名)')
      }
      return ch
    },
    [bookId, chosenTitle, enterReading]
  )

  /** 【生成本章】(章纲态):按章纲写正文并进入审阅。 */
  const generateChapter = async (): Promise<void> => {
    const k = key
    if (k === null || busy !== null) return
    const seq = ++seqRef.current
    try {
      await writeAndEnter(k, seq, false)
    } catch (cause) {
      if (seq !== seqRef.current) return
      setError(`正文生成失败 · ${msgOf(cause)}`)
      setBusy(null)
    }
  }

  /**
   * 【提交反馈】(reader/FeedbackBar 上抛):review 写偏好+记已审;整章重写自动换一版。
   * 失败语义拆分(P2-1):review 抛错 = 反馈整体未提交 → 红字「反馈提交失败」;
   * 整章重写 = 反馈(已完成)+ 独立的重写编排(next 换章纲 + write 换正文),重写失败 ≠ 反馈失败
   * → 保留「已记入偏好(反馈成功)」提示,另起红字「本章重写失败:<原因>,可重试」,按钮复位。
   */
  const submitFeedback = async (input: DirectorReviewInput): Promise<void> => {
    const k = key
    if (k === null || busy !== null || chapter === null) return
    const seq = ++seqRef.current
    setBusy('正在提交审阅反馈…')
    setError(null)
    setNotice(null)
    try {
      // 1) review:写偏好 + 记已审。此步抛错 = 反馈整体未提交(落入外层 catch)。
      await api.director.review(bookId, k, input)
      if (seq !== seqRef.current) return
      markReviewed(k)
      setReviewed(true)
      if (input.verdict !== '整章重写') {
        // 继续/自定义:反馈即终点,下章沿用。
        setNotice('已记入偏好,下章沿用')
        setBusy(null)
        return
      }
      // 2) 整章重写:反馈已成功记录,重写是独立步骤 —— 其失败不得再报「反馈提交失败」。
      setBusy('反馈已记入;正在整章重写换一版…')
      try {
        const cp = await api.director.next(bookId, k)
        if (seq !== seqRef.current) return
        setOutline(cp)
        await writeAndEnter(k, seq, true)
        setReviewed(true) // 换一版后仍视为已审(旧审已记);notice 提示继续读新稿
        setNotice('已记入偏好,并已按「整章重写」换一版,请继续审阅')
        setBusy(null)
      } catch (cause) {
        if (seq !== seqRef.current) return
        // 反馈成功提示保留,重写失败单独红字;busy 已复位 → 按钮可重试(重新提交即可再换一版)。
        setNotice('已记入偏好(反馈成功)')
        setError(`本章重写失败:${msgOf(cause)},可重试`)
        setBusy(null)
      }
    } catch (cause) {
      if (seq !== seqRef.current) return
      setError(`反馈提交失败 · ${msgOf(cause)}`)
      setBusy(null)
    }
  }

  /** 【写下一章】(阅读态):脏稿确认 → 下一 sortKey 起章纲。 */
  const nextChapter = async (): Promise<void> => {
    if (key === null || busy !== null || !reviewed) return
    if (!(await allowDiscardIfDirty())) return
    discardEdit()
    setBusy('正在推进到下一章…')
    setError(null)
    setNotice(null)
    try {
      const chapters = await api.chapters.list(bookId)
      if (chapters === null) throw new Error('章节列表读取失败')
      const seq = ++seqRef.current
      await openOutlineFor(nextSortKeyOf(chapters), seq)
    } catch (cause) {
      setError(`推进下一章失败 · ${msgOf(cause)}`)
      setBusy(null)
    }
  }

  /** 【基于一致性问题重写本章】(QualityPanel 回调):脏稿确认 → 带返修意见调 write(旧稿自动快照)→ 重读新稿。 */
  const repairWithNote = async (repairNote: string): Promise<void> => {
    const k = key
    if (k === null || busy !== null || chapter === null) return
    if (!(await allowDiscardIfDirty())) return
    discardEdit()
    const seq = ++seqRef.current
    setBusy('AI 正在根据一致性问题修订本章…')
    setError(null)
    setNotice(null)
    try {
      const res = await api.director.write(bookId, k, repairNote)
      if (seq !== seqRef.current) return
      const chapters = await api.chapters.list(bookId)
      if (seq !== seqRef.current) return
      const ch = chapters.find((c) => c.sortKey === k) ?? chapter
      await enterReading(ch, res, seq, false) // 新稿视为未审,强制重新走一遍反馈
      if (seq !== seqRef.current) return
      setNotice('已按一致性问题在原稿上修订,请继续审阅')
    } catch (cause) {
      if (seq !== seqRef.current) return
      setError(`按问题重写失败 · ${msgOf(cause)}`)
      setBusy(null)
    }
  }

  // ---- 编辑模式(正文直改,保存走既有 chapter:save 路径) --------------------------

  const startEdit = (): void => {
    if (chapter === null) return
    setEditText(body)
    setSaveState('idle')
    setSavedLabel(null)
    setError(null)
    setEditMode(true)
  }

  /** 【取消编辑】:按钮语义即「放弃本次未保存修改」,直接丢弃(不再二次确认)。 */
  const cancelEdit = (): void => {
    discardEdit()
  }

  const saveEdit = async (): Promise<void> => {
    if (chapter === null || saveState === 'saving') return
    setSaveState('saving')
    setError(null)
    try {
      const res = await api.chapters.save(bookId, chapter.id, editText)
      setChapter((prev) => (prev ? { ...prev, wordCount: res.wordCount } : prev))
      setResult((prev) => (prev ? { ...prev, wordCount: res.wordCount } : prev))
      setBody(editText)
      setSavedLabel(timeLabel())
      setSaveState('saved')
      setEditMode(false)
      setEditText('')
    } catch (cause) {
      setSaveState('error')
      setError(`保存失败 · ${msgOf(cause)}`)
    }
  }

  // ---- 档位切换(持久化到引擎 DirectorState.档位;不自动开跑) ----------------------

  const changeGear = async (g: 写作档位): Promise<void> => {
    if (running || busy !== null || g === gear) return
    setError(null)
    setNotice(null)
    try {
      await api.director.setGear(bookId, g)
      setGear(g)
    } catch (cause) {
      setError(`档位切换失败 · ${msgOf(cause)}`)
    }
  }

  /** 【停止】(自动续写中):置暂停旗,循环在当前章完成后停并复位 busy;可再点「自动续写」继续。 */
  const stopAuto = (): void => {
    if (!running) return
    autoCtlRef.current.paused = true
  }

  /**
   * 【自动续写】(每卷/全自动):串行 await —— 每章 next(章纲)+write(正文)+review(自动记审,
   * 裁决=继续、note=「自动」(中文留痕,避免英文 token 进中文偏好),在偏好留痕并计入引擎
   * reviewedKeys)→ 停点:
   * 每卷=当前章所在卷的计划卷末;全自动=全书计划总章数;暂停/错误/越过停点即停。
   * 护栏(M2c Task 5):单次最多 120 章(预算防失控);护栏触顶 ≠ 任务完成 —— 目标内仍有
   * 剩余章节时收尾文案为「已达单次自动续写上限(120 章),可再次点击继续」(收尾分支纯函数
   * autoStopMessage,见 lib/autoStop.ts)。
   */
  const runAuto = async (): Promise<void> => {
    if (running || busy !== null || gear === '每章') return
    const g = gear
    setRunning(true)
    setError(null)
    setNotice(null)
    autoCtlRef.current.paused = false
    try {
      // 0) 若当前正文已落盘且未记审(阅读态残留,人工还没反馈)→ 自动档先补记审
      if (
        view === 'reading' &&
        key !== null &&
        chapter !== null &&
        !reviewedKeysRef.current.includes(key)
      ) {
        setBusy(`自动档位:先对 ${chapterLabel(key)} 记自动审阅(继续)…`)
        await api.director.review(bookId, key, { verdict: '继续', note: '自动' })
        if (!autoCtlRef.current.alive) return
        markReviewed(key)
        setReviewed(true)
      }

      // 1) 计算停点(下一未写章序号 vs 档位边界)
      const chapters0 = await api.chapters.list(bookId)
      const nextNum0 = keyNum(nextSortKeyOf(chapters0))
      const anchor = keyNum(key) > 0 ? keyNum(key) : nextNum0
      let endNum: number
      if (g === '每卷') {
        endNum = volumeEndNum(planDoc, anchor > 0 ? anchor : 1)
        if (nextNum0 > endNum) {
          setNotice(`本卷已写完(卷末在第 ${endNum} 章),停在卷末;切「每章」或换卷可续写`)
          return
        }
      } else {
        endNum = planDoc !== null ? planTotal(planDoc) : nextNum0 // 无规划兜底:只续一章防失控
        if (planDoc !== null && nextNum0 > endNum) {
          setNotice('全书计划章数已写完,自动档已停(全书完成)')
          return
        }
      }
      if (endNum === 0) {
        setNotice('规划未给出可用章数,自动续写不可用;请切回「每章」档位人工推进')
        return
      }

      // 2) 串行写后续章,每章:next(章纲)→ write(正文)→ review(自动记审) → 阅读态。
      //    终止原因如实记账(M2c Task 5):targetDone=下一未写章已越过停点(卷末/全书计划末),
      //    本轮目标真正写完;guard 只是「单次 120 章」护栏(预算防失控),触顶 ≠ 完成 ——
      //    目标内仍有剩余章节时收尾文案必须区分(见 autoStopMessage,不再误报全书完成)。
      let pausedStop = false
      let targetDone = false
      let guard = 0
      while (autoCtlRef.current.alive) {
        if (autoCtlRef.current.paused) {
          pausedStop = true
          break
        }
        const chapters = await api.chapters.list(bookId)
        if (!autoCtlRef.current.alive) return
        const nextKey = nextSortKeyOf(chapters)
        if (keyNum(nextKey) > endNum) {
          targetDone = true // 越过停点:本轮目标(卷末/全书计划末)已写完
          break
        }
        if (guard >= AUTO_MAX_CHAPTERS) break // 护栏触顶:下方按是否有剩余区分文案
        guard += 1
        const seq = ++seqRef.current
        setBusy(`自动续写中:AI 正在构思${chapterLabel(nextKey)}章纲…`)
        const cp = await api.director.next(bookId, nextKey)
        if (!autoCtlRef.current.alive) return
        setOutline(cp)
        await writeAndEnter(nextKey, seq, true) // 章纲已在引擎就绪,write 前不再生成
        if (!autoCtlRef.current.alive) return
        // writeAndEnter 已进阅读态;落盘后自动记审(裁决=继续,note=「自动」留痕)
        setBusy(`自动续写中:对 ${chapterLabel(nextKey)} 记自动审阅…`)
        await api.director.review(bookId, nextKey, { verdict: '继续', note: '自动' })
        if (!autoCtlRef.current.alive) return
        markReviewed(nextKey)
        setReviewed(true)
      }

      // 收尾文案:终止原因(paused/targetDone)如实传入 —— paused/targetDone 均 false 即护栏
      // 触顶且目标内仍有剩余(「已达单次自动续写上限,可再次点击继续」,区别于真完成文案)。
      setNotice(
        autoStopMessage({
          paused: pausedStop,
          targetDone,
          volumeMode: g === '每卷',
          endNum,
          // 停点提示对齐进度条来源:本卷计划数 = 当前卷 章数建议(勿误用全书累计卷末号 endNum)
          volumePlanSize: volumePlanSize(planDoc, endNum)
        })
      )
    } catch (cause) {
      if (!autoCtlRef.current.alive) return
      setError(`自动续写中断 · ${msgOf(cause)}`)
    } finally {
      autoCtlRef.current.paused = false
      setRunning(false)
      setBusy(null)
    }
  }

  // ---- 渲染 ----------------------------------------------------------------------

  const shownWordCount =
    result !== null ? result.wordCount : chapter !== null ? chapter.wordCount : 0
  const n = keyNum(key)
  const progressText = ((): string => {
    if (n <= 0) return stepWordState !== '' ? `尚未起章 · ${stepWordState}` : '尚未起章'
    const vol = volumeText(planDoc, n)
    const seg = [`第 ${n} 章`]
    if (vol !== null) seg.push(vol)
    if (stepWordState !== '') seg.push(stepWordState)
    return seg.join(' · ')
  })()

  const editOps =
    editMode && chapter !== null ? (
      <>
        <button
          type="button"
          className="btn btn-mini"
          disabled={saveState === 'saving'}
          onClick={() => {
            void saveEdit()
          }}
          title="保存正文修改(走既有章节保存路径)"
        >
          保存
        </button>
        <button
          type="button"
          className="btn btn-mini"
          onClick={cancelEdit}
          title="放弃未保存改动,返回阅读"
        >
          取消
        </button>
      </>
    ) : (
      <button
        type="button"
        className="icon-btn"
        onClick={startEdit}
        disabled={busy !== null}
        title="切换到编辑模式直接修改正文"
      >
        ✎ 编辑
      </button>
    )

  // 顶部档位/进度条(任何时候都在;boot 忙碌期选择器禁用防误触)
  const gearBar = (
    <section className="rp-gearbar" aria-label="写作模式与进度">
      <div className="rp-mode-cards" role="radiogroup" aria-label="选择写作模式">
        {GEARS.map((g) => {
          const active = gear === g.value
          return (
            <button
              type="button"
              role="radio"
              aria-checked={active}
              key={g.value}
              className={'rp-mode-card' + (active ? ' active' : '')}
              disabled={running || busy !== null}
              onClick={() => {
                void changeGear(g.value)
              }}
            >
              <span className="rp-mode-title">{g.title}</span>
              <span className="rp-mode-desc">{g.desc}</span>
            </button>
          )
        })}
      </div>
      <div className="rp-progress" aria-live="polite">
        {progressText}
      </div>
      <div className="rp-auto-ops">
        {gear !== '每章' && !running && busy === null && view !== 'boot' ? (
          <button
            type="button"
            className="btn btn-mini"
            onClick={() => {
              void runAuto()
            }}
            title={
              gear === '每卷'
                ? '自动续写当前卷剩余章节,至卷末停'
                : '自动续写剩余章节,至全书计划完成停'
            }
          >
            自动续写
          </button>
        ) : null}
        {running ? (
          <button
            type="button"
            className="btn btn-mini rp-pause"
            onClick={stopAuto}
            title="停止自动续写(当前章完成后停,busy 复位);可再点「自动续写」继续剩余章节"
          >
            停止
          </button>
        ) : null}
      </div>
    </section>
  )

  // 顶部临时消息(boot/章纲态在此展示;阅读态在反馈区内展示,避免重复)
  const topErrorNotice =
    view !== 'reading' ? (
      <>
        {error !== null ? (
          <p className="director-error" role="alert">
            {error}
          </p>
        ) : null}
        {notice !== null ? (
          <p className="rp-notice" role="status">
            {notice}
          </p>
        ) : null}
      </>
    ) : null

  if (view === 'boot') {
    return (
      <div className="review-point">
        {gearBar}
        {busy !== null ? <div className="director-busy rp-busy">{busy}</div> : null}
        {error !== null ? (
          <div className="rp-err">
            <p className="director-error" role="alert">
              {error}
            </p>
            <button
              type="button"
              className="btn"
              disabled={busy !== null}
              onClick={() => {
                void boot(false)
              }}
            >
              重试
            </button>
          </div>
        ) : null}
      </div>
    )
  }

  if (view === 'outline') {
    const plan = outline
    if (plan === null) {
      return (
        <div className="review-point">
          {gearBar}
          <div className="director-busy rp-busy">章纲尚未就绪…</div>
        </div>
      )
    }
    return (
      <div className="review-point">
        {gearBar}
        {busy !== null ? <div className="director-busy rp-busy">{busy}</div> : null}
        {topErrorNotice}

        <section className="rp-card">
          <header className="rp-card-head">
            <h3 className="rp-card-title">{chapterLabel(key)} · 章纲预览</h3>
            <span className="rp-meta">预计 {plan.预计字数} 字</span>
          </header>

          <dl className="rp-outline">
            <div className="rp-item">
              <dt>本章目的</dt>
              <dd>{plan.目的}</dd>
            </div>
            <div className="rp-item">
              <dt>开头钩子</dt>
              <dd>{plan.开头钩子}</dd>
            </div>
            {plan.节拍.length > 0 ? (
              <div className="rp-item rp-beats">
                <dt>节拍推进</dt>
                <dd>
                  <ol className="rp-beat-list">
                    {plan.节拍.map((beat, index) => (
                      <li className="rp-beat" key={index}>
                        <span className="rp-beat-no">节拍 {index + 1}</span>
                        <span className="rp-beat-line">
                          目标:{beat.目标} · 障碍:{beat.障碍} · 悬念:{beat.悬念}
                        </span>
                      </li>
                    ))}
                  </ol>
                </dd>
              </div>
            ) : null}
            <div className="rp-item">
              <dt>情绪基调</dt>
              <dd>{plan.情绪}</dd>
            </div>
            <div className="rp-item">
              <dt>章末钩子</dt>
              <dd>{plan.章末钩子}</dd>
            </div>
          </dl>

          {plan.标题候选.length > 0 ? (
            <div className="rp-titles">
              <span className="rp-titles-cap">标题候选(点选一个,或默认用第一个)</span>
              <div className="rp-title-chips">
                {plan.标题候选.map((t) => {
                  const chosen = chosenTitle === t
                  return (
                    <button
                      type="button"
                      key={t}
                      className={'rp-title-chip' + (chosen ? ' chosen' : '')}
                      aria-pressed={chosen}
                      disabled={busy !== null}
                      onClick={() => {
                        setChosenTitle(chosen ? null : t)
                      }}
                    >
                      <span className="rp-title-text">{t}</span>
                      <span className="rp-title-act">{chosen ? '✓ 已采用' : '用这个标题'}</span>
                    </button>
                  )
                })}
              </div>
            </div>
          ) : null}

          <div className="rp-actions">
            <button
              type="button"
              className="btn"
              disabled={busy !== null}
              onClick={rerollOutline}
              title="不满意这一版章纲?让 AI 换一种写法重新构思"
            >
              换一版章纲
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy !== null}
              onClick={() => {
                void generateChapter()
              }}
              title="按当前章纲生成正文(旧稿自动先存档)并进入审阅"
            >
              {busy !== null ? '生成中…' : '生成本章'}
            </button>
          </div>
        </section>
      </div>
    )
  }

  // ---- 正文审阅 + 反馈(阅读态) ----
  return (
    <div className="review-point">
      {gearBar}
      {busy !== null ? <div className="director-busy rp-busy">{busy}</div> : null}

      <section className="rp-card rp-reader">
        <ChapterReader
          sortKey={key}
          chapterTitle={chapter !== null ? chapter.title : null}
          wordCount={shownWordCount}
          selfCheckPass={result !== null ? result.selfCheckPass : null}
          issues={result !== null ? result.issues : []}
          markdown={body}
          actions={editOps}
        />
        {editMode ? (
          <EditBox
            value={editText}
            saveState={saveState}
            savedLabel={savedLabel}
            onValueChange={setEditText}
          />
        ) : null}
      </section>

      {/* 质检入口(M2a Task 8):审阅点当前章已保存正文即上方正文卡;key=sortKey 换章重挂复位。
          getText 点击时取值:阅读态=已保存正文(body);编辑框打开时=编辑框实时文本(未保存改动在内)。
          topNote:编辑中且存在未保存改动时注明数据源差异(与编辑模式同口径:
          检测按实时文本、摘要/一致性以已保存正文为准)。locked:导演生成/自动续写/提交反馈期间禁质检。 */}
      {chapter !== null && key !== null ? (
        <QualityPanel
          key={`qp-${key}`} // 与兄弟 FeedbackBar 的 key={key} 不可同值(同级 key 唯一),否则 React 调和错乱
          bookId={bookId}
          sortKey={key}
          place="review"
          getText={() => (editMode ? editText : body)}
          topNote={
            editMode && editText !== body
              ? '本章正在编辑且未保存:去 AI 味检测按编辑框当前内容实时计算(未保存改动也算);章节摘要与一致性检查以最近一次已保存正文为准。'
              : null
          }
          locked={busy !== null || running}
          onOpenSettings={onOpenSettings ?? ((): void => {})}
          onRepair={(note) => {
            void repairWithNote(note)
          }}
        />
      ) : null}

      {chapter !== null ? (
        <FeedbackBar
          key={key ?? 'none'} // 换章即以重挂载复位裁决/note 表单
          busy={busy !== null}
          disabled={editMode}
          reviewed={reviewed}
          error={error}
          notice={notice}
          onSubmit={(input) => {
            void submitFeedback(input)
          }}
          onNext={() => {
            void nextChapter()
          }}
          onReroll={backToOutline}
        />
      ) : null}
    </div>
  )
}
