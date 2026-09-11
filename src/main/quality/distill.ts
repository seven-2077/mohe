// 风格蒸馏服务(M2b Task 4):从一段「作家样本文本」提炼风格档案草稿的量化统计 + AI 要点。
//
// 约束(见计划 Global Constraints / Task 4):
// - 纯 TS、零 Electron、零文件 IO:样本文本经入参传入;AI 通道为注入 chat
//   ((messages) => Promise<string>);style.draft.md 的读写与「采纳覆盖 style.md + 备份」
//   在 domain/stylefile.ts(main 侧 Node fs 模块),本模块只做「统计 + 提炼 + 草稿文本」;
// - 统计纯函数 computeStats:确定性 —— 同一样本恒得同一结果(无随机、无外部输入、无时钟),
//   空文本 / 纯对话 / 超长句等边界均有定义(见 computeStats 注释),可单测;
// - 样本上限 DISTILL_SAMPLE_MAX_CHARS = 12000 字:超出从头部保留前 N 字(截尾);
//   统计与 AI 提炼使用同一份截后文本,保证「量化口径与 AI 所见样本」自洽(不另算全文);
// - AI 输出容错:extractJson(剥围栏 + 截断恢复)后 normalizeDistillNote 字段收窄;
//   归一失败重采样一次(共 DISTILL_ATTEMPTS = 2 次),仍失败抛中文错误(不落盘);
//   chat 自身抛错(网络/超时)原样上抛,不吞;
// - mock:// 由调用方把 chat 接到 mockStream(system 阶段词『风格蒸馏』→ canned JSON,
//   见 ai/mock.ts DIRECTOR_DISTILL_JSON),本文件不 import ai/provider 运行时,只 type-import ChatMsg。
//
// 统计口径(每项「注释口径」与 toStyleDraft 生成的统计表同文,保证可对人工核对):
// - 段落:按换行切分后的非空段落(去首尾空白后非空);
// - 句:在段落内按 。！？!?… 切出的完整句 + 段尾无标点的残余文字(残余也计一句,
//   与 deai.splitSentences 同语义);切句后再丢弃去空白不足 2 字的碎片句(切句标点后的闭引号
//   会被切成独立的 1 字残余,如整段「你来了。」的 '」' —— 与 deai.detectUniformity 同口径),
//   避免中文对白段落凭空多句、句数虚高且句长均值偏低;
// - 句长:单句去空白后的字数(按码点,避免代理对切半,与 deai.charsNoWs 同法;含句末标点,
//   与 deai 的句长口径一致);
// - 句长均值 = 各句句长的算术平均,1 位小数;句长离散度 CV = 标准差 / 均值,2 位小数
//   (0 = 句长整齐划一、节奏机械;越大越参差);
// - 对话句 = 句中含任一引号字符「」『』“”‘’"'(直引与弯引都算,单双引皆收) ——
//   这是「引号行」的句子级诚实近似:以「XX说:话」直陈不加引号的对话不计入(口径注明);
// - 虚词率 = 「的地得了着过把被」出现次数 / 非空白总字数(词表直接复用 deai.FUNCTION_WORDS,
//   与去 AI 味评分同一虚词概念,避免两处口径分叉);
// - 第一人称句 = 跳过句首引号/括号等开标记后以 我/俺/咱/吾 起句(含「我」在直接引语开头);
// - 各比例保留位数:占比类 2 位小数、虚词率 4 位小数(量级小)、句长均值 1 位小数。
import type { ChatMsg } from '../ai/provider'
import { extractJson } from '../director/parse'
import { recordAudit } from './audit' // M2a Task 4:风格蒸馏 AI 调用账本(每尝试一行;场景='distill')
import { FUNCTION_WORDS } from './deai'
import type { DistillNote, StyleStats } from '../../shared/types'

// M2b Task 4:跨 IPC DTO(StyleStats/DistillNote)上提 shared/types —— preload/渲染层与 IPC
// 边界同形;此处 type-only import 并 re-export(与 audit.ts/consistency.ts 同法),保持调用方路径。
export type { DistillNote, StyleStats } from '../../shared/types'

/** 单次蒸馏的样本上限(字符):超出截尾、只取头部前 N 字(统计与提炼同用截后文本)。 */
export const DISTILL_SAMPLE_MAX_CHARS = 12000

/** AI 输出解析失败时的重采样次数(含首次;即坏输出共允许重试一次,与 summary/consistency 同)。 */
export const DISTILL_ATTEMPTS = 2

/** 对话句判定用的引号字符集(直引/弯引、单双引全收;句中含其一即视为对话句)。 */
export const DIALOGUE_QUOTES = '「」『』“”‘’"\''

/** 第一人称句判定:句首(跳过引号/括号等开标记)首字在此集合内即计。 */
export const FIRST_PERSON_OPENERS = '我俺咱吾'

/** 句首跳过标记(开引号/开括号/间隔号/空白)——与 deai.clauseOpener 的 OPEN_SKIP 同思路。 */
const OPEN_SKIP = new Set(' \t「『“”"\'‘’(（[【《〈·'.split(''))

/** 切句标点(完整句结尾);无标点段尾残余仍计一句。 */
const SENT_END = /[^。！？!?…]*[。！？!?…]/g

// ---- 纯工具 --------------------------------------------------------------

/** 去空白后按码点取字符数组(避免代理对切半;与 deai.charsNoWs 同法)。 */
function charsNoWs(text: string): string[] {
  return Array.from(text.replace(/\s/g, ''))
}

/** 保留 n 位小数的确定性取整(有限浮点;0.1/0.2 等二进制表示差异不影响同输入同输出)。 */
function roundTo(x: number, digits: number): number {
  const f = 10 ** digits
  return Math.round(x * f) / f
}

/** 单段切句:完整句(含结尾标点)+ 无标点残余(trim 后非空才计);与 deai.splitSentences 同语义。 */
function splitParagraph(p: string): string[] {
  const out: string[] = []
  SENT_END.lastIndex = 0
  let m: RegExpExecArray | null
  let last = 0
  while ((m = SENT_END.exec(p)) !== null) {
    if (m[0].length > 0) out.push(m[0])
    last = SENT_END.lastIndex
  }
  const tail = p.slice(last).trim()
  if (tail !== '') out.push(tail)
  return out
}

/** 句首有效字符:跳过开引号/开括号/空白后的第一个字;整句都是这些标记 → ''。 */
function sentenceOpener(sentence: string): string {
  const chars = Array.from(sentence)
  let i = 0
  while (i < chars.length && OPEN_SKIP.has(chars[i])) i++
  return i < chars.length ? chars[i] : ''
}

// ---- 确定性统计 -------------------------------------------------------------

/**
 * 计算样本文本的风格量化统计(纯函数、确定性;空/空白文本 → 全零结构)。
 * 各项口径见文件头「统计口径」与导出常量注释;截断由 distill() 在调用前完成,
 * 本函数只对传入文本统计(不感知上限)。
 */
export function computeStats(样本: string): StyleStats {
  const text = typeof 样本 === 'string' ? 样本 : ''
  const all = charsNoWs(text)
  const empty: StyleStats = {
    样本字数: 0,
    段落数: 0,
    句数: 0,
    句长均值: 0,
    句长离散度: 0,
    对话占比: 0,
    虚词率: 0,
    第一人称比例: 0
  }
  if (all.length === 0) return empty

  // 段落 → 句(段落级切句,防止「段尾无标点 + 下段开头」被拼成一句)
  const paragraphs = text
    .split('\n')
    .map((p) => p.trim())
    .filter((p) => p !== '')
  // 丢弃去空白后不足 2 字的碎片句(splitParagraph 与 deai.splitSentences 同语义:切句标点后的
  // 闭引号/闭括号会被切成独立的 1 字残余,如整段为「你来了。」时的 '」')—— 与 deai.detectUniformity
  // 的 `charsNoWs(s).length >= 2` 同一口径。若不丢:中文对白段落(段尾带闭引号)会凭空多出一句
  // 1 字句,句数虚高、句长均值被拉低、CV 被抬高,而对话占比正是本功能的指标之一。
  const sentences = paragraphs
    .flatMap((p) => splitParagraph(p))
    .filter((s) => charsNoWs(s).length >= 2)

  const n = sentences.length
  if (n === 0) {
    // 全篇只有标点/单字碎片(如样本就是「。」):比例类无定义,但样本字数/段落数仍如实报告
    return { ...empty, 样本字数: all.length, 段落数: paragraphs.length }
  }
  const lens = sentences.map((s) => charsNoWs(s).length)
  const mean = lens.reduce((a, b) => a + b, 0) / n // 原始均值参与离散度,展示用取整值
  const variance = lens.reduce((acc, l) => acc + (l - mean) * (l - mean), 0) / n
  const cv = mean > 0 ? Math.sqrt(variance) / mean : 0

  let dialogue = 0
  let firstPerson = 0
  let funcCount = 0
  for (const s of sentences) {
    for (const ch of Array.from(s)) {
      if (DIALOGUE_QUOTES.includes(ch)) {
        dialogue++
        break
      }
    }
    const opener = sentenceOpener(s)
    if (opener !== '' && FIRST_PERSON_OPENERS.includes(opener)) firstPerson++
  }
  for (const ch of all) {
    if (FUNCTION_WORDS.includes(ch)) funcCount++
  }

  return {
    样本字数: all.length,
    段落数: paragraphs.length,
    句数: n,
    句长均值: roundTo(mean, 1),
    句长离散度: roundTo(cv, 2),
    对话占比: roundTo(dialogue / n, 2),
    虚词率: roundTo(funcCount / all.length, 4),
    第一人称比例: roundTo(firstPerson / n, 2)
  }
}

// ---- 提示词 ---------------------------------------------------------------

/**
 * 构建风格蒸馏的 [system, user] 消息。
 * system 的身份块必须以身份行开头(含阶段词『风格蒸馏』;mock:// 按末条 system 的**身份块**
 * 结构锚点探测回 canned,见 ai/phaseAnchor;导演/摘要/一致性提示词的身份块不含该词,互不误判)。
 * user 内嵌【样本正文】与产出纪律(只依据样本归纳、不臆造)。
 * 注意:distill() 在调用本函数前已完成 12000 字截尾,user 明示模型收到的是截后样本。
 */
export function buildDistillMessages(样本: string): ChatMsg[] {
  const system = [
    '【身份】你是资深网文编辑部的风格分析师:从一段作家样本文本中提炼可复用的文风要点,供本书后续写作遵循。',
    '【当前任务】对下方【样本正文】做风格蒸馏:提炼句式 / 用词 / 氛围特征,列出该风格下应避免的写法与适用边界,输出固定结构的纯 JSON。',
    '【输出纪律】只输出一个纯 JSON 对象,除此之外不输出任何前言、解释、正文或 Markdown 排版;允许用 ```json 围栏包裹(解析时会自动剥除)。'
  ].join('\n\n')
  const user = [
    '【任务】阅读下面【样本正文】,为它做风格蒸馏(拆书):把可迁移到本书写作的风格特征提炼成执行要点。',
    '【产出要求】',
    '1. 文风要点.句式:2-4 句话概括句式特征(长短句节奏、标点与对白引号习惯、常用句式骨架);',
    '2. 文风要点.用词:2-4 句话概括用词偏好(口语/书面、具象词与动作词习惯、方言/时代词,应避免的用词类型);',
    '3. 文风要点.氛围:1-2 句话概括整体情绪基调与营造方式;',
    '4. 文风要点.禁忌:数组,3-6 项,列出该风格下应避免的具体写法(每项一句话,可执行);',
    '5. 示例改写偏好:一句话给出「把直陈式表达改写为该风格」的示例(≤80 字);',
    '6. 不适配点:数组,列出「样张特征中可能与通用网文 / 常见题材冲突、需人工判断取舍」的点;没有就写空数组。',
    '【纪律】只依据【样本正文】归纳,不得臆造样本中不存在的特征;每项表述要具体、可执行。',
    '只输出如下结构的纯 JSON,字段名与层级原样、不得增减,不得输出 JSON 之外的任何文字:',
    '{"文风要点":{"句式":"……","用词":"……","氛围":"……","禁忌":["……"]},"示例改写偏好":"……","不适配点":["……"]}',
    '【样本正文】',
    `${样本.trim()}`
  ].join('\n')
  return [
    { role: 'system', content: system },
    { role: 'user', content: user }
  ]
}

// ---- 归一 ----------------------------------------------------------------

/** 可索引对象守卫(AI JSON 由对象/数组构成,不含函数)。 */
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null

/** 必填文本:仅接受非空白字符串;缺失/非 string/全空白 → null。 */
function requiredTrim(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const t = v.trim()
  return t === '' ? null : t
}

/** 字符串数组容错:undefined → [];单字符串 → [去空白](模型偶尔给单串);数组 → 保留非空白
 *  字符串项;非以上形状(如数字/对象数组)→ null(视为整表垃圾,触发重试,避免吞成「无条目」)。 */
function stringList(v: unknown): string[] | null {
  if (v === undefined) return []
  if (typeof v === 'string') return v.trim() === '' ? [] : [v.trim()]
  if (!Array.isArray(v)) return null
  const kept: string[] = []
  for (const e of v) {
    if (typeof e !== 'string') return null
    const t = e.trim()
    if (t !== '') kept.push(t)
  }
  return kept
}

/**
 * 风格要点归一(收窄到 DistillNote):文风要点四字段中 句式/用词/氛围 必填非空、
 * 禁忌 为字符串数组;示例改写偏好 必填非空;不适配点 为字符串数组。任一不合格 → null。
 */
export function normalizeDistillNote(v: unknown): DistillNote | null {
  if (!isRecord(v)) return null
  const 文风要点 = v.文风要点
  if (!isRecord(文风要点)) return null
  const 句式 = requiredTrim(文风要点.句式)
  if (句式 === null) return null
  const 用词 = requiredTrim(文风要点.用词)
  if (用词 === null) return null
  const 氛围 = requiredTrim(文风要点.氛围)
  if (氛围 === null) return null
  const 禁忌 = stringList(文风要点.禁忌)
  if (禁忌 === null) return null
  const 示例改写偏好 = requiredTrim(v.示例改写偏好)
  if (示例改写偏好 === null) return null
  const 不适配点 = stringList(v.不适配点)
  if (不适配点 === null) return null
  return { 文风要点: { 句式, 用词, 氛围, 禁忌 }, 示例改写偏好, 不适配点 }
}

/** 从脏文本提风格要点:extractJson + normalizeDistillNote;任一环节失败返回 null(触发重试)。 */
export function parseDistillText(raw: string): DistillNote | null {
  const parsed = extractJson<unknown>(raw)
  return parsed === null ? null : normalizeDistillNote(parsed)
}

// ---- 草稿文本 -------------------------------------------------------------

/** 百分比展示(0-1 → 'xx.x%',digits 位小数;输入已按口径取整,这里只做展示格式化)。 */
function pctOf(x: number, digits: number): string {
  return `${(x * 100).toFixed(digits)}%`
}

/**
 * 把 统计 + 提炼 组装成 style.draft.md 的 Markdown 全文(人可读、可手工编辑):
 * - 文风要点段 = AI 提炼的可执行规则(采纳后即写作依据);
 * - 统计参考段 = 生成依据(量化 + 口径说明),供人工核对提炼是否忠于样本;采纳前可整段删除。
 * 纯函数、确定性;统计表数值与 computeStats 输出逐项一致(四舍五入展示)。
 */
export function toStyleDraft(stats: StyleStats, 提炼: DistillNote): string {
  const { 文风要点, 示例改写偏好, 不适配点 } = 提炼
  const bullet = (items: readonly string[]): string =>
    items.length > 0 ? items.map((t) => `- ${t}`).join('\n') : '- (AI 未列出,可自行补充)'
  const rows = [
    `| 样本字数 | ${stats.样本字数} | 参与统计的非空白字符数 |`,
    `| 段落数 | ${stats.段落数} | 按换行切分的非空段落 |`,
    `| 句数 | ${stats.句数} | 完整句 + 无标点段尾残余句(不计 1 字碎片句) |`,
    `| 句长均值 | ${stats.句长均值.toFixed(1)} | 字/句 |`,
    `| 句长离散度(CV) | ${stats.句长离散度.toFixed(2)} | 标准差/均值;趋 0 = 句长机械 |`,
    `| 对话占比 | ${pctOf(stats.对话占比, 1)} | 含引号的句子占比 |`,
    `| 虚词率 | ${pctOf(stats.虚词率, 2)} | 「的地得了着过把被」占非空白字数 |`,
    `| 第一人称比例 | ${pctOf(stats.第一人称比例, 1)} | 以 我/俺/咱/吾 起句占比 |`
  ].join('\n')
  return [
    '# 风格档案',
    '',
    // 注意:本段文字会被采纳为 style.md,而 style.md 全文会注入写作/规划阶段的 system
    // (ai/prompts 与 director/prompts 的【风格档案】段) → 正文里尽量不出现 mock 的
    // 阶段词「风格蒸馏」(M3 Task 1 ④ 后 mock 只看 system 身份块,中后段注入已不再误判,
    // 但草稿保持不含阶段词仍是最稳口径:不依赖判定实现细节、也避免误导读者)。
    // 故此处用「拆书」指代本功能生成来源(功能名『风格蒸馏』只出现在 UI 与提示词里)。
    '> 本档案由「拆书」生成(量化统计 + AI 要点提炼),经人工编辑并「采纳为正式风格」后,',
    '> 成为本书写作时注入 AI 的写作依据;采纳时旧档案会自动备份为 style.md.bak-时间戳。',
    '',
    '## 文风要点',
    '',
    `- **句式**:${文风要点.句式}`,
    `- **用词**:${文风要点.用词}`,
    `- **氛围**:${文风要点.氛围}`,
    '',
    '- **禁忌**(写作中应避免的写法):',
    bullet(文风要点.禁忌),
    '',
    `- **示例改写偏好**:${示例改写偏好}`,
    '',
    '- **不适配点**(提炼自样张,请判断是否适用于本书,不适用的条目请删除):',
    bullet(不适配点),
    '',
    '## 统计参考(生成依据;采纳前可按需整段删除)',
    '',
    '> 口径:句 = 以 。！？!?… 结尾的完整句(段尾无标点的残余也计一句;去空白不足 2 字的碎片句不计);',
    '> 对话句 = 句内含引号字符(「」『』“”‘’"\');虚词 = 「的地得了着过把被」;第一人称句 = 以 我/俺/咱/吾 起句;',
    '> 句长 = 去空白字数(含句末标点)。样本上限 12000 字,超出部分自尾部截去;统计与 AI 提炼基于同一份截后样本。',
    '',
    '| 指标 | 数值 | 说明 |',
    '| --- | --- | --- |',
    rows,
    ''
  ].join('\n')
}

// ---- 主入口 ---------------------------------------------------------------

export interface DistillInput {
  /** 作家样本文本(UI 粘贴;可为书籍章节或外部样章) */
  样本: string
  /** AI 通道:接收 [system, user] 消息并返回完整文本(mock:// 与真实 provider 皆可注入)。 */
  chat: (messages: ChatMsg[]) => Promise<string>
  /**
   * M2a Task 4 账本(可选):提供 { file, provider } 时,本服务内的每次 chat 调用
   * (含解析失败重试的每一次)都写一行账本(场景='distill',动作='风格蒸馏')。
   * provider 由调用方给出:接 mock:// 通道传 'mock',真实通道传 baseUrl 宿主。缺省不记账。
   */
  audit?: { file: string; provider: string }
}

/** distill 主入口返回:同一份截后样本的 确定性统计 + AI 风格要点(未落盘,草稿组装见调用方)。 */
export interface DistillCore {
  stats: StyleStats
  提炼: DistillNote
}

/**
 * 风格蒸馏主入口(纯逻辑,零 IO):样本空 → 抛中文;样本超上限截尾后
 * 统计 + 提炼;AI 输出归一失败重试一次,仍失败抛中文错误;chat 抛错原样上抛。
 * @returns { stats, 提炼 }(statistics 与提炼基于同一份截后样本)。
 */
export async function distill(input: DistillInput): Promise<DistillCore> {
  const { 样本, chat, audit } = input
  if (typeof 样本 !== 'string' || 样本.trim() === '') {
    throw new Error('样本为空:请粘贴要蒸馏的作家样本文本')
  }
  const chars = Array.from(样本)
  const sample =
    chars.length > DISTILL_SAMPLE_MAX_CHARS
      ? chars.slice(0, DISTILL_SAMPLE_MAX_CHARS).join('')
      : 样本

  const stats = computeStats(sample)
  const messages = buildDistillMessages(sample)

  let note: DistillNote | null = null
  for (let attempt = 1; attempt <= DISTILL_ATTEMPTS; attempt++) {
    // chat 自身抛错(网络/超时)原样上抛,不吞;有账本时每次尝试记一行
    const raw = await (audit === undefined
      ? chat(messages)
      : recordAudit(
          audit.file,
          { 场景: 'distill', 动作: '风格蒸馏', provider: audit.provider },
          () => chat(messages)
        ))
    note = parseDistillText(raw)
    if (note !== null) break
  }
  if (note === null) {
    throw new Error(
      `风格蒸馏解析失败:AI 输出无法解析为合格风格要点 JSON(已重试 ${DISTILL_ATTEMPTS} 次)`
    )
  }
  return { stats, 提炼: note }
}
