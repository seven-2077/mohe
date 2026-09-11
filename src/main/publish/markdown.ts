// 简易 Markdown → HTML 转换器(M3 Task 2,**零新增依赖**)。
//
// 取舍(计划 Task 2 把这一步留给实施者定夺,这里采纳「自研简易转换器」):
// 1) 发布物是「只读站点」,正文排版只需要 标题 / 段落 / 强调 / 引用 / 分隔线 这几样
//    (小说章节正文 + 少量小标题),完整 CommonMark 的列表/表格/链接/图片/内联 HTML
//    对本书是安全面而不是收益;
// 2) 安全上要的是**白名单式输出**:任何输入都不可能产出我们没写出来的标签。
//    `marked` 默认放行内联 HTML(`<script>` 会原样进 DOM),要用它就必须再叠一层 sanitize,
//    而本模块的保证是结构性的 ——「**先把整段文本 HTML 转义,再在已转义文本上识别标记**」:
//    输入里的 `<` 在第一步就变成了 `&lt;`,输出里出现的每一个 `<` 都只可能来自本文件那几个常量标签。
//    因此正文含 `<script>alert(1)</script>`、`<img onerror=...>` 之类只会被显示为文本;
// 3) **不要把渲染层的 DOM 依赖链拉进主进程**:`marked` 确实已在依赖里,但它只被 renderer
//    (Preview.tsx)用于浏览器侧预览,主进程 bundle 目前不含它;若在主进程用它,还得再配一层
//    sanitize —— 而 renderer 那层消毒用的是 DOMPurify(**需要 DOM**,主进程没有),等于要么引入
//    新依赖、要么手写 sanitize,都不比自研这 150 行简单。
//    「零新增依赖」是这条取舍的**结果**,不是理由本身。
//
// 支持范围(超出范围的内容按纯文本原样输出,不报错、不吞字):
//   `#`~`###` 标题 · 空行分段 · `**粗体**` · `*斜体*` · 行内 `` `code` `` · `>` 引用 · `---` 分隔线
// 有意不支持(见报告「担忧」):列表 / 表格 / 链接 / 图片 / 代码块 / 嵌套引用 / `####` 及以上标题。
// 已知限制:强调与行内代码必须**在同一行内闭合**(正则不跨换行),跨行写法按原样文本输出。
//
// 唯一一处「转义在前」的代价:引用标记 `>` 在转义后是 `&gt;`,故块级识别用的是 `&gt;`
// (见 QUOTE_LINE_RE)。这是刻意的 —— 宁可识别口径里多一个实体,也不把原始 `<`/`>` 留在流程里。

/** 行内代码:反引号包裹、且不跨换行(内容不再做强调解析)。 */
const CODE_SPAN_RE = /`([^`\n]+)`/
/** 粗体:`**x**`(不跨换行)。 */
const BOLD_RE = /\*\*([^*\n]+)\*\*/g
/** 斜体:`*x*`(不跨换行)。 */
const ITALIC_RE = /\*([^*\n]+)\*/g
/** 标题行:`#`~`###` + 至少一个空白 + 内容(缺内容或 `####` 及以上都不算标题,按段落处理)。 */
const HEADING_RE = /^(#{1,3})\s+(.+?)\s*$/
/** 分隔线:整行 3 个及以上连字符(`-`/空白外无其他字符)。 */
const HR_RE = /^-{3,}$/
/** 引用行:转义后的 `>`(`&gt;`)+ 可选一个空格 + 余下内容。 */
const QUOTE_LINE_RE = /^&gt;\s?(.*)$/

/**
 * HTML 转义(文本与属性值共用,故单引号也转)。
 * `&` 必须**最先**替换,否则会把后面刚生成的实体二次转义(`<` → `&lt;` → `&amp;lt;`)。
 */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * escapeHtml 的逆(只解本模块产出的那 5 个实体);用于把章节页里转义过的 meta 内容读回原名。
 * 顺序与 escapeHtml 相反:**`&amp;` 最后解** —— 否则 `&amp;lt;`(作者真的写了 `&lt;` 这四个字符)
 * 会被解成 `<`,与转义前的原文不符。
 */
export function unescapeHtml(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
}

/**
 * 行内解析(入参必须是**已转义**文本):
 * 先切出行内代码段(其内容原样进 `<code>`,不再解析强调),余下文本再做 `**粗体**` → `*斜体*`。
 * 先粗体后斜体:`***x***` 会得到 `<em><strong>x</strong></em>`(先生成的标签里没有 `*`,不会被二次命中);
 * 不闭合的标记(如单写 `**粗体`)保持字面文本,不报错、不吞字。
 */
export function renderInline(escaped: string): string {
  return escaped
    .split(CODE_SPAN_RE)
    .map((part, i) =>
      i % 2 === 1
        ? `<code>${part}</code>`
        : part.replace(BOLD_RE, '<strong>$1</strong>').replace(ITALIC_RE, '<em>$1</em>')
    )
    .join('')
}

/** 一组「物理行」→ 段落内 HTML:逐行行内解析,行间换行渲染为 `<br />`(保留作者手动换行)。 */
function linesToInline(lines: string[]): string {
  return lines.map(renderInline).join('<br />')
}

/** 引用块内核:连续引用行按「空引用行(`>`)」分段,每段一个 `<p>`;全空则不留残段。 */
function renderQuote(quoteLines: string[]): string {
  const runs: string[][] = []
  let run: string[] = []
  for (const line of quoteLines) {
    if (line.trim() === '') {
      if (run.length > 0) runs.push(run)
      run = []
    } else {
      run.push(line)
    }
  }
  if (run.length > 0) runs.push(run)
  if (runs.length === 0) return ''
  return `<blockquote>${runs.map((r) => `<p>${linesToInline(r)}</p>`).join('')}</blockquote>`
}

/**
 * 块级解析:把 Markdown 正文渲染成 HTML 片段(不含 `<p>` 之外的外层容器;调用方负责包 `.chapter-body`)。
 * 输入**先整体转义**(见文件头「白名单式输出」),再按行识别块级标记;空行结束当前段落 / 引用块。
 * 段落内换行渲染为 `<br />`:`空行分段`是 Markdown 的口径,但中文小说常以单换行分段,
 * 保留手动换行比按软换行合并成一大段更贴近作者意图(手机阅读时也不会糊成一团)。
 */
export function renderMarkdown(md: string): string {
  const out: string[] = []
  let para: string[] = []
  let quote: string[] = []

  const flushPara = (): void => {
    if (para.length === 0) return
    out.push(`<p>${linesToInline(para)}</p>`)
    para = []
  }
  const flushQuote = (): void => {
    if (quote.length === 0) return
    const html = renderQuote(quote)
    if (html !== '') out.push(html)
    quote = []
  }
  const flushAll = (): void => {
    flushPara()
    flushQuote()
  }

  for (const raw of escapeHtml(md).split(/\r\n|\r|\n/)) {
    const line = raw.trimEnd()
    if (line.trim() === '') {
      flushAll()
      continue
    }
    if (HR_RE.test(line)) {
      flushAll()
      out.push('<hr />')
      continue
    }
    const heading = HEADING_RE.exec(line)
    if (heading !== null) {
      flushAll()
      const level = heading[1].length
      out.push(`<h${level}>${renderInline(heading[2])}</h${level}>`)
      continue
    }
    const quoted = QUOTE_LINE_RE.exec(line)
    if (quoted !== null) {
      flushPara()
      quote.push(quoted[1])
      continue
    }
    // 普通行:段落内(引用块已被上一行/空行结束,这里只需确保引用已收尾)
    if (quote.length > 0) flushQuote()
    para.push(line)
  }
  flushAll()
  return out.join('\n')
}
