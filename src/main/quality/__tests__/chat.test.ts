// quality/chat.ts 单测(M2a Task 7):质检 IPC 组装逻辑(qualityChatFromSettings)——
// 读 settings 默认 provider → mock:// 分流(mockStream canned)/真实 provider 形状 → provider 记录名。
//
// 覆盖:
// - mock:// 默认 provider:chat(buildSummaryMessages) 回「章节摘要」canned JSON、chat(buildConsistencyMessages)
//   回「一致性检查」canned JSON —— 即 ipc 侧 quality:summary / quality:consistency 在 mock:// 下
//   可端到端出结果的直接证明(组装逻辑零 Electron,可纯逻辑直连验证);
// - isDefault 优先 / 无 isDefault 取第一条 / 一条都没有抛中文「请先在设置中配置 AI 服务商」;
// - https provider:只验 provider 记录名与 chat 形状(不真发网络)。
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { qualityChatFromSettings } from '../chat'
import { buildSummaryMessages } from '../summary'
import { buildConsistencyMessages } from '../consistency'
import { DIRECTOR_CONSISTENCY_JSON, DIRECTOR_SUMMARY_JSON } from '../../ai/mock'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'quality-chat-'))
})

/** 写一份 settings.json(providers 原样写入,形状同 main/settings 明文域)并返回路径。 */
async function settingsFileOf(providers: unknown[]): Promise<string> {
  const f = join(dir, 'settings.json')
  await writeFile(f, JSON.stringify({ providers }), 'utf8')
  return f
}

/** 合法 provider 基座(字段形状与 main/settings.ts ProviderConfig 一致)。 */
function providerOf(over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'p1',
    name: '测试服务商',
    baseUrl: 'https://api.example.com',
    model: 'm',
    apiKey: 'sk-x',
    ...over
  }
}

describe('qualityChatFromSettings:mock:// 分流(质检三操作 mock 演示的组装层证明)', () => {
  it('mock:// 默认 provider → 摘要提示词回「章节摘要」canned JSON,provider 记 mock', async () => {
    const file = await settingsFileOf([
      providerOf({ id: 'mock-p', baseUrl: 'mock://demo', apiKey: '', isDefault: true })
    ])
    const { chat, provider } = await qualityChatFromSettings(file)
    expect(provider).toBe('mock')
    const text = await chat(
      buildSummaryMessages('深夜,驾驶舱的灯暗了一盏。小满趴在货舱门上听了一阵。')
    )
    // mock canned = DIRECTOR_SUMMARY_JSON 原样(逐帧拼接 == 全文;JSON 可 parse 且含摘要字段)
    expect(JSON.parse(text)).toEqual(JSON.parse(DIRECTOR_SUMMARY_JSON))
  })

  it('mock:// → 一致性提示词回「一致性检查」canned JSON(恰 1 条 🟠/时间线)', async () => {
    const file = await settingsFileOf([
      providerOf({ id: 'mock-p', baseUrl: 'mock://demo', apiKey: '', isDefault: true })
    ])
    const { chat } = await qualityChatFromSettings(file)
    const text = await chat(
      buildConsistencyMessages('师徒绕行暗区,多跑三天,当夜就逼近暗区边界。', {
        人物: [],
        世界观: '边疆殖民地',
        卷走向: ['第一卷:绕行多跑三天'],
        类型: '星际公路片',
        梗概: '',
        档案: '',
        前章摘要: ''
      })
    )
    const parsed = JSON.parse(text) as { 问题: Array<{ 级别: string; 类型: string }> }
    expect(parsed.问题).toHaveLength(1)
    expect(parsed.问题[0].级别).toBe('🟠')
    expect(parsed.问题[0].类型).toBe('时间线')
    expect(text).toBe(DIRECTOR_CONSISTENCY_JSON)
  })
})

describe('qualityChatFromSettings:provider 解析规则', () => {
  it('isDefault 优先:两个 provider 且第二个为默认 → 取第二个(host 进 provider 名)', async () => {
    const file = await settingsFileOf([
      providerOf({ id: 'a', baseUrl: 'https://first.example.com' }),
      providerOf({ id: 'b', baseUrl: 'https://second.example.com', isDefault: true })
    ])
    const { provider } = await qualityChatFromSettings(file)
    expect(provider).toBe('second.example.com')
  })

  it('无 isDefault → 取 providers[0]', async () => {
    const file = await settingsFileOf([
      providerOf({ id: 'a', baseUrl: 'https://first.example.com' }),
      providerOf({ id: 'b', baseUrl: 'https://second.example.com' })
    ])
    const { provider } = await qualityChatFromSettings(file)
    expect(provider).toBe('first.example.com')
  })

  it('https 真实 provider:只验 chat 形状与 provider 记录名(不真发网络)', async () => {
    const file = await settingsFileOf([
      providerOf({ id: 'real', baseUrl: 'https://api.deepseek.com', isDefault: true })
    ])
    const { chat, provider } = await qualityChatFromSettings(file)
    expect(provider).toBe('api.deepseek.com')
    expect(typeof chat).toBe('function')
  })

  it('一条 provider 都没有 → 抛中文「请先在设置中配置 AI 服务商」', async () => {
    const file = await settingsFileOf([])
    await expect(qualityChatFromSettings(file)).rejects.toThrow('请先在设置中配置 AI 服务商')
  })
})
