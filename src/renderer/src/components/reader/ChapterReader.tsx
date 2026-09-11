import type { ReactNode } from 'react'
import Preview from '../Preview'

/**
 * 导演台 · 正文只读阅读视图(M1.5 Task 9 收口①:从 ReviewPoint 拆出)。
 * 纯展示:章节身份(第 N 章/标题/字数/自检徽标/自审提示)+ 居中只读正文(marked Preview)。
 * 右上操作区(✎编辑/保存/取消)由编排壳经 actions 槽注入 —— 本组件自身零交互逻辑,职责单一。
 */
export interface ChapterReaderProps {
  /** 三位 sortKey(如 '001'),用于渲染「第 N 章」;空则不渲染编号。 */
  sortKey: string | null
  chapterTitle: string | null
  wordCount: number
  /** write 自检结果;null = 非引擎生成(断点恢复正文,无自检信息)。 */
  selfCheckPass: boolean | null
  issues: string[]
  markdown: string
  /** 头部右侧操作区(编辑/保存/取消等由父注入)。 */
  actions?: ReactNode
}

function chapterLabel(key: string | null): string {
  if (key === null) return ''
  const n = Number.parseInt(key, 10)
  return Number.isNaN(n) ? key : `第 ${n} 章`
}

export default function ChapterReader({
  sortKey,
  chapterTitle,
  wordCount,
  selfCheckPass,
  issues,
  markdown,
  actions
}: ChapterReaderProps): React.JSX.Element {
  return (
    <>
      <header className="rp-reader-head">
        <div className="rp-reader-id">
          <span className="rp-chap-num">{chapterLabel(sortKey)}</span>
          {chapterTitle !== null && chapterTitle !== '' ? (
            <span className="rp-reader-title">{chapterTitle}</span>
          ) : null}
          <span className="rp-wc">字数 {wordCount}</span>
          {selfCheckPass !== null ? (
            selfCheckPass ? (
              <span className="rp-pass">自审通过</span>
            ) : (
              <span className="rp-issue">自审未通过</span>
            )
          ) : null}
        </div>
        {actions !== undefined ? <div className="rp-reader-ops">{actions}</div> : null}
      </header>

      {issues.length > 0 ? (
        <p className="rp-issue-text" role="alert">
          自审提示:{issues.join(';')}
        </p>
      ) : null}

      <div className="rp-preview">
        <Preview markdown={markdown} />
      </div>
    </>
  )
}
