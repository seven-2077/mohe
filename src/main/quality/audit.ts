// AI 调用账本(M2a Task 4):userData/ai-audit.jsonl 的追加与读取(纯 TS、禁 Electron)。
//
// 约束(见内部计划文档 Global Constraints / Task 4):
// - 本模块不 import Electron,不持有 userData 等主进程概念;账本文件路径一律由调用方注入
//   (主进程 ipc.ts 从 index.ts 取 userData/ai-audit.jsonl 传入;纯逻辑单测直接给临时目录路径);
// - AuditEntry/AuditScene 单一来源为 shared/types.ts(与 ChapterSummary 等跨边界契约同法),
//   此处 type-only import 并按需 re-export,保证 preload/IPC 与账本行同形;
// - appendAudit:jsonl 追加一行(JSON.stringify 会把值内 \n 等转义,每行恒为单物理行),
//   目录不存在自动递归 mkdir;写操作按「模块级 per-path promise 队列」串行化 —— 并发
//   多次 append 同文件时逐条排队,绝不交错行;
// - readAudit:逐行 parse,坏行(非法 JSON / 形状不合格)跳过;返回倒序(最近写入在前);
//   limit 默认 AUDIT_READ_DEFAULT_LIMIT(200;仅取最近 N 条);
// - recordAudit(file, base, job):各调用点(hook)的最小收敛助手 —— 自动包 try/finally
//   记录 ok/error/chars/tokensEstimate;file 传 undefined 时跳过记账、只执行 job
//   (生产未接账本 / 单测不想记账时零行为变化);
// - provider 记录规则:baseUrl 以 mock:// 开头 → 'mock';否则取 baseUrl 的 host
//   (如 api.deepseek.com / localhost:11434);解析不出 → 'unknown'。
//
// 记账语义(v1 简化,报告注明):
// - chars = AI 返回文本字符数(失败/无产出为 0);tokensEstimate = Math.ceil(chars / 2);
// - ok = 本次 AI 调用本身是否成功(网络/HTTP/流内错误/取消 → false,error 记中文文案);
//   「调用成功但 AI 输出无法解析(JSON 归一失败)」不算调用失败 —— 那是上游解析问题;
// - 账本写失败(路径不可写等)不破坏被审计调用:recordAudit 吞掉 appendAudit 的异常,
//   只保证 job 的结果/错误原样透传(账本是旁路记录,不允许让一次正常 AI 调用因记账失败而失败)。
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { AUDIT_SCENES, type AuditEntry, type AuditScene } from '../../shared/types'

export type { AuditEntry, AuditScene } from '../../shared/types'

/** readAudit 缺省 limit:只回最近 200 条(调用方可覆盖)。 */
export const AUDIT_READ_DEFAULT_LIMIT = 200

/**
 * 账本行的公共固定字段(由调用点/服务提供;ts 缺省由 helper 在记录时刻补 ISO 时间戳)。
 * 场景/动作/provider 一次调用全程不变,chars/ok/error 由 helper 按 job 结果填写。
 */
export interface AuditBase {
  场景: AuditScene
  动作: string
  provider: string
  /** 覆盖时间戳(单测注入固定值用);缺省 = 记录时刻 new Date().toISOString() */
  ts?: string
}

/** token 估算:字符数 / 2 向上取整(纯字符估算法,与计划契约一致)。 */
export function estimateTokens(chars: number): number {
  return Math.ceil(chars / 2)
}

/**
 * provider 记录规则:'mock://*' → 'mock';否则取 baseUrl 的 host(去掉协议/路径/端口保留 host)。
 * URL 解析失败(缺 scheme / 空串等)→ 'unknown'(账本不因 provider 形状而中断)。
 */
export function providerName(baseUrl: string): string {
  const url = (baseUrl ?? '').trim()
  if (url.startsWith('mock://')) return 'mock'
  try {
    const host = new URL(url).host
    return host !== '' ? host : 'unknown'
  } catch {
    return 'unknown'
  }
}

// ---- 追加(per-path 串行队列) -----------------------------------------------------

/**
 * 模块级 per-path 写入队列:同一文件的写按调用顺序串行排队,防止并发 append 交错行。
 * 队列元素吞错续行:某次写失败只让该次调用 reject,后续写照常排队执行(不毒化整条链)。
 */
const appendQueues = new Map<string, Promise<void>>()

/** 追加一条账本(自动递归建目录;追加写失败原样上抛)。 */
export async function appendAudit(file: string, entry: AuditEntry): Promise<void> {
  const line = `${JSON.stringify(entry)}\n`
  const prev = appendQueues.get(file) ?? Promise.resolve()
  const task = prev
    .catch(() => undefined) // 前序失败不影响本次排队
    .then(async () => {
      await mkdir(dirname(file), { recursive: true })
      await appendFile(file, line, 'utf8')
    })
  appendQueues.set(
    file,
    task.then(
      () => undefined,
      () => undefined
    )
  ) // 队列只记"已排完",错误交由调用方各自的 task 观察
  return task
}

// ---- 读取 -----------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null
}

/** 形状守卫:JSON.parse 成功但字段不合格(缺字段/类型错/场景越界)的行同样视为坏行跳过。 */
export function isAuditEntry(v: unknown): v is AuditEntry {
  if (!isRecord(v)) return false
  if (typeof v.ts !== 'string') return false
  if (typeof v.场景 !== 'string' || !(AUDIT_SCENES as readonly string[]).includes(v.场景))
    return false
  if (typeof v.动作 !== 'string' || typeof v.provider !== 'string') return false
  if (typeof v.chars !== 'number' || typeof v.tokensEstimate !== 'number') return false
  if (typeof v.ok !== 'boolean') return false
  return v.error === undefined || typeof v.error === 'string'
}

function limitOf(v: unknown): number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : AUDIT_READ_DEFAULT_LIMIT
}

/**
 * 读取账本:文件缺失 → [];逐行 JSON.parse + isAuditEntry,坏行跳过;倒序(最近写入在前);
 * limit 缺省 AUDIT_READ_DEFAULT_LIMIT(仅取最近 N 条)。
 */
export async function readAudit(
  file: string,
  opts: { limit?: number } = {}
): Promise<AuditEntry[]> {
  const limit = limitOf(opts.limit)
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err // 权限等真实读错误上抛,由调用方(ipc)处置
  }
  const entries: AuditEntry[] = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    try {
      const parsed: unknown = JSON.parse(trimmed) as unknown
      if (isAuditEntry(parsed)) entries.push(parsed)
      // 形状不合格的合法 JSON 也跳过(坏行语义)
    } catch {
      // 非法 JSON 行跳过,不中断整份账本
    }
  }
  entries.reverse() // 文件尾部 = 最新;倒序 → 最近优先
  return entries.slice(0, limit)
}

// ---- 调用点 helper --------------------------------------------------------------

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** base + 结果字段 → 完整账本行(ts 缺省自动补;chars → tokensEstimate)。 */
function entryOf(base: AuditBase, r: { ok: boolean; chars: number; error?: string }): AuditEntry {
  const entry: AuditEntry = {
    ts: base.ts ?? new Date().toISOString(),
    场景: base.场景,
    动作: base.动作,
    chars: r.chars,
    tokensEstimate: estimateTokens(r.chars),
    provider: base.provider,
    ok: r.ok
  }
  if (r.error !== undefined && r.error !== '') entry.error = r.error
  return entry
}

/** job 结果的"产出文本"抽取:字符串直接用;{ text } 形状取 text;其余按无产出(0 字符)。 */
function textOfResult<T>(value: T): string {
  if (typeof value === 'string') return value
  if (isRecord(value) && typeof value.text === 'string') return value.text
  return ''
}

/**
 * 各服务调用点的收敛助手:包一层 job(通常是对 chat 引擎/注入 chat 的调用),自动记录
 * ok/error/chars —— 成功按 job 返回值取产出文本字符数(字符串或 { text } 皆可);
 * 失败记 ok:false + 中文错误。
 * - file === undefined:不记账(生产未接账本路径时零行为变化),只执行 job;
 * - 账本写失败被吞掉,job 的结果/异常原样透传(记账是旁路,不打断 AI 调用本身);
 * - job 抛错时在 rethrow 前先落一条 ok:false 行(可观测失败调用)。
 */
export async function recordAudit<T>(
  file: string | undefined,
  base: AuditBase,
  job: () => Promise<T>
): Promise<T> {
  if (file === undefined) return job()
  try {
    const value = await job()
    const chars = textOfResult(value).length
    await appendAudit(file, entryOf(base, { ok: true, chars })).catch(() => undefined)
    return value
  } catch (err) {
    await appendAudit(file, entryOf(base, { ok: false, chars: 0, error: errText(err) })).catch(
      () => undefined
    )
    throw err
  }
}
