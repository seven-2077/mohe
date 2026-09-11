// OpenAI 兼容流式客户端 + SSE 解析(纯 TS,可单测)。
//
// 约束(见计划 Global Constraints):
// - 纯逻辑,禁止 import Electron / node:*;HTTP 一律走全局 fetch,并允许经 deps.fetchImpl 注入以便测试。
// - 不真发网络由测试通过 fake fetchImpl + new Response(new ReadableStream(...)) 实现。
//
// 设计说明:
// - streamChat 按 POST {baseUrl}/chat/completions 发起流式请求(stream:true),逐块读取响应体,
//   用 TextDecoder({stream:true}) 保证多字节 UTF-8 字符不被块边界切断,
//   再把每个已解码片段原样喂给 parseSseStream —— 行切分与"块切在行中间"的缓冲拼接都在解析器内完成。
// - parseSseStream 只关心以 `data:` 开头的行:增量内容产出 {type:'delta'},
//   `data: [DONE]` 产出 {type:'done'}(携带此前出现的 finish_reason),
//   负载是含 error 字段的 JSON 时产出 {type:'error'}。
// - 非 2xx 响应:读 body 前 200 字,抛中文错误「AI 服务错误(HTTP {status}):{body}」。
// - 超时兜底:streamChat/chatOnce 接受 o.timeoutMs(默认 DEFAULT_TIMEOUT_MS = 90 秒)。请求发出即计时,
//   收到任一 delta(含首块)即重置,连续 timeoutMs 无任何增量才判超时(流式推进不算超时、卡死才算);
//   到时 abort 底层请求并抛中文「AI 响应超时(超过 X 秒)」。实现为注入式看门狗(setTimeout + 内部
//   AbortController,与显式 deps.signal 组合):不用 AbortSignal.timeout,因其倒计时不可重置。
export interface ChatMsg {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** streamChat/chatOnce 默认响应超时毫秒数:90_000(90 秒)。收到 delta 即重置,空闲卡死才触发。 */
export const DEFAULT_TIMEOUT_MS = 90_000;

export interface StreamOpts {
  messages: ChatMsg[];
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature?: number;
  maxTokens?: number;
  /**
   * 响应超时毫秒数,缺省 DEFAULT_TIMEOUT_MS(90 秒)。语义:请求发出即计时,收到任一 delta
   * (含首块)即重置 —— 流式推进不算超时,只有连续 timeoutMs 无任何增量才判超时;到时 abort
   * 底层请求并抛中文「AI 响应超时(超过 X 秒)」。传 0/负数可关闭超时(一般不用)。
   */
  timeoutMs?: number;
}

export type SseEvent =
  | { type: 'delta'; text: string }
  | { type: 'done'; reason?: string }
  | { type: 'error'; message: string };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

/** 从 OpenAI 兼容错误体里取一段人类可读信息(error.message / error.type / 序列化兜底)。 */
function errorMessageOf(err: unknown): string {
  if (isRecord(err)) {
    if (typeof err.message === 'string' && err.message.length > 0) return err.message;
    if (typeof err.type === 'string') return err.type;
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
  return String(err);
}

/** 去掉行尾 \r(兼容 \r\n 换行);不做行首空格处理(那是 data: 值的规则)。 */
function chomp(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

/** `data:` 前缀之后的内容:SSE 规范允许恰一个可选前导空格,去掉它。 */
function dataPayload(line: string): string {
  const after = line.slice('data:'.length);
  return after.startsWith(' ') ? after.slice(1) : after;
}

/**
 * 把任意 AsyncIterable<string>(逐块文本,块可任意切分、可含多行、可含部分行)解析为 SSE 事件流。
 * - 内部维护行缓冲:只有遇到完整行才处理,块切在行中间也能正确拼接。
 * - 忽略空行、注释(: 开头)以及 event/id/retry 等非 data 字段行。
 * - 负载是 JSON 时取 choices[0].delta.content 产出 delta;取 choices[0].finish_reason 记为结束原因。
 * - `data: [DONE]` 产出 done 并结束;负载含 error 字段产出 error。
 */
export async function* parseSseStream(raw: AsyncIterable<string>): AsyncIterable<SseEvent> {
  let buffer = '';
  let lastReason: string | undefined;

  /** 解析一条 data: 的负载,产出事件;无法识别(空负载/非 JSON/无内容)返回 null。 */
  const handlePayload = (payload: string): SseEvent | null => {
    if (payload.length === 0) return null;
    if (payload === '[DONE]') {
      return lastReason !== undefined ? { type: 'done', reason: lastReason } : { type: 'done' };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload) as unknown;
    } catch {
      return null; // 非法 JSON 的 data 行(如心跳噪声)忽略
    }
    if (!isRecord(parsed)) return null;
    if (parsed.error !== undefined) {
      return { type: 'error', message: errorMessageOf(parsed.error) };
    }
    if (Array.isArray(parsed.choices)) {
      const first = parsed.choices[0];
      if (isRecord(first)) {
        if (typeof first.finish_reason === 'string' && first.finish_reason.length > 0) {
          lastReason = first.finish_reason;
        }
        const delta = first.delta;
        if (isRecord(delta) && typeof delta.content === 'string' && delta.content.length > 0) {
          return { type: 'delta', text: delta.content };
        }
      }
    }
    return null;
  };

  /** 处理一条完整行;是 data 行且有事件则产出,遇 done 表示流结束。 */
  const handleLine = (line: string): SseEvent | null => {
    const trimmed = chomp(line);
    if (!trimmed.startsWith('data:')) return null;
    return handlePayload(dataPayload(trimmed));
  };

  for await (const chunk of raw) {
    buffer += chunk;
    for (;;) {
      const nl = buffer.indexOf('\n');
      if (nl < 0) break; // 尚未凑齐一行,继续累积
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      const evt = handleLine(line);
      if (evt !== null) {
        yield evt;
        if (evt.type === 'done') return; // [DONE] 后不再解析剩余行
      }
    }
  }
  // 流的末尾可能没有换行符,处理残留的最后一截
  if (buffer.length > 0) {
    const evt = handleLine(buffer);
    if (evt !== null) yield evt;
  }
}

export interface StreamResult {
  text: string;
  finishReason?: string;
}

/**
 * 调用 OpenAI 兼容的 /chat/completions 流式接口。
 * @param o     请求参数(messages/baseUrl/apiKey/model 必填;temperature 默认 0.9;maxTokens/timeoutMs 可选)
 * @param deps  依赖注入:fetchImpl 缺省用全局 fetch;onChunk 每收到一段增量内容即回调;signal 传 AbortSignal
 * @returns     累计完整文本与结束原因(finish_reason;服务端未给则省略)
 * 非 2xx 抛中文错误:AI 服务错误(HTTP {status}):{body 前 200 字};流内 error 事件同样抛中文包装错误。
 * 超时语义见 StreamOpts.timeoutMs:请求发出即计时,收到任一 delta(含首块)即重置,只有"卡死"
 * (连续 timeoutMs 无增量)才判超时;到时 abort 底层请求并抛中文「AI 响应超时(超过 X 秒)」。
 * 显式 deps.signal 的 abort 优先于超时:一经 abort 立即中止底层请求,且不误报为中文超时。
 */
export async function streamChat(
  o: StreamOpts,
  deps: {
    fetchImpl?: typeof fetch;
    onChunk: (text: string) => void;
    signal?: AbortSignal;
  }
): Promise<StreamResult> {
  const baseUrl = o.baseUrl.replace(/\/+$/, '');
  const body: Record<string, unknown> = {
    model: o.model,
    messages: o.messages,
    temperature: o.temperature ?? 0.9,
    stream: true
  };
  if (o.maxTokens !== undefined) body.max_tokens = o.maxTokens;

  const fetchImpl = deps.fetchImpl ?? fetch;

  // —— 超时看门狗(注入式实现:setTimeout + 内部 AbortController;signal 可组合)——
  // 内部 controller.signal 传给 fetch;显式 deps.signal 的 abort 经监听转发到内部 controller
  // (调用方中止优先,不误报为超时)。收到 delta 时先清旧定时器再装新的 —— "首块/每块后重置"天然成立。
  const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const userSignal = deps.signal;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false; // 看门狗触发(超时)→ 抛中文
  let abortedByUser = false; // 显式 signal abort → 原样上抛

  const disarmWatchdog = (): void => {
    if (watchdog !== undefined) {
      clearTimeout(watchdog);
      watchdog = undefined;
    }
  };
  const armWatchdog = (): void => {
    disarmWatchdog();
    if (abortedByUser || timeoutMs <= 0) return; // 显式 abort 已生效 / 关闭超时 → 不再计时
    watchdog = setTimeout(() => {
      timedOut = true;
      controller.abort(); // 中止进行中的 fetch / 响应体读取
    }, timeoutMs);
  };
  const onUserAbort = (): void => {
    abortedByUser = true;
    disarmWatchdog();
    controller.abort();
  };
  if (userSignal !== undefined) {
    if (userSignal.aborted) onUserAbort(); // 入口已 abort:立即生效,不再起超时
    else userSignal.addEventListener('abort', onUserAbort, { once: true });
  }
  if (!abortedByUser) armWatchdog();

  try {
    const res = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${o.apiKey}`
      },
      body: JSON.stringify(body),
      signal: controller.signal
    });

    if (!res.ok) {
      const head = (await res.text()).slice(0, 200);
      throw new Error(`AI 服务错误(HTTP ${res.status}):${head}`);
    }
    if (res.body === null) {
      throw new Error('AI 服务错误:响应没有可读的流式内容');
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');

    // 逐块解码响应体:stream:true 模式保证跨块的 UTF-8 字符不被切断;结束后冲刷解码器残留。
    async function* rawChunks(): AsyncIterable<string> {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          yield decoder.decode(value, { stream: true });
        }
        yield decoder.decode(); // 冲刷残留的半个字符(通常为空串)
      } finally {
        reader.releaseLock();
      }
    }

    let text = '';
    let finishReason: string | undefined;
    for await (const evt of parseSseStream(rawChunks())) {
      switch (evt.type) {
        case 'delta':
          text += evt.text;
          deps.onChunk(evt.text);
          armWatchdog(); // 收到增量(含首块)→ 重置计时:流式推进不算超时
          break;
        case 'error':
          throw new Error(`AI 服务错误:${evt.message}`);
        case 'done':
          finishReason = evt.reason;
          break;
      }
      if (evt.type === 'done') break;
    }

    return finishReason !== undefined ? { text, finishReason } : { text };
  } catch (err) {
    // 看门狗触发的 abort → 中文化;显式 signal abort 与其余错误原样上抛
    if (timedOut && !abortedByUser) {
      throw new Error(`AI 响应超时(超过 ${timeoutMs / 1000} 秒)`);
    }
    throw err;
  } finally {
    disarmWatchdog();
    if (userSignal !== undefined) userSignal.removeEventListener('abort', onUserAbort);
  }
}

/**
 * 一次性收集 streamChat 全文的便利助手(非流式调用方使用;导演/编排层内部收集全文本自实现)。
 * - 语义:成功(含流自然结束、无 [DONE])→ 返回累计全文;streamChat 抛错(非 2xx / 流内 error /
 *   中止 / 超时)原样上抛 —— 纯透传,不做任何裁剪或改写;
 * - o.timeoutMs(默认 90 秒)随 o 一并透传,超时语义与 streamChat 相同;
 * - deps 与 streamChat 相同只收 fetchImpl(测试注入 fake);无需逐块回调时用它替代裸 streamChat
 *   (onChunk 置空),不必自己再拼一次全文。
 */
export async function chatOnce(
  o: StreamOpts,
  deps: { fetchImpl?: typeof fetch } = {}
): Promise<string> {
  const r = await streamChat(o, { fetchImpl: deps.fetchImpl, onChunk: () => undefined });
  return r.text;
}
