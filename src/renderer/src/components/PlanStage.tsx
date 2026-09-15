import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../lib/api'
import type { DirectorPlanDoc } from '../lib/api'

interface PlanStageProps {
  bookId: string
  /** 批准成功后回调(携带最终定稿的规划,父级据此展示「已批准」)。 */
  onApproved: (doc: DirectorPlanDoc) => void
}

/** 错误文案兜底。 */
function msgOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/** 深拷贝 PlanDoc(纯数据,浅层展开即可;避免共享引用导致多方案互相污染)。 */
function cloneDoc(doc: DirectorPlanDoc): DirectorPlanDoc {
  return {
    ...doc,
    卖点: [...doc.卖点],
    人物: doc.人物.map((p) => ({ ...p })),
    卷: doc.卷.map((v) => ({ ...v }))
  }
}

/**
 * 导演台 · 规划审阅(M1.5 Task 7):
 * 进入自动调 plan 生成「主方案 + 备选」;顶部可切换方案,字段分区
 * (题材/卖点/世界观/人物/卷)以可编辑表单展示;底部【批准并开始导演】
 * → approve(bookId, doc) 落盘批准态(真正的逐章生成 next/write 在下一步开放)。
 */
export default function PlanStage({ bookId, onApproved }: PlanStageProps): React.JSX.Element {
  /** 方案草稿列表:drafts[0] = 主方案,drafts[i>0] = 备选 i(各自独立可编辑)。 */
  const [drafts, setDrafts] = useState<DirectorPlanDoc[] | null>(null)
  const [active, setActive] = useState(0)
  /** plan 生成中(进入即自动生成一批) */
  const [generating, setGenerating] = useState(true)
  const [genError, setGenError] = useState<string | null>(null)
  const [approving, setApproving] = useState(false)
  const [approveError, setApproveError] = useState<string | null>(null)
  /** 章数建议输入原文(键 `${方案序号}:${卷序号}`;与 draft 分离,避免数字输入抖动) */
  const [volCountText, setVolCountText] = useState<Record<string, string>>({})
  /** 请求序号:换书/重试使在途 plan 响应失效 */
  const seqRef = useRef(0)

  /**
   * 生成主方案 + 备选(挂载自动执行;失败可点【重新生成】重试)。
   * auto=true 供挂载自动调用:首屏不重复置忙碌态(初始值已就位),避免在 effect 内同步 setState;
   * 手动重试(auto=false)才同步置忙碌/清错误。
   */
  const generate = useCallback(
    async (auto: boolean): Promise<void> => {
      const seq = ++seqRef.current
      if (!auto) {
        setGenerating(true)
        setGenError(null)
        setApproveError(null)
      }
      try {
        const res = await api.director.plan(bookId)
        if (seq !== seqRef.current) return
        const list = [res.plan, ...res.候选]
        setDrafts(list.map(cloneDoc))
        setActive(0)
        setVolCountText({})
      } catch (cause) {
        if (seq !== seqRef.current) return
        setGenError(`规划生成失败 · ${msgOf(cause)}`)
      } finally {
        if (seq === seqRef.current) setGenerating(false)
      }
    },
    [bookId]
  )

  useEffect(() => {
    // 进入规划阶段自动生成(经 await 悬挂调用,effect 同步段不触碰 setState)
    void (async (): Promise<void> => {
      await generate(true)
    })()
    return () => {
      seqRef.current += 1
    }
  }, [generate])

  const activeDoc = drafts !== null ? drafts[active] : null

  /** 方案级字段补丁(题材/世界观/卖点等)。 */
  const patchDoc = (patch: Partial<DirectorPlanDoc>): void => {
    setDrafts((prev) =>
      prev === null ? prev : prev.map((d, i) => (i === active ? { ...d, ...patch } : d))
    )
  }
  /** 人物字段补丁。 */
  const patchPerson = (
    personIndex: number,
    patch: Partial<DirectorPlanDoc['人物'][number]>
  ): void => {
    setDrafts((prev) =>
      prev === null
        ? prev
        : prev.map((d, i) =>
            i === active
              ? { ...d, 人物: d.人物.map((p, pi) => (pi === personIndex ? { ...p, ...patch } : p)) }
              : d
          )
    )
  }
  /** 追加一位空白人物(默认家庭关系为空 = 无家庭关系)。 */
  const addPerson = (): void => {
    setDrafts((prev) =>
      prev === null
        ? prev
        : prev.map((d, i) =>
            i === active
              ? { ...d, 人物: [...d.人物, { 姓名: '', 定位: '', 性格: '', 家庭关系: '' }] }
              : d
          )
    )
  }
  /** 删除某位人物(按序号;不动其他人物)。 */
  const removePerson = (personIndex: number): void => {
    setDrafts((prev) =>
      prev === null
        ? prev
        : prev.map((d, i) =>
            i === active ? { ...d, 人物: d.人物.filter((_, pi) => pi !== personIndex) } : d
          )
    )
  }
  /** 卷字段补丁(章数建议为数字字段,走文本再解析,见 approve)。 */
  const patchVol = (volIndex: number, patch: Partial<DirectorPlanDoc['卷'][number]>): void => {
    setDrafts((prev) =>
      prev === null
        ? prev
        : prev.map((d, i) =>
            i === active
              ? { ...d, 卷: d.卷.map((v, vi) => (vi === volIndex ? { ...v, ...patch } : v)) }
              : d
          )
    )
  }

  /** 卖点文本行 ↔ string[]:每行一条,空行剔除。 */
  const sellingLinesOf = (doc: DirectorPlanDoc): string => doc.卖点.join('\n')
  const patchSellingLines = (text: string): void => {
    const 卖点 = text
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s !== '')
    patchDoc({ 卖点 })
  }

  const volCountValue = (docIndex: number, volIndex: number): string => {
    const doc = drafts?.[docIndex]
    if (!doc) return ''
    const raw = volCountText[`${docIndex}:${volIndex}`]
    return raw !== undefined ? raw : String(doc.卷[volIndex]?.章数建议 ?? '')
  }

  /** 批准:把当前方案(含章数文本解析回数字)作为全书规划落盘。 */
  const approve = async (): Promise<void> => {
    const doc = drafts !== null ? drafts[active] : null
    if (!doc || approving || generating) return
    const finalDoc: DirectorPlanDoc = {
      ...doc,
      卖点: doc.卖点.map((s) => s.trim()).filter((s) => s !== ''),
      卷: doc.卷.map((v, vi) => {
        const raw = volCountText[`${active}:${vi}`]
        if (raw === undefined || raw.trim() === '') return v
        const parsed = Number.parseInt(raw, 10)
        return Number.isNaN(parsed) || parsed < 1 ? v : { ...v, 章数建议: parsed }
      })
    }
    setApproving(true)
    setApproveError(null)
    try {
      await api.director.approve(bookId, finalDoc)
      onApproved(finalDoc)
    } catch (cause) {
      setApproveError(`批准失败 · ${msgOf(cause)}`)
      setApproving(false)
    }
  }

  if (drafts === null) {
    if (generating) {
      return (
        <div className="plan-stage">
          <div className="director-busy plan-loading">AI 正在构思全书规划…(主方案与备选)</div>
        </div>
      )
    }
    return (
      <div className="plan-stage">
        <p className="director-error" role="alert">
          {genError ?? '规划生成失败,请重试。'}
        </p>
        <div className="plan-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={generating}
            onClick={() => {
              void generate(false)
            }}
          >
            重新生成
          </button>
        </div>
      </div>
    )
  }

  const editingLocked = approving || generating

  return (
    <div className="plan-stage">
      <div className="plan-head">
        <div className="plan-title-row">
          <h3 className="plan-title">规划审阅</h3>
          <span className="plan-hint-chip">可逐节修改 · 批准后即定稿</span>
        </div>
        <p className="plan-sub">
          AI 依你选定的方向拟出主方案与备选;点开任一方案,把最终想要的那一版批准为全书规划。
        </p>
      </div>

      <div className="seg-tabs" role="tablist" aria-label="选择要审阅的规划方案">
        {drafts.map((doc, index) => (
          <button
            key={index === 0 ? 'main' : `alt-${index}`}
            type="button"
            role="tab"
            data-plan-index={index}
            aria-selected={index === active}
            className={'seg-tab' + (index === active ? ' active' : '')}
            disabled={editingLocked}
            onClick={() => setActive(index)}
          >
            <span className="seg-tab-label">{index === 0 ? '主方案' : `备选 ${index}`}</span>
            <span className="seg-tab-meta">
              {doc.卷.length} 卷 · {doc.人物.length} 人
            </span>
          </button>
        ))}
      </div>

      {activeDoc ? (
        <>
          {/* 方向:题材 / 卖点 / 世界观 */}
          <section className="plan-card">
            <div className="plan-card-title">方向</div>
            <div className="plan-grid2">
              <div className="plan-field">
                <label className="form-label">题材</label>
                <input
                  className="form-input"
                  value={activeDoc.题材}
                  disabled={editingLocked}
                  onChange={(event) => patchDoc({ 题材: event.target.value })}
                />
              </div>
              <div className="plan-field">
                <label className="form-label">卖点(每行一条)</label>
                <textarea
                  className="form-input form-textarea"
                  rows={3}
                  value={sellingLinesOf(activeDoc)}
                  disabled={editingLocked}
                  onChange={(event) => patchSellingLines(event.target.value)}
                />
              </div>
            </div>
            <div className="plan-field">
              <label className="form-label">世界观</label>
              <textarea
                className="form-input form-textarea"
                rows={4}
                value={activeDoc.世界观}
                disabled={editingLocked}
                onChange={(event) => patchDoc({ 世界观: event.target.value })}
              />
            </div>
          </section>

          {/* 人物 */}
          <section className="plan-card">
            <div className="plan-card-title">
              人物 · 共 {activeDoc.人物.length} 位
              <button
                type="button"
                className="btn btn-mini"
                disabled={editingLocked}
                onClick={addPerson}
                title="在规划里加一位新人物"
              >
                ＋新增人物
              </button>
            </div>
            {activeDoc.人物.map((person, personIndex) => (
              <div className="plan-sub-card" key={personIndex}>
                <div className="plan-sub-card-head">
                  <span className="plan-sub-card-no">人物 {personIndex + 1}</span>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`删除人物 ${person.姓名 || personIndex + 1}`}
                    title="从规划中删除这位人物"
                    disabled={editingLocked}
                    onClick={() => removePerson(personIndex)}
                  >
                    ✕
                  </button>
                </div>
                <div className="plan-grid2">
                  <div className="plan-field">
                    <label className="form-label">姓名</label>
                    <input
                      className="form-input"
                      value={person.姓名}
                      disabled={editingLocked}
                      onChange={(event) => patchPerson(personIndex, { 姓名: event.target.value })}
                    />
                  </div>
                  <div className="plan-field">
                    <label className="form-label">定位</label>
                    <input
                      className="form-input"
                      value={person.定位}
                      disabled={editingLocked}
                      onChange={(event) => patchPerson(personIndex, { 定位: event.target.value })}
                    />
                  </div>
                </div>
                <div className="plan-field">
                  <label className="form-label">性格</label>
                  <textarea
                    className="form-input form-textarea"
                    rows={2}
                    value={person.性格}
                    disabled={editingLocked}
                    onChange={(event) => patchPerson(personIndex, { 性格: event.target.value })}
                  />
                </div>
                <div className="plan-field">
                  <label className="form-label">
                    家庭关系<span className="form-label-optional">可空</span>
                  </label>
                  <input
                    className="form-input"
                    value={person.家庭关系 ?? ''}
                    disabled={editingLocked}
                    placeholder="例如:老吴的徒弟 / 亲生兄妹 / 师徒;留空 = 无家庭关系,写作时不臆造"
                    onChange={(event) => patchPerson(personIndex, { 家庭关系: event.target.value })}
                  />
                </div>
              </div>
            ))}
          </section>

          {/* 卷 */}
          <section className="plan-card">
            <div className="plan-card-title">卷与走向 · 共 {activeDoc.卷.length} 卷</div>
            {activeDoc.卷.map((vol, volIndex) => (
              <div className="plan-sub-card" key={volIndex}>
                <div className="plan-grid2">
                  <div className="plan-field">
                    <label className="form-label">卷标题</label>
                    <input
                      className="form-input"
                      value={vol.标题}
                      disabled={editingLocked}
                      onChange={(event) => patchVol(volIndex, { 标题: event.target.value })}
                    />
                  </div>
                  <div className="plan-field">
                    <label className="form-label">章数建议</label>
                    <input
                      className="form-input"
                      type="number"
                      min={1}
                      value={volCountValue(active, volIndex)}
                      disabled={editingLocked}
                      onChange={(event) =>
                        setVolCountText((prev) => ({
                          ...prev,
                          [`${active}:${volIndex}`]: event.target.value
                        }))
                      }
                    />
                  </div>
                </div>
                <div className="plan-field">
                  <label className="form-label">走向</label>
                  <textarea
                    className="form-input form-textarea"
                    rows={3}
                    value={vol.走向}
                    disabled={editingLocked}
                    onChange={(event) => patchVol(volIndex, { 走向: event.target.value })}
                  />
                </div>
              </div>
            ))}
          </section>
        </>
      ) : null}

      {approveError ? (
        <p className="director-error" role="alert">
          {approveError}
        </p>
      ) : null}

      <div className="plan-actions">
        <button
          type="button"
          className="btn btn-primary plan-approve"
          disabled={approving || generating || activeDoc === null}
          onClick={() => {
            void approve()
          }}
          title="把当前审阅的方案批准为全书规划"
        >
          {approving ? '批准中…' : '批准并开始导演'}
        </button>
        <span className="plan-actions-note">批准后全书规划即定稿,逐章生成将在下一步开放。</span>
      </div>
    </div>
  )
}
