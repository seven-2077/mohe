import { describe, expect, it } from 'vitest'
import {
  appendAiChunk,
  applyAiText,
  emptyAiDraft,
  finishAiRun,
  keepPartialAsDraft,
  rangeStillValid,
  readTextareaSelection,
  startAiRun
} from '../aiWriter'

describe('aiWriter 状态机', () => {
  it('emptyAiDraft 初始为 idle/空缓冲', () => {
    const s = emptyAiDraft()
    expect(s.phase).toBe('idle')
    expect(s.buffer).toBe('')
    expect(s.action).toBeNull()
  })

  it('startAiRun 进入 running 并清空旧结果', () => {
    const s = startAiRun('continue')
    expect(s).toEqual({
      phase: 'running',
      action: 'continue',
      buffer: '',
      error: null,
      note: null
    })
  })

  it('appendAiChunk 仅 running 态追加,其余态不改动', () => {
    const running = appendAiChunk(startAiRun('continue'), '他推开门。')
    expect(appendAiChunk(running, '风灌进来。').buffer).toBe('他推开门。风灌进来。')
    const idle = appendAiChunk(emptyAiDraft(), 'x')
    expect(idle.buffer).toBe('')
  })

  it('挂账2-①:done ok 但 fullText 空 → failed「AI 未返回内容」,不可采纳', () => {
    const s = finishAiRun(startAiRun('polish'), { ok: true, fullText: '   ' })
    expect(s.phase).toBe('failed')
    expect(s.error).toContain('AI 未返回内容')
    expect(s.buffer).toBe('')
  })

  it('done ok 且 fullText 非空 → ready,缓冲为 trim 后全文', () => {
    const s = finishAiRun(startAiRun('continue'), { ok: true, fullText: '\n续写内容。\n' })
    expect(s.phase).toBe('ready')
    expect(s.buffer).toBe('续写内容。')
    expect(s.error).toBeNull()
  })

  it('挂账2-②:done 失败带 fullText → failed 保留半成品', () => {
    const s = finishAiRun(startAiRun('continue'), {
      ok: false,
      error: '上游连接中断',
      fullText: '只写到一半'
    })
    expect(s.phase).toBe('failed')
    expect(s.error).toBe('上游连接中断')
    expect(s.buffer).toBe('只写到一半')
  })

  it('done 失败且无内容 → failed 无缓冲(不提供保留)', () => {
    const s = finishAiRun(startAiRun('polish'), { ok: false, error: '401 鉴权失败', fullText: '' })
    expect(s.phase).toBe('failed')
    expect(s.buffer).toBe('')
    expect(s.error).toBe('401 鉴权失败')
  })

  it('非 running 态收到 done 不改动(过期事件防护)', () => {
    const s = finishAiRun(emptyAiDraft(), { ok: true, fullText: 'x' })
    expect(s.phase).toBe('idle')
  })

  it('keepPartialAsDraft:failed 带半成品 → ready + 提示', () => {
    const failed = finishAiRun(startAiRun('continue'), {
      ok: false,
      error: '已取消',
      fullText: '半截正文'
    })
    const ready = keepPartialAsDraft(failed)
    expect(ready.phase).toBe('ready')
    expect(ready.buffer).toBe('半截正文')
    expect(ready.note).toContain('保留')
    expect(ready.error).toBeNull()
  })

  it('keepPartialAsDraft:无半成品的 failed 不转换', () => {
    const failed = finishAiRun(startAiRun('polish'), { ok: false, error: '网络错误' })
    expect(keepPartialAsDraft(failed).phase).toBe('failed')
  })
})

describe('aiWriter 采纳应用规则(applyAiText)', () => {
  it('continue = 追加到章末,空白收敛 + 单个空行衔接', () => {
    const out = applyAiText({
      action: 'continue',
      buffer: '\n新的段落。',
      content: '第一章内容\n\n',
      range: null
    })
    expect(out).toBe('第一章内容\n\n新的段落。')
  })

  it('continue 空章直接输出(trim 后)', () => {
    const out = applyAiText({ action: 'continue', buffer: ' 首段。\n', content: '', range: null })
    expect(out).toBe('首段。')
  })

  it('polish = 替换整章(trim 两侧)', () => {
    const out = applyAiText({
      action: 'polish',
      buffer: '\n润色后的整章。\n',
      content: '旧章内容',
      range: null
    })
    expect(out).toBe('润色后的整章。')
  })

  it('rewrite = 占位替换选中片段,上下文原样保留', () => {
    const out = applyAiText({
      action: 'rewrite',
      buffer: '新句子',
      content: '开头。旧句子。结尾。',
      range: { start: 3, end: 6, text: '旧句子' }
    })
    expect(out).toBe('开头。新句子。结尾。')
  })

  it('expand(带选区)同样按选区占位替换', () => {
    const out = applyAiText({
      action: 'expand',
      buffer: '更丰满的描写',
      content: '前段。被扩写段。后段。',
      range: { start: 3, end: 7, text: '被扩写段' }
    })
    expect(out).toBe('前段。更丰满的描写。后段。')
  })

  it('expand(整章) = 替换整章', () => {
    const out = applyAiText({ action: 'expand', buffer: '扩写后全文', content: '旧', range: null })
    expect(out).toBe('扩写后全文')
  })

  it('rangeStillValid:选区原文未变为 true,内容被改/前插位移为 false', () => {
    const range = { start: 3, end: 6, text: '旧句子' }
    expect(rangeStillValid('开头。旧句子。结尾。', range)).toBe(true)
    expect(rangeStillValid('开头。新句子。结尾。', range)).toBe(false) // 选区被改
    // 选区之后的内容增删不影响 [start,end),替换仍安全
    expect(rangeStillValid('开头。旧句子。', range)).toBe(true)
    expect(rangeStillValid('x开头。旧句子。结尾。', range)).toBe(false) // 选区前插入 → 位移
  })
})

describe('aiWriter 选区读取', () => {
  it('读非空选中(start<end 且有内容)', () => {
    const el = { value: '你好世界', selectionStart: 0, selectionEnd: 2 }
    expect(readTextareaSelection(el)).toEqual({ start: 0, end: 2, text: '你好' })
  })

  it('空选区 / 纯空白选区 / null / 反向索引 → null', () => {
    expect(readTextareaSelection(null)).toBeNull()
    expect(readTextareaSelection({ value: 'abc', selectionStart: 1, selectionEnd: 1 })).toBeNull()
    expect(readTextareaSelection({ value: '  ', selectionStart: 0, selectionEnd: 2 })).toBeNull()
    expect(readTextareaSelection({ value: 'abc', selectionStart: 3, selectionEnd: 1 })).toBeNull()
  })
})
