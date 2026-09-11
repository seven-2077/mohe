import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import type { SearchHit } from '../lib/api'
import { api } from '../lib/api'
import { splitHighlight } from '../lib/highlight'

interface SearchDialogProps {
  open: boolean
  onClose: () => void
  /** 打开命中章节(切书 + 切章由调用方完成,含脏稿 flush/导演台确认);返回 false = 打开失败,弹窗保留 */
  onOpenHit: (bookId: string, chapterId: string) => Promise<boolean>
}

/** 输入到出结果的防抖时长(书库级检索 IPC 有重建成本,输入停顿后再查)。 */
const SEARCH_DEBOUNCE_MS = 300
/** 一次返回的命中数上限(与主进程默认 30 同量级,UI 给 50 展示更宽裕)。 */
const SEARCH_LIMIT = 50

type Phase = 'idle' | 'searching' | 'done' | 'error'

/** 章节文件 id = 三位 sortKey + '-' + 章标题(与主进程 listChapters 口径一致)。 */
function chapterIdOf(sortKey: string, chapterTitle: string): string {
  return `${sortKey}-${chapterTitle}`
}

/** 片段按关键词切段渲染(<mark> 命中段);空段不渲染。 */
function Snippet({ text, keyword }: { text: string; keyword: string }): React.JSX.Element {
  return (
    <>
      {splitHighlight(text, keyword)
        .filter((s) => s.text !== '')
        .map((s, i) => (s.hit ? <mark key={i}>{s.text}</mark> : <span key={i}>{s.text}</span>))}
    </>
  )
}

/**
 * 书库全文检索弹窗(M2b Task 2):输入框(书库级)+ 结果列表(书名 · 章标题 + 命中片段,
 * 关键词 UI 端加亮);点击结果 → onOpenHit(bookId, chapterId) 打开该书该章(粗定位到章,
 * 片段仅在此展示)。主进程保证查询前索引新鲜(首查/书章变更后自动重建),本组件零心智负担。
 */
function SearchDialog({ open, onClose, onOpenHit }: SearchDialogProps): React.JSX.Element | null {
  const [query, setQuery] = useState('')
  const [phase, setPhase] = useState<Phase>('idle')
  const [hits, setHits] = useState<SearchHit[]>([])
  const [error, setError] = useState<string | null>(null)
  /** 正在打开的结果章节 id(期间整表禁用,防连点/防切书竞态) */
  const [opening, setOpening] = useState<string | null>(null)
  const seqRef = useRef(0)
  const debounceRef = useRef<number | null>(null)
  /** 上次 open 值:open 由 false→true 时(render 期)复位上一轮状态(React 官方「render 期调整 state」模式,免 effect 级联) */
  const [prevOpen, setPrevOpen] = useState(open)

  if (open !== prevOpen) {
    setPrevOpen(open)
    if (open) {
      setQuery('')
      setHits([])
      setPhase('idle')
      setError(null)
      setOpening(null)
    }
  }

  const runSearch = useCallback(async (raw: string): Promise<void> => {
    if (raw.trim() === '') return
    const id = ++seqRef.current
    setPhase('searching')
    try {
      const res = await api.search.query(raw, { limit: SEARCH_LIMIT })
      if (id !== seqRef.current) return // 已被更新的查询取代
      setHits(res)
      setPhase('done')
    } catch (cause) {
      if (id !== seqRef.current) return
      setHits([])
      setPhase('error')
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [])

  // 输入防抖自动检索:清空输入 → 立即复位空闲态(复位在定时器回调里做,不在 effect 体同步 setState)
  useEffect(() => {
    if (!open) return
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current)
      debounceRef.current = null
    }
    const delay = query.trim() === '' ? 0 : SEARCH_DEBOUNCE_MS
    debounceRef.current = window.setTimeout(() => {
      debounceRef.current = null
      if (query.trim() === '') {
        seqRef.current += 1
        setHits([])
        setPhase('idle')
        setError(null)
        return
      }
      void runSearch(query)
    }, delay)
    return () => {
      if (debounceRef.current !== null) {
        window.clearTimeout(debounceRef.current)
        debounceRef.current = null
      }
    }
  }, [open, query, runSearch])

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current)
      debounceRef.current = null
    }
    void runSearch(query)
  }

  // 结果按书分组(命中已按相关度/书·章排序,组间保序)
  const groups = useMemo(() => {
    const map = new Map<string, { bookTitle: string; items: SearchHit[] }>()
    for (const h of hits) {
      let g = map.get(h.bookId)
      if (!g) {
        g = { bookTitle: h.bookTitle, items: [] }
        map.set(h.bookId, g)
      }
      g.items.push(h)
    }
    return [...map.values()]
  }, [hits])

  const openHit = async (hit: SearchHit): Promise<void> => {
    if (opening !== null) return
    const chapterId = chapterIdOf(hit.sortKey, hit.chapterTitle)
    setOpening(chapterId)
    try {
      const ok = await onOpenHit(hit.bookId, chapterId)
      if (ok) onClose()
      else setError('未能打开该章节(存在未保存的修改,请先处理后再试)')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setOpening(null)
    }
  }

  if (!open) return null

  const statusLine = (): React.JSX.Element | null => {
    if (phase === 'searching') return <div className="search-status">检索中…</div>
    if (phase === 'error')
      return (
        <div className="form-error search-error" role="alert">
          {error ?? '检索失败'}
        </div>
      )
    if (phase === 'done' && hits.length === 0)
      return <div className="search-status">未找到与「{query.trim()}」相关的章节</div>
    if (phase === 'done')
      return <div className="search-status">找到 {hits.length} 处命中,点击可打开对应章节</div>
    return (
      <div className="search-status search-status-dim">输入关键词,检索全部书的章节正文与标题</div>
    )
  }

  return (
    <div
      className="modal-overlay"
      onClick={(event) => {
        if (event.target === event.currentTarget && opening === null) onClose()
      }}
    >
      <div className="modal-card search-card" role="dialog" aria-modal="true" aria-label="书库搜索">
        <h2 className="modal-title search-title">书库搜索</h2>
        <form className="search-form" onSubmit={submit}>
          <input
            className="form-input search-input"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="输入关键词,检索全部书的章节正文与标题"
            autoFocus
            disabled={opening !== null}
          />
        </form>

        {statusLine()}

        {groups.length > 0 ? (
          <ul className="search-results">
            {groups.map((g) => (
              <li key={g.items[0].bookId} className="search-group">
                <div className="search-group-title">《{g.bookTitle}》</div>
                <ul className="search-group-list">
                  {g.items.map((hit) => {
                    const chapterId = chapterIdOf(hit.sortKey, hit.chapterTitle)
                    const busy = opening === chapterId
                    return (
                      <li key={chapterId} className="search-hit-wrap">
                        <button
                          type="button"
                          className="search-hit"
                          disabled={opening !== null}
                          onClick={() => void openHit(hit)}
                        >
                          <span className="search-hit-head">
                            <span className="search-hit-chapter">
                              {hit.sortKey} · {hit.chapterTitle}
                            </span>
                            {busy ? <span className="search-hit-open">打开中…</span> : null}
                          </span>
                          {hit.snippet !== '' ? (
                            <span className="search-hit-snippet">
                              <Snippet text={hit.snippet} keyword={query} />
                            </span>
                          ) : null}
                        </button>
                      </li>
                    )
                  })}
                </ul>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  )
}

export default SearchDialog
