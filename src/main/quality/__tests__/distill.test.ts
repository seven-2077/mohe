// distill.ts 单测(M2b Task 4):风格蒸馏服务 —— 确定性统计 / 提示词 / AI 输出归一与重试 / 草稿组装。
//
// 覆盖:
// - computeStats 确定性(同输入恒同输出)与口径:段落数/句数/句长均值/句长离散度 CV/对话占比/
//   虚词率/第一人称比例逐项钉死(含中文对白段落的「1 字碎片句」过滤——段尾闭引号不再虚增句数);
// - computeStats 边界:空文本与纯空白 → 全零;仅标点 → 比例类为 0 而样本字数/段落数如实;
//   无标点超长残余句计 1 句;纯对话样本对话占比 = 1;
// - buildDistillMessages:system 含阶段词『风格蒸馏』且以身份行开头(mock 前缀锚点契约)、
//   user 含【样本正文】与固定字段结构;
// - distill:纯 JSON / ```json 围栏 / 前言+围栏+后缀 → 成功;首坏后好 → 重试一次成功;
//   两次坏 → 抛中文且 chat 恰调 DISTILL_ATTEMPTS 次;空样本 → 抛中文且不调 chat;
//   chat 抛错原样上抛;样本超上限截尾(统计与提示词同用截后文本)。
// - toStyleDraft:两段(文风要点 + 统计参考)齐全,且正文不含阶段词『风格蒸馏』
//   (该文本会随 style.md 注入写作 system,含阶段词会让 mock 误判阶段——见 mock.test 互斥用例);
// - normalizeDistillNote/parseDistillText:字段收窄与容错(单串 → 单元素数组、缺字段 → null);
// - 账本:传 audit 时每次尝试记一行(场景='distill');
// - mock:// 端到端(= ipc 侧 style:distill → saveDraft → adoptDraft 的组装路径证明):
//   临时书库 + 临时 settings → qualityChatFromSettings → distill → toStyleDraft → 落草稿 →
//   采纳 → 断言 style.md 被草稿覆盖且旧档案已备份。
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import type { ChatMsg } from '../../ai/provider'
import { DIRECTOR_DISTILL_JSON } from '../../ai/mock'
import { createBook } from '../../domain/library'
import {
  adoptStyleDraft,
  readStyleDraft,
  writeStyleDraft,
  STYLE_FILE
} from '../../domain/stylefile'
import { qualityChatFromSettings } from '../chat'
import { readAudit } from '../audit'
import {
  DISTILL_ATTEMPTS,
  DISTILL_SAMPLE_MAX_CHARS,
  buildDistillMessages,
  computeStats,
  distill,
  normalizeDistillNote,
  parseDistillText,
  toStyleDraft
} from '../distill'
import type { DistillNote } from '../../../shared/types'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'distill-'))
})

// ---- 夹具 -----------------------------------------------------------------

/** 三段样本:普通叙述 + 一段整段带闭引号的对白(段尾 '」' 是 fragment 过滤的靶点)+ 叙述。 */
const SAMPLE = [
  '夜航灯一闪一闪地报着警,老吴没有去看。',
  '「到了暗区再拆箱。」',
  '小满的手悬在关闭键上方,迟迟没有按下去。'
].join('\n')

/** 假 chat:按序回 replies(用尽后重复末条),并记录每次收到的 messages。 */
function fakeChat(replies: string[]): {
  chat: (m: ChatMsg[]) => Promise<string>
  calls: ChatMsg[][]
} {
  const calls: ChatMsg[][] = []
  return {
    calls,
    chat: async (m) => {
      calls.push(m)
      return replies[Math.min(calls.length - 1, replies.length - 1)]
    }
  }
}

/** 合格的风格要点(与 normalizeDistillNote 契约同形)。 */
const NOTE: DistillNote = {
  文风要点: {
    句式: '短句为主、长短交错;对白多以「谁:话」直陈,不加引号。',
    用词: '口语化、具象名词多;少成语与华丽形容。',
    氛围: '冷冽克制的太空生活流,紧张靠声响与沉默累积。',
    禁忌: ['大段内心独白', '排比式抒情']
  },
  示例改写偏好: '把「她很难过」改写为手上的动作与屋里落下的光。',
  不适配点: ['样张的飞船意象未必适用于本书']
}
const NOTE_JSON = JSON.stringify(NOTE)
const NOTE_FENCED = '```json\n' + NOTE_JSON + '\n```'

/** 取某次 chat 调用的 user 文本。 */
function userOf(calls: ChatMsg[][]): string {
  return calls[0].find((m) => m.role === 'user')?.content ?? ''
}

/** 取某次 chat 调用的 system 文本。 */
function systemOf(calls: ChatMsg[][]): string {
  return calls[0].find((m) => m.role === 'system')?.content ?? ''
}

// ---- computeStats:确定性 ---------------------------------------------------

describe('computeStats:确定性与口径', () => {
  it('同一样本恒得同一结果(无随机/无时钟;两次调用深度相等)', () => {
    expect(computeStats(SAMPLE)).toEqual(computeStats(SAMPLE))
    expect(computeStats(SAMPLE)).not.toBe(computeStats(SAMPLE)) // 每次返回新对象,不是共享单例
  })

  it('三项样本的口径逐项钉死(段落 3 / 句 3 / 句长均值 16.0 / CV 0.31 / 对话 0.33 / 虚词 0.0816)', () => {
    const s = computeStats(SAMPLE)
    expect(s.样本字数).toBe(49) // 去空白字符数(含标点与引号)
    expect(s.段落数).toBe(3)
    expect(s.句数).toBe(3)
    expect(s.句长均值).toBe(16) // (19 + 9 + 20) / 3
    expect(s.句长离散度).toBe(0.31)
    expect(s.对话占比).toBe(0.33) // 仅第 2 句含引号 → 1/3
    expect(s.虚词率).toBe(0.0816) // 「地/着/了/的」共 4 次 / 49 字
    expect(s.第一人称比例).toBe(0) // 三句分别以 夜/到/小 起句
  })

  it('中文对白段落不再多出 1 字碎片句(段尾闭引号不虚增句数)', () => {
    // 旧口径下 splitParagraph 会把段尾 '」' 切成独立的 1 字残余句(2 句、均值被拉低);
    // 现按 deai.detectUniformity 同口径丢弃不足 2 字的碎片句 → 1 句、长度为该句去空白字数。
    const s = computeStats('「你来了。」')
    expect(s.句数).toBe(1)
    expect(s.句长均值).toBe(5) // 「你来了。 → 5 字(含句末标点)
    expect(s.对话占比).toBe(1)
    expect(s.第一人称比例).toBe(0) // 跳过开引号后是「你」,非第一人称
  })

  it('第一人称比例:跳过开引号后以 我/俺/咱/吾 起句才计', () => {
    const s = computeStats('「我来了。」\n他站在那里没有动。')
    expect(s.句数).toBe(2)
    expect(s.第一人称比例).toBe(0.5)
  })

  it('句长整齐划一 → 离散度 CV 为 0(节奏机械的信号)', () => {
    const s = computeStats('他说。\n你来。\n我走。')
    expect(s.句数).toBe(3)
    expect(s.句长均值).toBe(3)
    expect(s.句长离散度).toBe(0)
  })

  it('长句:无标点的整段残余按 1 句计,句长即去空白字数', () => {
    const s = computeStats('我'.repeat(300))
    expect(s.段落数).toBe(1)
    expect(s.句数).toBe(1)
    expect(s.句长均值).toBe(300)
    expect(s.句长离散度).toBe(0)
    expect(s.虚词率).toBe(0)
    expect(s.第一人称比例).toBe(1)
  })
})

describe('computeStats:边界', () => {
  it('空文本与纯空白(空格/换行/制表)→ 全零结构', () => {
    const zero = {
      样本字数: 0,
      段落数: 0,
      句数: 0,
      句长均值: 0,
      句长离散度: 0,
      对话占比: 0,
      虚词率: 0,
      第一人称比例: 0
    }
    expect(computeStats('')).toEqual(zero)
    expect(computeStats('   \n\t\n  ')).toEqual(zero)
  })

  it('全篇只有标点(无合格句)→ 比例类为 0,但样本字数/段落数如实报告', () => {
    const s = computeStats('。')
    expect(s.句数).toBe(0)
    expect(s.句长均值).toBe(0)
    expect(s.对话占比).toBe(0)
    expect(s.第一人称比例).toBe(0)
    expect(s.样本字数).toBe(1) // 不因「无句」而报 0
    expect(s.段落数).toBe(1)
  })

  it('非字符串入参容错为全零(IPC 边界可能传 undefined)', () => {
    expect(computeStats(undefined as unknown as string).样本字数).toBe(0)
  })
})

// ---- 提示词 ---------------------------------------------------------------

describe('buildDistillMessages:提示词契约', () => {
  it('system 含阶段词「风格蒸馏」且以身份行开头(mock 前缀锚点);user 含样本与固定字段结构', () => {
    const msgs = buildDistillMessages(SAMPLE)
    expect(msgs.map((m) => m.role)).toEqual(['system', 'user'])
    const system = msgs[0].content
    expect(system).toContain('风格蒸馏')
    expect(system.startsWith('【身份】你是资深网文编辑部的风格分析师')).toBe(true)
    const user = msgs[1].content
    expect(user).toContain('【样本正文】')
    expect(user).toContain(SAMPLE.trim())
    // 要求 JSON 且字段名与归一契约同形
    for (const key of ['文风要点', '句式', '用词', '氛围', '禁忌', '示例改写偏好', '不适配点']) {
      expect(user).toContain(key)
    }
  })
})

// ---- 归一 -----------------------------------------------------------------

describe('normalizeDistillNote / parseDistillText:输出收窄', () => {
  it('合格 JSON(对象或围栏文本)→ 归一为 DistillNote', () => {
    expect(normalizeDistillNote(JSON.parse(NOTE_JSON))).toEqual(NOTE)
    expect(parseDistillText(NOTE_JSON)).toEqual(NOTE)
    expect(parseDistillText(NOTE_FENCED)).toEqual(NOTE)
    expect(parseDistillText('前言\n' + NOTE_FENCED + '\n后记')).toEqual(NOTE)
  })

  it('容错:禁忌/不适配点 缺省 → 空数组;单字符串 → 单元素数组;数组内空串被丢弃', () => {
    const got = normalizeDistillNote({
      文风要点: { 句式: '甲', 用词: '乙', 氛围: '丙', 禁忌: '只有一条' },
      示例改写偏好: '丁'
    })
    expect(got).toEqual({
      文风要点: { 句式: '甲', 用词: '乙', 氛围: '丙', 禁忌: ['只有一条'] },
      示例改写偏好: '丁',
      不适配点: []
    })
    const got2 = normalizeDistillNote({
      文风要点: { 句式: '甲', 用词: '乙', 氛围: '丙', 禁忌: ['一条', '  ', '两条'] },
      示例改写偏好: '丁',
      不适配点: ''
    })
    expect(got2?.文风要点.禁忌).toEqual(['一条', '两条'])
    expect(got2?.不适配点).toEqual([])
  })

  it('不合格 → null:非对象、缺必填字段、必填为空白、数组含非字符串项', () => {
    expect(normalizeDistillNote(null)).toBeNull()
    expect(normalizeDistillNote('字符串')).toBeNull()
    expect(normalizeDistillNote({})).toBeNull()
    expect(
      normalizeDistillNote({ 文风要点: { 句式: '', 用词: '乙', 氛围: '丙' }, 示例改写偏好: '丁' })
    ).toBeNull() // 句式 空白
    expect(
      normalizeDistillNote({ 文风要点: { 句式: '甲', 用词: '乙', 氛围: '丙' }, 示例改写偏好: '  ' })
    ).toBeNull() // 示例改写偏好 空白
    expect(
      normalizeDistillNote({
        文风要点: { 句式: '甲', 用词: '乙', 氛围: '丙', 禁忌: [1, 2] },
        示例改写偏好: '丁'
      })
    ).toBeNull() // 禁忌 非字符串项 → 整表垃圾,触发重试
    expect(parseDistillText('完全不是 JSON')).toBeNull()
    expect(parseDistillText('')).toBeNull()
  })
})

// ---- distill 主入口 -------------------------------------------------------

describe('distill:chat 调用、重试与错误', () => {
  it('纯 JSON → { stats, 提炼 },chat 恰调 1 次,统计与提炼同源', async () => {
    const { chat, calls } = fakeChat([NOTE_JSON])
    const out = await distill({ 样本: SAMPLE, chat })
    expect(calls).toHaveLength(1)
    expect(out.提炼).toEqual(NOTE)
    expect(out.stats).toEqual(computeStats(SAMPLE))
    expect(systemOf(calls)).toContain('风格蒸馏')
    expect(userOf(calls)).toContain('【样本正文】')
  })

  it('```json 围栏包裹 → 剥围栏后成功(仍只调 1 次)', async () => {
    const { chat, calls } = fakeChat([NOTE_FENCED])
    const out = await distill({ 样本: SAMPLE, chat })
    expect(out.提炼).toEqual(NOTE)
    expect(calls).toHaveLength(1)
  })

  it('首坏后好 → 重试一次后成功(共 2 次调用,重试用同一份消息)', async () => {
    const { chat, calls } = fakeChat(['抱歉,我无法处理。', NOTE_JSON])
    const out = await distill({ 样本: SAMPLE, chat })
    expect(out.提炼).toEqual(NOTE)
    expect(calls).toHaveLength(2)
    expect(calls[1]).toEqual(calls[0])
  })

  it('两次坏输出(含字段不合格)→ 抛中文错误且不落盘,恰调 DISTILL_ATTEMPTS 次', async () => {
    const bad = JSON.stringify({ 文风要点: { 句式: '只有句式' } })
    const { chat, calls } = fakeChat([bad, '还是不行'])
    await expect(distill({ 样本: SAMPLE, chat })).rejects.toThrow('风格蒸馏解析失败')
    await expect(distill({ 样本: SAMPLE, chat })).rejects.toThrow(`已重试 ${DISTILL_ATTEMPTS} 次`)
    expect(calls).toHaveLength(DISTILL_ATTEMPTS * 2)
  })

  it('空样本(空白)→ 抛中文且一次 chat 都不调', async () => {
    const { chat, calls } = fakeChat([NOTE_JSON])
    await expect(distill({ 样本: '   ', chat })).rejects.toThrow('样本为空')
    await expect(distill({ 样本: '', chat })).rejects.toThrow('样本为空')
    expect(calls).toHaveLength(0)
  })

  it('chat 自身抛错(网络/超时)原样上抛,不吞、不重试', async () => {
    const calls: ChatMsg[][] = []
    const chat = async (m: ChatMsg[]): Promise<string> => {
      calls.push(m)
      throw new Error('连接超时')
    }
    await expect(distill({ 样本: SAMPLE, chat })).rejects.toThrow('连接超时')
    expect(calls).toHaveLength(1)
  })

  it('样本超上限(12000 字)→ 截尾:统计按截后文本,提示词只见头部、不含尾部标记', async () => {
    const head = '头'.repeat(DISTILL_SAMPLE_MAX_CHARS + 500)
    const sample = `${head}【尾标记】${'尾'.repeat(100)}`
    const { chat, calls } = fakeChat([NOTE_JSON])
    const out = await distill({ 样本: sample, chat })
    expect(Array.from(sample).length).toBeGreaterThan(DISTILL_SAMPLE_MAX_CHARS)
    expect(out.stats.样本字数).toBe(DISTILL_SAMPLE_MAX_CHARS)
    expect(out.stats.句数).toBe(1)
    expect(userOf(calls)).toContain('头')
    expect(userOf(calls)).not.toContain('尾标记')
  })

  it('样本未超上限 → 原样参与统计与提炼(不截断)', async () => {
    const { chat } = fakeChat([NOTE_JSON])
    const out = await distill({ 样本: SAMPLE, chat })
    expect(out.stats.样本字数).toBe(computeStats(SAMPLE).样本字数)
  })
})

// ---- 账本 -----------------------------------------------------------------

describe('distill:AI 调用账本(M2a Task 4 复用)', () => {
  it('传 audit → 每次尝试记一行(场景 distill / 动作 风格蒸馏 / provider 原样)', async () => {
    const file = join(dir, 'audit.jsonl')
    const { chat } = fakeChat(['坏输出一次', NOTE_JSON])
    await distill({ 样本: SAMPLE, chat, audit: { file, provider: 'mock' } })
    const entries = await readAudit(file)
    expect(entries).toHaveLength(2) // 含重试的每一次
    for (const e of entries) {
      expect(e.场景).toBe('distill')
      expect(e.动作).toBe('风格蒸馏')
      expect(e.provider).toBe('mock')
      expect(e.ok).toBe(true)
    }
  })

  it('不传 audit → 不写任何账本文件', async () => {
    const file = join(dir, 'no-audit.jsonl')
    const { chat } = fakeChat([NOTE_JSON])
    await distill({ 样本: SAMPLE, chat })
    expect(await readAudit(file)).toEqual([])
  })
})

// ---- 草稿组装 -------------------------------------------------------------

describe('toStyleDraft:草稿 Markdown', () => {
  it('含「文风要点」与「统计参考」两段,数值与统计一致,且正文不含阶段词', () => {
    const stats = computeStats(SAMPLE)
    const draft = toStyleDraft(stats, NOTE)
    expect(draft).toContain('# 风格档案')
    expect(draft).toContain('## 文风要点')
    expect(draft).toContain('## 统计参考')
    expect(draft).toContain(NOTE.文风要点.句式)
    expect(draft).toContain(`- ${NOTE.文风要点.禁忌[0]}`)
    expect(draft).toContain(NOTE.示例改写偏好)
    expect(draft).toContain(`| 句数 | ${stats.句数} |`)
    expect(draft).toContain(`| 样本字数 | ${stats.样本字数} |`)
    expect(draft).toContain('8.16%') // 虚词率 0.0816 → 2 位百分比
    expect(draft).toContain('33.0%') // 对话占比 0.33
    // 关键:草稿会被采纳为 style.md 并注入写作 system —— 正文绝不能出现 mock 阶段词,
    // 否则 mock:// 下写作会被误判为蒸馏阶段(mock.test 有互斥用例守卫)。
    expect(draft).not.toContain('风格蒸馏')
  })

  it('禁忌/不适配点为空数组 → 占位提示(不产出空列表)', () => {
    const draft = toStyleDraft(computeStats(SAMPLE), {
      ...NOTE,
      文风要点: { ...NOTE.文风要点, 禁忌: [] },
      不适配点: []
    })
    expect(draft.match(/\(AI 未列出,可自行补充\)/g)).toHaveLength(2)
  })
})

// ---- mock:// 端到端(ipc style:* 的组装路径) -------------------------------

describe('mock:// 端到端:distill → 落草稿 → 采纳(= ipc style:distill/saveDraft/adoptDraft)', () => {
  /** 写一份 mock:// 默认 provider 的 settings.json。 */
  async function mockSettings(): Promise<string> {
    const f = join(dir, 'settings.json')
    await writeFile(
      f,
      JSON.stringify({
        providers: [
          {
            id: 'mock-p',
            name: 'mock',
            baseUrl: 'mock://demo',
            model: 'm',
            apiKey: '',
            isDefault: true
          }
        ]
      }),
      'utf8'
    )
    return f
  }

  it('mock 走 canned JSON → 统计 + 草稿落盘 → 采纳覆盖 style.md 且旧档案被备份', async () => {
    const settings = await mockSettings()
    const book = await createBook(dir, { title: '蒸馏测试书' })
    const bookRoot = join(dir, book.id)
    const oldStyle = await readFile(join(bookRoot, STYLE_FILE), 'utf8') // createBook 预置的默认档案

    const { chat, provider } = await qualityChatFromSettings(settings)
    expect(provider).toBe('mock')
    const { stats, 提炼 } = await distill({
      样本: SAMPLE,
      chat,
      audit: { file: join(dir, 'audit.jsonl'), provider }
    })
    // canned JSON 与归一契约结构对齐(mock 与 distill 的跨模块契约)
    expect(JSON.parse(DIRECTOR_DISTILL_JSON)).toBeTruthy()
    expect(提炼.文风要点.禁忌.length).toBeGreaterThan(0)

    const draft = toStyleDraft(stats, 提炼)
    await writeStyleDraft(dir, book.id, draft)
    expect(await readStyleDraft(dir, book.id)).toBe(draft)
    expect(await readdir(bookRoot)).toContain('style.draft.md') // 落盘位置 = 书根/style.draft.md

    const adopted = await adoptStyleDraft(dir, book.id, { now: () => 1700000000000 })
    expect(adopted.ok).toBe(true)
    expect(adopted.backup).toBe(`${STYLE_FILE}.bak-1700000000000`)
    expect(await readFile(join(bookRoot, STYLE_FILE), 'utf8')).toBe(draft)
    expect(await readFile(join(bookRoot, String(adopted.backup)), 'utf8')).toBe(oldStyle)
    // 采纳后整书重新写作时注入了含「拆书」字样的新档案
    expect(await readFile(join(bookRoot, STYLE_FILE), 'utf8')).toContain('拆书')
  })

  it('无 provider 配置 → 抛中文(与 summary/consistency 同文案)', async () => {
    const f = join(dir, 'empty-settings.json')
    await writeFile(f, JSON.stringify({ providers: [] }), 'utf8')
    await expect(qualityChatFromSettings(f)).rejects.toThrow('请先在设置中配置 AI 服务商')
  })
})
