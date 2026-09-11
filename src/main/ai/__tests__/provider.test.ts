// provider.ts 单测:不真发网络。
// - parseSseStream:直接喂拼接的 data 行(多块 delta / 块切在行中间 / [DONE] / 含 error 的 JSON)。
// - streamChat:注入 fake fetchImpl,返回 new Response(new ReadableStream(...)) 按帧写 SSE 文本,
//   断言请求形状、累计文本、finishReason、onChunk 逐段回调、非 2xx 中文错误。
// - 超时兜底(Task 5):挂起 fetch 与按时间表产帧的 fake,验证「首块/续块重置计时、卡死才超时」
//   与「显式 signal abort 优先于超时」。
import { describe, it, expect, vi } from 'vitest';
import { chatOnce, parseSseStream, streamChat } from '../provider';
import type { ChatMsg, SseEvent, StreamOpts } from '../provider';

/** 把一段 SSE 原始文本按帧写入 Response 的 ReadableStream(每帧是独立的 Uint8Array,模拟网络分块)。 */
function sseResponse(frames: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    }
  });
  return new Response(stream, { status, headers: { 'content-type': 'text/event-stream' } });
}

const msg = (role: ChatMsg['role'], content: string): ChatMsg => ({ role, content });

function opts(over: Partial<StreamOpts> = {}): StreamOpts {
  return {
    messages: [msg('user', '续写下面的故事。')],
    baseUrl: 'https://api.example.com',
    apiKey: 'sk-test-123',
    model: 'test-model',
    ...over
  };
}

async function collectEvents(frames: Iterable<string>): Promise<SseEvent[]> {
  const out: SseEvent[] = [];
  // 数组是同步可迭代,而 parseSseStream 契约是 AsyncIterable:这里包一层异步生成器
  async function* asAsync(): AsyncIterable<string> {
    for (const frame of frames) yield frame;
  }
  for await (const evt of parseSseStream(asAsync())) out.push(evt);
  return out;
}

/** 生成一帧"增量内容"SSE 原始文本(choices[0].delta.content)。 */
function sseDeltaFrame(content: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
}

// —— 超时兜底测试用具:挂起 fetch / 按时间表产帧的 fetch(均响应 signal abort) ——

/** 模拟 fetch 对 abort 的原生拒绝形状(name === 'AbortError')。 */
function abortError(): Error {
  const e = new Error('The operation was aborted.');
  e.name = 'AbortError';
  return e;
}

/**
 * 永不 resolve 的挂起 fetch:只响应请求 signal 的 abort(以 AbortError 拒绝,模拟真实 fetch)。
 * 暴露 requestSignal():读取 fetch 实际收到的 signal(断言超时后它已被 abort)。
 */
function hangingFetch(): { fetchImpl: typeof fetch; requestSignal: () => AbortSignal | undefined } {
  let seen: AbortSignal | undefined;
  const fetchImpl = ((_input: unknown, init?: unknown) => {
    seen = (init as RequestInit | undefined)?.signal ?? undefined;
    return new Promise<Response>((_resolve, reject) => {
      const onAbort = (): void => reject(abortError());
      if (seen?.aborted) {
        onAbort();
        return;
      }
      seen?.addEventListener('abort', onAbort, { once: true });
    });
  }) as typeof fetch;
  return { fetchImpl, requestSignal: () => seen };
}

interface ScheduledFrame {
  /** 相对 fetch 被调用时刻的毫秒偏移 */
  at: number;
  /** 该时刻写入响应体的原始字节(SSE 帧) */
  frame: string;
}

/**
 * 按时间表逐帧产出 SSE 帧的 fake fetch:响应头即时返回,响应体逐帧延后产出,帧间挂起。
 * schedule 耗尽后:end=true → 响应体自然结束(done);end=false → 永久挂起,直到 signal abort。
 * 用于验证看门狗语义:首块/续块重置计时,只有"卡死"(连续 timeoutMs 无增量)才超时。
 */
function scheduledFetch(schedule: ScheduledFrame[], end: boolean): { fetchImpl: typeof fetch } {
  /** 等待 ms 毫秒;期间 signal abort 则以 AbortError 拒绝(模拟读取被打断)。 */
  const wait = (ms: number, signal?: AbortSignal): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reject(abortError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  /** 永久挂起;signal abort 才以 AbortError 拒绝。 */
  const hang = (signal?: AbortSignal): Promise<void> =>
    new Promise<void>((_resolve, reject) => {
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      signal?.addEventListener('abort', () => reject(abortError()), { once: true });
    });
  const fetchImpl = (async (_input: unknown, init?: unknown) => {
    const t0 = Date.now();
    const signal = (init as RequestInit | undefined)?.signal ?? undefined;
    const encoder = new TextEncoder();
    const frames = [...schedule];
    const reader = {
      releaseLock: (): void => undefined,
      async read(): Promise<{ done: boolean; value?: Uint8Array }> {
        const next = frames.shift();
        if (next === undefined) {
          if (end) return { done: true };
          await hang(signal); // 卡死:响应体不结束,等 abort 中断
          return { done: true }; // 不可达(abort 走 reject)
        }
        const waitMs = next.at - (Date.now() - t0);
        if (waitMs > 0) await wait(waitMs, signal);
        return { done: false, value: encoder.encode(next.frame) };
      }
    };
    const res = { ok: true, status: 200, body: { getReader: () => reader } };
    return res as unknown as Response;
  }) as typeof fetch;
  return { fetchImpl };
}

describe('parseSseStream', () => {
  it('多块 delta 增量产出,遇 [DONE] 产出 done 并携带 finish_reason', async () => {
    const raw = [
      'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"，"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"世界"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n'
    ];
    const events = await collectEvents(raw);
    expect(events).toEqual([
      { type: 'delta', text: '你好' },
      { type: 'delta', text: '，' },
      { type: 'delta', text: '世界' },
      { type: 'done', reason: 'stop' }
    ]);
  });

  it('块切在行中间也能正确拼接(缓冲区跨块重组完整 data 行)', async () => {
    // 第一帧把 "data:" 切了一半,第二帧续上;另有一帧结尾无换行(靠流尾冲刷处理)
    const events = await collectEvents([
      'da',
      'ta: {"choices":[{"delta":{"content":"前半"}}]}\n\ndata: {"choices":[{"de',
      'lta":{"content":"后半"}}]}\n\n',
      'data: [DONE]\n\ntrailing-noise'
    ]);
    expect(events).toEqual([
      { type: 'delta', text: '前半' },
      { type: 'delta', text: '后半' },
      { type: 'done' }
    ]);
  });

  it('data 行负载为含 error 的 JSON 时产出 error 事件', async () => {
    const events = await collectEvents([
      ': keep-alive 注释行\n\n',
      'event: message\n\n',
      'data: {"error":{"message":"余额不足,请充值"}}\n\n'
    ]);
    expect(events).toEqual([{ type: 'error', message: '余额不足,请充值' }]);
  });

  it('忽略空行 / 注释 / 非 data 字段行,非法 JSON 的 data 行也跳过', async () => {
    const events = await collectEvents([
      '\n',
      ':comment\n\n',
      'id: 1\n\n',
      'retry: 3000\n\n',
      'data: 这不是 JSON\n\n',
      'data: {"choices":[{"delta":{"content":"唯一有效"}}]}\n\n',
      'data: [DONE]\n\n'
    ]);
    expect(events).toEqual([{ type: 'delta', text: '唯一有效' }, { type: 'done' }]);
  });

  it('流自然结束且无 [DONE] 时,返回已收到的 delta,无 done 事件', async () => {
    const events = await collectEvents(['data: {"choices":[{"delta":{"content":"半截"}}]}\n\n']);
    expect(events).toEqual([{ type: 'delta', text: '半截' }]);
  });

  it('支持 \\r\\n 换行,data: 与负载间无空格也解析', async () => {
    const events = await collectEvents(['data:{"choices":[{"delta":{"content":"紧凑格式"}}]}\r\n\r\ndata: [DONE]\r\n\r\n']);
    expect(events).toEqual([{ type: 'delta', text: '紧凑格式' }, { type: 'done' }]);
  });
});

describe('streamChat', () => {
  it('用 fake fetchImpl 流式返回:累计文本正确、finishReason=stop、onChunk 逐段回调', async () => {
    const frames = [
      'data: {"choices":[{"delta":{"content":"窗前明月"}}]}\n\n',
      // 故意把换行切进下一帧,验证 fetch 层 chunk 边界处理
      'data: {"choices":[{"delta":{"content":"光，"}}]}\n',
      '\ndata: {"choices":[{"delta":{"content":"疑是地上霜"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n'
    ];
    const fetchImpl = vi.fn(async () => sseResponse(frames));
    const chunks: string[] = [];
    const result = await streamChat(opts(), { fetchImpl, onChunk: (t) => chunks.push(t) });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result.text).toBe('窗前明月光，疑是地上霜');
    expect(result.finishReason).toBe('stop');
    expect(chunks).toEqual(['窗前明月', '光，', '疑是地上霜']);
    expect(chunks.join('')).toBe(result.text);
  });

  it('请求形状正确:POST {baseUrl}/chat/completions、Bearer 头、JSON 头、默认 temperature=0.9、无 max_tokens', async () => {
    const fetchImpl = vi.fn(async () => sseResponse(['data: [DONE]\n\n']));
    await streamChat(opts(), { fetchImpl, onChunk: () => undefined });

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.example.com/chat/completions');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({
      'Content-Type': 'application/json',
      Authorization: 'Bearer sk-test-123'
    });
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body).toEqual({
      model: 'test-model',
      messages: [{ role: 'user', content: '续写下面的故事。' }],
      temperature: 0.9,
      stream: true
    });
  });

  it('baseUrl 尾部斜杠归一化;显式 temperature/maxTokens 进请求体', async () => {
    const fetchImpl = vi.fn(async () => sseResponse(['data: [DONE]\n\n']));
    await streamChat(opts({ baseUrl: 'https://api.example.com/v1/', temperature: 1.2, maxTokens: 512 }), {
      fetchImpl,
      onChunk: () => undefined
    });

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.example.com/v1/chat/completions');
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body.temperature).toBe(1.2);
    expect(body.max_tokens).toBe(512);
  });

  it('401 时抛中文错误,含 status 与 body 前 200 字', async () => {
    const fetchImpl = vi.fn(async () => new Response('{"error":{"message":"无效的 API Key"}}', { status: 401 }));
    await expect(streamChat(opts(), { fetchImpl, onChunk: () => undefined })).rejects.toThrow(
      'AI 服务错误(HTTP 401):{"error":{"message":"无效的 API Key"}}'
    );
  });

  it('非 2xx 的 body 超过 200 字时只截取前 200 字', async () => {
    const longBody = 'x'.repeat(500);
    const fetchImpl = vi.fn(async () => new Response(longBody, { status: 500 }));
    const err: unknown = await streamChat(opts(), { fetchImpl, onChunk: () => undefined }).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message.startsWith('AI 服务错误(HTTP 500):')).toBe(true);
    expect(message).toBe(`AI 服务错误(HTTP 500):${'x'.repeat(200)}`);
  });

  it('流内 error 事件抛出中文包装错误', async () => {
    const fetchImpl = vi.fn(async () => sseResponse(['data: {"error":{"message":"额度用尽"}}\n\n']));
    await expect(streamChat(opts(), { fetchImpl, onChunk: () => undefined })).rejects.toThrow(
      'AI 服务错误:额度用尽'
    );
  });

  it('响应挂起(永不 resolve)超时:抛中文「AI 响应超时(超过 X 秒)」且底层请求 signal 已 abort', async () => {
    const { fetchImpl, requestSignal } = hangingFetch();
    const err: unknown = await streamChat(opts({ timeoutMs: 50 }), {
      fetchImpl,
      onChunk: () => undefined
    }).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('AI 响应超时(超过 0.05 秒)');
    expect(requestSignal()?.aborted).toBe(true);
  });

  it('首块后持续产出不超时:累计时长超过 timeoutMs 仍正常返回(收到增量即重置计时)', async () => {
    const fetchImpl = scheduledFetch(
      [
        { at: 10, frame: sseDeltaFrame('首') },
        { at: 30, frame: sseDeltaFrame('块') },
        { at: 50, frame: sseDeltaFrame('后') },
        { at: 70, frame: sseDeltaFrame('持') },
        { at: 90, frame: sseDeltaFrame('续') },
        { at: 110, frame: sseDeltaFrame('产') },
        { at: 130, frame: sseDeltaFrame('出') }
      ],
      true
    ).fetchImpl;
    const chunks: string[] = [];
    const startedAt = Date.now();
    const result = await streamChat(opts({ timeoutMs: 100 }), {
      fetchImpl,
      onChunk: (t) => chunks.push(t)
    });

    expect(result.text).toBe('首块后持续产出');
    expect(chunks.join('')).toBe(result.text);
    expect(Date.now() - startedAt).toBeGreaterThan(100); // 总时长超过 timeoutMs 仍不超时
  });

  it('产出几块后卡死:空闲超过 timeoutMs → 超时中止(流式推进不算超时,卡住才算)', async () => {
    const fetchImpl = scheduledFetch(
      [
        { at: 10, frame: sseDeltaFrame('第一') },
        { at: 40, frame: sseDeltaFrame('块后') }
      ],
      false
    ).fetchImpl;
    const err: unknown = await streamChat(opts({ timeoutMs: 80 }), {
      fetchImpl,
      onChunk: () => undefined
    }).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('AI 响应超时(超过 0.08 秒)');
  });

  it('显式 deps.signal 中止优先于超时:挂起中 abort → 以 AbortError 拒绝,不误报为中文超时', async () => {
    const controller = new AbortController();
    const { fetchImpl, requestSignal } = hangingFetch();
    const p = streamChat(opts({ timeoutMs: 60_000 }), {
      fetchImpl,
      onChunk: () => undefined,
      signal: controller.signal
    }).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(requestSignal()).toBeDefined(); // fetch 已收到(内部组合的)signal
    controller.abort();
    const err: unknown = await p;
    expect((err as { name?: string }).name).toBe('AbortError');
    expect((err as Error).message).not.toContain('AI 响应超时');
    expect(requestSignal()?.aborted).toBe(true);
  });

  it('deps.signal 在入口已 abort:立即按 abort 处理,不启动超时计时', async () => {
    const controller = new AbortController();
    controller.abort();
    const { fetchImpl } = hangingFetch();
    const err: unknown = await streamChat(opts({ timeoutMs: 50 }), {
      fetchImpl,
      onChunk: () => undefined,
      signal: controller.signal
    }).then(
      () => undefined,
      (e: unknown) => e
    );
    expect((err as { name?: string }).name).toBe('AbortError');
    expect((err as Error).message).not.toContain('AI 响应超时');
  });
});

describe('chatOnce', () => {
  it('收集 streamChat 全文返回(多帧 delta + finish_reason,不抛;fetchImpl 注入生效)', async () => {
    const frames = [
      'data: {"choices":[{"delta":{"content":"窗前明月"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"光，"}}]}\n',
      '\ndata: {"choices":[{"delta":{"content":"疑是地上霜"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n'
    ];
    const fetchImpl = vi.fn(async () => sseResponse(frames));
    const text = await chatOnce(opts(), { fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(text).toBe('窗前明月光，疑是地上霜');
  });

  it('401 错误原样上抛(非 2xx 中文包装,含 status 与 body 截断)', async () => {
    const fetchImpl = vi.fn(async () => new Response('{"error":{"message":"无效的 API Key"}}', { status: 401 }));
    await expect(chatOnce(opts(), { fetchImpl })).rejects.toThrow(
      'AI 服务错误(HTTP 401):{"error":{"message":"无效的 API Key"}}'
    );
  });

  it('流内 error 事件同样上抛中文包装错误(不做本地兜底)', async () => {
    const fetchImpl = vi.fn(async () => sseResponse(['data: {"error":{"message":"额度用尽"}}\n\n']));
    await expect(chatOnce(opts(), { fetchImpl })).rejects.toThrow('AI 服务错误:额度用尽');
  });

  it('chatOnce 同路径超时(内部走 streamChat):挂起 fetch + 短 timeoutMs → 中文超时并中止', async () => {
    const { fetchImpl, requestSignal } = hangingFetch();
    const err: unknown = await chatOnce(opts({ timeoutMs: 50 }), { fetchImpl }).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('AI 响应超时(超过 0.05 秒)');
    expect(requestSignal()?.aborted).toBe(true);
  });
});
