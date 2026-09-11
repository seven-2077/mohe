// 片段关键词加亮的纯函数(M2b Task 2:indexer 返回纯文本 snippet,UI 端负责加亮)。
// 与主进程查询归一口径一致:关键词先去掉全部空白再匹配(拉丁大小写不敏感,与
// FTS5 trigram 默认 case_sensitive=0 及 SQLite LIKE 的 ASCII 大小写不敏感对齐)。
// 组件把返回段映射为 <mark>/普通文本即可(本文件保持纯 TS,不产 JSX)。

/** 正则特殊字符转义(把用户输入当字面量用)。 */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 加亮片段段:命中段 hit=true;普通段 hit=false。 */
export interface HighlightSeg {
  text: string
  hit: boolean
}

/** 按关键词把文本切成 [普通段, 命中段, …];关键词为空/无命中 → 单普通段。 */
export function splitHighlight(text: string, keyword: string): HighlightSeg[] {
  const key = keyword.replace(/\s+/g, '')
  if (key === '' || text === '') return [{ text, hit: false }]
  const re = new RegExp(escapeRegExp(key), 'gi')
  const out: HighlightSeg[] = []
  let last = 0
  for (const m of text.matchAll(re)) {
    const idx = m.index
    if (idx > last) out.push({ text: text.slice(last, idx), hit: false })
    out.push({ text: m[0], hit: true })
    last = idx + m[0].length
  }
  if (last < text.length) out.push({ text: text.slice(last), hit: false })
  if (out.length === 0) out.push({ text, hit: false })
  return out
}
