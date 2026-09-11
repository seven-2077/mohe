import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import DataDirSection from './DataDirSection'
import { api } from '../lib/api'
import type { ProviderSettings, ProviderUpsert, SettingsData } from '../lib/api'

interface SettingsModalProps {
  open: boolean
  onClose: () => void
}

/**
 * 添加/编辑表单草稿;id === null 表示新增。编辑既有服务商时 key 留空 = 保留原 Key
 * (原 Key 明文只存主进程,渲染层只见 hasKey/keyMasked,表单不回显)。
 */
interface FormDraft {
  id: string | null
  name: string
  baseUrl: string
  model: string
  key: string
}

/** 测试连接结果(按 provider id 存放;ok=false 时 msg 为中文错误文案) */
interface TestOutcome {
  ok: boolean
  msg: string
}

function msgOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/** 不可变删除某个 provider 的测试结果 */
function withoutKey(map: Record<string, TestOutcome>, key: string): Record<string, TestOutcome> {
  const next = { ...map }
  delete next[key]
  return next
}

/**
 * AI 服务商设置弹窗(Task 7 / M2a Task 6):
 * - 列表:名称 / Base URL / Model / Key 状态(已设置 sk-••••1234 或 未设置),每行「设为默认 /
 *   测试连接 / 编辑 / 删除(行内确认)」;
 * - 添加/编辑表单(名称 / 接口地址 / 模型 / API Key password 输入);
 * - 【测试连接】走 api.ai.test(providerId)(主进程按 id 读明文直测),成功/失败就地显示中文结果;
 * - 提示「API Key 仅保存在本机」;Key 不回显到输入框 —— 编辑留空 = 保留原 Key,明文只存主进程 settings.json。
 * 首次打开时(设置文件不存在)主进程 settings:get 会自动注入 DeepSeek 默认模板(空 Key)。
 */
function SettingsModal({ open, onClose }: SettingsModalProps): React.JSX.Element | null {
  const [providers, setProviders] = useState<ProviderSettings[]>([])
  const [loading, setLoading] = useState(false)
  const [listError, setListError] = useState<string | null>(null)
  /** 行操作(设默认/删除/测试)的失败文案;表单错误走 formError */
  const [opError, setOpError] = useState<string | null>(null)

  /** 正在执行行操作的 provider id(null = 空闲);忙时整行动作禁用 */
  const [rowBusyId, setRowBusyId] = useState<string | null>(null)
  /** 删除前的行内确认(记录待删 provider id) */
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null)
  const [testOutcomes, setTestOutcomes] = useState<Record<string, TestOutcome>>({})

  /** 添加/编辑表单(null = 收起) */
  const [form, setForm] = useState<FormDraft | null>(null)
  const [formBusy, setFormBusy] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  // 每次打开:重拉设置并复位全部临时状态
  useEffect(() => {
    if (!open) return
    let alive = true
    setLoading(true)
    setListError(null)
    setOpError(null)
    setRowBusyId(null)
    setConfirmRemoveId(null)
    setTestOutcomes({})
    setForm(null)
    setFormBusy(false)
    setFormError(null)
    api.settings
      .get()
      .then((s: SettingsData) => {
        if (!alive) return
        setProviders(s.providers)
        setLoading(false)
      })
      .catch((cause: unknown) => {
        if (!alive) return
        setProviders([])
        setListError(`读取设置失败 · ${msgOf(cause)}`)
        setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [open])

  if (!open) return null

  const openAdd = (): void => {
    setFormError(null)
    setOpError(null)
    setForm({ id: null, name: '', baseUrl: '', model: '', key: '' })
  }

  const openEdit = (p: ProviderSettings): void => {
    setFormError(null)
    setOpError(null)
    // Key 不回显:password 输入框留空 = 提交时保留原 Key(明文只存主进程,渲染层只见掩码)
    setForm({ id: p.id, name: p.name, baseUrl: p.baseUrl, model: p.model, key: '' })
  }

  const closeForm = (): void => {
    setForm(null)
    setFormError(null)
  }

  const makeDefault = async (id: string): Promise<void> => {
    if (rowBusyId !== null) return
    setRowBusyId(id)
    setOpError(null)
    try {
      const s = await api.settings.setDefault(id)
      setProviders(s.providers)
    } catch (cause) {
      setOpError(`设为默认失败 · ${msgOf(cause)}`)
    } finally {
      setRowBusyId(null)
    }
  }

  const testProvider = async (p: ProviderSettings): Promise<void> => {
    if (rowBusyId !== null) return
    setRowBusyId(p.id)
    setOpError(null)
    setTestOutcomes((prev) => withoutKey(prev, p.id))
    try {
      // M2a Task 6:byId 直测 —— 只传 providerId,主进程读明文组装;渲染层不接触 key
      const r = await api.ai.test(p.id)
      setTestOutcomes((prev) => ({
        ...prev,
        [p.id]: r.ok ? { ok: true, msg: '连接成功,API Key 有效' } : { ok: false, msg: r.error }
      }))
    } catch (cause) {
      setTestOutcomes((prev) => ({ ...prev, [p.id]: { ok: false, msg: msgOf(cause) } }))
    } finally {
      setRowBusyId(null)
    }
  }

  const removeProvider = async (p: ProviderSettings): Promise<void> => {
    if (rowBusyId !== null) return
    setRowBusyId(p.id)
    setOpError(null)
    try {
      let s = await api.settings.remove(p.id)
      // 删的是默认 → 自动把剩余第一条补设为默认,维持「有服务商就有默认」的可见状态;
      // 删光则保持空列表(空态引导重新添加,runner 侧也会提示先配置)。
      if (p.isDefault === true && s.providers.length > 0) {
        s = await api.settings.setDefault(s.providers[0].id)
      }
      setProviders(s.providers)
      setConfirmRemoveId(null)
    } catch (cause) {
      setOpError(`删除失败 · ${msgOf(cause)}`)
    } finally {
      setRowBusyId(null)
    }
  }

  const submitForm = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (!form || formBusy) return
    const name = form.name.trim()
    const baseUrl = form.baseUrl.trim().replace(/\/+$/, '')
    const model = form.model.trim()
    const key = form.key.trim()
    if (!name || !baseUrl || !model) {
      setFormError('名称、接口地址(Base URL)与模型不能为空')
      return
    }
    setFormBusy(true)
    setFormError(null)
    try {
      // M2a Task 6:补丁式 upsert —— 不再整体回传明文 ProviderConfig;
      // id 已存在则原位更新,key 省略/空串 = 保留原 Key(主进程按 id 取磁盘旧明文合并)。
      const patch: ProviderUpsert = { id: form.id ?? '', name, baseUrl, model }
      if (key !== '') patch.key = key
      const saved = await api.settings.upsert(patch)
      setProviders(saved.providers)
      closeForm()
    } catch (cause) {
      setFormError(msgOf(cause))
    } finally {
      setFormBusy(false)
    }
  }

  const editingHasSavedKey = (() => {
    if (form === null || form.id === null) return false
    const cur = providers.find((p) => p.id === form.id)
    return cur !== undefined && cur.hasKey
  })()
  /** 正在编辑的服务商名称(标题展示用;新增时为空) */
  const editingName =
    form !== null && form.id !== null ? (providers.find((p) => p.id === form.id)?.name ?? '') : ''

  return (
    <div
      className="modal-overlay"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="modal-card settings-card">
        <div className="settings-head">
          <h2 className="modal-title settings-title">AI 服务商设置</h2>
          <button type="button" className="icon-btn settings-close" onClick={onClose} title="关闭">
            ✕
          </button>
        </div>

        <div className="settings-note">
          API Key 仅保存在本机(userData/settings.json),不会上传;可随时在下方修改或删除。
        </div>

        {/* M4 Task 1 ④:数据目录现状 + 一次性迁移入口(带确认 Modal) */}
        <DataDirSection />

        {listError ? (
          <div className="form-error" role="alert">
            {listError}
          </div>
        ) : null}
        {opError ? (
          <div className="form-error" role="alert">
            {opError}
          </div>
        ) : null}

        <div className="settings-list">
          {loading ? <div className="settings-hint">正在加载服务商…</div> : null}
          {!loading && providers.length === 0 ? (
            <div className="settings-hint">
              尚未配置 AI 服务商。点下方「添加服务商」填入名称 / 接口地址 / 模型 / API Key。
              <br />
              未配置时,AI 写作会提示「请先在设置中配置 AI 服务商」。
            </div>
          ) : null}
          {providers.map((p) => {
            const busyRow = rowBusyId === p.id
            const outcome = testOutcomes[p.id]
            if (confirmRemoveId === p.id) {
              return (
                <div key={p.id} className="provider-row provider-confirm">
                  <div className="provider-confirm-text">
                    删除服务商「{p.name}」?删除后其配置(含 API Key)不可恢复。
                  </div>
                  <div className="provider-confirm-actions">
                    <button
                      type="button"
                      className="btn btn-mini chapter-btn-danger"
                      disabled={busyRow}
                      onClick={() => void removeProvider(p)}
                    >
                      {busyRow ? '删除中…' : '确认删除'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-mini"
                      disabled={busyRow}
                      onClick={() => setConfirmRemoveId(null)}
                    >
                      取消
                    </button>
                  </div>
                </div>
              )
            }
            return (
              <div key={p.id} className="provider-row">
                <div className="provider-main">
                  <div className="provider-title">
                    <span className="provider-name">{p.name}</span>
                    {p.isDefault === true ? (
                      <span className="provider-default-tag">默认</span>
                    ) : null}
                    <span
                      className={
                        p.hasKey ? 'provider-key-state' : 'provider-key-state provider-key-missing'
                      }
                    >
                      {p.hasKey ? `已设置 ${p.keyMasked}` : '未设置'}
                    </span>
                  </div>
                  <div className="provider-meta" title={`${p.baseUrl} · 模型:${p.model}`}>
                    {p.baseUrl} · {p.model}
                  </div>
                  {outcome ? (
                    <div
                      className={
                        outcome.ok
                          ? 'provider-test provider-test-ok'
                          : 'provider-test provider-test-err'
                      }
                    >
                      {outcome.ok ? '✓ ' : ''}
                      {outcome.msg}
                    </div>
                  ) : null}
                </div>
                <div className="provider-actions">
                  {p.isDefault !== true ? (
                    <button
                      type="button"
                      className="btn btn-mini"
                      disabled={rowBusyId !== null}
                      onClick={() => void makeDefault(p.id)}
                    >
                      设为默认
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="btn btn-mini"
                    disabled={rowBusyId !== null}
                    onClick={() => void testProvider(p)}
                  >
                    {busyRow ? '测试中…' : '测试连接'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-mini"
                    disabled={rowBusyId !== null}
                    onClick={() => openEdit(p)}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    className="btn btn-mini chapter-btn-danger"
                    disabled={rowBusyId !== null}
                    onClick={() => setConfirmRemoveId(p.id)}
                  >
                    删除
                  </button>
                </div>
              </div>
            )
          })}
        </div>

        {form ? (
          <form className="provider-form" onSubmit={(e) => void submitForm(e)}>
            <div className="provider-form-title">
              {form.id === null ? '添加服务商' : `编辑服务商「${editingName}」`}
            </div>
            <div className="provider-form-grid">
              <label className="form-field pf-field">
                <span className="form-label">名称</span>
                <input
                  className="form-input"
                  value={form.name}
                  onChange={(event) => setForm({ ...form, name: event.target.value })}
                  placeholder="例如:DeepSeek"
                  disabled={formBusy}
                  autoFocus
                />
              </label>
              <label className="form-field pf-field pf-wide">
                <span className="form-label">接口地址 Base URL</span>
                <input
                  className="form-input"
                  value={form.baseUrl}
                  onChange={(event) => setForm({ ...form, baseUrl: event.target.value })}
                  placeholder="https://api.deepseek.com"
                  disabled={formBusy}
                />
              </label>
              <label className="form-field pf-field">
                <span className="form-label">模型</span>
                <input
                  className="form-input"
                  value={form.model}
                  onChange={(event) => setForm({ ...form, model: event.target.value })}
                  placeholder="deepseek-chat"
                  disabled={formBusy}
                />
              </label>
              <label className="form-field pf-field">
                <span className="form-label">
                  API Key{editingHasSavedKey ? '(留空保持不变)' : ''}
                </span>
                <input
                  type="password"
                  className="form-input"
                  value={form.key}
                  onChange={(event) => setForm({ ...form, key: event.target.value })}
                  placeholder={editingHasSavedKey ? '已保存,留空保持不变' : 'sk-…'}
                  disabled={formBusy}
                  autoComplete="off"
                />
              </label>
            </div>
            {formError ? (
              <div className="form-error" role="alert">
                {formError}
              </div>
            ) : null}
            <div className="form-actions">
              <button
                type="button"
                className="btn btn-mini"
                onClick={closeForm}
                disabled={formBusy}
              >
                取消
              </button>
              <button type="submit" className="btn btn-mini btn-primary" disabled={formBusy}>
                {formBusy ? '保存中…' : '保存'}
              </button>
            </div>
          </form>
        ) : null}

        <div className="settings-footer">
          <button
            type="button"
            className="btn btn-mini"
            onClick={openAdd}
            disabled={loading || formBusy || rowBusyId !== null}
          >
            添加服务商
          </button>
          <button type="button" className="btn btn-mini btn-primary" onClick={onClose}>
            完成
          </button>
        </div>
      </div>
    </div>
  )
}

export default SettingsModal
