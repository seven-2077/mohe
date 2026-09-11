/** 导演台 · 正文直接编辑框(M1.5 Task 9 收口①拆分出的职责单一小组件)。
 * 受控展示:文本由编排壳持有(脏稿判定 editText !== body 需跨组件比较,单一来源在壳),
 * 本组件只负责 textarea 渲染 + 字数统计 + 保存态状态行(复用 T8 原 .rp-edit* 样式)。 */
export interface EditBoxProps {
  value: string
  saveState: 'idle' | 'saving' | 'saved' | 'error'
  savedLabel: string | null
  onValueChange: (v: string) => void
}

/** 与领域层同规则的字数统计(非空白字符数,中文按字)。 */
function countChars(text: string): number {
  return Array.from(text.replace(/\s/g, '')).length
}

export default function EditBox({
  value,
  saveState,
  savedLabel,
  onValueChange
}: EditBoxProps): React.JSX.Element {
  const saveText = ((): string => {
    if (saveState === 'saving') return '保存中…'
    if (saveState === 'saved') return `已保存 ${savedLabel ?? ''}`
    if (saveState === 'error') return '保存失败,请重试'
    return '尚未保存'
  })()

  return (
    <div className="rp-edit-wrap">
      <textarea
        className="rp-edit"
        value={value}
        spellCheck={false}
        onChange={(event) => onValueChange(event.target.value)}
      />
      <div className="rp-edit-bar">
        <span className="rp-edit-count">字数 {countChars(value)}</span>
        <span className={'rp-edit-save' + (saveState === 'error' ? ' err' : '')}>{saveText}</span>
      </div>
    </div>
  )
}
