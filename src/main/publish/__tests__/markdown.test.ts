// publish/markdown.ts 单测(M3 Task 2):自研 Markdown→HTML 转换器 + HTML 转义。
//
// 覆盖:
// - escapeHtml:`&` 最先替换(不会二次转义出 `&amp;lt;`)、`< > " '` 全覆盖、与 unescapeHtml 互逆
//   (`&amp;` **最后**解,`&amp;lt;` 必须解回 `&lt;` 而不是 `<`);
// - 块级:`#`/`##`/`###` 标题(`####` 及以上按段落)、空行分段、段落内换行 → `<br />`、
//   `---` 分隔线、`>` 引用(连续行合并为一块、空引用行分段、引用后回正文段落)、
//   空行/纯空白/CRLF 不产生空标签;
// - 行内:`**粗体**`、`*斜体*`、`***两者***`(嵌套正确)、行内 `` `code` ``(内容不再解析强调)、
//   未闭合标记保持字面文本;
// - **XSS**:`<script>alert(1)</script>`、`<img src=x onerror=...>`、`&`/`<` 正文一律转义为文本,
//   且输出里出现的每个 `<` 都只能来自标签白名单(逐标签断言)。
import { describe, expect, it } from 'vitest'
import { escapeHtml, renderInline, renderMarkdown, unescapeHtml } from '../markdown'

/** 输出里允许出现的标签(白名单);任何不在其中的 `<...>` 都算越权标签。 */
const ALLOWED_TAG_RE = /^<\/?(?:p|br|h1|h2|h3|strong|em|code|blockquote|hr)\s*\/?>$/

/** 断言:输出中的每一个标签都在白名单内(结构性防注入;比逐例断言更硬)。 */
function expectOnlyWhitelistedTags(html: string): void {
  const tags = html.match(/<[^>]*>/g) ?? []
  for (const tag of tags) expect(tag).toMatch(ALLOWED_TAG_RE)
  // 反向确认:不存在「有 `<` 却没被上面的标签正则捞到」的情况
  expect((html.match(/</g) ?? []).length).toBe(tags.length)
}

describe('escapeHtml / unescapeHtml', () => {
  it('转义 < > & " \'', () => {
    expect(escapeHtml(`<a href="x">A & B</a>'`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;A &amp; B&lt;/a&gt;&#39;'
    )
  })

  it('& 最先替换:已转义文本再转义不会退化成实体', () => {
    expect(escapeHtml('&lt;')).toBe('&amp;lt;')
  })

  it('与 unescapeHtml 互逆(&amp; 最后解)', () => {
    const raw = `A & B < C > D "E" 'F' &lt; &amp;`
    expect(unescapeHtml(escapeHtml(raw))).toBe(raw)
    // 关键区分:作者真的写了 &lt; 这四个字符 → 解回来仍是 &lt;
    expect(unescapeHtml(escapeHtml('&lt;'))).toBe('&lt;')
  })
})

describe('renderMarkdown:块级', () => {
  it('# / ## / ### 标题;#### 及以上按段落', () => {
    expect(renderMarkdown('# 一')).toBe('<h1>一</h1>')
    expect(renderMarkdown('## 二')).toBe('<h2>二</h2>')
    expect(renderMarkdown('### 三')).toBe('<h3>三</h3>')
    expect(renderMarkdown('#### 四')).toBe('<p>#### 四</p>')
    expect(renderMarkdown('#无空格')).toBe('<p>#无空格</p>')
  })

  it('空行分段:两段两个 <p>,段间空行不产生空标签', () => {
    expect(renderMarkdown('第一段\n\n\n第二段')).toBe('<p>第一段</p>\n<p>第二段</p>')
  })

  it('段落内换行 → <br />(保留作者手动换行)', () => {
    expect(renderMarkdown('上行\n下行')).toBe('<p>上行<br />下行</p>')
  })

  it('--- 成行 = 分隔线(两连字符不算)', () => {
    expect(renderMarkdown('正文\n\n---\n\n后续')).toBe('<p>正文</p>\n<hr />\n<p>后续</p>')
    expect(renderMarkdown('--')).toBe('<p>--</p>')
  })

  it('> 引用:连续行合并为一块', () => {
    expect(renderMarkdown('> 一\n> 二')).toBe('<blockquote><p>一<br />二</p></blockquote>')
  })

  it('> 引用:空引用行分段;引用结束后回正文段落', () => {
    expect(renderMarkdown('> 一\n>\n> 二')).toBe('<blockquote><p>一</p><p>二</p></blockquote>')
    expect(renderMarkdown('> 引\n正文')).toBe('<blockquote><p>引</p></blockquote>\n<p>正文</p>')
  })

  it('标题里的强调照样解析', () => {
    expect(renderMarkdown('# **粗**标题')).toBe('<h1><strong>粗</strong>标题</h1>')
  })

  it('空输入 / 纯空白 / CRLF', () => {
    expect(renderMarkdown('')).toBe('')
    expect(renderMarkdown('   \n\n  \n')).toBe('')
    expect(renderMarkdown('# 标题\r\n\r\n正文')).toBe('<h1>标题</h1>\n<p>正文</p>')
  })
})

describe('renderInline', () => {
  it('**粗体** / *斜体* / ***两者***(嵌套正确)', () => {
    expect(renderInline('**粗**')).toBe('<strong>粗</strong>')
    expect(renderInline('*斜*')).toBe('<em>斜</em>')
    expect(renderInline('***双***')).toBe('<em><strong>双</strong></em>')
  })

  it('`code` 内容不再解析强调', () => {
    expect(renderInline('`a**b**`')).toBe('<code>a**b**</code>')
    expect(renderInline('前 `x` 后')).toBe('前 <code>x</code> 后')
  })

  it('未闭合标记保持字面文本', () => {
    expect(renderInline('**粗')).toBe('**粗')
    expect(renderInline('落单 ` 反引号')).toBe('落单 ` 反引号')
  })

  it('强调不跨行(已知限制:单行内闭合)', () => {
    expect(renderInline('**粗\n体**')).toBe('**粗\n体**')
  })
})

describe('安全:XSS 与转义口径', () => {
  it('<script>alert(1)</script> 被转义为文本,输出里没有真的 script 标签', () => {
    const html = renderMarkdown('<script>alert(1)</script>')
    expect(html).toBe('<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>')
    expect(html).not.toContain('<script')
    expectOnlyWhitelistedTags(html)
  })

  it('带事件属性的 img 同样只是文本', () => {
    const html = renderMarkdown('<img src=x onerror="alert(1)">')
    expect(html).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;')
    expect(html).not.toContain('<img')
    expectOnlyWhitelistedTags(html)
  })

  it('正文里的 & 与 < 一律转义', () => {
    expect(renderMarkdown('A & B < C')).toBe('<p>A &amp; B &lt; C</p>')
  })

  it('转义先于标记识别:标记符号包着的 HTML 也只进 <code>', () => {
    expect(renderMarkdown('`<b>粗</b>`')).toBe('<p><code>&lt;b&gt;粗&lt;/b&gt;</code></p>')
  })

  it('混合输入:标题/引用/强调/正文的全部标签都在白名单内', () => {
    const html = renderMarkdown(
      '# 标题 <b>\n\n正文 & <i>斜</i>\n\n> 引 <script>\n\n---\n\n**粗** *斜* `码`'
    )
    expectOnlyWhitelistedTags(html)
    expect(html).not.toContain('<b>')
    expect(html).not.toContain('<i>')
    expect(html).not.toContain('<script')
  })
})
