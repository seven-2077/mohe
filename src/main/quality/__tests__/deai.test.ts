import { describe, it, expect } from 'vitest'
import {
  analyze,
  RULE_AI_WORDS,
  RULE_BANNED_STRONG,
  RULE_BANNED_WEAK,
  RULE_DENSITY,
  RULE_PARALLEL,
  RULE_QUESTIONS,
  RULE_UNIFORM,
  RULE_UNSOURCED
} from '../deai'
import type { DeaiHit, DeaiResult } from '../deai'

function hitByRule(result: DeaiResult, rule: string): DeaiHit | undefined {
  return result.hits.find((h) => h.rule === rule)
}

/** 口语化正常段落:长短句交错、对话驱动,刻意避开模板词与同形句首(自造样本) */
const NORMAL_TEXT =
  '「进来吧。」他推开门,把伞立在墙角。雨还在下,屋檐的水滴落在青石板上,嗒嗒地响。她没抬头,只是把热茶往他面前推了推。他坐下,喝了一口,问她今天有没有出过门。她说没有,又说院子里那棵桂花开了。'

/** 人造强 AI 味段落:禁用词/反问连发/排比/高频氛围词堆叠(自造样本) */
const AI_TEXT =
  '那一刻,他仿佛被什么东西击中了,竟然愣在原地。一股难以言说的暖流涌上心头,他不禁想起了许多往事。往事一幕幕浮现在眼前,仿佛就在昨天,仿佛触手可及。难道这就是成长吗?难道时间真的会改变一切吗?似乎没有人能给出答案,似乎所有的答案都藏在风里。他不由得握紧了拳头,瞬间,眼眶竟有些湿润。不是他不愿面对,而是他不敢承认,不是他不够勇敢,而是他太过清醒。他轻轻抬起头,轻轻擦去眼角的泪,轻轻呼出一口气,轻轻对自己说:一切都过去了。'

describe('方向性:人造 AI 味样本 vs 正常中文段落', () => {
  it('正常段落(长短交错、口语对话)分数为 0 且无命中', () => {
    const r = analyze(NORMAL_TEXT)
    expect(r.score).toBe(0)
    expect(r.hits).toEqual([])
  })
  it('强 AI 味段落分数明显高于正常段落(差距 ≥ 55)', () => {
    const ai = analyze(AI_TEXT)
    const normal = analyze(NORMAL_TEXT)
    expect(ai.score).toBeGreaterThanOrEqual(55)
    expect(ai.score - normal.score).toBeGreaterThanOrEqual(55)
  })
  it('强 AI 味样本:命中 count 与抽样例真实', () => {
    const r = analyze(AI_TEXT)
    expect(hitByRule(r, RULE_BANNED_STRONG)?.count).toBe(3) // 不禁+竟然+一股…涌上心头
    expect(hitByRule(r, RULE_BANNED_WEAK)?.count).toBe(2) // 两处「不是…而是…」
    expect(hitByRule(r, RULE_QUESTIONS)?.count).toBe(2) // 难道…?难道…?
    expect(hitByRule(r, RULE_PARALLEL)?.count).toBe(3) // 轻轻 ×3
    expect(hitByRule(r, RULE_AI_WORDS)?.count).toBe(7) // 仿佛×3 似乎×2 瞬间×1 不由×1
    for (const h of r.hits) {
      expect(h.sample.length).toBeGreaterThan(0)
      expect(Array.from(h.sample).length).toBeLessThanOrEqual(20)
    }
    expect(hitByRule(r, RULE_BANNED_STRONG)?.sample).toContain('竟然')
  })
  it('severity 语义:强档/无源断言为 strong,其余为 weak', () => {
    const r = analyze(AI_TEXT)
    expect(hitByRule(r, RULE_BANNED_STRONG)?.severity).toBe('strong')
    expect(hitByRule(r, RULE_AI_WORDS)?.severity).toBe('weak')
    const unsourced = analyze('研究表明,睡眠不足会损伤记忆力。')
    expect(unsourced.hits[0].severity).toBe('strong')
  })
})

describe('边界:空串/纯标点/分数区间/确定性', () => {
  it('空串 → score 0 且无命中', () => {
    expect(analyze('')).toEqual({ score: 0, hits: [] })
  })
  it('纯空白/纯标点 → score 0 且无命中', () => {
    expect(analyze('  \n\t ')).toEqual({ score: 0, hits: [] })
    expect(analyze('。!?…,、「」——')).toEqual({ score: 0, hits: [] })
  })
  it('score 恒在 [0,100] 且为整数(多文本抽样)', () => {
    const texts = [
      NORMAL_TEXT,
      AI_TEXT,
      '他在看书。',
      '你甘心吗?你愿意就这样放弃吗?',
      '仿佛……仿佛……仿佛……'
    ]
    for (const t of texts) {
      const r = analyze(t)
      expect(Number.isInteger(r.score)).toBe(true)
      expect(r.score).toBeGreaterThanOrEqual(0)
      expect(r.score).toBeLessThanOrEqual(100)
    }
  })
  it('同一文本两次分析结果深相等(确定性,同文本同分)', () => {
    for (const t of [NORMAL_TEXT, AI_TEXT, '研究表明,睡眠很重要。专家认为未必。']) {
      expect(analyze(t)).toEqual(analyze(t))
    }
  })
})

describe('每规则独立触发断言(人造样本只应命中目标规则)', () => {
  it('禁用词·强档:单独一个「不禁」即命中,count=1', () => {
    const r = analyze('他推开窗,不禁深吸了一口气。')
    expect(r.hits.map((h) => h.rule)).toEqual([RULE_BANNED_STRONG])
    expect(r.hits[0].count).toBe(1)
    expect(r.hits[0].sample).toContain('不禁')
    expect(r.score).toBeGreaterThan(0)
  })
  it('禁用词·强档:多词聚合 count 真实且封顶', () => {
    const r = analyze('他不禁笑了。他竟然来了。他不禁又看了一眼门口,然后低头喝了一口茶。')
    const h = hitByRule(r, RULE_BANNED_STRONG)
    expect(h?.count).toBe(3) // 不禁×2 + 竟然×1
    expect(r.hits).toHaveLength(1)
    expect(Array.from(h!.sample).length).toBeLessThanOrEqual(20)
  })
  it('禁用词·弱档:独立命中「值得一提」', () => {
    const r = analyze('值得一提的是,这套方案足够稳妥,也足够简单。')
    expect(r.hits.map((h) => h.rule)).toEqual([RULE_BANNED_WEAK])
    expect(r.hits[0].count).toBe(1)
    expect(r.hits[0].sample).toContain('值得一提')
  })
  it('无源断言:独立命中「研究表明/专家指出」,count=2', () => {
    const r = analyze('研究表明,睡眠不足会损伤记忆力。专家指出,长期熬夜并非小事。')
    expect(r.hits.map((h) => h.rule)).toEqual([RULE_UNSOURCED])
    expect(r.hits[0].count).toBe(2)
    expect(r.hits[0].severity).toBe('strong')
  })
  it('连续问句:两个设问连发独立命中,count=2', () => {
    const r = analyze('你甘心吗?你愿意就这样放弃吗?')
    expect(r.hits.map((h) => h.rule)).toEqual([RULE_QUESTIONS])
    expect(r.hits[0].count).toBe(2)
    expect(r.hits[0].sample).toContain('甘心')
  })
  it('机械排比:同形句首 ×3 独立命中', () => {
    const r = analyze('慢慢地走着,慢慢地想着,慢慢地叹着气。')
    expect(r.hits.map((h) => h.rule)).toEqual([RULE_PARALLEL])
    expect(r.hits[0].count).toBe(3)
  })
  it('虚词密度:修饰语堆叠段(≥40 字)独立命中', () => {
    const r = analyze(
      '她那双明亮的大眼睛,长长的睫毛,白净的脸庞,温柔的笑容,美好的回忆,都深深刻在她的脑海里,留在了她的心里。'
    )
    expect(r.hits.map((h) => h.rule)).toEqual([RULE_DENSITY])
    expect(r.hits[0].count).toBe(8) // 的×7 + 了×1
    expect(r.score).toBeGreaterThan(0)
  })
  it('虚词密度:过短文本(<40 字)不触发,避免短句误伤', () => {
    const r = analyze('她的大眼睛里有光芒。')
    expect(r.score).toBe(0)
    expect(r.hits).toEqual([])
  })
  it('句长离散度:三句几乎等长(节奏机械)独立命中', () => {
    const r = analyze(
      '他推开木门,走进院子,看见老树下的石桌。他放下手里的篮子,坐在石凳上,长长舒了口气。他抬头望了望天,又低头看了看地,最后闭起眼睛。'
    )
    expect(r.hits.map((h) => h.rule)).toEqual([RULE_UNIFORM])
    expect(r.hits[0].count).toBe(1) // 达标段落数
  })
  it('AI 高频词:仿佛/似乎/瞬间/不由 累积,count=4', () => {
    const r = analyze('他仿佛听见了什么,似乎又什么都没有。时间仿佛在那一瞬间停住了。')
    expect(r.hits.map((h) => h.rule)).toEqual([RULE_AI_WORDS])
    expect(r.hits[0].count).toBe(4) // 仿佛×2 似乎×1 瞬间×1
    expect(r.hits[0].sample).toContain('仿佛')
  })
})
