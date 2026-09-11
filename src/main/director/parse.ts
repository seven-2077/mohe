// 导演 JSON 解析容错工具(Task 3):从 AI 输出的脏文本中稳健提取 JSON,并把 unknown 收窄到领域类型。
//
// 约束(计划 Global Constraints / Task 3):
// - 纯 TS 逻辑,零 any;禁止 import Electron / node:*;
// - ChapterPlan / PlanDoc / MenuCard 类型单一来源 src/shared/types.ts
//   (ChapterPlan/PlanDoc 经 ./planfiles 再导出、MenuCard 由本文件再导出;import type,勿重定义);
// - MenuCard 与 Task 4 引擎接口一致:{ 题材: string; 卖点: string[]; 一句话: string }。
//
// 归一化契约(以本文件为唯一事实来源,调用方按此理解):
// - extractJson<T>:剥 ```json 围栏(可带语言标签、允许只开不闭/闭而不开/与 JSON 同行)→ 整段 parse;
//   失败走截断恢复启发:从首个 { 或 [ 起,自后向前逐个在 } / ] 处截断尝试 parse,
//   命中即返回最靠近结尾的「完整 JSON 前缀」(丢弃其后一切噪声/碎语)。
//   限制:真正的「输出被腰斩、结尾缺闭合符」无法靠截断合成闭合符,返回 null,由调用方重试。
// - pick:沿 path 深度取值(数组用数字下标字符串段),只认字符串叶子,缺失/不符返回 d(默认 '')。
// - normalizeChapterPlan / normalizePlanDoc:缺字段默认 + 类型收窄,不合格返回 null。
//   ChapterPlan 缺省:sortKey ''(AI 章纲 JSON 不含编号字段,归档键由调用方注入)/ 预计字数 2000 /
//   标题候选保底 [''](缺失、空数组或全空白时);其余核心文本字段与节拍必须合格。
//   PlanDoc 无缺省字段:题材/世界观/卖点/人物/卷 均须到场(卖点/人物/卷 空数组允许)。
// - normalizeMenuCardList:unknown[] → MenuCard[];键兼容「一句话故事感」(Task 2 提示词键)与
//   「一句话」(Task 4 键),有则取;卖点 string|string[] 归一为 string[];坏卡(非对象/缺题材)跳过。
import type { ChapterPlan, PlanDoc } from './planfiles'
import type { MenuCard } from '../../shared/types'
export type { MenuCard } from '../../shared/types'

const DEFAULT_WORD_COUNT = 2000
const FALLBACK_TITLES: readonly string[] = ['']

/** 可索引对象守卫(AI JSON 由对象/数组构成,不含函数)。 */
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null

/** 必填文本:仅接受非空白字符串;缺失/非 string/全空白 → null。 */
function requiredText(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v : null
}

/** 取字符串叶子(不判空);非字符串 → null。 */
function strOrNull(v: unknown): string | null {
  return typeof v === 'string' ? v : null
}

// ---- extractJson -----------------------------------------------------------

/** 剥 ``` 围栏:可带语言标签;允许只开不闭、闭而不开、与 JSON 同行(无换行时整段保留,交由截断启发兜底)。 */
function stripFences(s: string): string {
  let t = s.trim()
  const trailing = t.lastIndexOf('```')
  if (trailing > 0 && t.endsWith('```')) t = t.slice(0, trailing).trim()
  if (t.startsWith('```')) {
    const nl = t.indexOf('\n')
    if (nl !== -1) t = t.slice(nl + 1).trim()
  }
  return t
}

/** 首个 { 或 [(取更早者)的位置;都没有返回 -1。 */
function firstOpen(s: string): number {
  const o = s.indexOf('{')
  const a = s.indexOf('[')
  if (o === -1) return a
  if (a === -1) return o
  return Math.min(o, a)
}

/**
 * 从脏文本提取 JSON。
 * 策略:整段 parse 优先;失败后以「首个 {/[」为起点,自后向前逐个闭合符截断重试,
 * 命中即返回最后一个完整 JSON 前缀(模型常在完整对象后继续输出碎语/被截断)。
 * 结尾缺闭合符的真截断无法合成闭合,返回 null。
 */
export function extractJson<T>(raw: string): T | null {
  const s = stripFences(raw)
  if (s === '') return null
  try {
    return JSON.parse(s) as T
  } catch {
    // 整段不可 parse,进入截断恢复
  }
  const start = firstOpen(s)
  if (start === -1) return null
  for (let i = s.length - 1; i > start; i--) {
    const ch = s[i]
    if (ch !== '}' && ch !== ']') continue
    try {
      return JSON.parse(s.slice(start, i + 1)) as T
    } catch {
      // 该截断点仍不可 parse(如截到碎语中的伪闭合符),继续向前找更早的完整闭合
    }
  }
  return null
}

// ---- pick ------------------------------------------------------------------

/** 沿 path 深度取值(支持中文键与数组数字下标),只认字符串叶子;缺失/类型不符返回 d(默认 '')。 */
export function pick(v: unknown, path: string[], d = ''): string {
  let cur: unknown = v
  for (const seg of path) {
    if (!isRecord(cur)) return d
    cur = cur[seg]
  }
  return typeof cur === 'string' ? cur : d
}

// ---- normalizeChapterPlan --------------------------------------------------

function normalizeWordCount(v: unknown): number | null {
  if (v === undefined) return DEFAULT_WORD_COUNT // 缺省 2000
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null
}

function normalizeTitles(v: unknown): string[] | null {
  if (v === undefined) return [...FALLBACK_TITLES]
  if (!Array.isArray(v)) return null
  const kept: string[] = []
  for (const t of v) {
    if (typeof t !== 'string') return null
    if (t.trim() !== '') kept.push(t)
  }
  return kept.length > 0 ? kept : [...FALLBACK_TITLES]
}

function normalizeBeats(v: unknown): ChapterPlan['节拍'] | null {
  if (!Array.isArray(v) || v.length === 0) return null
  const beats: ChapterPlan['节拍'] = []
  for (const b of v) {
    if (!isRecord(b)) return null
    const 目标 = requiredText(b.目标)
    if (目标 === null) return null
    const 障碍 = requiredText(b.障碍)
    if (障碍 === null) return null
    const 悬念 = requiredText(b.悬念)
    if (悬念 === null) return null
    beats.push({ 目标, 障碍, 悬念 })
  }
  return beats
}

/** 章纲归一:核心文本字段与节拍必须合格;sortKey/预计字数/标题候选 缺省兜底。 */
export function normalizeChapterPlan(p: unknown): ChapterPlan | null {
  if (!isRecord(p)) return null
  // sortKey 由调用方在保存时注入(AI 章纲 JSON 不含编号字段);缺省 ''。
  let sortKey = ''
  if (p.sortKey !== undefined) {
    if (typeof p.sortKey !== 'string') return null
    sortKey = p.sortKey
  }
  const 目的 = requiredText(p.目的)
  if (目的 === null) return null
  const 开头钩子 = requiredText(p.开头钩子)
  if (开头钩子 === null) return null
  const 情绪 = requiredText(p.情绪)
  if (情绪 === null) return null
  const 章末钩子 = requiredText(p.章末钩子)
  if (章末钩子 === null) return null
  const 节拍 = normalizeBeats(p.节拍)
  if (节拍 === null) return null
  const 预计字数 = normalizeWordCount(p.预计字数)
  if (预计字数 === null) return null
  const 标题候选 = normalizeTitles(p.标题候选)
  if (标题候选 === null) return null
  return { sortKey, 目的, 开头钩子, 节拍, 情绪, 章末钩子, 预计字数, 标题候选 }
}

// ---- normalizePlanDoc ------------------------------------------------------

function normalizeCharacters(v: unknown): PlanDoc['人物'] | null {
  if (!Array.isArray(v)) return null
  const out: PlanDoc['人物'] = []
  for (const c of v) {
    if (!isRecord(c)) return null
    const 姓名 = requiredText(c.姓名)
    if (姓名 === null) return null
    const 定位 = requiredText(c.定位)
    if (定位 === null) return null
    const 性格 = requiredText(c.性格)
    if (性格 === null) return null
    out.push({ 姓名, 定位, 性格 })
  }
  return out
}

function normalizeVolumes(v: unknown): PlanDoc['卷'] | null {
  if (!Array.isArray(v)) return null
  const out: PlanDoc['卷'] = []
  for (const vol of v) {
    if (!isRecord(vol)) return null
    const 标题 = requiredText(vol.标题)
    if (标题 === null) return null
    const 走向 = requiredText(vol.走向)
    if (走向 === null) return null
    const 章数建议 = vol.章数建议
    if (typeof 章数建议 !== 'number' || !Number.isFinite(章数建议) || 章数建议 < 1) return null
    out.push({ 标题, 走向, 章数建议 })
  }
  return out
}

/** string[] 校验:必须是数组且元素全为字符串(空数组允许);否则 null。 */
function normalizeStringList(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null
  const out: string[] = []
  for (const e of v) {
    if (typeof e !== 'string') return null
    out.push(e)
  }
  return out
}

/** PlanDoc 归一:题材/世界观/卖点/人物/卷 均须到场(后三者空数组允许),任一不合格返回 null。 */
export function normalizePlanDoc(p: unknown): PlanDoc | null {
  if (!isRecord(p)) return null
  const 题材 = requiredText(p.题材)
  if (题材 === null) return null
  const 世界观 = requiredText(p.世界观)
  if (世界观 === null) return null
  const 卖点 = normalizeStringList(p.卖点)
  if (卖点 === null) return null
  const 人物 = normalizeCharacters(p.人物)
  if (人物 === null) return null
  const 卷 = normalizeVolumes(p.卷)
  if (卷 === null) return null
  return { 题材, 卖点, 世界观, 人物, 卷 }
}

// ---- normalizeMenuCardList -------------------------------------------------

/** 卖点归一:string → [string];string[] 保留非空白字符串项;其余 → []。 */
function normalizeSellingPoints(v: unknown): string[] {
  if (typeof v === 'string') return v.trim() === '' ? [] : [v]
  if (!Array.isArray(v)) return []
  const out: string[] = []
  for (const e of v) {
    if (typeof e === 'string' && e.trim() !== '') out.push(e)
  }
  return out
}

/** 一句话(键兼容):优先 Task 4 的「一句话」,回退 Task 2 提示词的「一句话故事感」;都无 → ''。 */
function oneLinerOf(card: Record<string, unknown>): string {
  const one = strOrNull(card.一句话)
  if (one !== null && one.trim() !== '') return one
  const sense = strOrNull(card.一句话故事感)
  return sense !== null && sense.trim() !== '' ? sense : ''
}

/** 方向卡列表归一:坏卡(非对象/题材缺失或非法)整体跳过,只保留合格卡。 */
export function normalizeMenuCardList(raw: unknown[]): MenuCard[] {
  if (!Array.isArray(raw)) return []
  const cards: MenuCard[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const 题材 = requiredText(item.题材)
    if (题材 === null) continue // 没有题材的方向卡没有意义,跳过
    const 卖点 = normalizeSellingPoints(item.卖点)
    const 一句话 = oneLinerOf(item)
    cards.push({ 题材, 卖点, 一句话 })
  }
  return cards
}
