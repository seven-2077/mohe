// audit.ts 单测(M2a Task 4):AI 调用账本(jsonl 追加/读取 + 调用点 helper)。
//
// 覆盖:
// - appendAudit:目录不存在自动递归建;追加行可逐行 parse 且与条目等值(值内换行不拆物理行);
// - 队列并发:同一文件 40 个并发 append → 40 行、不交错、按调用顺序落行(防并发交错行);
// - 不同路径互不影响(per-path 队列按文件隔离);
// - readAudit:文件缺失 → [];倒序(最近写入在前);limit 缺省 200、limit 截断最近 N 条;
//   坏行(非法 JSON / 合法 JSON 但形状不合格)跳过;
// - recordAudit:成功 ok:true 且 chars=text.length、tokensEstimate=ceil(chars/2)、ts ISO、base 透传;
//   失败 ok:false + error 中文且原错误继续上抛;file=undefined 不记账、job 照常执行;
// - providerName:'mock://' → 'mock';host 抽取;解析失败 → 'unknown';
// - estimateTokens:chars/2 向上取整。
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import type { AuditEntry } from '../../../shared/types'
import { appendAudit, estimateTokens, providerName, readAudit, recordAudit } from '../audit'

let dir: string
let file: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'audit-'))
  file = join(dir, 'ai-audit.jsonl')
})

function entry(over: Partial<AuditEntry> = {}): AuditEntry {
  return {
    ts: '2026-09-05T00:00:00.000Z',
    场景: 'm1-run',
    动作: 'continue',
    chars: 20,
    tokensEstimate: 10,
    provider: 'mock',
    ok: true,
    ...over
  }
}

/** 读原始文件行(每行 trim 后非空)。 */
async function rawLines(path: string): Promise<string[]> {
  const raw = await readFile(path, 'utf8')
  return raw.split('\n').filter((l) => l.trim() !== '')
}

describe('appendAudit:目录自动建 + 单行可 parse + 值内换行不拆行', () => {
  it('递归建目录后追加,文件逐行 parse 与条目等值', async () => {
    const nested = join(dir, 'a', 'b', 'c', 'ai-audit.jsonl')
    await appendAudit(nested, entry())
    await appendAudit(
      nested,
      entry({ ts: '2026-09-05T00:00:01.000Z', 动作: 'expand', ok: false, error: 'AI 响应超时' })
    )
    const lines = await rawLines(nested)
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0]) as AuditEntry).toEqual(entry())
    expect(JSON.parse(lines[1]) as AuditEntry).toEqual(
      entry({ ts: '2026-09-05T00:00:01.000Z', 动作: 'expand', ok: false, error: 'AI 响应超时' })
    )
  })

  it('error 文案含换行/引号也恒为单物理行(JSON.stringify 转义)', async () => {
    const e = entry({ error: '第一行\n"第二行"\t含引号' })
    await appendAudit(file, e)
    const lines = await rawLines(file)
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0]) as AuditEntry).toEqual(e)
  })
})

describe('appendAudit:per-path 串行队列(并发不交错)', () => {
  it('同一文件 40 个并发 append:40 行、逐行可 parse、按调用顺序落行', async () => {
    const n = 40
    const jobs: Promise<void>[] = []
    for (let i = 0; i < n; i++) {
      jobs.push(
        appendAudit(
          file,
          entry({ ts: `2026-09-05T00:00:${String(i).padStart(2, '0')}.000Z`, chars: i })
        )
      )
    }
    await Promise.all(jobs)
    const lines = await rawLines(file)
    expect(lines).toHaveLength(n)
    // 每行都是完整合法条目(无半行交错)
    const parsed = lines.map((l) => JSON.parse(l) as AuditEntry)
    // 顺序与调用顺序一致:第 i 次 append 落在第 i 行
    parsed.forEach((e, i) => {
      expect(e.chars).toBe(i)
      expect(e.ts).toBe(`2026-09-05T00:00:${String(i).padStart(2, '0')}.000Z`)
    })
  })

  it('不同文件各自排队互不阻塞', async () => {
    const other = join(dir, 'other.jsonl')
    const [a, b] = await Promise.all([
      appendAudit(file, entry({ 动作: 'a' })),
      appendAudit(other, entry({ 动作: 'b' }))
    ])
    await Promise.all([a, b])
    expect((await rawLines(file))[0]).toContain('"动作":"a"')
    expect((await rawLines(other))[0]).toContain('"动作":"b"')
  })
})

describe('readAudit:倒序 / limit / 坏行跳过 / 缺失文件', () => {
  it('文件不存在 → []', async () => {
    expect(await readAudit(join(dir, 'no-such.jsonl'))).toEqual([])
  })

  it('倒序(最近写入在前);limit 截断最近 N 条;缺省 limit 全量(≤200)', async () => {
    for (let i = 1; i <= 5; i++) {
      await appendAudit(file, entry({ ts: `2026-09-05T00:00:0${i}.000Z`, 动作: `第${i}次` }))
    }
    const all = await readAudit(file)
    expect(all.map((e) => e.动作)).toEqual(['第5次', '第4次', '第3次', '第2次', '第1次'])
    const top2 = await readAudit(file, { limit: 2 })
    expect(top2.map((e) => e.动作)).toEqual(['第5次', '第4次'])
  })

  it('坏行跳过:非法 JSON 与"合法 JSON 但形状不合格"都不返回;空行忽略', async () => {
    const junk = '这不是JSON{{{'
    const wrongShape = JSON.stringify({ foo: 1, bar: 'baz' }) // 字段缺失
    const wrongScene = JSON.stringify({ ...entry(), 场景: 'nope' }) // 场景越界
    const badField = JSON.stringify({ ...entry(), chars: '二十' }) // 类型错
    await writeFile(
      file,
      [
        JSON.stringify(entry({ ts: '2026-09-05T00:00:01.000Z', 动作: '好1' })),
        junk,
        wrongShape,
        wrongScene,
        badField,
        JSON.stringify(entry({ ts: '2026-09-05T00:00:02.000Z', 动作: '好2' })),
        ''
      ].join('\n'),
      'utf8'
    )
    const got = await readAudit(file)
    expect(got.map((e) => e.动作)).toEqual(['好2', '好1']) // 倒序且只留合格行
  })

  it('非法 limit 回落缺省 200', async () => {
    for (let i = 0; i < 3; i++) await appendAudit(file, entry({ 动作: `x${i}` }))
    expect(await readAudit(file, { limit: -1 as unknown as number })).toHaveLength(3)
  })
})

describe('recordAudit:ok/error/chars 记录(调用点 helper)', () => {
  it('job 成功 → ok:true,chars=text.length,tokensEstimate=ceil/2,base 字段透传,ts 为 ISO', async () => {
    const text = '这是一段两百字正文'.repeat(10)
    const base = { 场景: 'director' as const, 动作: '正文生成', provider: 'api.deepseek.com' }
    const out = await recordAudit(file, base, async () => ({ text }))
    expect(out.text).toBe(text)
    const lines = await readAudit(file)
    expect(lines).toHaveLength(1)
    const e = lines[0]
    expect(e.ok).toBe(true)
    expect(e.chars).toBe(text.length)
    expect(e.tokensEstimate).toBe(Math.ceil(text.length / 2))
    expect(e.场景).toBe('director')
    expect(e.动作).toBe('正文生成')
    expect(e.provider).toBe('api.deepseek.com')
    expect(e.error).toBeUndefined()
    expect(Number.isNaN(Date.parse(e.ts))).toBe(false)
  })

  it('job 返回纯字符串(注入 chat 形状)→ chars 按字符串长度记录', async () => {
    const text = '章节摘要 JSON 全文'
    const out = await recordAudit(
      file,
      { 场景: 'summary' as const, 动作: '章节摘要', provider: 'mock' },
      async () => text
    )
    expect(out).toBe(text)
    const e = (await readAudit(file))[0]
    expect(e.ok).toBe(true)
    expect(e.chars).toBe(text.length)
    expect(e.场景).toBe('summary')
  })

  it('job 抛错 → ok:false + error 中文,原错误继续上抛', async () => {
    const base = { 场景: 'm1-run' as const, 动作: 'rewrite', provider: 'mock' }
    await expect(
      recordAudit(file, base, async () => {
        throw new Error('AI 服务错误(HTTP 401):无效 Key')
      })
    ).rejects.toThrow('AI 服务错误(HTTP 401):无效 Key')
    const lines = await readAudit(file)
    expect(lines).toHaveLength(1)
    expect(lines[0].ok).toBe(false)
    expect(lines[0].error).toBe('AI 服务错误(HTTP 401):无效 Key')
    expect(lines[0].chars).toBe(0)
    expect(lines[0].tokensEstimate).toBe(0)
    expect(lines[0].场景).toBe('m1-run')
    expect(lines[0].provider).toBe('mock')
  })

  it('file=undefined → 只执行 job、不写任何文件(未接账本零行为变化)', async () => {
    const out = await recordAudit(
      undefined,
      { 场景: 'summary' as const, 动作: '章节摘要', provider: 'mock' },
      async () => ({ text: 'hi' })
    )
    expect(out.text).toBe('hi')
    expect(await readAudit(file)).toEqual([])
  })
})

describe('providerName / estimateTokens(纯函数)', () => {
  it("mock:// 前缀 → 'mock'(含子路径变体)", () => {
    expect(providerName('mock://demo')).toBe('mock')
    expect(providerName('mock://local/v1')).toBe('mock')
  })

  it('http(s) baseUrl → host(去协议/路径/端口保留 host)', () => {
    expect(providerName('https://api.deepseek.com/v1')).toBe('api.deepseek.com')
    expect(providerName('http://localhost:11434/v1')).toBe('localhost:11434')
    expect(providerName('https://ark.cn-beijing.volces.com/api/v3')).toBe(
      'ark.cn-beijing.volces.com'
    )
  })

  it('解析失败/空串 → unknown(不抛)', () => {
    expect(providerName('')).toBe('unknown')
    expect(providerName('不是 URL')).toBe('unknown')
  })

  it('estimateTokens = chars/2 向上取整', () => {
    expect(estimateTokens(0)).toBe(0)
    expect(estimateTokens(1)).toBe(1)
    expect(estimateTokens(2)).toBe(1)
    expect(estimateTokens(3)).toBe(2)
    expect(estimateTokens(300)).toBe(150)
  })
})
