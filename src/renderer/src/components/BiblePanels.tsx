import { useCallback, useEffect, useState } from 'react'
import { api } from '../lib/api'
import type { BookMeta, SettingInfo, SettingKind } from '../lib/api'

/* ===========================================================================
 * 人物 / 世界观两套【不一样】的档案面板(v0.1.3)
 *
 * 为什么重写:原来两个视图都是同一个 SettingsPanel 只换标题 —— 用户反馈"就像换皮"。
 * 现在:
 *   · 人物 = 定位/性别/年龄/外貌/性格/身世/能力/势力/首次登场 + ★亲属关系策略
 *   · 世界观 = 分类/一句话概述/详细规则/影响范围/首次提及
 *   · 两者的**列表摘要行、新增表单字段、选项参考**都不同(势力/亲属带出本书已有名字)
 *
 * 存储不变:仍是 { name, body }。结构化字段序列化成 Markdown 块写进 body ——
 * body 会进 AI 写作与一致性检查的上下文,所以「亲属关系:无/有 + 需不需要提及」这类
 * **策略句**会被模型遵守、也会被一致性检查当作设定核对,不需要任何新的后端逻辑。
 * =========================================================================== */

interface FieldSpec {
  key: string
  label: string
  /** 固定选项参考(有则渲染成 select) */
  options?: readonly string[]
  /** 用本书已有名字做参考(datalist) */
  suggest?: 'world' | 'cast'
  placeholder?: string
}

const CAST_FIELDS: readonly FieldSpec[] = [
  { key: '定位', label: '定位', options: ['主角', '配角', '反派', '群像', '路人'] },
  { key: '性别', label: '性别', options: ['男', '女', '其他'] },
  { key: '年龄', label: '年龄', placeholder: '17 / 不详' },
  { key: '外貌', label: '外貌', placeholder: '一句话特征(不写就交给 AI 自由发挥)' },
  { key: '性格', label: '性格', placeholder: '三个词以内,越具体越好' },
  { key: '身世', label: '身世', placeholder: '出身 / 家庭 / 关键经历' },
  { key: '能力', label: '能力', placeholder: '能力与限制(有代价的能力更可信)' },
  { key: '所属势力', label: '所属势力', suggest: 'world', placeholder: '本书已有的势力名' },
  { key: '首次登场', label: '首次登场', placeholder: '001' }
]

const WORLD_FIELDS: readonly FieldSpec[] = [
  { key: '分类', label: '分类', options: ['地理', '势力', '规则', '历史', '物品', '其他'] },
  { key: '一句话概述', label: '一句话概述', placeholder: '给读者 / 给 AI 的一句话' },
  { key: '详细规则', label: '详细规则', placeholder: '条件 → 结果。例:进入隧道的人会……' },
  { key: '影响范围', label: '影响范围', options: ['全篇', '单卷', '单章'] },
  { key: '首次提及', label: '首次提及', placeholder: '001' }
]

const REL_TYPES = ['父', '母', '兄', '弟', '姐', '妹', '子', '女', '配偶', '养亲', '其他'] as const
const REL_STATUS = ['在世', '已故', '失联'] as const

interface RelRow {
  type: string
  name: string
  status: string
}

/** 把 body 解析成「结构化字段 + 自由补充」;非 `**键**:值` 的行都归自由补充。 */
function parseBody(body: string): { fields: Record<string, string>; free: string; rels: RelRow[]; hasRel: '未设置' | '无' | '有' } {
  const fields: Record<string, string> = {}
  const freeLines: string[] = []
  const rels: RelRow[] = []
  let hasRel: '未设置' | '无' | '有' = '未设置'
  for (const line of body.split('\n')) {
    const m = /^\*\*(.+?)\*\*:(.*)$/.exec(line.trim())
    if (m === null) {
      if (line.trim() !== '') freeLines.push(line)
      continue
    }
    const key = m[1].trim()
    const val = m[2].trim()
    fields[key] = val
    if (key === '亲属关系') {
      if (val.startsWith('无')) hasRel = '无'
      else if (val.startsWith('有')) {
        hasRel = '有'
        for (const seg of val.split(';').slice(1)) {
          const t = seg.split('(')[0]
          const [type, name] = t.split(':')
          if (type !== undefined && name !== undefined) {
            const st = /\(([^)]+)\)/.exec(seg)?.[1] ?? '在世'
            rels.push({ type: type.trim(), name: name.trim(), status: st })
          }
        }
      }
    }
  }
  return { fields, free: freeLines.join('\n'), rels, hasRel }
}

/** 反向:结构化字段 + 亲属关系 + 自由补充 → body 文本。 */
function buildBody(
  specs: readonly FieldSpec[],
  fields: Record<string, string>,
  rels: RelRow[],
  hasRel: '未设置' | '无' | '有',
  free: string,
  withRelations: boolean
): string {
  const out: string[] = []
  for (const s of specs) {
    const v = (fields[s.key] ?? '').trim()
    out.push(`**${s.label}**:${v}`)
  }
  if (withRelations) {
    if (hasRel === '无') out.push('**亲属关系**:无 —— 写作中不提及亲属关系')
    else if (hasRel === '有') {
      const items = rels.filter((r) => r.name.trim() !== '').map((r) => `${r.type}:${r.name.trim()}(${r.status})`)
      out.push(items.length > 0
        ? `**亲属关系**:有 —— 写作中需至少提及一次;${items.join(';')}`
        : '**亲属关系**:有 —— 写作中需至少提及一次(尚未登记具体亲属,请补)')
    } else {
      out.push('**亲属关系**:未设置(按「无」处理,写作中不主动提及)')
    }
  }
  const tail = free.trim()
  if (tail !== '') out.push('', tail)
  return out.join('\n')
}

/* ---- 通用面板骨架 --------------------------------------------------------- */

interface PanelProps {
  book: BookMeta | null
  kind: SettingKind
  title: string
  specs: readonly FieldSpec[]
  withRelations: boolean
  /** 列表行摘要:用字段拼出该 kind 的一行特征(两者不同) */
  summarize: (fields: Record<string, string>, hasRel: string) => string
}

function BiblePanel({ book, kind, title, specs, withRelations, summarize }: PanelProps): React.JSX.Element | null {
  const bookId = book?.id ?? null
  const [items, setItems] = useState<SettingInfo[] | null>(null)
  const [worldNames, setWorldNames] = useState<string[]>([])
  const [castNames, setCastNames] = useState<string[]>([])
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState<{ original: string | null; name: string; fields: Record<string, string>; rels: RelRow[]; hasRel: '未设置' | '无' | '有'; free: string } | null>(null)

  const reload = useCallback(async (): Promise<void> => {
    if (bookId === null) return
    try {
      const [mine, worlds, casts] = await Promise.all([
        api.setting.list(bookId, kind),
        api.setting.list(bookId, 'world'),
        api.setting.list(bookId, 'char')
      ])
      setItems(mine)
      setWorldNames(worlds.map((w) => w.name))
      setCastNames(casts.map((c) => c.name))
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    }
  }, [bookId, kind])

  useEffect(() => {
    setItems(null); setErr(null); setEditing(null)
    void reload()
  }, [reload])

  const openNew = (): void => {
    const fields: Record<string, string> = {}
    setEditing({ original: null, name: '', fields, rels: [], hasRel: '未设置', free: '' })
  }
  const openEdit = (it: SettingInfo): void => {
    const p = parseBody(it.body)
    setEditing({ original: it.name, name: it.name, fields: p.fields, rels: p.rels, hasRel: p.hasRel, free: p.free })
  }
  const save = async (): Promise<void> => {
    if (bookId === null || editing === null) return
    const name = editing.name.trim()
    if (name === '') { setErr('档案名不能为空'); return }
    const body = buildBody(specs, editing.fields, editing.rels, editing.hasRel, editing.free, withRelations)
    setBusy(true); setErr(null)
    try {
      if (editing.original === null) await api.setting.create(bookId, kind, name, body)
      else {
        const patch: { name?: string; body: string } = { body }
        if (name !== editing.original) patch.name = name
        await api.setting.update(bookId, kind, editing.original, patch)
      }
      setEditing(null)
      await reload()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally { setBusy(false) }
  }
  const remove = async (it: SettingInfo): Promise<void> => {
    if (bookId === null) return
    setBusy(true); setErr(null)
    try { await api.setting.remove(bookId, kind, it.name); await reload() } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally { setBusy(false) }
  }

  if (book === null) return null
  const suggestList = specs.some((s) => s.suggest === 'world') ? worldNames : castNames

  return (
    <section className="bpanel">
      <header className="bhead">
        <span className="btitle">{title} · 《{book.title}》</span>
        <span className="bcount">{items === null ? '…' : items.length}</span>
        <button className="btn btn-primary btn-mini" type="button" disabled={busy} onClick={openNew}>＋ 新增{title}</button>
      </header>
      {err !== null ? <div className="qp-error" role="alert">{err}</div> : null}

      {editing !== null ? (
        <div className="bform">
          <div className="bform-name">
            <label>名称</label>
            <input className="binput" value={editing.name} placeholder={kind === 'char' ? '角色姓名' : '设定名(如:时间隧道)'}
              onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
          </div>
          <div className="bgrid">
            {specs.map((s) => (
              <div key={s.key} className={'bfield' + (s.key === '详细规则' || s.key === '身世' ? ' wide' : '')}>
                <label>{s.label}</label>
                {s.options !== undefined ? (
                  <select className="bselect" value={editing.fields[s.key] ?? ''}
                    onChange={(e) => setEditing({ ...editing, fields: { ...editing.fields, [s.key]: e.target.value } })}>
                    <option value="">— 参考选项,可留空 —</option>
                    {s.options.map((o) => <option key={o} value={o}>{o}</option>)}
                  </select>
                ) : (
                  <>
                    <input className="binput" list={s.suggest !== undefined ? 'bsuggest' : undefined}
                      value={editing.fields[s.key] ?? ''} placeholder={s.placeholder ?? ''}
                      onChange={(e) => setEditing({ ...editing, fields: { ...editing.fields, [s.key]: e.target.value } })} />
                  </>
                )}
              </div>
            ))}
          </div>
          <datalist id="bsuggest">{suggestList.map((n) => <option key={n} value={n} />)}</datalist>

          {withRelations ? (
            <div className="brel">
              <div className="brel-head">
                <span>亲属关系</span>
                <span className="brel-policy">
                  无 = 小说中不会提及 · 有 = 写作中或多或少需要提及(写进档案正文,AI 与一致性检查都会遵守)
                </span>
              </div>
              <div className="brel-choice">
                {(['未设置', '无', '有'] as const).map((v) => (
                  <button key={v} type="button" className={'bchip' + (editing.hasRel === v ? ' on' : '')}
                    onClick={() => setEditing({ ...editing, hasRel: v })}>
                    {v === '未设置' ? '未设置(按无处理)' : v === '无' ? '无 · 不提及' : '有 · 需提及'}
                  </button>
                ))}
              </div>
              {editing.hasRel === '有' ? (
                <div className="brel-list">
                  {editing.rels.map((r, i) => (
                    <div key={i} className="brel-row">
                      <select className="bselect" value={r.type}
                        onChange={(e) => { const rels = [...editing.rels]; rels[i] = { ...r, type: e.target.value }; setEditing({ ...editing, rels }) }}>
                        {REL_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                      </select>
                      <input className="binput" list="bsuggest" value={r.name} placeholder="姓名(优先从本书已有角色选)"
                        onChange={(e) => { const rels = [...editing.rels]; rels[i] = { ...r, name: e.target.value }; setEditing({ ...editing, rels }) }} />
                      <select className="bselect" value={r.status}
                        onChange={(e) => { const rels = [...editing.rels]; rels[i] = { ...r, status: e.target.value }; setEditing({ ...editing, rels }) }}>
                        {REL_STATUS.map((s) => <option key={s} value={s}>{s}</option>)}
                      </select>
                      <button type="button" className="btn btn-mini" onClick={() => setEditing({ ...editing, rels: editing.rels.filter((_, j) => j !== i) })}>删</button>
                    </div>
                  ))}
                  <button type="button" className="btn btn-mini"
                    onClick={() => setEditing({ ...editing, rels: [...editing.rels, { type: '父', name: '', status: '在世' }] })}>＋ 加一条亲属</button>
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="bfield wide">
            <label>自由补充(可选)</label>
            <textarea className="binput btext" rows={4} value={editing.free} placeholder="上面字段装不下的内容写这里"
              onChange={(e) => setEditing({ ...editing, free: e.target.value })} />
          </div>

          <div className="bform-actions">
            <button className="btn btn-primary" type="button" disabled={busy} onClick={() => { void save() }}>
              {busy ? '保存中…' : editing.original === null ? '创建' : '保存'}
            </button>
            <button className="btn" type="button" disabled={busy} onClick={() => setEditing(null)}>取消</button>
          </div>
        </div>
      ) : null}

      {items !== null && items.length === 0 && editing === null ? (
        <p className="empty-tip">还没有{title}档案。点右上「＋ 新增{title}」开始 —— 写作与一致性检查都会以这里的档案为准。</p>
      ) : null}

      <div className="bible-masonry">
        {(items ?? []).map((it, idx) => {
          const p = parseBody(it.body)
          const tones = ['tone-cinnabar', 'tone-celadon', 'tone-gold', 'tone-indigo'] as const
          const tone = tones[idx % tones.length]
          const tags = [
            p.fields.定位,
            p.fields.分类,
            p.fields.性别,
            p.fields.年龄 ? `${p.fields.年龄}` : '',
            p.fields.所属势力,
            p.fields.影响范围 ? `影响:${p.fields.影响范围}` : ''
          ].filter((x): x is string => typeof x === 'string' && x.trim() !== '')
          const details = [
            p.fields.性格 ? { k: '性格', v: p.fields.性格 } : null,
            p.fields.身世 ? { k: '身世', v: p.fields.身世 } : null,
            p.fields.能力 ? { k: '能力', v: p.fields.能力 } : null,
            p.fields.一句话概述 ? { k: '概述', v: p.fields.一句话概述 } : null,
            p.fields.详细规则 ? { k: '规则', v: p.fields.详细规则 } : null,
            p.free.trim() ? { k: '补充', v: p.free.trim() } : null
          ].filter((x): x is { k: string; v: string } => x !== null)
          const initial = Array.from(it.name.trim())[0] ?? '档'
          const tilt = idx % 3 === 1 ? 'offset-mid' : idx % 3 === 2 ? 'offset-low' : 'offset-top'
          return (
            <article key={it.name} className={`bible-card ${tone} ${tilt}`}>
              <div className="bible-card-top">
                <div className="bible-seal" aria-hidden="true">{initial}</div>
                <div className="bible-head-meta">
                  <div className="bible-card-name">{it.name}</div>
                  <div className="bible-card-sub">{summarize(p.fields, p.hasRel)}</div>
                </div>
                <div className="brow-ops">
                  <button className="btn btn-mini" type="button" disabled={busy} onClick={() => openEdit(it)}>编辑</button>
                  <button className="btn btn-mini" type="button" disabled={busy} onClick={() => { void remove(it) }}>删除</button>
                </div>
              </div>
              {tags.length > 0 ? (
                <div className="bible-tags">
                  {tags.map((t, ti) => (
                    <span key={ti} className="bible-tag">{t}</span>
                  ))}
                </div>
              ) : null}
              {details.length > 0 ? (
                <div className="bible-details">
                  {details.map((d) => (
                    <div key={d.k} className="bible-detail-row">
                      <span className="bible-detail-k">{d.k}</span>
                      <span className="bible-detail-v">{d.v}</span>
                    </div>
                  ))}
                </div>
              ) : null}
            </article>
          )
        })}
      </div>
    </section>
  )
}

/** 人物:定位 · 势力 · 亲属关系有无 */
export function CastPanel({ book }: { book: BookMeta | null }): React.JSX.Element | null {
  return (
    <BiblePanel book={book} kind="char" title="人物" specs={CAST_FIELDS} withRelations
      summarize={(f, rel) => {
        const parts = [f.定位, f.所属势力, f.年龄 !== undefined && f.年龄 !== '' ? `${f.年龄}岁` : ''].filter((x) => x !== undefined && x !== '')
        const r = rel === '有' ? '有亲属关系(需提及)' : rel === '无' ? '无亲属关系' : '亲属关系未设置'
        return [...parts, r].join(' · ')
      }} />
  )
}

/** 世界观:分类 · 影响范围 */
export function WorldPanel({ book }: { book: BookMeta | null }): React.JSX.Element | null {
  return (
    <BiblePanel book={book} kind="world" title="世界观" specs={WORLD_FIELDS} withRelations={false}
      summarize={(f) => [f.分类, f.影响范围 !== undefined && f.影响范围 !== '' ? `影响 ${f.影响范围}` : '', f.一句话概述].filter((x) => x !== undefined && x !== '').join(' · ')}
    />
  )
}
