// 质检服务 chat 组装小助手(M2a Task 7,ipc 侧复用 + 可单测):
// quality:summary / quality:consistency 的 AI 通道收敛点 —— 读 settings 默认 provider
// (规则与 engine.chatText / runner.runAi 一致:isDefault → 否则 providers[0];一条都没有抛中文),
// 再按 baseUrl 分流:mock:// → mockStream(内置 canned JSON,零网络、无需 Key),否则 → 真实
// streamChat 全量收集;返回 chat((messages) => Promise<string>) 与 provider 记录名
// (账本 provider 字段,规则同 quality/audit.providerName)。
//
// 约束:纯 TS、不 import Electron(settings 文件路径由调用方 ipc 注入 DEFAULT_SETTINGS_FILE);
// mock:// 分支零网络,故本模块可在 vitest 下直连验证(见 __tests__/chat.test.ts:
// 「mock:// 下 buildSummaryMessages/buildConsistencyMessages → 回各自 canned JSON」=
// IPC 组装逻辑的端到端证明)。
import { loadSettings } from '../settings'
import { isMockUrl, mockStream } from '../ai/mock'
import type { ChatMsg, StreamOpts } from '../ai/provider'
import { streamChat } from '../ai/provider'
import { providerName } from './audit'

/** 组装结果:chat = (messages) => 完整文本;provider = 账本记录名('mock' 或 baseUrl host)。 */
export interface QualityChat {
  chat: (messages: ChatMsg[]) => Promise<string>
  provider: string
}

/**
 * 从设置文件组装质检 chat(详见文件头注释)。
 * @throws 无任何 provider 时抛中文「请先在设置中配置 AI 服务商」(与 runner/engine 同文案)。
 */
export async function qualityChatFromSettings(settingsFile: string): Promise<QualityChat> {
  const settings = await loadSettings(settingsFile)
  const p = settings.providers.find((x) => x.isDefault === true) ?? settings.providers[0] ?? null
  if (p === null) throw new Error('请先在设置中配置 AI 服务商')
  const base: Pick<StreamOpts, 'baseUrl' | 'apiKey' | 'model'> = {
    baseUrl: p.baseUrl,
    apiKey: p.apiKey,
    model: p.model
  }
  // mock:// → mockStream(与 engine.chatText / runner 同分流);其余 → 真实 streamChat 全量收集
  const engine: (o: StreamOpts) => Promise<string> = isMockUrl(p.baseUrl)
    ? async (o) => (await mockStream(o, () => undefined)).text
    : async (o) => (await streamChat(o, { onChunk: () => undefined })).text
  return {
    chat: (messages) => engine({ ...base, messages }),
    provider: providerName(p.baseUrl)
  }
}
