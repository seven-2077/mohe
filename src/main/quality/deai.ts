/**
 * 去 AI 味确定性评分引擎(疑似 AI 痕迹指数)。
 *
 * 设计约束(见内部计划文档 Task 1):
 * - 纯 TS、零 IO、不依赖模型:对同一文本永远返回同一结果(无随机、无外部输入)。
 * - 只做启发式规则匹配,不声称"判定作者是 AI",分数含义是"这段文字在模板写作
 *   特征上的可疑程度",供编辑侧提示人工润色。
 *
 * score ∈ [0,100],越高越像机器批量输出。粗略分档(供 UI 参考):
 *   0         自然手写(未见任何命中)
 *   1–25      轻微:个别模板词偶然出现(人类也会写"竟然/仿佛"),可忽略
 *   26–55     中等:成串套语/排比/句长机械,建议润色
 *   56–85     高:模板痕迹明显
 *   86–100    极像全机器输出(全文套话、高频词与句式堆叠)
 *
 * 规则清单(每条命中含真实 count 与一个 ≤20 字抽样例):
 *   1. 禁用词·强档   模板腔副词/连词,单独出现即可疑
 *   2. 禁用词·弱档   书面套语,聚集出现才加分
 *   3. 无源断言      "研究表明/专家指出…"式无出处断言前缀
 *   4. 连续问句      连续 ≥2 个设问句(反问排比腔)
 *   5. 机械排比      同一段落内 ≥3 个分句句首同形(简化启发)
 *   6. 虚词密度      「的地得了着过把被」字符占比超阈值(权重低)
 *   7. 句长离散度    整段句长几乎均匀 → 节奏机械(低离散度加分)
 *   8. AI 高频词     仿佛/似乎/瞬间/不由/宛如 等按出现次数累积
 *
 * 权重全部以具名常量导出(文件底部 WEIGHTS),调参只需改常量,不改逻辑。
 */

import type { DeaiHit, DeaiResult, DeaiSeverity } from '../../shared/types'

// M2a Task 7:跨 IPC DTO(DeaiHit/DeaiResult/DeaiSeverity)上提 shared/types —— 渲染层/preload
// 与 IPC 边界同形;此处 type-only import 并 re-export,保持既有
// `import { analyze, type DeaiHit } from '../quality/deai'` 调用方路径不变(与 audit.ts 同法)。
export type { DeaiHit, DeaiResult, DeaiSeverity } from '../../shared/types'

/* ============ 规则表(纯数据常量,可增删改) ============ */

/**
 * 强档禁用词:LLM 中文叙事输出里高频的"模板腔"词。
 * 依据:这些词在机器批量写作(网文快写/营销稿/公号文)中几乎每段必现,
 * 而人类手写叙事里偶发——单独出现一次就给强档分,权重见 WEIGHTS。
 * 均为公共中文词汇,若某项目对个别词敏感,直接从数组删除即降权为零。
 */
export const STRONG_WORDS: readonly string[] = [
  '不禁',
  '竟然',
  '众所周知',
  '不可否认',
  '毋庸置疑',
  '综上所述',
  '总而言之'
]

/**
 * 强档短语模式(正则 source):成套感受模板,机器腔远高于单字词。
 * label 仅用于注释可读性,匹配以 source 为准。
 */
export const STRONG_PATTERNS: readonly { label: string; source: string }[] = [
  // 「一股……涌上心头」:AI 渲染情绪时的固定身体感受模板(一股暖流/热流/酸楚…)
  { label: '一股…涌上心头', source: '一股[^。！？!?\\n，；、]{1,14}涌上心头' }
]

/**
 * 弱档禁用词:总结/说明式套语,人类议论文也常见 → 每次命中权重低,
 * 只在聚集出现时明显抬分(依据:套语型书面腔,非叙事高频词)。
 */
export const WEAK_WORDS: readonly string[] = [
  '值得一提',
  '不难发现',
  '毫无疑问',
  '某种程度上',
  '某种意义上'
]

/** 弱档短语模式:「不是 A 而是 B」式否定-转折平行,是 AI 论证腔的招牌句型。 */
export const WEAK_PATTERNS: readonly { label: string; source: string }[] = [
  {
    label: '不是…而是…',
    // 限制跨度 ≤20 字且不能跨句,避免把普通"不是 X 是 Y"的长距离误配进来
    source: '不是[^。！？!?\\n]{0,20}而是'
  }
]

/**
 * 无源断言前缀:科普/评论风 AI 稿最爱"研究/数据"背书却无出处。
 * 依据:生成模型习惯用权威腔填充论证空位;正文缺引用来源即为可疑信号。
 */
export const UNSOURCED_WORDS: readonly string[] = [
  '研究表明',
  '专家指出',
  '专家认为',
  '数据显示',
  '数据表明',
  '调查显示',
  '统计显示'
]

/**
 * AI 高频词累积表:叙事类 AI 稿的"氛围词"。与禁用词表刻意不重叠,
 * 各自独立计分,避免同一处命中被重复加分。
 * 依据:这类词单次出现人类也常写,但一篇里密度越高越像"润色过度的机器文"。
 */
export const AI_WORDS: readonly string[] = ['仿佛', '似乎', '瞬间', '不由', '宛如']

/** 虚词集合:结构助词/时态助词 + 把/被。占比按出现次数 / 非空白总字数。 */
export const FUNCTION_WORDS = '的地得了着过把被'

/* ============ 权重常量(调参只改这里) ============ */

export const WEIGHTS = {
  bannedStrongPer: 9, // 每个强档禁用词/短语
  bannedStrongCap: 36, // 该规则单项封顶
  bannedWeakPer: 3,
  bannedWeakCap: 15,
  unsourcedPer: 8,
  unsourcedCap: 16,
  questionPer: 5, // 连续问句:每多一个设问 +5(2 连问 = 5)
  questionCap: 15,
  parallelPer: 4, // 同形句首:第 3 个起每个 +4(3 连 = 4)
  parallelCap: 12,
  densityThreshold: 0.13, // 虚词占比阈值,超过才开始加分
  densityFactor: 100, // 超阈值部分 ×100 取整
  densityCap: 8,
  densityMinChars: 40, // 过短文本不算密度(短句占比天然波动大)
  uniformCvMax: 0.22, // 段内句长变异系数 ≤ 该值视为"句长机械"
  uniformFactor: 60,
  uniformCap: 8,
  aiWordPer: 4,
  aiWordCap: 20,
  sampleLen: 20 // 抽样例截断长度(字)
} as const

/* ============ 规则 id(命中清单里的稳定中文标识) ============ */

export const RULE_BANNED_STRONG = '禁用词·强档'
export const RULE_BANNED_WEAK = '禁用词·弱档'
export const RULE_UNSOURCED = '无源断言'
export const RULE_QUESTIONS = '连续问句'
export const RULE_PARALLEL = '机械排比'
export const RULE_DENSITY = '虚词密度'
export const RULE_UNIFORM = '句长离散度'
export const RULE_AI_WORDS = 'AI高频词'

/** 命中清单输出顺序 */
export const RULE_ORDER: readonly string[] = [
  RULE_BANNED_STRONG,
  RULE_BANNED_WEAK,
  RULE_UNSOURCED,
  RULE_QUESTIONS,
  RULE_PARALLEL,
  RULE_DENSITY,
  RULE_UNIFORM,
  RULE_AI_WORDS
]

/* ============ 纯函数工具 ============ */

/** 去空白后返回字符数组(按码点,避免代理对切半) */
function charsNoWs(text: string): string[] {
  return Array.from(text.replace(/\s/g, ''))
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 取首处命中的上下文作为抽样例:命中点前 10 字起截 40 字窗口,再去空白取前 N 字 */
function snippetAt(text: string, at: number): string {
  const begin = Math.max(0, at - 10)
  return Array.from(text.slice(begin, begin + 40).replace(/\s/g, ''))
    .slice(0, WEIGHTS.sampleLen)
    .join('')
}

/** 句号级切句:按 。！？!?… 切分,保留结尾标点;末尾无标点的残余也当作一句 */
function splitSentences(paragraph: string): string[] {
  const out: string[] = []
  const re = /[^。！？!?…]*[。！？!?…]/g
  let m: RegExpExecArray | null
  let last = 0
  while ((m = re.exec(paragraph)) !== null) {
    if (m[0].length > 0) out.push(m[0])
    last = re.lastIndex
  }
  const tail = paragraph.slice(last).trim()
  if (tail !== '') out.push(tail)
  return out
}

function isQuestion(sentence: string): boolean {
  const t = sentence.trim()
  return t.endsWith('？') || t.endsWith('?')
}

/**
 * 分句切分:逗号/顿号/句末标点都算分界(句首同形统计用)。
 * 兼容半角 , . ; 与全角标点混排的输入。
 */
const CLAUSE_SPLIT = /[，。！？；、,.;!?…]/
const OPEN_SKIP = new Set(' \t「『“”"\'‘’(（[【《〈·'.split(''))

/** 分句句首 2 字(跳过引号等开标记;不足 2 字则取 1 字) */
function clauseOpener(segment: string): string {
  const chars = Array.from(segment)
  let i = 0
  while (i < chars.length && (OPEN_SKIP.has(chars[i]) || /\s/.test(chars[i]))) i++
  return chars.slice(i, i + 2).join('')
}

/* ============ 检测器(返回内部统计量,points 已按权重封顶) ============ */

interface RuleStat {
  rule: string
  severity: DeaiSeverity
  count: number
  sample: string
  points: number
}

/**
 * 词表/短语表匹配:统计整篇命中总数,count = 总命中次数;
 * 首个命中位置的上下文作为抽样例。
 */
function matchTable(
  text: string,
  words: readonly string[],
  patterns: readonly { label: string; source: string }[],
  rule: string,
  severity: DeaiSeverity,
  per: number,
  cap: number
): RuleStat | null {
  const parts: string[] = []
  for (const w of words) parts.push(escapeRe(w))
  for (const p of patterns) parts.push(p.source)
  if (parts.length === 0) return null
  const re = new RegExp(parts.join('|'), 'g')
  let count = 0
  let firstAt = -1
  let cur: RegExpExecArray | null
  while ((cur = re.exec(text)) !== null) {
    if (firstAt < 0) firstAt = cur.index
    count++
  }
  if (count === 0) return null
  return {
    rule,
    severity,
    count,
    sample: snippetAt(text, firstAt),
    points: Math.min(cap, count * per)
  }
}

/**
 * 连续问句:段落内"设问句连续出现"的最长一跑;
 * count = 最长连续设问句个数(≥2 才命中),例取该跑第一句。
 * 依据:AI 常用"难道…吗?难道…吗?"式反问连发制造情绪,人类口吻多为单发。
 */
function detectQuestions(text: string): RuleStat | null {
  let best: { len: number; first: string } | null = null
  for (const paragraph of text.split('\n')) {
    if (paragraph.trim() === '') continue
    const sentences = splitSentences(paragraph)
    let run = 0
    let runStart = 0
    for (let i = 0; i <= sentences.length; i++) {
      const q = i < sentences.length && isQuestion(sentences[i])
      if (q) {
        if (run === 0) runStart = i
        run++
      }
      if (!q || i === sentences.length) {
        if (run >= 2 && (!best || run > best.len)) {
          best = { len: run, first: sentences[runStart] }
        }
        run = 0
      }
    }
  }
  if (!best) return null
  const sample = Array.from(best.first.replace(/\s/g, '')).slice(0, WEIGHTS.sampleLen).join('')
  return {
    rule: RULE_QUESTIONS,
    severity: 'weak',
    count: best.len,
    sample,
    points: Math.min(WEIGHTS.questionCap, (best.len - 1) * WEIGHTS.questionPer)
  }
}

/**
 * 机械排比(简化启发):逐段把文字切成"分句",统计相同句首(前 2 字)的出现次数;
 * 同一段内某句首出现 ≥3 次即命中。count = 该段内同形句首的最大重复数,
 * 例取该句首的第一条分句。依据:排比靠"同形句首 + 同构节奏",此启发近似捕捉。
 */
function detectParallel(text: string): RuleStat | null {
  let best: { opener: string; freq: number; sample: string } | null = null
  for (const paragraph of text.split('\n')) {
    if (paragraph.trim() === '') continue
    const freq = new Map<string, { count: number; first: string }>()
    for (const raw of paragraph.split(CLAUSE_SPLIT)) {
      const seg = raw.trim()
      if (charsNoWs(seg).length < 2) continue
      const opener = clauseOpener(seg)
      if (opener === '') continue
      const hit = freq.get(opener)
      if (hit) {
        hit.count++
      } else {
        freq.set(opener, { count: 1, first: seg })
      }
    }
    for (const [opener, { count, first }] of freq) {
      if (count >= 3 && (!best || count > best.freq)) {
        const sample = Array.from(first.replace(/\s/g, '')).slice(0, WEIGHTS.sampleLen).join('')
        best = { opener, freq: count, sample }
      }
    }
  }
  if (!best) return null
  return {
    rule: RULE_PARALLEL,
    severity: 'weak',
    count: best.freq,
    sample: best.sample,
    points: Math.min(WEIGHTS.parallelCap, (best.freq - 2) * WEIGHTS.parallelPer)
  }
}

/**
 * 虚词密度:「的地得了着过把被」占非空白总字数比例。过短文本波动大不计。
 * count = 虚词出现总次数;例取首个虚词附近窗口。
 * 依据:堆修饰语/流水账式"的…的…、了…了…"是 AI 填充字数的典型特征;权重低防误伤。
 */
function detectDensity(text: string): RuleStat | null {
  const all = charsNoWs(text)
  if (all.length < WEIGHTS.densityMinChars) return null
  let funcCount = 0
  let firstAt = -1
  let idx = 0
  for (const ch of all) {
    if (FUNCTION_WORDS.includes(ch)) {
      funcCount++
      if (firstAt < 0) firstAt = idx
    }
    idx++
  }
  if (funcCount === 0) return null
  const ratio = funcCount / all.length
  const excess = ratio - WEIGHTS.densityThreshold
  if (excess <= 0) return null
  // firstAt 是"去空白字符流"里的下标,需映射回原文(仅用于抽样,近似即可:取原文窗口)
  const sample = snippetAt(text, firstAt > 0 ? Math.min(text.length - 1, firstAt) : 0)
  return {
    rule: RULE_DENSITY,
    severity: 'weak',
    count: funcCount,
    sample,
    points: Math.min(WEIGHTS.densityCap, Math.round(excess * WEIGHTS.densityFactor))
  }
}

/**
 * 句长离散度:段落内句子长度(去空白字数)的变异系数 CV ≤ uniformCvMax 视为
 * "句长机械"。count = 达标段落数;例取 CV 最小的达标段第一句。
 * 依据:人类句读长短参差,AI 输出趋于整齐划一的中等句长,CV 极小即节奏机械。
 */
function detectUniformity(text: string): RuleStat | null {
  interface ParaInfo {
    cv: number
    firstSentence: string
  }
  let best: ParaInfo | null = null
  let qualified = 0
  for (const paragraph of text.split('\n')) {
    if (paragraph.trim() === '') continue
    const sentences = splitSentences(paragraph)
      .map((s) => s.trim())
      .filter((s) => charsNoWs(s).length >= 2)
    if (sentences.length < 3) continue
    const lens = sentences.map((s) => charsNoWs(s).length)
    const mean = lens.reduce((a, b) => a + b, 0) / lens.length
    if (mean <= 0) continue
    const variance = lens.reduce((acc, l) => acc + (l - mean) * (l - mean), 0) / lens.length
    const cv = Math.sqrt(variance) / mean
    if (cv <= WEIGHTS.uniformCvMax) {
      qualified++
      if (!best || cv < best.cv) {
        best = { cv, firstSentence: sentences[0] }
      }
    }
  }
  if (!best) return null
  const sample = Array.from(best.firstSentence.replace(/\s/g, ''))
    .slice(0, WEIGHTS.sampleLen)
    .join('')
  return {
    rule: RULE_UNIFORM,
    severity: 'weak',
    count: qualified,
    sample,
    points: Math.min(
      WEIGHTS.uniformCap,
      Math.round((WEIGHTS.uniformCvMax - best.cv) * WEIGHTS.uniformFactor)
    )
  }
}

/* ============ 主入口 ============ */

/**
 * 对一段文本做确定性去 AI 味评分。
 * 纯函数:无 IO、无随机、无全局可变状态;同一输入永远返回相同结果。
 */
export function analyze(text: string): DeaiResult {
  if (charsNoWs(text).length === 0) {
    return { score: 0, hits: [] }
  }

  const stats: RuleStat[] = []
  const bannedStrong = matchTable(
    text,
    STRONG_WORDS,
    STRONG_PATTERNS,
    RULE_BANNED_STRONG,
    'strong',
    WEIGHTS.bannedStrongPer,
    WEIGHTS.bannedStrongCap
  )
  if (bannedStrong) stats.push(bannedStrong)

  const bannedWeak = matchTable(
    text,
    WEAK_WORDS,
    WEAK_PATTERNS,
    RULE_BANNED_WEAK,
    'weak',
    WEIGHTS.bannedWeakPer,
    WEIGHTS.bannedWeakCap
  )
  if (bannedWeak) stats.push(bannedWeak)

  const unsourced = matchTable(
    text,
    UNSOURCED_WORDS,
    [],
    RULE_UNSOURCED,
    'strong',
    WEIGHTS.unsourcedPer,
    WEIGHTS.unsourcedCap
  )
  if (unsourced) stats.push(unsourced)

  const questions = detectQuestions(text)
  if (questions) stats.push(questions)

  const parallel = detectParallel(text)
  if (parallel) stats.push(parallel)

  const density = detectDensity(text)
  if (density) stats.push(density)

  const uniformity = detectUniformity(text)
  if (uniformity) stats.push(uniformity)

  const aiWords = matchTable(
    text,
    AI_WORDS,
    [],
    RULE_AI_WORDS,
    'weak',
    WEIGHTS.aiWordPer,
    WEIGHTS.aiWordCap
  )
  if (aiWords) stats.push(aiWords)

  // 按规则声明顺序输出,保证同文本命中清单稳定
  stats.sort((a, b) => RULE_ORDER.indexOf(a.rule) - RULE_ORDER.indexOf(b.rule))

  const raw = stats.reduce((acc, s) => acc + s.points, 0)
  const score = Math.max(0, Math.min(100, Math.round(raw)))

  const hits: DeaiHit[] = stats.map((s) => ({
    rule: s.rule,
    severity: s.severity,
    count: s.count,
    sample: s.sample
  }))
  return { score, hits }
}
