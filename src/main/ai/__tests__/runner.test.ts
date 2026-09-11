// runner.ts 单测:AI 执行编排(runAi)与连接测试(testConnection),全部注入 fake,不真发网络。
// 覆盖:
// - runAi provider 解析:默认 provider 优先 / 无默认取 providers[0] / 一个都没有 → 中文「请先在设置中配置 AI 服务商」;
// - runAi 流式转发:chunk 逐段转发、onDone(fullText 聚合)、恰好一次 done、断流无 [DONE] 也能正常收尾;
// - 流内错误晚到(Task 2 note):已产出部分文本后失败 → ok=false + error,fullText 保留已收部分;
// - 动作贯通:rewrite 无 selection 由 prompts 层抛中文错误 → done ok=false(不调 streamChat);
// - 上下文真读临时书库(meta/style.md/两章):continue 消息携带书名/风格档案/前章尾/当前章全文;
// - AbortSignal 取消:底层抛 AbortError → done ok=false「已取消」,runAi 正常 resolve 不残留;
// - assembleContext 前置错误(书不存在)透传为中文 done;
// - testConnection:fake fetch 200 → ok:true 且请求含 max_tokens:8;401 → ok:false 带中文;流内 error 事件 → ok:false。
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { runAi, testConnection, testConnectionById } from '../runner'
import type { AiRunDone, AiRunIO, AiRunRequest } from '../runner'
import { streamChat as realStreamChat } from '../provider'
import { MOCK_TEXT } from '../mock'
import type { StreamOpts } from '../provider'
import { createBook, createChapter, saveChapter } from '../../domain/library'
import { saveSettings } from '../../settings'
import type { ProviderConfig } from '../../settings'
import { readAudit } from '../../quality/audit' // M2a Task 4:账本断言

type StreamChat = typeof realStreamChat

const SYNOPSIS = '民国沪上,法医沈砚之因一桩雨夜悬案结识巡捕房探长陆沉。'

/** 一个 DeepSeek 风格的 provider 模板。 */
function provider(over: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    apiKey: 'sk-test',
    isDefault: true,
    ...over
  }
}

/** 临时设置文件目录 + 写入一条(或多条)provider。 */
async function settingsWith(...providers: ProviderConfig[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'runner-settings-'))
  const file = join(dir, 'settings.json')
  await saveSettings(file, { providers })
  return file
}

/** 建两章书(meta/style.md/两章),返回书库根与各章 id/正文。 */
async function makeTwoChapterBook(): Promise<{
  root: string
  bookId: string
  c1Id: string
  c2Id: string
  c1Body: string
  c2Body: string
}> {
  const root = await mkdtemp(join(tmpdir(), 'runner-lib-'))
  const book = await createBook(root, { title: '雾都夜行', genre: '悬疑', synopsis: SYNOPSIS })
  const c1 = await createChapter(root, book.id, '第一章')
  const c2 = await createChapter(root, book.id, '第二章')
  const c1Body = '第一章:雨夜,沈砚之撑伞走过长街,巷口的灯忽明忽暗。'
  const c2Body = '第二章:次日清晨,他推开巡捕房的门,看见陆沉坐在桌前。'
  await saveChapter(root, book.id, c1.id, c1Body)
  await saveChapter(root, book.id, c2.id, c2Body)
  return { root, bookId: book.id, c1Id: c1.id, c2Id: c2.id, c1Body, c2Body }
}

/** 组装 runAi 依赖:捕获 onChunk/onDone;streamChat 默认真实实现(单测里总是显式覆盖为 fake)。 */
function harness(over: Partial<AiRunIO> = {}): {
  io: AiRunIO
  chunks: string[]
  dones: AiRunDone[]
} {
  const chunks: string[] = []
  const dones: AiRunDone[] = []
  const io: AiRunIO = {
    settingsFile: join(tmpdir(), 'runner-unused-settings.json'),
    libraryRoot: join(tmpdir(), 'runner-unused-lib'),
    streamChat: realStreamChat,
    onChunk: (text) => chunks.push(text),
    onDone: (r) => dones.push(r),
    ...over
  }
  return { io, chunks, dones }
}

const continueReq = (over: Partial<AiRunRequest> = {}): AiRunRequest => ({
  action: 'continue',
  bookId: 'book',
  chapterId: '001-第一章',
  ...over
})

describe('runAi:provider 解析(设置读取)', () => {
  it('设置无任何 provider:onDone ok=false 中文「请先在设置中配置 AI 服务商」,不调用 streamChat,runAi 正常 resolve', async () => {
    const settingsFile = await settingsWith()
    const fake = vi.fn<StreamChat>(async () => ({ text: '' }))
    const { io, dones } = harness({ settingsFile, streamChat: fake })
    await runAi(continueReq(), io)
    expect(fake).not.toHaveBeenCalled()
    expect(dones).toEqual([{ ok: false, error: '请先在设置中配置 AI 服务商' }])
  })

  it('设置文件不存在视为空 provider:同样走中文错误(loadSettings 容错)', async () => {
    const settingsFile = join(await mkdtemp(join(tmpdir(), 'runner-empty-')), 'no-such.json')
    const fake = vi.fn<StreamChat>(async () => ({ text: '' }))
    const { io, dones } = harness({ settingsFile, streamChat: fake })
    await runAi(continueReq(), io)
    expect(fake).not.toHaveBeenCalled()
    expect(dones[0]).toEqual({ ok: false, error: '请先在设置中配置 AI 服务商' })
  })

  it('多个 provider 时取 isDefault 的那条(baseUrl/apiKey/model 进入 streamChat 请求)', async () => {
    const settingsFile = await settingsWith(
      provider({ id: 'a', name: 'A', baseUrl: 'https://a.example.com', isDefault: false }),
      provider({
        id: 'b',
        name: 'B',
        baseUrl: 'https://b.example.com',
        model: 'b-model',
        apiKey: 'sk-b'
      })
    )
    const lib = await makeTwoChapterBook()
    const seen: { o: StreamOpts | null } = { o: null }
    const fake = vi.fn<StreamChat>(async (o) => {
      seen.o = o
      return { text: '' }
    })
    const { io, dones } = harness({
      settingsFile,
      libraryRoot: lib.root,
      streamChat: fake
    })
    await runAi(continueReq({ bookId: lib.bookId, chapterId: lib.c2Id }), io)
    expect(fake).toHaveBeenCalledTimes(1)
    expect(seen.o?.baseUrl).toBe('https://b.example.com')
    expect(seen.o?.apiKey).toBe('sk-b')
    expect(seen.o?.model).toBe('b-model')
    expect(dones).toEqual([{ ok: true, fullText: '' }])
  })

  it('无默认但有 provider:退而取 providers[0](Task 1 note)', async () => {
    const settingsFile = await settingsWith(
      provider({ id: 'a', baseUrl: 'https://first.example.com', isDefault: false }),
      provider({ id: 'b', baseUrl: 'https://second.example.com', isDefault: false })
    )
    const lib = await makeTwoChapterBook()
    const seen: { o: StreamOpts | null } = { o: null }
    const fake = vi.fn<StreamChat>(async (o) => {
      seen.o = o
      return { text: '' }
    })
    const { io } = harness({ settingsFile, libraryRoot: lib.root, streamChat: fake })
    await runAi(continueReq({ bookId: lib.bookId, chapterId: lib.c1Id }), io)
    expect(seen.o?.baseUrl).toBe('https://first.example.com')
  })
})

describe('runAi:流式转发与结束契约', () => {
  it('chunk 逐段转发,onDone ok=true 且 fullText 为全部已收文本(恰好一次)', async () => {
    const settingsFile = await settingsWith(provider())
    const lib = await makeTwoChapterBook()
    const fake = vi.fn<StreamChat>(async (_o, deps) => {
      deps.onChunk('窗前明月')
      deps.onChunk('光,')
      deps.onChunk('疑是地上霜')
      return { text: '窗前明月光,疑是地上霜', finishReason: 'stop' }
    })
    const { io, chunks, dones } = harness({
      settingsFile,
      libraryRoot: lib.root,
      streamChat: fake
    })
    await runAi(continueReq({ bookId: lib.bookId, chapterId: lib.c2Id }), io)
    expect(chunks).toEqual(['窗前明月', '光,', '疑是地上霜'])
    expect(dones).toEqual([{ ok: true, fullText: '窗前明月光,疑是地上霜' }])
  })

  it('流内错误晚到且已产出部分文本:done ok=false + error,fullText 保留已收部分(Task 2 note)', async () => {
    const settingsFile = await settingsWith(provider())
    const lib = await makeTwoChapterBook()
    const fake = vi.fn<StreamChat>(async (_o, deps) => {
      deps.onChunk('已有半截正文')
      throw new Error('AI 服务错误:额度用尽')
    })
    const { io, chunks, dones } = harness({
      settingsFile,
      libraryRoot: lib.root,
      streamChat: fake
    })
    await expect(
      runAi(continueReq({ bookId: lib.bookId, chapterId: lib.c2Id }), io)
    ).resolves.toBeUndefined()
    expect(chunks).toEqual(['已有半截正文'])
    expect(dones).toEqual([{ ok: false, error: 'AI 服务错误:额度用尽', fullText: '已有半截正文' }])
  })

  it('HTTP 层整体失败(无任何分块):done ok=false error 原样,无 fullText', async () => {
    const settingsFile = await settingsWith(provider())
    const lib = await makeTwoChapterBook()
    const fake = vi.fn<StreamChat>(async () => {
      throw new Error('AI 服务错误(HTTP 401):{"error":"无效的 API Key"}')
    })
    const { io, dones } = harness({ settingsFile, libraryRoot: lib.root, streamChat: fake })
    await runAi(continueReq({ bookId: lib.bookId, chapterId: lib.c2Id }), io)
    expect(dones).toEqual([
      { ok: false, error: 'AI 服务错误(HTTP 401):{"error":"无效的 API Key"}' }
    ])
  })
})

describe('runAi:动作贯通与上下文(临时书库真读)', () => {
  it('rewrite 无 selection:prompts 层抛中文错误 → done ok=false,不调 streamChat', async () => {
    const settingsFile = await settingsWith(provider())
    const lib = await makeTwoChapterBook()
    const fake = vi.fn<StreamChat>(async () => ({ text: '' }))
    const { io, dones } = harness({ settingsFile, libraryRoot: lib.root, streamChat: fake })
    await runAi({ action: 'rewrite', bookId: lib.bookId, chapterId: lib.c2Id }, io)
    expect(fake).not.toHaveBeenCalled()
    expect(dones).toEqual([{ ok: false, error: 'rewrite 需要选中文本' }])
  })

  it('bookId 不存在:assembleContext 前置错误透传为中文 done', async () => {
    const settingsFile = await settingsWith(provider())
    const lib = await makeTwoChapterBook()
    const fake = vi.fn<StreamChat>(async () => ({ text: '' }))
    const { io, dones } = harness({ settingsFile, libraryRoot: lib.root, streamChat: fake })
    await runAi(continueReq({ bookId: '不存在的书', chapterId: lib.c2Id }), io)
    expect(fake).not.toHaveBeenCalled()
    expect(dones).toEqual([{ ok: false, error: '书不存在' }])
  })

  it('continue 贯通:消息携带书名/风格档案/前章尾/当前章全文,请求走默认 provider', async () => {
    const settingsFile = await settingsWith(provider())
    const lib = await makeTwoChapterBook()
    await writeFile(join(lib.root, lib.bookId, 'style.md'), '克制冷峻,多用短句与白描。', 'utf8')
    const seen: { o: StreamOpts | null } = { o: null }
    const fake = vi.fn<StreamChat>(async (o, deps) => {
      seen.o = o
      deps.onChunk('续写正文。')
      return { text: '续写正文。' }
    })
    const { io, dones } = harness({
      settingsFile,
      libraryRoot: lib.root,
      streamChat: fake
    })
    await runAi(
      continueReq({ bookId: lib.bookId, chapterId: lib.c2Id, instruction: '结尾留个悬念。' }),
      io
    )
    expect(seen.o?.baseUrl).toBe('https://api.deepseek.com')
    expect(seen.o?.apiKey).toBe('sk-test')
    expect(seen.o?.model).toBe('deepseek-chat')
    const system = seen.o?.messages[0]?.content ?? ''
    const user = seen.o?.messages[1]?.content ?? ''
    // system:书名/题材/梗概 + style.md 全文(风格档案)
    expect(system).toContain('雾都夜行')
    expect(system).toContain('悬疑')
    expect(system).toContain(SYNOPSIS)
    expect(system).toContain('克制冷峻,多用短句与白描。')
    // user(continue):前章尾(上一章正文)+ 当前章全文 + 额外要求
    expect(user).toContain(lib.c1Body)
    expect(user).toContain(lib.c2Body)
    expect(user).toContain('续写约 500-900 字')
    expect(user).toContain('结尾留个悬念。')
    expect(dones).toEqual([{ ok: true, fullText: '续写正文。' }])
  })
})

describe('runAi:AbortSignal 取消', () => {
  /** 造一个 name=AbortError 的 Error(与真实 fetch 中止行为一致)。 */
  function abortError(): Error {
    const err = new Error('The operation was aborted')
    err.name = 'AbortError'
    return err
  }

  /** 挂起型 fake:signal 已 abort 立即拒绝;否则监听 abort 事件。emitChunk 在挂起前先产出一段文本。 */
  function hangUntilAbort(emitChunk?: string): StreamChat {
    return (_o, deps) =>
      new Promise((_resolve, reject) => {
        const fail = (): void => reject(abortError())
        if (emitChunk !== undefined) deps.onChunk(emitChunk)
        // 与真实 fetch 一致:signal 已处于 aborted 状态时不再等事件,直接拒绝
        if (deps.signal?.aborted === true) {
          fail()
          return
        }
        deps.signal?.addEventListener('abort', fail)
      })
  }

  it('取消路径:fake 收到 abort → done ok=false「已取消」,runAi 正常 resolve 不残留', async () => {
    const settingsFile = await settingsWith(provider())
    const lib = await makeTwoChapterBook()
    const controller = new AbortController()
    const fake = vi.fn<StreamChat>(hangUntilAbort())
    const { io, dones } = harness({
      settingsFile,
      libraryRoot: lib.root,
      streamChat: fake,
      signal: controller.signal
    })
    const running = runAi(continueReq({ bookId: lib.bookId, chapterId: lib.c2Id }), io)
    controller.abort()
    await expect(running).resolves.toBeUndefined()
    expect(fake).toHaveBeenCalledTimes(1)
    expect(dones).toEqual([{ ok: false, error: '已取消' }])
  })

  it('取消前已产出部分文本:done ok=false「已取消」且 fullText 保留半成品', async () => {
    const settingsFile = await settingsWith(provider())
    const lib = await makeTwoChapterBook()
    const controller = new AbortController()
    const fake = vi.fn<StreamChat>(hangUntilAbort('写到一半的句子'))
    const { io, dones } = harness({
      settingsFile,
      libraryRoot: lib.root,
      streamChat: fake,
      signal: controller.signal
    })
    const running = runAi(continueReq({ bookId: lib.bookId, chapterId: lib.c2Id }), io)
    controller.abort()
    await expect(running).resolves.toBeUndefined()
    expect(dones).toEqual([{ ok: false, error: '已取消', fullText: '写到一半的句子' }])
  })
})

describe('runAi:mock:// provider(mock 分支,零网络)', () => {
  /** mock provider 模板:baseUrl 以 mock:// 开头,key 随意(不真请求)。 */
  function mockProvider(): ProviderConfig {
    return provider({ baseUrl: 'mock://demo', model: 'mock-1', apiKey: 'sk-mock-demo' })
  }

  it('continue 命中 mock 分支:io.streamChat 不被调用,逐帧转发,fullText=续写样文(Task 9)', async () => {
    const settingsFile = await settingsWith(mockProvider())
    const lib = await makeTwoChapterBook()
    const fake = vi.fn<StreamChat>(async () => {
      throw new Error('mock:// 不应调用真实/注入的 streamChat')
    })
    const { io, chunks, dones } = harness({
      settingsFile,
      libraryRoot: lib.root,
      streamChat: fake
    })
    await runAi(continueReq({ bookId: lib.bookId, chapterId: lib.c2Id }), io)
    expect(fake).not.toHaveBeenCalled()
    expect(chunks.join('')).toBe(MOCK_TEXT.continue)
    expect(chunks.length).toBeGreaterThanOrEqual(3)
    expect(dones).toEqual([{ ok: true, fullText: MOCK_TEXT.continue }])
  })

  it('mock:// 流中取消(首帧后 abort):done ok=false「已取消」,fullText 保留已产出的首帧', async () => {
    const settingsFile = await settingsWith(mockProvider())
    const lib = await makeTwoChapterBook()
    const controller = new AbortController()
    let first = true
    const { io, chunks, dones } = harness({
      settingsFile,
      libraryRoot: lib.root,
      streamChat: vi.fn<StreamChat>(async () => {
        throw new Error('mock:// 不应调用 streamChat')
      }),
      signal: controller.signal,
      onChunk: (text: string) => {
        chunks.push(text)
        if (first) {
          first = false
          controller.abort() // 模拟用户点「停止」
        }
      }
    })
    await expect(
      runAi(continueReq({ bookId: lib.bookId, chapterId: lib.c2Id }), io)
    ).resolves.toBeUndefined()
    expect(chunks.length).toBe(1) // 只产出了第一帧
    expect(dones).toEqual([{ ok: false, error: '已取消', fullText: chunks[0] }])
  })
})

describe('testConnection:最小 chat(maxTokens 8)', () => {
  /** 一段正常 SSE:一个 delta + finish_reason + [DONE]。 */
  function okResponse(): Response {
    const frames = [
      'data: {"choices":[{"delta":{"content":"通"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n'
    ]
    return new Response(frames.join(''), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' }
    })
  }

  it('fake fetch 200:返回 ok:true,且请求为最小 chat(max_tokens 8、stream true)', async () => {
    const fetchImpl = vi.fn(async () => okResponse())
    const res = await testConnection(provider(), { fetchImpl })
    expect(res).toEqual({ ok: true })
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.deepseek.com/chat/completions')
    const body = JSON.parse(init.body as string) as Record<string, unknown>
    expect(body.max_tokens).toBe(8)
    expect(body.stream).toBe(true)
    expect(body.messages).toEqual([{ role: 'user', content: '连接测试' }])
  })

  it('fake fetch 401:返回 ok:false,error 含 HTTP 状态与截断 body(中文包装)', async () => {
    const fetchImpl = vi.fn(
      async () => new Response('{"error":{"message":"无效的 API Key"}}', { status: 401 })
    )
    const res = await testConnection(provider(), { fetchImpl })
    expect(res).toEqual({
      ok: false,
      error: 'AI 服务错误(HTTP 401):{"error":{"message":"无效的 API Key"}}'
    })
  })

  it('流内 error 事件:返回 ok:false,error 为中文包装', async () => {
    const fetchImpl = vi.fn(
      async () => new Response('data: {"error":{"message":"额度用尽"}}\n\n', { status: 200 })
    )
    const res = await testConnection(provider(), { fetchImpl })
    expect(res).toEqual({ ok: false, error: 'AI 服务错误:额度用尽' })
  })

  it('mock:// baseUrl:直连成功返回 ok:true,不发起任何网络请求(Task 9)', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('mock:// 不应发起网络请求')
    })
    const res = await testConnection(provider({ baseUrl: 'mock://demo', apiKey: 'sk-mock-demo' }), {
      fetchImpl
    })
    expect(res).toEqual({ ok: true })
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('AI 调用账本挂点(M2a Task 4:runAi / testConnection 各记一行 jsonl)', () => {
  /** 独立的账本文件(真实临时目录;若被误写,文件即出现)。 */
  async function auditFileOf(): Promise<string> {
    return join(await mkdtemp(join(tmpdir(), 'runner-audit-')), 'ai-audit.jsonl')
  }

  it('mock:// 真实调用(runAi)→ 账本恰一行 {m1-run/continue/mock/ok/chars>0}(完成标准:mock:// 调用后账本出现对应行)', async () => {
    const settingsFile = await settingsWith(provider({ baseUrl: 'mock://demo', model: 'mock-1' }))
    const lib = await makeTwoChapterBook()
    const auditFile = await auditFileOf()
    const fake = vi.fn<StreamChat>(async () => {
      throw new Error('mock:// 不应调用真实/注入的 streamChat')
    })
    const { io, dones } = harness({
      settingsFile,
      libraryRoot: lib.root,
      streamChat: fake,
      auditFile
    })
    await runAi(continueReq({ bookId: lib.bookId, chapterId: lib.c2Id }), io)
    expect(dones).toEqual([{ ok: true, fullText: MOCK_TEXT.continue }])
    const entries = await readAudit(auditFile)
    expect(entries).toHaveLength(1)
    expect(entries[0].场景).toBe('m1-run')
    expect(entries[0].动作).toBe('continue')
    expect(entries[0].provider).toBe('mock')
    expect(entries[0].ok).toBe(true)
    expect(entries[0].chars).toBe(MOCK_TEXT.continue.length)
    expect(entries[0].error).toBeUndefined()
  })

  it('真实 provider 成功:账本 provider=baseUrl 宿主、chars=返回文本长度、done ok', async () => {
    const settingsFile = await settingsWith(provider())
    const lib = await makeTwoChapterBook()
    const auditFile = await auditFileOf()
    const text = 'AI 生成的正文内容样本'
    const fake = vi.fn<StreamChat>(async (_o, deps) => {
      deps.onChunk(text)
      return { text, finishReason: 'stop' }
    })
    const { io, dones } = harness({
      settingsFile,
      libraryRoot: lib.root,
      streamChat: fake,
      auditFile
    })
    await runAi(continueReq({ bookId: lib.bookId, chapterId: lib.c2Id }), io)
    expect(dones).toEqual([{ ok: true, fullText: text }])
    const e = (await readAudit(auditFile))[0]
    expect(e.场景).toBe('m1-run')
    expect(e.动作).toBe('continue')
    expect(e.provider).toBe('api.deepseek.com')
    expect(e.ok).toBe(true)
    expect(e.chars).toBe(text.length)
  })

  it('真实 provider 中途失败:done ok=false 保留半成品,账本 ok=false + error(中文),chars=0', async () => {
    const settingsFile = await settingsWith(provider())
    const lib = await makeTwoChapterBook()
    const auditFile = await auditFileOf()
    const fake = vi.fn<StreamChat>(async (_o, deps) => {
      deps.onChunk('写到一半的句子')
      throw new Error('AI 服务错误(HTTP 500):服务器内部错误')
    })
    const { io, dones } = harness({
      settingsFile,
      libraryRoot: lib.root,
      streamChat: fake,
      auditFile
    })
    await runAi(continueReq({ bookId: lib.bookId, chapterId: lib.c2Id }), io)
    expect(dones).toEqual([
      { ok: false, error: 'AI 服务错误(HTTP 500):服务器内部错误', fullText: '写到一半的句子' }
    ])
    const e = (await readAudit(auditFile))[0]
    expect(e.ok).toBe(false)
    expect(e.error).toBe('AI 服务错误(HTTP 500):服务器内部错误')
    expect(e.chars).toBe(0)
    expect(e.provider).toBe('api.deepseek.com')
  })

  it('未配置任何 provider(未发生 AI 调用)→ 不写账本行', async () => {
    const settingsFile = await settingsWith()
    const lib = await makeTwoChapterBook()
    const auditFile = await auditFileOf()
    const fake = vi.fn<StreamChat>(async () => ({ text: '' }))
    const { io, dones } = harness({
      settingsFile,
      libraryRoot: lib.root,
      streamChat: fake,
      auditFile
    })
    await runAi(continueReq({ bookId: lib.bookId, chapterId: lib.c2Id }), io)
    expect(dones).toEqual([{ ok: false, error: '请先在设置中配置 AI 服务商' }])
    expect(await readAudit(auditFile)).toEqual([])
  })

  it('testConnection:mock:// 直测成功也记一行(test/mock/ok);真实 401 记 ok=false + error', async () => {
    const auditMock = await auditFileOf()
    const resMock = await testConnection(provider({ baseUrl: 'mock://demo' }), {
      auditFile: auditMock
    })
    expect(resMock).toEqual({ ok: true })
    const eMock = (await readAudit(auditMock))[0]
    expect(eMock.场景).toBe('test')
    expect(eMock.动作).toBe('连接测试')
    expect(eMock.provider).toBe('mock')
    expect(eMock.ok).toBe(true)

    const auditErr = await auditFileOf()
    const fetchImpl = vi.fn(
      async () => new Response('{"error":{"message":"无效的 API Key"}}', { status: 401 })
    )
    const resErr = await testConnection(provider(), { auditFile: auditErr, fetchImpl })
    expect(resErr).toEqual({
      ok: false,
      error: 'AI 服务错误(HTTP 401):{"error":{"message":"无效的 API Key"}}'
    })
    const eErr = (await readAudit(auditErr))[0]
    expect(eErr.场景).toBe('test')
    expect(eErr.ok).toBe(false)
    expect(eErr.error).toContain('HTTP 401')
    expect(eErr.provider).toBe('api.deepseek.com')
  })
})

describe('testConnectionById(M2a Task 6:渲染层只传 providerId,主进程读明文设置文件直测)', () => {
  /** 一段正常 SSE(同 testConnection describe 内 okResponse)。 */
  function sseOk(): Response {
    const frames = [
      'data: {"choices":[{"delta":{"content":"通"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n'
    ]
    return new Response(frames.join(''), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' }
    })
  }

  it('命中 mock:// provider(设置文件里无 Key):直连成功 ok:true,不发起网络请求', async () => {
    // hasKey=false 的服务商也可点测试 —— 主进程按 baseUrl mock:// 短路(完成标准:mock 无 key 测试仍通)
    const settingsFile = await settingsWith(provider({ baseUrl: 'mock://demo', apiKey: '' }))
    const fetchImpl = vi.fn(async () => {
      throw new Error('mock:// 不应发起网络请求')
    })
    const res = await testConnectionById(settingsFile, 'deepseek', { fetchImpl })
    expect(res).toEqual({ ok: true })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('未知/已删除 providerId:ok:false 中文提示,不发起网络请求(不发请求也不记账)', async () => {
    const settingsFile = await settingsWith(provider())
    const fetchImpl = vi.fn(async () => sseOk())
    const res = await testConnectionById(settingsFile, 'no-such-id', { fetchImpl })
    expect(res).toEqual({ ok: false, error: '未找到该服务商(可能已被删除),请关闭设置后重开' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('命中真实 provider:主进程从设置文件读出明文 Key 组装请求(渲染层无需再传 key)', async () => {
    const settingsFile = await settingsWith(
      provider({ apiKey: 'sk-明文在磁盘-9876', baseUrl: 'https://api.example.com' })
    )
    const fetchImpl = vi.fn(async () => sseOk())
    const res = await testConnectionById(settingsFile, 'deepseek', { fetchImpl })
    expect(res).toEqual({ ok: true })
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.example.com/chat/completions')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-明文在磁盘-9876')
  })

  it('设置文件不存在:同未知 id → 中文提示(loadSettings 容错为空)', async () => {
    const settingsFile = join(await mkdtemp(join(tmpdir(), 'runner-bytest-')), 'no-such.json')
    const res = await testConnectionById(settingsFile, 'deepseek')
    expect(res).toEqual({ ok: false, error: '未找到该服务商(可能已被删除),请关闭设置后重开' })
  })
})
