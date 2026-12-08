import { useEffect, useRef, useState } from 'react'
import { api } from '../lib/api'
import type { DirectorPlanDoc } from '../lib/api'

interface PlanStageProps {
  bookId: string
  /** 批准或保存规划后回调 */
  onApproved: (doc: DirectorPlanDoc) => void
  /** 返回上一步重选方向 */
  onBack?: () => void
}

function msgOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

function cloneDoc(doc: DirectorPlanDoc): DirectorPlanDoc {
  return {
    ...doc,
    卖点: [...doc.卖点],
    人物: doc.人物.map((p) => ({ ...p })),
    卷: doc.卷.map((v) => ({ ...v }))
  }
}

function emptyPlan(): DirectorPlanDoc {
  return {
    题材: '',
    卖点: [''],
    世界观: '',
    人物: [{ 姓名: '', 定位: '主角', 性格: '', 家庭关系: '' }],
    卷: [{ 标题: '第一卷', 走向: '', 章数建议: 10 }]
  }
}

/**
 * 导演台 · 阶段 2：全书规划（大纲唯一事实来源）。
 * - 挂载只读磁盘上已有 plan.json，绝不自动覆盖或烧 Token；
 * - 无规划时可显式点「AI 生成规划」（默认单版，省一半 Token）或「空白手写」；
 * - 已有规划时随时可编辑并保存。
 */
export default function PlanStage({ bookId, onApproved, onBack }: PlanStageProps): React.JSX.Element {
  const [doc, setDoc] = useState<DirectorPlanDoc | null>(null)
  const [alreadyApproved, setAlreadyApproved] = useState(false)
  const [loading, setLoading] = useState(true)
  const [generating, setGenerating] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [volCountText, setVolCountText] = useState<Record<number, string>>({})
  const seqRef = useRef(0)

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError(null)
    void api.director
      .status(bookId)
      .then((st) => {
        if (!alive) return
        if (st.plan != null) {
          setDoc(cloneDoc(st.plan))
          setAlreadyApproved(st.planApproved)
        } else {
          setDoc(null)
          setAlreadyApproved(false)
        }
      })
      .catch((cause) => {
        if (alive) setError(`读取规划失败 · ${msgOf(cause)}`)
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
      seqRef.current += 1
    }
  }, [bookId])

  const generateWithAi = async (): Promise<void> => {
    if (generating || saving) return
    const seq = ++seqRef.current
    setGenerating(true)
    setError(null)
    setNotice(null)
    try {
      const res = await api.director.plan(bookId, { includeAlt: false })
      if (seq !== seqRef.current) return
      setDoc(cloneDoc(res.plan))
      setVolCountText({})
      setNotice('已生成全书规划草稿，你可以按需修改后保存批准。')
    } catch (cause) {
      if (seq !== seqRef.current) return
      setError(`规划生成失败 · ${msgOf(cause)}`)
    } finally {
      if (seq === seqRef.current) setGenerating(false)
    }
  }

  const cancelGenerate = (): void => {
    seqRef.current += 1
    setGenerating(false)
    void api.director.cancel(bookId)
  }

  const patchDoc = (patch: Partial<DirectorPlanDoc>): void => {
    setDoc((prev) => (prev === null ? prev : { ...prev, ...patch }))
  }

  const patchPerson = (idx: number, patch: Partial<DirectorPlanDoc['人物'][number]>): void => {
    setDoc((prev) =>
      prev === null
        ? prev
        : { ...prev, 人物: prev.人物.map((p, i) => (i === idx ? { ...p, ...patch } : p)) }
    )
  }

  const addPerson = (): void => {
    setDoc((prev) =>
      prev === null
        ? prev
        : { ...prev, 人物: [...prev.人物, { 姓名: '', 定位: '', 性格: '', 家庭关系: '' }] }
    )
  }

  const removePerson = (idx: number): void => {
    setDoc((prev) =>
      prev === null ? prev : { ...prev, 人物: prev.人物.filter((_, i) => i !== idx) }
    )
  }

  const patchVol = (idx: number, patch: Partial<DirectorPlanDoc['卷'][number]>): void => {
    setDoc((prev) =>
      prev === null
        ? prev
        : { ...prev, 卷: prev.卷.map((v, i) => (i === idx ? { ...v, ...patch } : v)) }
    )
  }

  const addVol = (): void => {
    setDoc((prev) =>
      prev === null
        ? prev
        : { ...prev, 卷: [...prev.卷, { 标题: `第${prev.卷.length + 1}卷`, 走向: '', 章数建议: 10 }] }
    )
  }

  const removeVol = (idx: number): void => {
    setDoc((prev) =>
      prev === null ? prev : { ...prev, 卷: prev.卷.filter((_, i) => i !== idx) }
    )
  }

  const approveAndSave = async (): Promise<void> => {
    if (doc === null || saving || generating) return
    const finalDoc: DirectorPlanDoc = {
      ...doc,
      卖点: doc.卖点.map((s) => s.trim()).filter((s) => s !== ''),
      卷: doc.卷.map((v, vi) => {
        const raw = volCountText[vi]
        if (raw === undefined || raw.trim() === '') return v
        const parsed = Number.parseInt(raw, 10)
        return Number.isNaN(parsed) || parsed < 1 ? v : { ...v, 章数建议: parsed }
      })
    }
    setSaving(true)
    setError(null)
    setNotice(null)
    try {
      await api.director.approve(bookId, finalDoc)
      setDoc(cloneDoc(finalDoc))
      setAlreadyApproved(true)
      setNotice('全书规划已保存并生效。')
      onApproved(finalDoc)
    } catch (cause) {
      setError(`保存失败 · ${msgOf(cause)}`)
    } finally {
      setSaving(false)
    }
  }

  if (loading) {
    return <div className="dir-loading">正在读取全书规划…</div>
  }

  const locked = generating || saving

  return (
    <div className="dir-stage">
      <div className="dir-stage-head">
        <div>
          <h2 className="dir-h2">全书规划</h2>
          <p className="dir-desc">
            {alreadyApproved
              ? '当前规划已生效，你可以随时修改并重新保存；所有章节生成与一致性检查均以此为准。'
              : '由 AI 按已选方向生成，或直接从空白手写；确认保存后即可开始逐章创作。'}
          </p>
        </div>
        <div className="dir-head-actions">
          {onBack ? (
            <button type="button" className="btn" disabled={locked} onClick={onBack}>
              ← 返回定方向
            </button>
          ) : null}
          {generating ? (
            <button type="button" className="btn btn-danger" onClick={cancelGenerate}>
              停止生成
            </button>
          ) : (
            <button type="button" className="btn" disabled={locked} onClick={() => void generateWithAi()}>
              {doc ? 'AI 重新生成' : 'AI 生成规划'}
            </button>
          )}
        </div>
      </div>

      {error ? (
        <div className="dir-alert" role="alert">
          {error}
        </div>
      ) : null}
      {notice ? (
        <div className="dir-ok" role="status">
          {notice}
        </div>
      ) : null}

      {generating ? <div className="dir-loading">AI 正在拟定全书规划…</div> : null}

      {doc === null ? (
        !generating ? (
          <div className="dir-empty-box">
            <p style={{ margin: '0 0 14px' }}>这本书还没有全书规划。</p>
            <div style={{ display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-primary" onClick={() => void generateWithAi()}>
                AI 生成全书规划
              </button>
              <button type="button" className="btn" onClick={() => setDoc(emptyPlan())}>
                从空白手写规划
              </button>
            </div>
          </div>
        ) : null
      ) : (
        <div className="dir-form-stack">
          <section className="dir-section">
            <div className="dir-section-title">核心设定</div>
            <div className="dir-grid-2">
              <label className="dir-field">
                <span>题材</span>
                <input
                  className="binput"
                  value={doc.题材}
                  disabled={locked}
                  onChange={(e) => patchDoc({ 题材: e.target.value })}
                  placeholder="例如：民国悬疑 / 赛博都市"
                />
              </label>
              <label className="dir-field">
                <span>核心卖点（每行一条）</span>
                <textarea
                  rows={3}
                  value={doc.卖点.join('\n')}
                  disabled={locked}
                  onChange={(e) =>
                    patchDoc({
                      卖点: e.target.value.split('\n')
                    })
                  }
                />
              </label>
            </div>
            <label className="dir-field" style={{ marginTop: 12 }}>
              <span>世界观</span>
              <textarea
                rows={4}
                value={doc.世界观}
                disabled={locked}
                onChange={(e) => patchDoc({ 世界观: e.target.value })}
                placeholder="时代背景、力量体系、核心冲突规则"
              />
            </label>
          </section>

          <section className="dir-section">
            <div className="dir-section-head">
              <span className="dir-section-title">核心人物（{doc.人物.length}）</span>
              <button type="button" className="btn btn-mini" disabled={locked} onClick={addPerson}>
                ＋ 新增人物
              </button>
            </div>
            <div className="dir-list-stack">
              {doc.人物.map((p, idx) => (
                <div key={idx} className="dir-row-card">
                  <div className="dir-grid-3">
                    <input
                      className="binput"
                      value={p.姓名}
                      disabled={locked}
                      placeholder="姓名"
                      onChange={(e) => patchPerson(idx, { 姓名: e.target.value })}
                    />
                    <input
                      className="binput"
                      value={p.定位}
                      disabled={locked}
                      placeholder="定位（如主角/反派）"
                      onChange={(e) => patchPerson(idx, { 定位: e.target.value })}
                    />
                    <div style={{ display: 'flex', gap: 6 }}>
                      <input
                        className="binput"
                        style={{ flex: 1 }}
                        value={p.性格}
                        disabled={locked}
                        placeholder="性格特征"
                        onChange={(e) => patchPerson(idx, { 性格: e.target.value })}
                      />
                      <button
                        type="button"
                        className="btn btn-mini"
                        disabled={locked}
                        onClick={() => removePerson(idx)}
                        title="移除人物"
                      >
                        ×
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </section>

          <section className="dir-section">
            <div className="dir-section-head">
              <span className="dir-section-title">分卷走向（{doc.卷.length} 卷）</span>
              <button type="button" className="btn btn-mini" disabled={locked} onClick={addVol}>
                ＋ 新增一卷
              </button>
            </div>
            <div className="dir-list-stack">
              {doc.卷.map((v, idx) => (
                <div key={idx} className="dir-row-card">
                  <div className="dir-vol-head">
                    <input
                      className="binput"
                      style={{ flex: 1 }}
                      value={v.标题}
                      disabled={locked}
                      placeholder="卷名"
                      onChange={(e) => patchVol(idx, { 标题: e.target.value })}
                    />
                    <label className="dir-inline-num">
                      <span>建议章数</span>
                      <input
                        className="binput"
                        style={{ width: 72 }}
                        value={volCountText[idx] ?? String(v.章数建议)}
                        disabled={locked}
                        onChange={(e) => setVolCountText((m) => ({ ...m, [idx]: e.target.value }))}
                      />
                    </label>
                    <button
                      type="button"
                      className="btn btn-mini"
                      disabled={locked || doc.卷.length <= 1}
                      onClick={() => removeVol(idx)}
                      title="删除此卷"
                    >
                      ×
                    </button>
                  </div>
                  <textarea
                    rows={2}
                    style={{ width: '100%', marginTop: 8 }}
                    value={v.走向}
                    disabled={locked}
                    placeholder="本卷起点、核心转折与卷末悬念"
                    onChange={(e) => patchVol(idx, { 走向: e.target.value })}
                  />
                </div>
              ))}
            </div>
          </section>

          <div className="dir-foot-bar">
            <button
              type="button"
              className="btn btn-primary"
              disabled={locked}
              onClick={() => void approveAndSave()}
            >
              {saving ? '保存中…' : alreadyApproved ? '保存规划修改并进入逐章创作' : '批准规划并开始逐章创作 →'}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
