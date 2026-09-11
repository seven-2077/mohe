// AI 执行编排(runAi / testConnection):把「设置 → 上下文 → 提示词 → 流式调用 → 分块回调」串成一条管线。
//
// 约束(见计划 Global Constraints 与 Task 6):
// - 纯编排、禁 Electron / node:* 运行时依赖:设置文件路径、书库根目录、streamChat 实现与
//   结束/分块回调全部经 AiRunIO 注入(生产由 ipc.ts 组装,测试注入 fake 与临时目录)。
// - runner/ipc/preload 属于 Electron 层,但 runner 自身不 import Electron —— 这正是「纯编排」的边界。
//
// 设计说明:
// - runAi 永不抛出:任何路径(成功/业务错误/HTTP 错误/流内错误/取消)都以恰好一次 onDone 收尾,
//   调用方(ipc)拿到结果后负责转发与清理。错误文案保持中文(来自 settings/context/prompts/provider 既有契约)。
// - provider 解析(承接 Task 1 note):优先取 isDefault 的 provider;没有默认时退而取 providers[0];
//   一条都没有 → 中文「请先在设置中配置 AI 服务商」,不发起任何请求。
// - 流式结束(承接 Task 2 note):无论正常结束还是中途失败,都统一以 onDone 收尾;
//   流内 error 晚到/断流这类「已产出部分文本后失败」,标记 ok=false 并带 error,fullText 保留已收部分,
//   渲染层可据此决定是否保留半成品。
// - 取消:经 io.signal 传递 AbortSignal;底层抛 AbortError 时给出明确的「已取消」文案,同样走 onDone 收尾。
import { loadSettings } from '../settings'
import type { ProviderConfig } from '../settings'
import { streamChat } from './provider' // provider 为纯 TS(禁 Electron),runner 可直接依赖
import type { ChatMsg, StreamOpts, StreamResult } from './provider'
import { isMockUrl, mockStream } from './mock' // Task 9:mock:// 本地假流式(零网络)
import { assembleContext } from './context'
import { buildMessages } from './prompts'
import type { AiAction } from './prompts'
import { providerName, recordAudit } from '../quality/audit' // M2a Task 4:AI 调用账本(挂点收敛)

/** ai:run 请求载荷(渲染层 → 主进程),与计划 Task 6 IPC 契约一致。 */
export interface AiRunRequest {
  action: AiAction
  bookId: string
  chapterId: string
  /** 编辑器选中片段(rewrite 必须携带);未选中时省略。 */
  selection?: string
  /** 用户附加说明;可选。 */
  instruction?: string
}

/** runAi 的依赖注入面:文件路径 + 回调 + 可替换的流式实现(测试注入 fake)。 */
export interface AiRunIO {
  /** 设置文件路径(loadSettings;文件不存在视为 { providers: [] })。 */
  settingsFile: string
  /** 书库根目录(assembleContext)。 */
  libraryRoot: string
  /** 流式实现:生产传 provider.ts 的 streamChat,测试传 fake。 */
  streamChat: typeof streamChat
  /** 每收到一段增量文本即回调(转发给渲染层 'ai:chunk')。 */
  onChunk: (text: string) => void
  /** 运行收尾(成功/失败/取消都恰好回调一次;渲染层 'ai:done')。 */
  onDone: (r: { ok: boolean; error?: string; fullText?: string }) => void
  /** 取消信号:abort 后终止进行中的 streamChat。 */
  signal?: AbortSignal
  /**
   * AI 调用账本文件路径(userData/ai-audit.jsonl;由主进程 index.ts 提供)。
   * 缺省 undefined = 不记账(单测/未接账本时零行为变化);mock:// 调用同样记一行(provider='mock')。
   */
  auditFile?: string
}

/** onDone 载荷类型。 */
export type AiRunDone = Parameters<AiRunIO['onDone']>[0]

/** 统一错误文案:Error 取 message,其余 String 兜底。 */
function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** 是否是用户取消(AbortController.abort 引发的底层拒绝,Error/DOMException 的 name 均为 AbortError)。 */
function isAbort(err: unknown): boolean {
  return (
    typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError'
  )
}

/**
 * 执行一次 AI 写作:loadSettings → 取默认 provider → assembleContext → buildMessages → streamChat
 * 分块转发,结束时统一回调 onDone(内部绝不抛出)。
 *
 * 取消语义:io.signal.abort 后底层拒绝(AbortError)→ onDone({ ok:false, error:'已取消' });
 * 若取消前已产出部分文本,fullText 一并保留,便于渲染层展示半成品。
 */
export async function runAi(req: AiRunRequest, io: AiRunIO): Promise<void> {
  let partial = '' // 已转发给 onChunk 的累计文本(runner 自行聚合,不依赖 streamChat 的返回值)
  let ended = false
  const end = (r: AiRunDone): void => {
    if (ended) return // 恰好一次
    ended = true
    try {
      io.onDone(r)
    } catch {
      /* 回调自身异常不得破坏编排(渲染层窗口销毁等场景) */
    }
  }

  try {
    // 1) provider 解析:默认 → 第一个;都没有 → 中文错误(Task 1 note 承接)
    const settings = await loadSettings(io.settingsFile)
    const provider =
      settings.providers.find((p) => p.isDefault === true) ?? settings.providers[0] ?? null
    if (provider === null) {
      end({ ok: false, error: '请先在设置中配置 AI 服务商' })
      return
    }

    // 2) 上下文包 + 动作提示词(书/章不存在、rewrite 缺 selection 等在此抛中文错误)
    const ctx = await assembleContext(io.libraryRoot, req.bookId, req.chapterId, {
      selection: req.selection,
      instruction: req.instruction
    })
    const messages: ChatMsg[] = buildMessages(req.action, ctx)

    // 3) 引擎选择(Task 9):provider.baseUrl 以 mock:// 开头 → 走 mockStream(内置假流式,
    //    零网络、无 Key 可用);否则走 io.streamChat(生产 = provider.streamChat,测试 = fake)。
    //    mock 分支只在 mock:// 时生效:既有 https 路径行为与测试完全不变。
    const engine: (
      o: StreamOpts,
      deps: { onChunk: (text: string) => void; signal?: AbortSignal }
    ) => Promise<StreamResult> = isMockUrl(provider.baseUrl)
      ? (o, deps) => mockStream(o, deps.onChunk, deps.signal)
      : (o, deps) => io.streamChat(o, deps)

    // 4) 流式调用:逐段转发并累计;成功/失败/取消统一收尾。
    //    M2a Task 4 账本:recordAudit 包住本次真实调用(引擎选择已含 mock 分流 → mock 也记),
    //    一次 runAi 恰一行;provider 记 'mock'(mock://)或 baseUrl 的 host。
    try {
      await recordAudit(
        io.auditFile,
        { 场景: 'm1-run', 动作: req.action, provider: providerName(provider.baseUrl) },
        () =>
          engine(
            {
              messages,
              baseUrl: provider.baseUrl,
              apiKey: provider.apiKey,
              model: provider.model
            },
            {
              onChunk: (text: string) => {
                partial += text
                try {
                  io.onChunk(text)
                } catch {
                  /* 转发失败不影响累计(渲染层可能已销毁) */
                }
              },
              signal: io.signal
            }
          )
      )
      end({ ok: true, fullText: partial })
    } catch (streamErr) {
      if (isAbort(streamErr)) {
        // 用户取消:给明确文案;有半成品时 fullText 一并保留给渲染层
        end({ ok: false, error: '已取消', ...(partial !== '' ? { fullText: partial } : {}) })
      } else if (partial !== '') {
        // 断流 / 流内 error 晚到 / HTTP 失败且已有部分文本:ok=false + error,fullText 保留已收部分
        end({ ok: false, error: errText(streamErr), fullText: partial })
      } else {
        end({ ok: false, error: errText(streamErr) })
      }
    }
  } catch (err) {
    // 设置读取 / 上下文 / 提示词层错误(文案均为中文,原样透传)
    end({ ok: false, error: errText(err) })
  }
}

/**
 * 连接测试:对给定 provider 发起一次最小 chat(maxTokens 8),校验「可达 + Key 有效」。
 * 返回 { ok:true } 或 { ok:false, error }(error 为 provider.ts 的中文包装文案,含 HTTP 状态/截断 body)。
 * 永不抛出;fetchImpl 供测试注入 fake(不真发网络)。
 * M2a Task 4:opts.auditFile 提供时,每次测试尝试(含 mock:// 直测)都写一行账本(场景='test')。
 * M2a Task 6:渲染层经 ai:test(providerId) 调用 → testConnectionById(读明文设置文件按 id 组装本函数)。
 */
export async function testConnection(
  p: ProviderConfig,
  opts: { fetchImpl?: typeof fetch; auditFile?: string } = {}
): Promise<{ ok: true } | { ok: false; error: string }> {
  // 单次尝试(整段包进 recordAudit;mock:// 直测成功也记一行,provider='mock'):
  // mock:// 直连成功:mock 无真实服务可连,baseUrl 存在即可达;不发任何网络请求。
  const attempt = (): Promise<StreamResult> => {
    if (isMockUrl(p.baseUrl)) return Promise.resolve({ text: '' })
    return streamChat(
      {
        messages: [{ role: 'user', content: '连接测试' }],
        baseUrl: p.baseUrl,
        apiKey: p.apiKey,
        model: p.model,
        maxTokens: 8
      },
      { fetchImpl: opts.fetchImpl, onChunk: () => undefined }
    )
  }
  try {
    await recordAudit(
      opts.auditFile,
      { 场景: 'test', 动作: '连接测试', provider: providerName(p.baseUrl) },
      attempt
    )
    return { ok: true }
  } catch (err) {
    return { ok: false, error: errText(err) }
  }
}

/**
 * ai:test byId 的编排入口(M2a Task 6:渲染层不再传 key —— 只给 providerId):
 * 主进程按 id 读 settings 明文文件 → 组装完整 ProviderConfig → testConnection;
 * mock:// baseUrl 无 key 也直连成功(短路在 testConnection 内)。永不抛出。
 * 未知 id / 已删除 → { ok:false, error:中文 }(不发任何请求)。
 */
export async function testConnectionById(
  settingsFile: string,
  providerId: string,
  opts: { fetchImpl?: typeof fetch; auditFile?: string } = {}
): Promise<{ ok: true } | { ok: false; error: string }> {
  const settings = await loadSettings(settingsFile)
  const p = settings.providers.find((x) => x.id === providerId) ?? null
  if (p === null) {
    return { ok: false, error: '未找到该服务商(可能已被删除),请关闭设置后重开' }
  }
  return testConnection(p, opts)
}
