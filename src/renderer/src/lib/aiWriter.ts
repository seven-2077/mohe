// AI 写作会话的纯逻辑(渲染层 Task 8):草稿缓冲状态机 + 采纳时的正文应用规则。
//
// 设计说明:
// - 本文件禁止依赖 DOM/Electron/React(window.api 由 useLibrary 负责调用),只做纯函数变换,
//   便于单测与后续复用;读取选区用结构化最小参数类型(不引用 HTMLTextAreaElement,保持 node 可测)。
// - 状态机承接 Task 6 note(挂账 2)两种边界:
//   ① done { ok:true, fullText:'' } → 空稿:置 failed「AI 未返回内容」,不提供采纳;
//   ② done { ok:false, fullText:部分 }(流中出错/取消)→ 置 failed 且保留 buffer,
//     由 UI 询问「是否保留已生成部分?」——选保留后经 keepPartialAsDraft 转 ready 供采纳。
// - 采纳应用(applyAiText)确定策略:
//   continue = 追加到章末(正文尾部空白收敛 + 单个空行衔接);
//   polish / expand(整章) = 替换整章;
//   rewrite / expand(带选中) = 「占位替换法」:请求只携带选中片段,AI 只回该片段本身,
//   采纳时用输出精确替换选区 [start,end),上下文原样保留;替换前由 rangeStillValid 校验
//   选区原文未变(用户生成期间改动过且恰好改到选区 → 拒绝替换,提示重新生成)。
// - 追加/替换内容统一 trim 两侧(模型常见首尾多余空行),保证落盘内容整洁。
export type AiActionName = 'continue' | 'expand' | 'polish' | 'rewrite'

/** 编辑器选区快照:start/end 为 textarea.selectionStart/End(UTF-16 码元位,与 slice 一致)。 */
export interface AiRange {
  start: number
  end: number
  text: string
}

export type AiPhase = 'idle' | 'running' | 'failed' | 'ready'

/** AI 草稿区视图状态(useLibrary 持有,ContextPanel 只读渲染)。 */
export interface AiDraftState {
  phase: AiPhase
  /** 最近一次(或进行中)动作;idle 时为 null */
  action: AiActionName | null
  /** 已产出的文本(流式累计 / 结束结果) */
  buffer: string
  /** failed 态红色原因(空稿/取消/网络错误等);其余态为 null */
  error: string | null
  /** ready 态可选提示(如「已保留中断前的部分内容」);其余态为 null */
  note: string | null
}

export const emptyAiDraft = (): AiDraftState => ({
  phase: 'idle',
  action: null,
  buffer: '',
  error: null,
  note: null
})

/** 开始一次动作:清空旧结果进入 running。 */
export const startAiRun = (action: AiActionName): AiDraftState => ({
  phase: 'running',
  action,
  buffer: '',
  error: null,
  note: null
})

/** 流式分块追加(running 态外不改动)。 */
export const appendAiChunk = (s: AiDraftState, text: string): AiDraftState =>
  s.phase === 'running' ? { ...s, buffer: s.buffer + text } : s

/** 仅对「有内容的部分」提示语:部分内容需用户确认保留。 */
const PARTIAL_NOTE = '已保留中断前的部分内容,请检查完整性后再采纳。'

/**
 * ai:done 收尾(running 态外不改动)。挂账 2 处理见文件头注释。
 * fullText 为空串视为空稿(即便 ok),统一置 failed,不提供采纳。
 */
export function finishAiRun(
  s: AiDraftState,
  done: { ok: boolean; error?: string | null; fullText?: string | null }
): AiDraftState {
  if (s.phase !== 'running') return s
  const full = done.fullText ?? ''
  const action = s.action
  if (done.ok) {
    if (full.trim() === '') {
      return {
        phase: 'failed',
        action,
        buffer: '',
        error: 'AI 未返回内容,请调整要求后重试',
        note: null
      }
    }
    return { phase: 'ready', action, buffer: full.trim(), error: null, note: null }
  }
  const reason = done.error ?? '生成失败'
  if (full.trim() === '') {
    return { phase: 'failed', action, buffer: '', error: reason, note: null }
  }
  // 半成品:保留全文,由 UI 决定保留为草稿或丢弃
  return { phase: 'failed', action, buffer: full.trim(), error: reason, note: null }
}

/** 用户选择「保留为草稿」:中断的 half 转 ready,可走采纳/放弃。 */
export function keepPartialAsDraft(s: AiDraftState): AiDraftState {
  if (s.phase !== 'failed' || s.buffer.trim() === '') return s
  return { phase: 'ready', action: s.action, buffer: s.buffer, error: null, note: PARTIAL_NOTE }
}

/** 采纳:把 AI 输出按动作/选区应用到编辑器当前正文(纯函数)。 */
export function applyAiText(opts: {
  action: AiActionName
  buffer: string
  content: string
  range: AiRange | null
}): string {
  const tail = opts.buffer.trim()
  if (opts.range !== null) {
    // 占位替换:精确替换 [start,end),选区上下文原样保留
    return opts.content.slice(0, opts.range.start) + tail + opts.content.slice(opts.range.end)
  }
  if (opts.action === 'continue') {
    const base = opts.content.replace(/\s+$/, '')
    if (base === '') return tail
    return `${base}\n\n${tail}`
  }
  // polish / expand(整章) = 替换整章
  return tail
}

/** 校验:编辑器最新正文在 [start,end) 处的原文仍是发起生成时的选区(防止错位替换)。 */
export function rangeStillValid(content: string, range: AiRange): boolean {
  if (range.start < 0 || range.end < range.start) return false
  return content.slice(range.start, range.end) === range.text
}

/**
 * 从 textarea 读当前选区(最小结构类型,便于纯函数单测;start===end 或无文本视为无选区)。
 * 渲染层调用处保证元素仍挂载(预览模式/切章时 textarea 卸载 → 传 null)。
 */
export function readTextareaSelection(
  el: { value: string; selectionStart: number; selectionEnd: number } | null
): AiRange | null {
  if (el === null) return null
  const start = el.selectionStart
  const end = el.selectionEnd
  if (start < 0 || end < start) return null
  if (start === end) return null
  const text = el.value.slice(start, end)
  if (text.trim() === '') return null
  return { start, end, text }
}
