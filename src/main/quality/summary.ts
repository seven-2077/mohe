// 章节摘要服务(M2a Task 2):读一章正文 → 构建中文提示词(要求纯 JSON)→
// 经注入 chat 取全文 → extractJson/字段归一 → sortKey 回填 → saveSummary 落盘 → 返回摘要。
//
// 约束(见内部计划文档 Global Constraints / Task 2):
// - 纯 TS、禁 Electron;文件 IO 全部经 domain/library 与 director/planfiles(两者均纯 Node fs);
// - AI 通道为注入 chat((messages) => Promise<string>),mock:// 由调用方把 chat 接到 mockStream
//   (mock 按 system 阶段词『章节摘要』回 canned JSON);本文件不 import ai/provider 运行时,
//   只 type-import ChatMsg(消息形状单一来源 ../ai/provider,与 director/prompts 同法);
// - 容错:空正文(或该 sortKey 无章节)直接返回 null、不调模型;AI 输出无法解析为合格摘要时
//   重采样重试一次,仍失败抛中文错误(不崩、不落盘垃圾文件);
// - sortKey 白名单 ^[0-9]{3}$(防路径穿越,与 engine 的 assertKey 口径一致);
//   落盘键以调用方传入的 sortKey 为权威,AI JSON 内的 sortKey 一律回填覆盖。
import type { ChatMsg } from '../ai/provider'
import type { ChapterSummary } from '../director/planfiles'
import { saveSummary } from '../director/planfiles'
import { extractJson } from '../director/parse'
import { listChapters, readChapter } from '../domain/library'
import { recordAudit } from './audit' // M2a Task 4:摘要 AI 调用账本(每尝试一行)

/** 摘要长度契约:≤300 字(提示词与 normalize 不硬截断,由提示词纪律 + mock canned 同守)。 */
export const SUMMARY_MAX_CHARS = 300

/** AI 输出解析失败时的重采样次数(含首次;即坏输出共允许重试一次)。 */
export const SUMMARY_ATTEMPTS = 2

/** 章节键白名单:仅三位数字(章节文件/摘要文件名前缀;与 engine SORT_KEY_RE 同口径)。 */
const SORT_KEY_RE = /^[0-9]{3}$/

/** 可索引对象守卫(AI JSON 由对象/数组构成,不含函数)。 */
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null

/** 必填文本:仅接受非空白字符串;缺失/非 string/全空白 → null。 */
function requiredText(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v : null
}

/** string[] 归一:undefined → [];非数组或含非字符串元素 → null;空白元素剔除、条目 trim(人名/事项去首尾空白)。 */
function stringList(v: unknown): string[] | null {
  if (v === undefined) return []
  if (!Array.isArray(v)) return null
  const out: string[] = []
  for (const e of v) {
    if (typeof e !== 'string') return null
    const t = e.trim()
    if (t !== '') out.push(t)
  }
  return out
}

// ---- 提示词 ---------------------------------------------------------------

/**
 * 构建章节摘要的 [system, user] 消息。
 * system 的身份块必须含阶段词『章节摘要』(mock:// 按末条 system 的**身份块**结构锚点探测回
 * canned,见 ai/phaseAnchor;导演提示词的身份块不含该词,互不误判)。
 * user 内嵌【本章正文】与「人名启发」提示(出场人物从正文实际出现的人名提取,不臆造)。
 */
export function buildSummaryMessages(正文: string): ChatMsg[] {
  const system = [
    '【身份】你是资深网文编辑部的章节摘要助手:为刚定稿的章节做结构化摘要,供后续章节衔接与质量复核复用。',
    '【当前任务】对本章正文做章节摘要:概括实际发生的事、章内关键变化、出场人物与整体情绪,输出固定结构的纯 JSON。',
    '【输出纪律】只输出一个纯 JSON 对象,除此之外不输出任何前言、解释、正文或 Markdown 排版;允许用 ```json 围栏包裹(解析时会自动剥除)。'
  ].join('\n\n')
  const user = [
    '【任务】阅读下面【本章正文】,为它生成结构化摘要。',
    '【产出要求】',
    `1. 摘要:一段话概括本章的起点、冲突与结果,不超过 ${SUMMARY_MAX_CHARS} 字,只写事实不写空话;`,
    '2. 关键变化:2-6 项,每项一句话,列出本章真正推动剧情的具体变化/事件;',
    '3. 出场人物:数组,只列本章正文中实际登场(有台词或有戏份动作)的人物姓名;',
    '   人名启发:正文中的人名常出现在「说/道/问/喊/笑/看/走/拉住/拦住」等动作附近,',
    '   请从【本章正文】原文中提取姓名,不得臆造正文未出现的人物;',
    '4. 情绪:一句话情绪标签,标定本章整体基调。',
    '只输出如下结构的纯 JSON,字段名与层级原样、不得增减,不得输出 JSON 之外的任何文字:',
    '{"摘要":"……","关键变化":["……"],"出场人物":["……"],"情绪":"……"}',
    '【本章正文】',
    `${正文.trim()}`
  ].join('\n')
  return [
    { role: 'system', content: system },
    { role: 'user', content: user }
  ]
}

// ---- 归一 ----------------------------------------------------------------

/** 摘要归一:核心字段 摘要 必填非空;数组字段须为 string[];情绪为字符串(可空);
 *  AI JSON 中的 sortKey(通常缺省)只透传,权威键由调用方回填。不合格返回 null。 */
export function normalizeSummary(v: unknown): ChapterSummary | null {
  if (!isRecord(v)) return null
  const 摘要 = requiredText(v.摘要)
  if (摘要 === null) return null
  const 关键变化 = stringList(v.关键变化)
  if (关键变化 === null) return null
  const 出场人物 = stringList(v.出场人物)
  if (出场人物 === null) return null
  const 情绪 = typeof v.情绪 === 'string' ? v.情绪.trim() : ''
  const sortKey = typeof v.sortKey === 'string' ? v.sortKey : ''
  return { sortKey, 摘要, 关键变化, 出场人物, 情绪 }
}

/** 从脏文本提摘要:extractJson + normalize;任一环节失败返回 null(触发重试)。 */
export function parseSummaryText(raw: string): ChapterSummary | null {
  const parsed = extractJson<unknown>(raw)
  return parsed === null ? null : normalizeSummary(parsed)
}

// ---- 正文读取 -------------------------------------------------------------

/** 按 sortKey 定位章节并读回正文;该 sortKey 无章节或正文为空白 → null。 */
async function readChapterTextOf(
  root: string,
  bookId: string,
  sortKey: string
): Promise<string | null> {
  for (const c of await listChapters(root, bookId)) {
    if (c.sortKey === sortKey) {
      const text = await readChapter(root, bookId, c.id).catch(() => '')
      return text.trim() === '' ? null : text
    }
  }
  return null
}

// ---- 主入口 ---------------------------------------------------------------

export interface SummarizeChapterInput {
  root: string
  bookId: string
  sortKey: string
  /** AI 通道:接收 [system, user] 消息并返回完整文本(mock:// 与真实 provider 皆可注入)。 */
  chat: (messages: ChatMsg[]) => Promise<string>
  /**
   * M2a Task 4 账本(可选):提供 { file, provider } 时,本服务内的每次 chat 调用
   * (含解析失败重试的每一次)都写一行账本(场景='summary',动作='章节摘要')。
   * provider 由调用方给出:接 mock:// 通道传 'mock',真实通道传 baseUrl 宿主。缺省不记账。
   */
  audit?: { file: string; provider: string }
}

/**
 * 为一章生成结构化摘要并落盘 _plan/摘要/{sortKey}.json。
 * @returns 归一后的摘要对象(已落盘);该 sortKey 无章节或正文为空 → null(不调模型)。
 * @throws  AI 输出在重试上限内仍无法解析为合格摘要时抛中文错误(不落盘);sortKey 非法亦抛中文。
 */
export async function summarizeChapter(
  input: SummarizeChapterInput
): Promise<ChapterSummary | null> {
  const { root, bookId, sortKey, chat, audit } = input
  if (!SORT_KEY_RE.test(sortKey)) {
    throw new Error(`非法章节键:${sortKey}(须为三位数字,如 001)`)
  }
  const 正文 = await readChapterTextOf(root, bookId, sortKey)
  if (正文 === null) return null // 章节不存在/正文为空:不调模型,直接返回 null

  const messages = buildSummaryMessages(正文)
  let last: ChapterSummary | null = null
  for (let attempt = 1; attempt <= SUMMARY_ATTEMPTS; attempt++) {
    // chat 自身抛错(网络/超时)原样上抛,不吞;有账本时每次尝试记一行(ok 反映 chat 调用本身)
    const raw = await (audit === undefined
      ? chat(messages)
      : recordAudit(
          audit.file,
          { 场景: 'summary', 动作: '章节摘要', provider: audit.provider },
          () => chat(messages)
        ))
    last = parseSummaryText(raw)
    if (last !== null) break
  }
  if (last === null) {
    throw new Error(
      `章节摘要解析失败:AI 输出无法解析为合格摘要 JSON(已重试 ${SUMMARY_ATTEMPTS} 次)`
    )
  }
  // sortKey 回填:以调用方传入的键为权威归档键(白名单已校验),覆盖 AI JSON 内可能的杂键
  const summary: ChapterSummary = { ...last, sortKey }
  await saveSummary(root, bookId, summary)
  return summary
}
