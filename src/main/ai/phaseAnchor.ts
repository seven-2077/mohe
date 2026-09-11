// mock:// 的**阶段结构锚点**判定(M3 Task 1 ④):把「末条 system 前缀锚点 + 全文词表」升级为
// 「system 身份块锚点」,使 mock 的阶段识别不再被注入进 system 的用户文本(style.md 等)污染。
//
// 为什么需要:mock 的旧判定是 `systemText.includes(阶段词)`,而 system 文本里可能含**用户可编辑**
// 的内容 —— M1 写作路径(ai/prompts.buildSystem)把 style.md 原文注入 system 的【风格档案】段。
// 一旦档案里出现「章节摘要」「一致性检查」等阶段词(用户把功能名写进档案、或从别处粘贴的说明),
// 旧实现会把一次续写请求误判成摘要/一致性阶段,回 canned JSON 而不是正文。
//
// 结构锚点口径(不改任何生产提示词 → 对真实模型输出零影响):
//   - 身份块:system 文本中**首个空行之前**的内容(第一部分);若整段没有空行,退化取**首行**(最保守)。
//   - 阶段词只在身份块内匹配;身份块之外(被注入的档案/背景段落)一律不参与判定。
//   各阶段提示词的「身份 + 【当前任务】」都写在同一身份块里(见 director/prompts.buildSystem、
//   quality/summary、quality/consistency、quality/distill),而注入文本永远落在身份块之后 ——
//   故该口径对污染**结构性免疫**;这条不变式由 phaseAnchor.test 用真实提示词构建器锁定(改词/
//   挪段落即测试红)。
//   - 为什么不用「在 system 首行插机器标记 [[PHASE:x]]」方案:标记必然进入真实模型的提示词
//     (mock 与真实 provider 共用同一批消息),而 write/续写阶段的输出纪律要求「只输出正文」——
//     机器指令行存在被回显进正文或干扰指令遵循的风险;要在 provider 层剥除则引入跨切面隐式行为。
//     结构锚点用「位置」而不是「额外内容」达成同一判别力,且不需要改动生产提示词。
//
// 约束:纯 TS、常量 + 纯函数;不 import Electron / node:*;除 ChatMsg 形状外不依赖任何运行时模块。
import type { StreamOpts } from './provider'

/** mock:// 下可识别的阶段(导演 5 阶段 + 质检/蒸馏 3 阶段)。 */
export type MockDirectorPhase =
  'menu' | 'plan' | 'outline' | 'write' | 'selfcheck' | 'summary' | 'consistency' | 'distill'

/**
 * 身份块的阶段词表(顺序 = 判定优先级;各词在**自己**的身份块里彼此唯一)。
 * 与 director/prompts 的 DUTY 行、quality/summary 与 quality/consistency 的身份句、
 * quality/distill 的身份行一一对应;耦合由 phaseAnchor.test 用真实构建器锁定(改词即测试红)。
 */
export const PHASE_ANCHORS: ReadonlyArray<readonly [MockDirectorPhase, string]> = [
  ['selfcheck', '质检总编'], // director/prompts DUTY.selfcheck
  ['write', '执行编剧'], // director/prompts DUTY.write
  ['outline', '滚动规划'], // director/prompts DUTY.outline(rolling 并入)
  ['plan', '整本可执行的全书规划'], // director/prompts DUTY.plan
  ['menu', '题材方向提案'], // director/prompts DUTY.menu
  ['summary', '章节摘要'], // quality/summary 身份句
  ['consistency', '一致性检查'] // quality/consistency 身份句
] as const

/**
 * 风格蒸馏的身份行前缀(M2b Task 4;quality/distill.buildDistillMessages 的 system 首行)——
 * 位于身份块内,故同样按「首块 + 前缀」判定,与 PHASE_ANCHORS 同一条结构口径。
 */
export const DISTILL_SYSTEM_PREFIX = '【身份】你是资深网文编辑部的风格分析师'

/**
 * 身份块锚点:system 首个空行之前的内容(无空行分隔时只取首行,最保守)。
 * 见文件头「结构锚点口径」:这是判定阶段词的**唯一**作用域。
 */
export function systemAnchorBlock(systemText: string): string {
  const blocks = systemText.split('\n\n')
  const head = blocks[0] ?? ''
  if (blocks.length > 1) return head.trim()
  return (head.split('\n')[0] ?? '').trim()
}

/**
 * 从 system 文本判定阶段(仅看身份块):
 * @returns 命中的阶段;身份块不含任何阶段词(如 M1 写作路径的 system)→ null(回落动作探测)。
 */
export function detectPhaseFromSystem(systemText: string): MockDirectorPhase | null {
  const block = systemAnchorBlock(systemText)
  if (block.startsWith(DISTILL_SYSTEM_PREFIX)) return 'distill'
  for (const [phase, anchor] of PHASE_ANCHORS) {
    if (block.includes(anchor)) return phase
  }
  return null
}

/** 取末条 system 消息内容(阶段判定只看系统角色;M1 提示词的 system 不含任何阶段词)。 */
export function lastSystemContent(messages: StreamOpts['messages']): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'system') return messages[i].content
  }
  return ''
}

/** 取末条 user 消息内容(mock 只看「用户对模型的请求」,system 背景不参与动作判定)。 */
export function lastUserContent(messages: StreamOpts['messages']): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') return messages[i].content
  }
  return ''
}
