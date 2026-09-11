import { useEffect, useState } from 'react'
import type { BookMeta } from '../lib/api'
import { api } from '../lib/api'
import type {
  PublishConfigData,
  PublishEpubOutcome,
  PublishPreviewData,
  PublishRunOutcome,
  PublishUndoOutcome
} from '../lib/api'
import type { BookPatch } from '../hooks/useLibrary'
import { askConfirm } from '../lib/confirm'
import {
  PUBLISH_MODE_OPTIONS,
  applyExclusions,
  autoPublishHint,
  confirmMessageOf,
  epubResultLines,
  excludedKeysOf,
  exclusionsAfterPublish,
  fileListText,
  previewSummaryText,
  publishModeHint,
  resultLinesOf,
  undoConfirmMessageOf,
  undoResultLines
} from '../lib/publishView'

interface PublishDialogProps {
  open: boolean
  /** 目标书(档位写在它的 meta.json 里);null = 未选中书(弹窗不渲染) */
  book: BookMeta | null
  /** 写书信息(档位切换走这条既有通路:api.library.update + 整表重拉) */
  onUpdate: (patch: BookPatch) => Promise<void>
  onClose: () => void
}

/** 配置表单的本地草稿(与磁盘脱敏视图分开:Token 只写不回显)。 */
interface ConfigDraft {
  repoUrl: string
  branch: string
  token: string
  autoPublish: boolean
  publishDir: string
}

const EMPTY_DRAFT: ConfigDraft = {
  repoUrl: '',
  branch: 'main',
  token: '',
  autoPublish: false,
  publishDir: ''
}

function draftOf(c: PublishConfigData): ConfigDraft {
  return {
    repoUrl: c.repoUrl,
    branch: c.branch,
    token: '', // Token 永远不回显:留空 = 保留磁盘旧值;填了 = 替换
    autoPublish: c.autoPublish,
    publishDir: c.publishDir
  }
}

function msgOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/**
 * 一键发布弹窗(M3 Task 4):
 * ① 档位(不发布 / 公开 / 私密)直接写 meta.json(走 api.library.update,与书信息编辑同一条通路);
 * ② 发布配置(仓库 URL / 分支 / Token / 自动发布 / 发布目录)—— **Token 只写不回显**,
 *    界面只显示主进程给的掩码(『已设置 ••••1234』),留空即「不修改」;
 * ③ 【刷新清单】→ api.publish.preview:书名/类型/简介、逐章字数、本次将生成的产物文件名、
 *    目标目录、远端(已剥凭据)、分支 —— 章节可**逐章勾选排除**(取消勾选 = 本次不发布该章,
 *    仅本次生效、不落盘;**发布成功后自动复位**为全勾,见 lib/publishView.exclusionsAfterPublish),
 *    清单摘要与产物列表按勾选即时重算;
 * ④ 【立即发布】→ 应用内二次确认 Modal(明示会提交并推送到哪个仓库的哪个分支、产物只含站点文件)
 *    → api.publish.run → 展示结果(链接提示 / manifest 版本 / commit / 产物目录 / 内容包路径);
 * ⑤ 【撤销上次发布】→ 二次确认 → api.publish.undo(生成还原提交再推送);
 * ⑥ 【导出 EPUB】(M3 Task 5)→ api.publish.exportEpub:**本地产物**(不进 git、不推送,也不看档位),
 *    与本章节勾选同口径(取消勾选的章节本次不进 EPUB),结果展示路径 / 大小 / 规模。
 * 一切错误都是主进程给的中文文案(PAT 已 redact),原样红字展示,可重试。
 */
function PublishDialog({
  open,
  book,
  onUpdate,
  onClose
}: PublishDialogProps): React.JSX.Element | null {
  const bookId = book?.id ?? null
  const [config, setConfig] = useState<PublishConfigData | null>(null)
  const [draft, setDraft] = useState<ConfigDraft>(EMPTY_DRAFT)
  const [preview, setPreview] = useState<PublishPreviewData | null>(null)
  const [excluded, setExcluded] = useState<string[]>([])
  const [result, setResult] = useState<PublishRunOutcome | null>(null)
  const [undoResult, setUndoResult] = useState<PublishUndoOutcome | null>(null)
  const [epubResult, setEpubResult] = useState<PublishEpubOutcome | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  /** EPUB 导出进行中(只是 busy 的一个子标记:EPUB 有自己的按钮文案) */
  const [exporting, setExporting] = useState(false)
  const [switching, setSwitching] = useState(false)

  // 打开/换书时(render 期)复位上一轮状态(React 官方「render 期调整 state」模式,
  // 与 BackupDialog / StyleDistillDialog 同法),避免换书后仍显示上一本书的结果。
  const key = open ? bookId : null
  const [prevKey, setPrevKey] = useState<string | null>(null)
  if (key !== prevKey) {
    setPrevKey(key)
    setConfig(null)
    setDraft(EMPTY_DRAFT)
    setPreview(null)
    setExcluded([])
    setResult(null)
    setUndoResult(null)
    setEpubResult(null)
    setNotice(null)
    setError(null)
    setBusy(false)
    setExporting(false)
    setSwitching(false)
  }

  const mode = book?.publish ?? 'off'

  // 打开时读配置 + 读清单(两路都失败只报错误,不让弹窗空着)
  useEffect(() => {
    if (key === null) return
    let alive = true
    void (async () => {
      try {
        const cfg = await api.publish.getConfig()
        if (alive) {
          setConfig(cfg)
          setDraft(draftOf(cfg))
        }
        const pv = await api.publish.preview(key)
        if (alive) {
          setPreview(pv)
          setExcluded(excludedKeysOf(pv.章节))
        }
      } catch (cause) {
        if (alive) setError(msgOf(cause))
      }
    })()
    return () => {
      alive = false
    }
  }, [key])

  /** 重新拉一次清单(按当前勾选口径;主进程是清单的唯一权威来源) */
  const loadPreview = async (id: string, ex: readonly string[]): Promise<void> => {
    const pv = await api.publish.preview(
      id,
      ex.length === 0 ? undefined : { excludeSortKeys: [...ex] }
    )
    setPreview(pv)
    setExcluded(excludedKeysOf(pv.章节))
  }

  /** 切换档位:写 meta.json(既有 updateBook 通路)后刷新清单(档位决定产物形态与目标目录) */
  const switchMode = async (next: BookMeta['publish']): Promise<void> => {
    if (bookId === null || busy || switching || next === mode) return
    setSwitching(true)
    setError(null)
    setNotice(null)
    try {
      await onUpdate({ publish: next })
      await loadPreview(bookId, excluded)
      setNotice(`发布档位已切换为「${PUBLISH_MODE_OPTIONS.find((o) => o.value === next)?.label}」`)
    } catch (cause) {
      setError(msgOf(cause))
    } finally {
      setSwitching(false)
    }
  }

  /** 保存发布配置(Token 留空 = 保留旧值,由主进程按语义合并) */
  const saveConfig = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const saved = await api.publish.setConfig({
        repoUrl: draft.repoUrl,
        branch: draft.branch,
        token: draft.token,
        autoPublish: draft.autoPublish,
        publishDir: draft.publishDir
      })
      setConfig(saved)
      setDraft(draftOf(saved))
      if (bookId !== null) await loadPreview(bookId, excluded)
      setNotice('发布配置已保存(Token 只存本机,界面只显示掩码)')
    } catch (cause) {
      setError(msgOf(cause))
    } finally {
      setBusy(false)
    }
  }

  /** 刷新清单(不改配置、不改档位;用于手工改动后重新核对将公开的内容) */
  const refreshPreview = async (): Promise<void> => {
    if (bookId === null || busy) return
    setBusy(true)
    setError(null)
    try {
      await loadPreview(bookId, excluded)
      setNotice('内容清单已刷新')
    } catch (cause) {
      setError(msgOf(cause))
    } finally {
      setBusy(false)
    }
  }

  /** 【立即发布】:二次确认(明示提交与推送目标)→ api.publish.run → 展示结果 */
  const runPublish = async (): Promise<void> => {
    if (bookId === null || busy || applied === null) return
    const ok = await askConfirm({
      title: '确认发布',
      message: confirmMessageOf({
        ...applied.preview,
        章节数: applied.章节数,
        总章节数: applied.总章节数,
        产物: applied.产物
      }),
      confirmText: '发布',
      cancelText: '取消',
      danger: true
    })
    if (!ok) return
    setBusy(true)
    setError(null)
    setNotice(null)
    setResult(null)
    setUndoResult(null)
    try {
      const r = await api.publish.run(
        bookId,
        excluded.length === 0 ? undefined : { excludeSortKeys: [...excluded] }
      )
      if (r.ok) {
        setResult(r)
        // M3 Task 6 评审(P2-1):发布成功后排除勾选**复位**(本次生效、之后复位)。
        // 失败时保留(exclusionsAfterPublish 原样返回),用户可原样重试同一次发布。
        setExcluded((prev) => exclusionsAfterPublish(prev, r))
      } else {
        setError(r.error)
      }
    } catch (cause) {
      setError(msgOf(cause))
    } finally {
      setBusy(false)
    }
  }

  /** 【撤销上次发布】:二次确认(明示目标仓库/分支)→ api.publish.undo(生成还原提交再推送) */
  const runUndo = async (): Promise<void> => {
    if (bookId === null || busy) return
    const ok = await askConfirm({
      title: '撤销上次发布',
      // 清单已加载 → 明示「会推回哪个仓库的哪个分支」(confirmMessageOf 的同款要求);
      // 清单还没回来(null)时给一句不指明目标的兜底文案,不臆造仓库地址
      message:
        preview === null
          ? '会在发布工作目录里生成一条「还原提交」(把内容退回上一次发布前),并推送到发布仓库的分支;' +
            '本机书稿不受影响。确定撤销?'
          : undoConfirmMessageOf(preview),
      confirmText: '撤销发布',
      cancelText: '取消',
      danger: true
    })
    if (!ok) return
    setBusy(true)
    setError(null)
    setNotice(null)
    setResult(null)
    setUndoResult(null)
    try {
      const r = await api.publish.undo(bookId)
      if (r.ok) setUndoResult(r)
      else setError(r.error)
    } catch (cause) {
      setError(msgOf(cause))
    } finally {
      setBusy(false)
    }
  }

  /** 【导出 EPUB】:本地产物,不弹二次确认(不改书稿、不上传、不推送);错误中文原样展示 */
  const runExportEpub = async (): Promise<void> => {
    if (bookId === null || busy) return
    setBusy(true)
    setExporting(true)
    setError(null)
    setNotice(null)
    setEpubResult(null)
    try {
      const r = await api.publish.exportEpub(
        bookId,
        excluded.length === 0 ? undefined : { excludeSortKeys: [...excluded] }
      )
      if (r.ok) {
        setEpubResult(r)
        setNotice(`EPUB 已生成(${r.章节数} 章,${r.字节数} 字节)`)
      } else {
        setError(r.error)
      }
    } catch (cause) {
      setError(msgOf(cause))
    } finally {
      setBusy(false)
      setExporting(false)
    }
  }

  if (!open || book === null) return null

  // 勾选 → 展示面(章节数/字数/产物)的即时重算(纯函数,与主进程同口径)
  const applied = preview === null ? null : { preview, ...applyExclusions(preview, excluded) }
  const tokenPlaceholder =
    config === null || !config.hasToken
      ? '未设置(粘贴 PAT 后保存)'
      : `已设置 ${config.tokenMasked}(留空 = 不修改)`

  const toggleChapter = (sortKey: string): void => {
    setExcluded((prev) =>
      prev.includes(sortKey) ? prev.filter((k) => k !== sortKey) : [...prev, sortKey]
    )
  }

  return (
    <div
      className="modal-overlay"
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onClose()
      }}
    >
      <div
        className="modal-card pb-card"
        role="dialog"
        aria-modal="true"
        aria-label="发布"
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !busy) onClose()
        }}
      >
        <h2 className="modal-title pb-title">发布 · {book.title || '未命名'}</h2>
        <p className="pb-intro">
          公开档会把这本书导出成一套只读站点(<code>index.html</code> +{' '}
          <code>chapters/001.html</code> 等章节页 + <code>style.css</code> +{' '}
          <code>manifest.json</code>),提交到发布工作目录;配置了仓库 URL 时再推送到仓库(可用于 GitHub
          Pages)。私密档只在本机打一个 zip 内容包。上传内容里不含原稿、设定、快照与本机设置 ——
          导出白名单会在提交前再校验一次,工作目录里有非本工具生成的文件就直接报错中止。
        </p>

        <section className="pb-section">
          <h3 className="pb-section-title">发布档位(写入本书 meta.json)</h3>
          <div className="pb-modes" role="radiogroup" aria-label="发布档位">
            {PUBLISH_MODE_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={mode === opt.value}
                className={'pb-mode' + (mode === opt.value ? ' active' : '')}
                disabled={busy || switching}
                onClick={() => void switchMode(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <p className="pb-hint">{publishModeHint(mode)}</p>
        </section>

        <section className="pb-section">
          <h3 className="pb-section-title">发布配置(存本机 settings.json)</h3>
          <div className="pb-grid">
            <label className="pb-field pb-field-wide">
              <span className="pb-label">发布仓库 URL</span>
              <input
                className="form-input pb-input"
                value={draft.repoUrl}
                placeholder="https://github.com/用户名/仓库.git(留空 = 只做本地提交)"
                disabled={busy}
                onChange={(e) => setDraft({ ...draft, repoUrl: e.target.value })}
              />
            </label>
            <label className="pb-field">
              <span className="pb-label">分支</span>
              <input
                className="form-input pb-input"
                value={draft.branch}
                placeholder="main"
                disabled={busy}
                onChange={(e) => setDraft({ ...draft, branch: e.target.value })}
              />
            </label>
            <label className="pb-field pb-field-wide">
              <span className="pb-label">访问令牌(Token,仅存本机)</span>
              <input
                className="form-input pb-input"
                type="password"
                value={draft.token}
                placeholder={tokenPlaceholder}
                autoComplete="off"
                disabled={busy}
                onChange={(e) => setDraft({ ...draft, token: e.target.value })}
              />
            </label>
            <label className="pb-field pb-field-wide">
              <span className="pb-label">发布目录(留空 = 默认 userData/publish-work)</span>
              <input
                className="form-input pb-input"
                value={draft.publishDir}
                placeholder="每本书在该目录下建同名子目录"
                disabled={busy}
                onChange={(e) => setDraft({ ...draft, publishDir: e.target.value })}
              />
            </label>
          </div>
          <p className="pb-hint">
            发布目录必须是「书库之外」的空目录:每本书在该目录下建同名子目录;填成书库目录(或书库内的
            子目录)时发布会被中文拒绝 —— 发布物不该与书稿混在一起。
          </p>
          <label className="pb-switch">
            <input
              type="checkbox"
              checked={draft.autoPublish}
              disabled={busy}
              onChange={(e) => setDraft({ ...draft, autoPublish: e.target.checked })}
            />
            <span>自动发布</span>
          </label>
          <p className="pb-hint">{autoPublishHint(draft.autoPublish)}</p>
          <div className="pb-actions">
            <button type="button" className="btn" disabled={busy} onClick={() => void saveConfig()}>
              {busy ? '处理中…' : '保存配置'}
            </button>
            <span className="pb-hint">
              Token 只写不回显:界面显示的是掩码,留空保存 = 保留原 Token;错误与日志里一律被替换成 ***
            </span>
          </div>
        </section>

        <section className="pb-section">
          <h3 className="pb-section-title">
            将公开的内容清单
            {applied === null ? null : (
              <span className="pb-dirty">{previewSummaryText(applied)}</span>
            )}
          </h3>
          {preview === null ? (
            <p className="pb-hint">清单读取中…</p>
          ) : (
            <>
              <dl className="pb-status">
                <div className="pb-status-row">
                  <dt className="pb-status-label">书名</dt>
                  <dd className="pb-status-value">{preview.书名 || '未命名'}</dd>
                </div>
                <div className="pb-status-row">
                  <dt className="pb-status-label">类型</dt>
                  <dd className="pb-status-value">{preview.类型 || '——'}</dd>
                </div>
                <div className="pb-status-row">
                  <dt className="pb-status-label">简介</dt>
                  <dd className="pb-status-value">{preview.简介 || '——'}</dd>
                </div>
                <div className="pb-status-row">
                  <dt className="pb-status-label">目标目录</dt>
                  <dd className="pb-status-value pb-path">{preview.产物目录}</dd>
                </div>
                <div className="pb-status-row">
                  <dt className="pb-status-label">远端仓库</dt>
                  <dd className="pb-status-value pb-path">
                    {preview.远端 !== ''
                      ? `${preview.远端}(分支 ${preview.分支})`
                      : '未配置(仅本地提交)'}
                  </dd>
                </div>
                <div className="pb-status-row">
                  <dt className="pb-status-label">产物文件</dt>
                  <dd className="pb-status-value pb-path">
                    {fileListText(applied?.产物 ?? preview.产物, 10)}
                  </dd>
                </div>
              </dl>

              <details className="pb-chapters" open>
                <summary className="pb-chapters-summary">
                  章节清单({applied?.章节数 ?? preview.章节数} 章将公开,取消勾选 = 本次不发布该章)
                </summary>
                <div className="pb-chapter-list">
                  {preview.章节.map((c) => {
                    const off = excluded.includes(c.sortKey)
                    return (
                      <label key={c.sortKey} className={'pb-chapter' + (off ? ' excluded' : '')}>
                        <input
                          type="checkbox"
                          checked={!off}
                          disabled={busy}
                          onChange={() => toggleChapter(c.sortKey)}
                        />
                        <span className="pb-chapter-key">{c.sortKey}</span>
                        <span className="pb-chapter-title">{c.title || '(无标题)'}</span>
                        <span className="pb-chapter-words">{c.wordCount} 字</span>
                      </label>
                    )
                  })}
                  {preview.章节.length === 0 ? (
                    <p className="pb-hint">本书还没有章节:发布物会是一个只有书名与简介的空站点。</p>
                  ) : null}
                </div>
              </details>
              <p className="pb-hint">
                勾选仅对「本次发布」生效:不改动书稿、不落盘,发布成功后自动复位(回到全勾);
                自动发布始终全量发布,不含这里的勾选;产物文件名以主进程实际生成为准。
                这两项状态都不写进设置文件:勾选只活在当前弹窗会话里,自动发布的节流窗口只记在内存中
                (重启应用后重新计时)。
              </p>
              {/* M4 Task 2 ②:发布目录预检告警(复用发布时的同一句中文拒绝理由)。
                  「先看清单」的交互不变 —— 清单照常展示,这里只是提前把误配说清楚(红字)。 */}
              {preview.路径告警 !== '' ? (
                <div className="form-error pb-error" role="alert">
                  {preview.路径告警}
                </div>
              ) : null}
            </>
          )}
        </section>

        <div className="pb-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || mode === 'off'}
            onClick={() => void runPublish()}
          >
            {busy ? '发布中…' : '立即发布'}
          </button>
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => void refreshPreview()}
          >
            刷新清单
          </button>
          <button type="button" className="btn" disabled={busy} onClick={() => void runUndo()}>
            撤销上次发布
          </button>
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => void runExportEpub()}
          >
            {exporting ? '导出中…' : '导出 EPUB'}
          </button>
          {mode === 'off' ? (
            <span className="pb-hint">当前档位是「不发布」:切到「公开」或「私密」后才能发布。</span>
          ) : null}
        </div>
        <p className="pb-hint">
          导出 EPUB 是本地动作:生成的 Epub3 文件放在本机产物目录,不进 git、不推送,也不要求档位是
          公开或私密(与发布相互独立)。它沿用上方章节勾选(取消勾选的章节本次不进 EPUB)。
        </p>

        {error !== null ? (
          <div className="form-error pb-error" role="alert">
            {error}
          </div>
        ) : null}
        {notice !== null ? (
          <div className="pb-notice" role="status">
            {notice}
          </div>
        ) : null}

        {result !== null && result.ok ? (
          <section className="pb-section">
            <h3 className="pb-section-title">
              发布结果 · {result.档位 === 'public' ? '公开档' : '私密档'}
            </h3>
            <dl className="pb-status">
              {resultLinesOf(result).map((line) => (
                <div key={line.label} className="pb-status-row">
                  <dt className="pb-status-label">{line.label}</dt>
                  <dd className="pb-status-value pb-path">{line.value}</dd>
                </div>
              ))}
            </dl>
          </section>
        ) : null}

        {undoResult !== null && undoResult.ok ? (
          <section className="pb-section">
            <h3 className="pb-section-title">撤销结果</h3>
            <dl className="pb-status">
              {undoResultLines(undoResult).map((line) => (
                <div key={line.label} className="pb-status-row">
                  <dt className="pb-status-label">{line.label}</dt>
                  <dd className="pb-status-value pb-path">{line.value}</dd>
                </div>
              ))}
            </dl>
          </section>
        ) : null}

        {epubResult !== null && epubResult.ok ? (
          <section className="pb-section">
            <h3 className="pb-section-title">EPUB 导出结果</h3>
            <dl className="pb-status">
              {epubResultLines(epubResult).map((line) => (
                <div key={line.label} className="pb-status-row">
                  <dt className="pb-status-label">{line.label}</dt>
                  <dd className="pb-status-value pb-path">{line.value}</dd>
                </div>
              ))}
            </dl>
          </section>
        ) : null}

        <div className="pb-footer">
          <button type="button" className="btn" disabled={busy} onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  )
}

export default PublishDialog
