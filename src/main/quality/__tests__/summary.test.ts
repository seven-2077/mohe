// summary.ts 单测(M2a Task 2):章节摘要服务(提示词 → chat → 归一 → 落盘 → 返回)。
//
// 覆盖:
// - 真临时书库写一章 → summarizeChapter:fake chat 返回 canned JSON → 归一对象返回 + 落盘
//   _plan/摘要/{sortKey}.json(文件内容与返回一致),sortKey 以调用方为准回填;
// - chat 返回 ```json 围栏包裹 / 首坏后好的 JSON → 成功(extractJson 剥围栏 + 重试一次);
// - 坏 JSON 两次 → 抛中文错误、不落盘、chat 恰好调用 SUMMARY_ATTEMPTS 次;
// - 空正文(章节不存在/文件空白)→ 返回 null 且不调 chat(不触模型);
// - mock:// 驱动:chat 接到 mockStream(真实 buildSummaryMessages 提示词按『章节摘要』回 canned),
//   证明 mock:// 全链路可生成摘要并落盘;
// - 提示词/归一单元:system 含阶段词与 ≤300 字契约、user 内嵌正文与人名启发;
//   normalizeSummary 对坏形状返回 null、数组字段含非字符串返回 null。
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { createBook, createChapter, saveChapter } from '../../domain/library'
import { DIRECTOR_SUMMARY_JSON, mockStream } from '../../ai/mock'
import type { ChatMsg, StreamOpts } from '../../ai/provider'
import { readSummary, type ChapterSummary } from '../../director/planfiles'
import { extractJson } from '../../director/parse'
import {
  buildSummaryMessages,
  normalizeSummary,
  parseSummaryText,
  summarizeChapter,
  SUMMARY_ATTEMPTS,
  SUMMARY_MAX_CHARS
} from '../summary'
import { readAudit } from '../audit' // M2a Task 4:账本断言

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'summary-'))
})

/** 自造一章正文:含具名人物(老吴/小满)与「说/看」等动词(人名启发提示的适用样本)。 */
const 正文 =
  '深夜,驾驶舱的灯暗了一盏。小满趴在货舱门上听了一阵,回头压着嗓子说:它在挪窝。老吴没有回头,盯着星图边缘那条慢慢成形的航线,半晌才说:到了暗区再拆箱。小满正要反驳,通讯台忽然亮了,一段没有署名的文字跳上屏幕:别拆,那里面睡着的,是你们要找的人。两人对视,谁都没有先开口,船身的报警声一声紧过一声。'

/** canned JSON 归一后的期望对象(sortKey 由调用方回填)。 */
const CANNED_OBJECT: ChapterSummary = {
  ...(extractJson<ChapterSummary>(DIRECTOR_SUMMARY_JSON) as ChapterSummary),
  sortKey: '001'
}

/** 建一本含 001 章(正文自定)的临时书;返回 bookId。同名标题需唯一(书名即目录名)。 */
async function bookWithChapter(content: string = 正文, title = '摘要服务书'): Promise<string> {
  const book = await createBook(root, { title })
  const ch = await createChapter(root, book.id, '第一章')
  await saveChapter(root, book.id, ch.id, content)
  return book.id
}

/** 依序回包的 fake chat;记录调用次数与最近一次收到的消息。 */
function fakeChat(...replies: string[]): {
  chat: (messages: ChatMsg[]) => Promise<string>
  calls: () => number
  lastMessages: () => ChatMsg[] | null
} {
  let n = 0
  let last: ChatMsg[] | null = null
  return {
    chat: (messages) => {
      last = messages
      const reply = replies[Math.min(n, replies.length - 1)]
      n++
      return Promise.resolve(reply)
    },
    calls: () => n,
    lastMessages: () => last
  }
}

/** 把 chat 接到 mockStream(模拟 mock:// provider 的逐帧流),返回完整文本。 */
async function mockChat(messages: ChatMsg[]): Promise<string> {
  const o: StreamOpts = { messages, baseUrl: 'mock://demo', apiKey: '', model: 'mock-model' }
  const r = await mockStream(o, () => undefined)
  return r.text
}

describe('summarizeChapter:成功路径(fake chat canned JSON → 归一 + 落盘)', () => {
  it('真书库一章 + fake 返回 canned JSON → 返回归一摘要且落盘 摘要/001.json 与返回一致', async () => {
    const bookId = await bookWithChapter()
    const { chat, lastMessages } = fakeChat(DIRECTOR_SUMMARY_JSON)

    const summary = await summarizeChapter({ root, bookId, sortKey: '001', chat })

    expect(summary).toEqual(CANNED_OBJECT)
    expect(summary!.sortKey).toBe('001')
    // 落盘文件存在且内容 == 返回对象(UTF-8 缩进 JSON;键序以归一对象为准,读回比对用 toEqual)
    expect(await readSummary(root, bookId, '001')).toEqual(CANNED_OBJECT)
    const raw = await readFile(join(root, bookId, '_plan', '摘要', '001.json'), 'utf8')
    expect(JSON.parse(raw)).toEqual(CANNED_OBJECT)
    expect(raw).toContain('"sortKey": "001"')
    // chat 收到 [system, user]:system 含阶段词『章节摘要』,user 内嵌正文原文
    const msgs = lastMessages()!
    expect(msgs).toHaveLength(2)
    expect(msgs[0].role).toBe('system')
    expect(msgs[0].content).toContain('章节摘要')
    expect(msgs[1].role).toBe('user')
    expect(msgs[1].content).toContain(正文.trim())
  })

  it('chat 返回 ```json 围栏包裹 → 剥围栏后成功并落盘', async () => {
    const bookId = await bookWithChapter()
    const fenced = '```json\n' + DIRECTOR_SUMMARY_JSON + '\n```'
    const summary = await summarizeChapter({
      root,
      bookId,
      sortKey: '001',
      chat: fakeChat(fenced).chat
    })
    expect(summary).toEqual(CANNED_OBJECT)
    expect(await readSummary(root, bookId, '001')).toEqual(CANNED_OBJECT)
  })

  it('AI JSON 里带杂 sortKey → 以调用方传入键回填(001),落盘文件名按 001', async () => {
    const bookId = await bookWithChapter()
    const withWrongKey = JSON.stringify({ ...JSON.parse(DIRECTOR_SUMMARY_JSON), sortKey: '999' })
    const summary = await summarizeChapter({
      root,
      bookId,
      sortKey: '001',
      chat: fakeChat(withWrongKey).chat
    })
    expect(summary!.sortKey).toBe('001')
    expect(await readSummary(root, bookId, '001')).not.toBeNull()
    expect(await readSummary(root, bookId, '999')).toBeNull()
  })
})

describe('summarizeChapter:解析失败容错(重试一次,仍失败中文错误不落盘)', () => {
  it('首次坏 JSON、二次好 JSON → 重试一次成功(chat 恰好被调 2 次)', async () => {
    const bookId = await bookWithChapter()
    const f = fakeChat('这不是 JSON,只是一段碎语。', DIRECTOR_SUMMARY_JSON)
    const summary = await summarizeChapter({ root, bookId, sortKey: '001', chat: f.chat })
    expect(summary).toEqual(CANNED_OBJECT)
    expect(f.calls()).toBe(2)
    expect(await readSummary(root, bookId, '001')).toEqual(CANNED_OBJECT)
  })

  it('坏 JSON 两次 → 抛中文「章节摘要解析失败」错误、chat 恰调 2 次、不落盘', async () => {
    const bookId = await bookWithChapter()
    const f = fakeChat('全是废话。', '还是废话。')
    await expect(summarizeChapter({ root, bookId, sortKey: '001', chat: f.chat })).rejects.toThrow(
      /章节摘要解析失败/
    )
    expect(f.calls()).toBe(2)
    expect(await readSummary(root, bookId, '001')).toBeNull() // 未落盘垃圾文件
  })

  it('chat 返回空串 → 同样视为解析失败(重试一次后抛中文错误)', async () => {
    const bookId = await bookWithChapter()
    const f = fakeChat('', '')
    await expect(summarizeChapter({ root, bookId, sortKey: '001', chat: f.chat })).rejects.toThrow(
      /章节摘要解析失败/
    )
    expect(f.calls()).toBe(2)
  })
})

describe('summarizeChapter:空正文直接返回 null、不调模型', () => {
  it('sortKey 不存在章节 → null 且 chat 零调用', async () => {
    const bookId = await bookWithChapter()
    const f = fakeChat(DIRECTOR_SUMMARY_JSON)
    const summary = await summarizeChapter({ root, bookId, sortKey: '042', chat: f.chat })
    expect(summary).toBeNull()
    expect(f.calls()).toBe(0)
    expect(await readSummary(root, bookId, '042')).toBeNull()
  })
  it('章节文件为空白(空串/纯空白)→ null 且 chat 零调用', async () => {
    for (const [i, content] of ['', ' \n\t '].entries()) {
      const bookId = await bookWithChapter(content, `空白书${i}`)
      const f = fakeChat(DIRECTOR_SUMMARY_JSON)
      const summary = await summarizeChapter({ root, bookId, sortKey: '001', chat: f.chat })
      expect(summary).toBeNull()
      expect(f.calls()).toBe(0)
    }
  })
  it('sortKey 非法(非三位数字)→ 抛中文,不读正文不调 chat', async () => {
    const bookId = await bookWithChapter()
    const f = fakeChat(DIRECTOR_SUMMARY_JSON)
    await expect(
      summarizeChapter({ root, bookId, sortKey: '../逃逸', chat: f.chat })
    ).rejects.toThrow(/非法章节键/)
    expect(f.calls()).toBe(0)
  })
})

describe('summarizeChapter:mock:// 全链路(chat 接 mockStream)', () => {
  it('mock:// 驱动 → 生成 canned 摘要并落盘(证明 mock 可端到端)', async () => {
    const bookId = await bookWithChapter()
    const summary = await summarizeChapter({ root, bookId, sortKey: '001', chat: mockChat })
    expect(summary).toEqual(CANNED_OBJECT)
    expect(await readSummary(root, bookId, '001')).toEqual(CANNED_OBJECT)
    // canned 摘要 ≤300 字(计划结构契约)
    expect(Array.from(summary!.摘要).length).toBeLessThanOrEqual(SUMMARY_MAX_CHARS)
    expect(summary!.出场人物).toContain('老吴')
    expect(summary!.出场人物).toContain('小满')
  })
})

describe('summarizeChapter:AI 调用账本(M2a Task 4:audit 可选参数)', () => {
  it('mock:// 成功 → 账本一行 {summary/章节摘要/mock/ok/chars>0}(单测内 mock:// 调用后账本出现对应行)', async () => {
    const bookId = await bookWithChapter()
    const auditFile = join(root, 'audit-summary.jsonl')
    const summary = await summarizeChapter({
      root,
      bookId,
      sortKey: '001',
      chat: mockChat,
      audit: { file: auditFile, provider: 'mock' }
    })
    expect(summary).toEqual(CANNED_OBJECT)
    const e = (await readAudit(auditFile))[0]
    expect(e.场景).toBe('summary')
    expect(e.动作).toBe('章节摘要')
    expect(e.provider).toBe('mock')
    expect(e.ok).toBe(true)
    expect(e.chars).toBe(DIRECTOR_SUMMARY_JSON.length)
    expect(e.error).toBeUndefined()
  })

  it('chat 抛错 → 账本 ok=false 行(error 原样)且错误上抛', async () => {
    const bookId = await bookWithChapter()
    const auditFile = join(root, 'audit-summary-err.jsonl')
    await expect(
      summarizeChapter({
        root,
        bookId,
        sortKey: '001',
        chat: async () => {
          throw new Error('AI 响应超时')
        },
        audit: { file: auditFile, provider: 'mock' }
      })
    ).rejects.toThrow('AI 响应超时')
    const e = (await readAudit(auditFile))[0]
    expect(e.ok).toBe(false)
    expect(e.error).toBe('AI 响应超时')
    expect(e.chars).toBe(0)
    expect(e.场景).toBe('summary')
  })

  it('解析失败重试:每次 chat 尝试各记一行(ok 反映 chat 调用本身,解析失败不算调用失败)', async () => {
    const bookId = await bookWithChapter()
    const auditFile = join(root, 'audit-summary-retry.jsonl')
    await expect(
      summarizeChapter({
        root,
        bookId,
        sortKey: '001',
        chat: async () => '这不是合格 JSON',
        audit: { file: auditFile, provider: 'mock' }
      })
    ).rejects.toThrow('章节摘要解析失败')
    const entries = await readAudit(auditFile)
    expect(entries).toHaveLength(SUMMARY_ATTEMPTS) // 每尝试一行
    for (const e of entries) {
      expect(e.ok).toBe(true)
      expect(e.场景).toBe('summary')
      expect(e.provider).toBe('mock')
    }
  })
})

describe('提示词与归一单元', () => {
  it('system 含阶段词『章节摘要』且不含导演阶段词;user 内嵌正文与人名启发、300 字上限', () => {
    const msgs = buildSummaryMessages(正文)
    const sys = msgs[0].content
    expect(sys).toContain('章节摘要')
    for (const hint of [
      '题材方向提案',
      '整本可执行的全书规划',
      '滚动规划',
      '执行编剧',
      '质检总编'
    ]) {
      expect(sys).not.toContain(hint)
    }
    const user = msgs[1].content
    expect(user).toContain(正文.trim())
    expect(user).toContain('说/道/问/喊/笑/看/走')
    expect(user).toContain(`不超过 ${SUMMARY_MAX_CHARS} 字`)
  })

  it('normalizeSummary:非对象/缺 摘要/数组含非字符串 → null', () => {
    expect(normalizeSummary(null)).toBeNull()
    expect(normalizeSummary('x')).toBeNull()
    expect(normalizeSummary({ 关键变化: [], 出场人物: [], 情绪: '平静' })).toBeNull() // 缺摘要
    expect(
      normalizeSummary({
        摘要: '一段话',
        关键变化: ['a', 3],
        出场人物: [],
        情绪: ''
      })
    ).toBeNull()
    expect(normalizeSummary({ 摘要: '  ', 关键变化: [], 出场人物: [], 情绪: '' })).toBeNull()
  })

  it('normalizeSummary:合法对象收窄并剔除数组空白项、情绪可空、sortKey 透传', () => {
    expect(
      normalizeSummary({
        摘要: ' 一段话 ',
        关键变化: ['  甲', '', '乙 '],
        出场人物: [],
        情绪: ''
      })
    ).toEqual({ sortKey: '', 摘要: ' 一段话 ', 关键变化: ['甲', '乙'], 出场人物: [], 情绪: '' })
    expect(
      normalizeSummary({ 摘要: 'x', 关键变化: [], 出场人物: [], 情绪: '冷', sortKey: '007' })
    ).toMatchObject({ sortKey: '007', 情绪: '冷' })
  })

  it('parseSummaryText:脏文本(带噪声/围栏)→ 归一对象;完全不可解析 → null', () => {
    expect(parseSummaryText('```json\n' + DIRECTOR_SUMMARY_JSON + '\n```')).not.toBeNull()
    expect(parseSummaryText('前言 ' + DIRECTOR_SUMMARY_JSON + ' 后记')).not.toBeNull()
    expect(parseSummaryText('没有 JSON 的纯文本')).toBeNull()
    expect(parseSummaryText('')).toBeNull()
  })
})
