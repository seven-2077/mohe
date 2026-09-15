import { useEffect, useState } from 'react'
import { api } from '../lib/api'
import type {
  QualityConsistencyResult,
  QualityDeaiResult,
  QualityIssue,
  QualitySummary
} from '../lib/api'

/**
 * 质检面板(M2a Task 7 + Task 8 复用):三操作质检卡。
 * - 编辑模式:挂 ContextPanel「当前章节」卡与「AI 写作」卡之间(Task 7);
 * - 导演台审阅点:挂 ReviewPoint 正文审阅卡与反馈卡之间(Task 8,place='review')。
 *
 * 文本源通过 props 的 getText 注入(运行时刻取值),去 AI 味检测与摘要/一致性口径:
 * - 去 AI 味检测(deai):按 getText() 当前值实时计算 —— 编辑模式=编辑器最新正文(未保存改动
 *   在内);审阅点=正文卡当前展示正文,编辑框打开时取编辑框实时文本(未保存改动也在内)。
 * - 章节摘要 / 一致性检查:主进程按 bookId+sortKey 读盘(最近一次已保存正文)—— caption 注明
 *   「以已保存正文为准」;审阅点处于编辑 textarea 且有未保存改动时,经 topNote 注明差异。
 *
 * 三操作:
 * ① 【去 AI 味检测】→ api.quality.deai(text)—— 主进程纯规则引擎确定性评分(零 AI、零成本),
 *    返回 0-100 疑似指数 + 命中清单;分数只作「疑似提示」,文案与分档均用「疑似」措辞,
 *    不武断判定「作者是 AI」。
 * ② 【生成摘要】→ api.quality.summary / summaryRead —— 生成并落盘 _plan/摘要/{sortKey}.json;
 *    换章/进入时先 summaryRead 读已存在摘要展示,可【重新生成】。
 * ③ 【一致性检查】→ api.quality.consistency —— 对照 plan.json 设定与最近前章摘要出分级问题
 *    (🔴>🟠>🟡 可折叠;每项 类型/章节依据/设定依据/说明);空 = 「未发现问题(仅对照当前设定,非绝对)」。
 * 各操作自带 busy/红字错误态;错误文案含「服务商」时给【去设置】入口(onOpenSettings);
 * locked(导演台生成/自动续写/提交反馈等外部忙态)时禁用三操作按钮,防与导演 AI 调用并发。
 */
export interface QualityPanelProps {
  bookId: string
  /** 当前章 sortKey(三位数字;summary/consistency 按此定位书库正文与侧车) */
  sortKey: string
  /**
   * 去 AI 味检测的正文源(点击检测的运行时刻取值;返回 null = 无可用正文,禁用检测)。
   * 编辑模式:编辑器最新正文(未保存改动在内);审阅点:正文卡当前展示正文,
   * 编辑框打开时取编辑框实时文本 —— 两者均需以「点击时最新值」为准,故传函数而非字符串快照。
   */
  getText: () => string | null
  onOpenSettings: () => void
  /** 展示场所(影响去 AI 味 caption 措辞):editor = 编辑模式右栏(缺省);review = 导演台审阅点。 */
  place?: 'editor' | 'review'
  /** 顶部附加说明(如审阅点编辑中未保存:检测按实时文本、摘要/一致性按已保存正文);null/缺省 = 不显示。 */
  topNote?: string | null
  /** 外部忙态锁(导演台生成/自动续写/提交反馈期间 true):三操作按钮禁用,防双 AI 调用并发。 */
  locked?: boolean
  /**
   * 一致性检查发现问题后,把这些问题作为返修意见回流「带问题重写本章」(ReviewPoint 实现)。
   * 缺省 = 不显示「基于以上问题重写」主按钮(编辑模式右栏无重写上下文)。
   */
  onRepair?: (repairNote: string) => void
}

/** 错误文案兜底。 */
function msgOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/** 错误文案是否属于「未配置服务商」类(引导去设置,与 ContextPanel 同口径)。 */
function isConfigHint(text: string | null): boolean {
  return text !== null && (text.includes('服务商') || text.includes('API Key'))
}

/** 去 AI 味 score 分档(疑似指数;注释:0-25 自然 / 26-55 疑似 / 56+ 明显)。 */
function scoreBand(score: number): { label: string; cls: string; hint: string } {
  if (score <= 25) {
    return {
      label: '低疑似 · 接近自然手写',
      cls: 'ok',
      hint: '未检出明显模板痕迹(仍以人工判断为准)'
    }
  }
  if (score <= 55) {
    return {
      label: '疑似 · 建议润色',
      cls: 'warn',
      hint: '检出若干模板句式/高频词,可对照命中清单逐条润色'
    }
  }
  return { label: '明显模板痕迹', cls: 'high', hint: '模板腔明显,建议按命中清单逐条改写' }
}

/** 一致性问题级别分组元信息(展示顺序即 🔴>🟠>🟡)。 */
const LEVEL_GROUPS: ReadonlyArray<{ level: QualityIssue['级别']; name: string }> = [
  { level: '🔴', name: '确认冲突' },
  { level: '🟠', name: '可能冲突' },
  { level: '🟡', name: '轻微存疑' }
]

interface DeaiState {
  busy: boolean
  error: string | null
  result: QualityDeaiResult | null
}
interface SummaryState {
  busy: boolean
  error: string | null
  /** 首轮 summaryRead 是否已落地(未落地前禁用生成按钮,防闪烁) */
  loaded: boolean
  sum: QualitySummary | null
  /** 轻提示(如「本章尚无已保存正文」),非错误 */
  note: string | null
}
interface ConsistencyState {
  busy: boolean
  error: string | null
  result: QualityConsistencyResult | null
}

function emptyDeai(): DeaiState {
  return { busy: false, error: null, result: null }
}
function emptyConsistency(): ConsistencyState {
  return { busy: false, error: null, result: null }
}

export default function QualityPanel({
  bookId,
  sortKey,
  getText,
  onOpenSettings,
  place = 'editor',
  topNote = null,
  locked = false,
  onRepair
}: QualityPanelProps): React.JSX.Element {
  const [deai, setDeai] = useState<DeaiState>(emptyDeai)
  const [summary, setSummary] = useState<SummaryState>({
    busy: false,
    error: null,
    loaded: false,
    sum: null,
    note: null
  })
  const [consistency, setConsistency] = useState<ConsistencyState>(emptyConsistency)
  /** 一致性分级组折叠态(默认展开 🔴 组;点击组头切换)。换章经外层 key 重挂复位。 */
  const [openLevels, setOpenLevels] = useState<Set<string>>(() => new Set(['🔴']))

  /** 去 AI 味检测措辞按展示场所区分(编辑模式=编辑器;审阅点=正文卡/编辑框)。 */
  const isReview = place === 'review'
  const deaiSourceCaption = isReview
    ? '对当前章正文实时评分(编辑中未保存改动也算);纯规则本地计算,不上传'
    : '对编辑器当前正文评分,未保存改动也算;纯规则本地计算,不上传'
  const deaiRunTitle = isReview
    ? '对当前章正文(阅读正文卡/编辑框当前内容)做确定性疑似指数评分'
    : '对编辑器当前最新正文做确定性疑似指数评分'

  /** 检测文本运行时刻取值(getText 返回 null / 空白 → 视为无正文)。 */
  const textEmpty = (getText() ?? '').trim() === ''

  // 挂载/换章(换章即 key 重挂,组件态已复位):读取本章已落盘摘要 —— 数据获取模式,
  // 只在请求回调(setState)落地,effect 同步段不触碰 setState(react-hooks 规范)
  useEffect(() => {
    let alive = true
    api.quality
      .summaryRead(bookId, sortKey)
      .then((s) => {
        if (!alive) return
        setSummary({
          busy: false,
          error: null,
          loaded: true,
          sum: s,
          note: s === null ? '本章尚未生成摘要' : null
        })
      })
      .catch((cause: unknown) => {
        if (!alive) return
        setSummary((prev) => ({ ...prev, loaded: true, error: `读取摘要失败 · ${msgOf(cause)}` }))
      })
    return () => {
      alive = false
    }
  }, [bookId, sortKey])

  /** ① 去 AI 味检测:点击时取 getText() 当前值交给主进程纯规则引擎(不经 AI)。 */
  const runDeai = (): void => {
    if (deai.busy || locked || textEmpty) return
    const text = getText() ?? ''
    if (text.trim() === '') return
    setDeai({ busy: true, error: null, result: null })
    api.quality
      .deai(text)
      .then((result) => {
        setDeai({ busy: false, error: null, result })
      })
      .catch((cause: unknown) => {
        setDeai({ busy: false, error: `检测失败 · ${msgOf(cause)}`, result: null })
      })
  }

  /** ② 生成/重新生成摘要(生成成功即落盘;以已保存正文为准)。 */
  const generateSummary = (): void => {
    if (summary.busy || !summary.loaded) return
    setSummary((prev) => ({ ...prev, busy: true, error: null, note: null }))
    api.quality
      .summary(bookId, sortKey)
      .then((s) => {
        setSummary((prev) => ({
          ...prev,
          busy: false,
          sum: s,
          note: s === null ? '本章暂无已保存正文,无法生成摘要(请先保存后重试)' : null
        }))
      })
      .catch((cause: unknown) => {
        setSummary((prev) => ({ ...prev, busy: false, error: `生成摘要失败 · ${msgOf(cause)}` }))
      })
  }

  /** ③ 一致性检查:对照设定源出分级问题报告(只出报告)。 */
  const runConsistency = (): void => {
    if (consistency.busy) return
    setConsistency({ busy: true, error: null, result: null })
    api.quality
      .consistency(bookId, sortKey)
      .then((result) => {
        setConsistency({ busy: false, error: null, result })
      })
      .catch((cause: unknown) => {
        setConsistency({ busy: false, error: `一致性检查失败 · ${msgOf(cause)}`, result: null })
      })
  }

  /** 是否有任一操作错误属于「未配置服务商」类(给出【去设置】入口)。 */
  const showConfigHint =
    isConfigHint(deai.error) || isConfigHint(summary.error) || isConfigHint(consistency.error)

  /** 一致性检查成功结果(仅用于分组提取;避免闭包内丢失联合类型收窄)。 */
  const consistencyOk =
    consistency.result !== null && consistency.result.ok ? consistency.result : null

  /** 🔴/🟠/🟡 分组(仅含非空组;一致性结果按级别已排序,组内保持原顺序)。 */
  const groups: ReadonlyArray<{
    level: QualityIssue['级别']
    name: string
    items: QualityIssue[]
  }> =
    consistencyOk !== null
      ? LEVEL_GROUPS.map((g) => ({
          ...g,
          items: consistencyOk.问题.filter((i) => i.级别 === g.level)
        })).filter((g) => g.items.length > 0)
      : []

  const toggleLevel = (level: string): void => {
    setOpenLevels((prev) => {
      const next = new Set(prev)
      if (next.has(level)) next.delete(level)
      else next.add(level)
      return next
    })
  }

  /** 把一致性问题列表格式成喂给引擎的返修意见文本(分级列清,带依据)。 */
  const buildRepairNote = (): string => {
    const lines: string[] = ['一致性检查发现以下问题,请据此修订本章正文(保留写得好的部分,只改有问题处):']
    for (const g of groups) {
      lines.push(`\n【${g.level} ${g.name}】`)
      g.items.forEach((issue, i) => {
        lines.push(`${i + 1}. [${issue.类型}] ${issue.说明}`)
        if (issue.章节依据) lines.push(`   - 章节依据:${issue.章节依据}`)
        if (issue.设定依据) lines.push(`   - 设定依据:${issue.设定依据}`)
      })
    }
    return lines.join('\n')
  }

  return (
    <section className="context-card qp-card" aria-label="质检">
      <header className="context-card-head">
        <span className="context-card-title">质检 · 写后质量</span>
        <span className="context-card-tag">M2</span>
      </header>

      <div className="context-card-body qp-body">
        {topNote !== null && topNote.trim() !== '' ? (
          <p className="qp-note qp-topnote" role="note">
            {topNote}
          </p>
        ) : null}

        {/* ===== ① 去 AI 味检测 ===== */}
        <div className="context-card-divider">去 AI 味检测</div>
        <div className="qp-row">
          <button
            type="button"
            className="btn btn-mini qp-run"
            disabled={deai.busy || textEmpty || locked}
            onClick={runDeai}
            title={
              textEmpty
                ? '本章正文为空,先写入内容再检测'
                : locked
                  ? '导演操作进行中,请稍后再检测'
                  : deaiRunTitle
            }
          >
            {deai.busy ? '检测中…' : '检测 AI 味'}
          </button>
          <span className="qp-caption">{deaiSourceCaption}</span>
        </div>

        {deai.busy ? (
          <p className="qp-note" role="status">
            正在对本章正文做疑似规则扫描…
          </p>
        ) : null}
        {deai.error !== null ? (
          <p className="qp-err" role="alert">
            {deai.error}
          </p>
        ) : null}
        {deai.result !== null ? (
          <div className="qp-deai-result">
            {(() => {
              const band = scoreBand(deai.result!.score)
              return (
                <>
                  <div className="qp-score">
                    <span className="qp-score-num">{deai.result!.score}</span>
                    <span className={`qp-score-tag qp-score-${band.cls}`}>{band.label}</span>
                  </div>
                  <p className="qp-caption">{band.hint} · 分数是「疑似指数」,不判定作者是 AI</p>
                </>
              )
            })()}
            {deai.result.hits.length === 0 ? (
              <p className="qp-empty-ok">未命中任何疑似规则 ✓</p>
            ) : (
              <ul className="qp-hit-list">
                {deai.result.hits.map((h) => (
                  <li className="qp-hit" key={h.rule}>
                    <div className="qp-hit-head">
                      <span className="qp-hit-rule">{h.rule}</span>
                      <span
                        className={
                          'qp-badge ' +
                          (h.severity === 'strong' ? 'qp-badge-strong' : 'qp-badge-weak')
                        }
                      >
                        {h.severity === 'strong' ? '强档' : '弱档'}
                      </span>
                      <span className="qp-hit-count">命中 {h.count} 处</span>
                    </div>
                    {h.sample !== '' ? (
                      <div className="qp-hit-sample">样例「{h.sample}」</div>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : null}

        {/* ===== ② 生成摘要 ===== */}
        <div className="context-card-divider">章节摘要</div>
        <div className="qp-row">
          <button
            type="button"
            className="btn btn-mini qp-run"
            disabled={summary.busy || !summary.loaded || locked}
            onClick={generateSummary}
            title={
              summary.sum === null
                ? '为本章生成结构化摘要并落盘 _plan/摘要'
                : '本章已有摘要,点击重新生成(覆盖 _plan/摘要 内该章文件)'
            }
          >
            {summary.busy ? '生成中…' : summary.sum === null ? '生成摘要' : '重新生成'}
          </button>
          <span className="qp-caption">以已保存正文为准,写入 _plan/摘要/{sortKey}.json</span>
        </div>

        {summary.busy ? (
          <p className="qp-note" role="status">
            AI 正在为本章生成结构化摘要(摘要/关键变化/出场人物/情绪)…
          </p>
        ) : null}
        {summary.error !== null ? (
          <p className="qp-err" role="alert">
            {summary.error}
          </p>
        ) : null}
        {summary.note !== null && !summary.busy ? <p className="qp-note">{summary.note}</p> : null}
        {summary.sum !== null && !summary.busy ? (
          <div className="qp-summary">
            <p className="qp-summary-text">{summary.sum.摘要}</p>
            {summary.sum.关键变化.length > 0 ? (
              <div className="qp-sub-block">
                <div className="qp-sub">关键变化</div>
                <ul className="qp-chg-list">
                  {summary.sum.关键变化.map((c, idx) => (
                    <li key={idx}>{c}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {summary.sum.出场人物.length > 0 ? (
              <div className="qp-sub-block">
                <div className="qp-sub">出场人物</div>
                <div className="qp-char-chips">
                  {summary.sum.出场人物.map((c) => (
                    <span className="qp-char-chip" key={c}>
                      {c}
                    </span>
                  ))}
                </div>
              </div>
            ) : null}
            {summary.sum.情绪.trim() !== '' ? (
              <div className="qp-sub-block">
                <div className="qp-sub">情绪</div>
                <p className="qp-sum-text">{summary.sum.情绪}</p>
              </div>
            ) : null}
          </div>
        ) : null}

        {/* ===== ③ 一致性检查 ===== */}
        <div className="context-card-divider">一致性检查</div>
        <div className="qp-row">
          <button
            type="button"
            className="btn btn-mini qp-run"
            disabled={consistency.busy || locked}
            onClick={runConsistency}
            title="对照 plan.json 设定与最近前章摘要,诊断本章冲突(只出报告,不改稿)"
          >
            {consistency.busy ? '检查中…' : '检查一致性'}
          </button>
          <span className="qp-caption">对照设定与最近前章摘要出分级问题,只出报告不改稿</span>
        </div>

        {consistency.busy ? (
          <p className="qp-note" role="status">
            AI 正在对照设定检查本章(时间线/人物/能力/事实/文风)…
          </p>
        ) : null}
        {consistency.error !== null ? (
          <p className="qp-err" role="alert">
            {consistency.error}
          </p>
        ) : null}
        {consistency.result !== null && !consistency.result.ok ? (
          <p className="qp-err" role="alert">
            {consistency.result.error}
          </p>
        ) : null}
        {consistency.result !== null && consistency.result.ok ? (
          consistency.result.问题.length === 0 ? (
            <p className="qp-empty-ok">未发现问题(仅对照当前设定,非绝对)</p>
          ) : (
            <div className="qp-igroups">
              {groups.map((g) => {
                const open = openLevels.has(g.level)
                return (
                  <div className="qp-igroup" key={g.level}>
                    <button
                      type="button"
                      className={'qp-igroup-head' + (open ? ' open' : '')}
                      aria-expanded={open}
                      onClick={() => toggleLevel(g.level)}
                    >
                      <span className="qp-igroup-title">
                        {g.level} {g.name}
                      </span>
                      <span className="qp-igroup-meta">{g.items.length} 条</span>
                      <span className="qp-igroup-caret" aria-hidden="true">
                        {open ? '收起 ▲' : '展开 ▼'}
                      </span>
                    </button>
                    {open ? (
                      <ul className="qp-issue-list">
                        {g.items.map((issue, idx) => (
                          <li className="qp-issue" key={idx}>
                            <div className="qp-issue-head">
                              <span className="qp-issue-type">{issue.类型}</span>
                              <span className="qp-issue-desc">{issue.说明}</span>
                            </div>
                            <dl className="qp-issue-evidence">
                              <div className="qp-ev-row">
                                <dt>章节依据</dt>
                                <dd>{issue.章节依据}</dd>
                              </div>
                              <div className="qp-ev-row">
                                <dt>设定依据</dt>
                                <dd>{issue.设定依据}</dd>
                              </div>
                            </dl>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                )
              })}
            </div>
          )
        ) : null}

        {showConfigHint ? (
          <div className="ai-settings-hint qp-settings-hint">
            摘要与一致性检查需要调用 AI 服务商。
            <button type="button" className="btn btn-mini" onClick={onOpenSettings}>
              去设置
            </button>
          </div>
        ) : null}

        {/* 上下文感知主下一步:一致性检查出问题后,把「基于以上问题重写本章」做成最高优先级动作。
            此时它比「继续/下一章」更要紧 —— 低优先级按钮让位,这个黄底主按钮直接引导修问题。 */}
        {onRepair !== undefined && groups.length > 0 && !consistency.busy && !locked ? (
          <div className="qp-repair">
            <button
              type="button"
              className="btn btn-primary qp-repair-btn"
              onClick={() => onRepair(buildRepairNote())}
              title="把以上分级问题作为返修意见,让 AI 在当前正文基础上重写本章(旧稿自动先存档)"
            >
              基于以上 {groups.reduce((n, g) => n + g.items.length, 0)} 个问题重写本章
            </button>
            <p className="qp-caption">在当前正文上修订,不是另起炉灶;旧稿会先自动存档</p>
          </div>
        ) : null}
      </div>
    </section>
  )
}
