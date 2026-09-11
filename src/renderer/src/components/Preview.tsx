import { useMemo } from 'react'
import { marked } from 'marked'
import DOMPurify from 'dompurify'

interface PreviewProps {
  markdown: string
}

/**
 * 只读 Markdown 预览:marked 渲染 → DOMPurify 消毒 → innerHTML。
 * 输入来自本人草稿,DOMPurify 作纵深防御(配合 index.html 的 CSP script-src 'self')。
 * marked v18 下显式 async:false,保证同步返回 string。
 */
function Preview({ markdown }: PreviewProps): React.JSX.Element {
  const html = useMemo(() => {
    // gfm 表格/删除线;breaks 让硬换行即 <br>(贴近写作习惯的分段)
    const raw = marked.parse(markdown, { async: false, gfm: true, breaks: true })
    return DOMPurify.sanitize(raw, { USE_PROFILES: { html: true } })
  }, [markdown])

  return (
    <div className="preview-scroll" role="document" aria-label="Markdown 预览">
      <article className="md-body" dangerouslySetInnerHTML={{ __html: html }} />
    </div>
  )
}

export default Preview
