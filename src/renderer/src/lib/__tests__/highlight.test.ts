import { describe, expect, it } from 'vitest'
import { escapeRegExp, splitHighlight } from '../highlight'

describe('splitHighlight(M2b 搜索片段加亮)', () => {
  it('普通文本 + 单次命中', () => {
    expect(splitHighlight('风雪夜少年剑客入城', '少年剑客')).toEqual([
      { text: '风雪夜', hit: false },
      { text: '少年剑客', hit: true },
      { text: '入城', hit: false }
    ])
  })
  it('多处命中全部切出', () => {
    expect(splitHighlight('少年剑客走了,少年剑客又来了', '少年剑客')).toEqual([
      { text: '少年剑客', hit: true },
      { text: '走了,', hit: false },
      { text: '少年剑客', hit: true },
      { text: '又来了', hit: false }
    ])
  })
  it('关键词去空白后匹配(与主进程归一一致)', () => {
    expect(splitHighlight('少年剑客传', '少年 剑客')).toEqual([
      { text: '少年剑客', hit: true },
      { text: '传', hit: false }
    ])
  })
  it('拉丁大小写不敏感', () => {
    expect(splitHighlight('The Quick Fox', 'quick')).toEqual([
      { text: 'The ', hit: false },
      { text: 'Quick', hit: true },
      { text: ' Fox', hit: false }
    ])
  })
  it('关键词含正则特殊字符按字面量匹配', () => {
    expect(splitHighlight('价格 a+b 与 a-b', 'a+b')).toEqual([
      { text: '价格 ', hit: false },
      { text: 'a+b', hit: true },
      { text: ' 与 a-b', hit: false }
    ])
  })
  it('空关键词/空文本/无命中 → 单普通段', () => {
    expect(splitHighlight('abc', '')).toEqual([{ text: 'abc', hit: false }])
    expect(splitHighlight('', 'x')).toEqual([{ text: '', hit: false }])
    expect(splitHighlight('abc', 'xyz')).toEqual([{ text: 'abc', hit: false }])
  })
  it('escapeRegExp 转义正则元字符', () => {
    expect(escapeRegExp('a.b*c?')).toBe('a\\.b\\*c\\?')
  })
})
