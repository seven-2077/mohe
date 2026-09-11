// Task 3:JSON 解析容错工具(parse.ts)测试。
// 覆盖:围栏/前后文字/坏 JSON/null/截断恢复/字段缺失默认/非法类型→null/键兼容(一句话故事感 vs 一句话)。
import { describe, expect, it } from 'vitest'
import type { ChapterPlan, PlanDoc } from '../planfiles'
import {
  extractJson,
  normalizeChapterPlan,
  normalizeMenuCardList,
  normalizePlanDoc,
  pick,
  type MenuCard
} from '../parse'

// ---- extractJson -----------------------------------------------------------

describe('extractJson:剥围栏/前后噪声/截断恢复', () => {
  it('剥去 ```json 围栏后解析完整对象', () => {
    const raw = '```json\n{"题材":"星际公路片","卖点":["师徒羁绊"]}\n```'
    expect(extractJson<{ 题材: string; 卖点: string[] }>(raw)).toEqual({
      题材: '星际公路片',
      卖点: ['师徒羁绊']
    })
  })

  it('围栏带语言标签、前后夹着说明文字仍能解析', () => {
    const raw = '好的,以下是方向提案:\n```json\n{"方向":[{"题材":"A"}]}\n```\n请总编审阅。'
    expect(extractJson<{ 方向: { 题材: string }[] }>(raw)).toEqual({ 方向: [{ 题材: 'A' }] })
  })

  it('无围栏、JSON 前带一段话时经截断恢复解析', () => {
    const raw = '以下是生成的规划:\n{"题材":"科幻","卖点":["硬核"]}'
    expect(extractJson<{ 题材: string; 卖点: string[] }>(raw)).toEqual({
      题材: '科幻',
      卖点: ['硬核']
    })
  })

  it('数组根 JSON(围栏内)也能解析', () => {
    const raw = '```json\n[{"a":1},{"a":2}]\n```'
    expect(extractJson<{ a: number }[]>(raw)).toEqual([{ a: 1 }, { a: 2 }])
  })

  it('围栏与 JSON 同行的罕见写法也能恢复', () => {
    expect(extractJson<{ a: number }>('```json{"a":1}```')).toEqual({ a: 1 })
  })

  it('JSON 后残留被截断的碎语:截到最后一个完整闭合符恢复', () => {
    const raw = '{"目的":"开篇","开头钩子":"硬币落地","预计字数":2000,"标题候选":["甲","乙"]} 后面被截断了'
    expect(extractJson<Partial<ChapterPlan>>(raw)).toEqual({
      目的: '开篇',
      开头钩子: '硬币落地',
      预计字数: 2000,
      标题候选: ['甲', '乙']
    })
  })

  it('碎语里夹着伪闭合符时,回溯到真正完整的 JSON 前缀', () => {
    const raw = '{"a":1} 参考:类似 {"b":2} 的效果'
    expect(extractJson<{ a: number }>(raw)).toEqual({ a: 1 })
  })

  it('纯文本/空串/空白/只有围栏都返回 null', () => {
    expect(extractJson<unknown>('完全不是 JSON 的内容')).toBeNull()
    expect(extractJson<unknown>('')).toBeNull()
    expect(extractJson<unknown>('   ')).toBeNull()
    expect(extractJson<unknown>('```json\n```')).toBeNull()
  })

  it('坏 JSON 且无完整前缀可恢复 → null', () => {
    expect(extractJson<unknown>('{"a":{"b":1}')).toBeNull()
    expect(extractJson<unknown>('{oops}')).toBeNull()
    expect(extractJson<unknown>('先说一段话,没有任何括号')).toBeNull()
  })

  it('纯截断且结尾缺闭合符(尾数组未闭合)→ null', () => {
    expect(extractJson<unknown>('{"目的":"开篇","标题候选":["甲","乙"')).toBeNull()
    expect(extractJson<unknown>('{"a":[1,2]')).toBeNull()
  })
})

// ---- pick ------------------------------------------------------------------

describe('pick:按路径深度取值', () => {
  const v = {
    方向: [{ 题材: '科幻', 卖点: ['硬核'] }],
    meta: { ok: true, n: 3 }
  }

  it('取到深层字符串(含中文键与数组下标)', () => {
    expect(pick(v, ['方向', '0', '题材'])).toBe('科幻')
  })

  it('路径中途缺失返回默认空串', () => {
    expect(pick(v, ['方向', '9', '题材'])).toBe('')
    expect(pick(v, ['没有', '这个'])).toBe('')
  })

  it('叶子不是字符串(数字/布尔/对象/数组)返回默认空串', () => {
    expect(pick(v, ['meta', 'ok'])).toBe('')
    expect(pick(v, ['meta', 'n'])).toBe('')
    expect(pick(v, ['方向', '0', '卖点'])).toBe('')
    expect(pick(v, ['方向'])).toBe('')
  })

  it('支持自定义默认值', () => {
    expect(pick(v, ['没有', '这个'], '兜底')).toBe('兜底')
  })

  it('根值不可遍历(null/字符串/数字)返回默认', () => {
    expect(pick(null, ['a'])).toBe('')
    expect(pick('str', ['0'])).toBe('')
    expect(pick(42, ['x'])).toBe('')
  })

  it('空路径:根为字符串则原样返回,否则返回默认', () => {
    expect(pick('hello', [])).toBe('hello')
    expect(pick({ a: 1 }, [])).toBe('')
  })
})

// ---- normalizeChapterPlan --------------------------------------------------

describe('normalizeChapterPlan:缺字段默认 + 类型收窄', () => {
  const valid: Record<string, unknown> = {
    sortKey: '001',
    目的: '师徒登场,接下神秘货运单',
    开头钩子: '小满把最后一枚硬币拍在柜台上',
    节拍: [
      { 目标: '老吴同意接单', 障碍: '运费不够', 悬念: '货箱里是什么' },
      { 目标: '出发', 障碍: '引擎点不着火', 悬念: '修车铺老板的眼神' }
    ],
    情绪: '轻快里带着一丝不安',
    章末钩子: '货箱自己动了一下',
    预计字数: 2000,
    标题候选: ['启程火星', '最后一枚硬币', '货箱在动']
  }
  const expected: ChapterPlan = {
    sortKey: '001',
    目的: '师徒登场,接下神秘货运单',
    开头钩子: '小满把最后一枚硬币拍在柜台上',
    节拍: [
      { 目标: '老吴同意接单', 障碍: '运费不够', 悬念: '货箱里是什么' },
      { 目标: '出发', 障碍: '引擎点不着火', 悬念: '修车铺老板的眼神' }
    ],
    情绪: '轻快里带着一丝不安',
    章末钩子: '货箱自己动了一下',
    预计字数: 2000,
    标题候选: ['启程火星', '最后一枚硬币', '货箱在动']
  }
  /** 在合法章纲基础上覆写/置空字段(值传 undefined 即模拟 AI 未输出该键)。 */
  const variant = (patch: Record<string, unknown>): unknown => ({ ...valid, ...patch })

  it('合法章纲原样归一(含节拍/字数/标题候选)', () => {
    expect(normalizeChapterPlan(valid)).toEqual(expected)
  })

  it('缺 预计字数 → 默认 2000', () => {
    expect(normalizeChapterPlan(variant({ 预计字数: undefined }))!.预计字数).toBe(2000)
  })

  it('缺 标题候选 → 保底 [""]', () => {
    expect(normalizeChapterPlan(variant({ 标题候选: undefined }))!.标题候选).toEqual([''])
  })

  it('标题候选为空数组或全空白 → 保底 [""];含空白项则剔除', () => {
    expect(normalizeChapterPlan(variant({ 标题候选: [] }))!.标题候选).toEqual([''])
    expect(normalizeChapterPlan(variant({ 标题候选: ['  ', ''] }))!.标题候选).toEqual([''])
    expect(normalizeChapterPlan(variant({ 标题候选: ['甲', '', ' 乙 '] }))!.标题候选).toEqual([
      '甲',
      ' 乙 '
    ])
  })

  it('缺 sortKey → ""(归档键由调用方注入)', () => {
    expect(normalizeChapterPlan(variant({ sortKey: undefined }))!.sortKey).toBe('')
  })

  it('核心文本字段缺失或空白 → null', () => {
    expect(normalizeChapterPlan(variant({ 目的: undefined }))).toBeNull()
    expect(normalizeChapterPlan(variant({ 开头钩子: '  ' }))).toBeNull()
    expect(normalizeChapterPlan(variant({ 情绪: '' }))).toBeNull()
    expect(normalizeChapterPlan(variant({ 章末钩子: undefined }))).toBeNull()
  })

  it('sortKey 非法类型 → null', () => {
    expect(normalizeChapterPlan(variant({ sortKey: 42 }))).toBeNull()
  })

  it('预计字数 非法(字符串/负数/NaN)→ null', () => {
    expect(normalizeChapterPlan(variant({ 预计字数: '2000' }))).toBeNull()
    expect(normalizeChapterPlan(variant({ 预计字数: -5 }))).toBeNull()
    expect(normalizeChapterPlan(variant({ 预计字数: Number.NaN }))).toBeNull()
  })

  it('标题候选 非法(非数组/含非字符串元素)→ null', () => {
    expect(normalizeChapterPlan(variant({ 标题候选: '三个标题' }))).toBeNull()
    expect(normalizeChapterPlan(variant({ 标题候选: ['甲', 2] }))).toBeNull()
  })

  it('节拍 缺失/空数组/含坏元素 → null', () => {
    expect(normalizeChapterPlan(variant({ 节拍: undefined }))).toBeNull()
    expect(normalizeChapterPlan(variant({ 节拍: [] }))).toBeNull()
    expect(normalizeChapterPlan(variant({ 节拍: '二拍' }))).toBeNull()
    expect(normalizeChapterPlan(variant({ 节拍: [{ 目标: '缺障碍', 悬念: 'x' }] }))).toBeNull()
    expect(normalizeChapterPlan(variant({ 节拍: [42] }))).toBeNull()
  })

  it('非对象输入(null/字符串/数组/undefined)→ null', () => {
    expect(normalizeChapterPlan(null)).toBeNull()
    expect(normalizeChapterPlan('章纲')).toBeNull()
    expect(normalizeChapterPlan([])).toBeNull()
    expect(normalizeChapterPlan(undefined)).toBeNull()
  })
})

// ---- normalizePlanDoc ------------------------------------------------------

describe('normalizePlanDoc:类型收窄', () => {
  const valid: Record<string, unknown> = {
    题材: '星际公路片',
    卖点: ['师徒羁绊', '黑色幽默'],
    世界观: '太阳系边疆殖民地,老货运飞船跑短途线路',
    人物: [
      { 姓名: '老吴', 定位: '主角', 性格: '嘴硬心软' },
      { 姓名: '小满', 定位: '徒弟', 性格: '机灵莽撞' }
    ],
    卷: [
      { 标题: '第一卷:上路', 走向: '老吴接下神秘货运单', 章数建议: 3 },
      { 标题: '第二卷:边境', 走向: '遭遇沙盗,师徒交心', 章数建议: 3 }
    ]
  }
  const expected: PlanDoc = {
    题材: '星际公路片',
    卖点: ['师徒羁绊', '黑色幽默'],
    世界观: '太阳系边疆殖民地,老货运飞船跑短途线路',
    人物: [
      { 姓名: '老吴', 定位: '主角', 性格: '嘴硬心软' },
      { 姓名: '小满', 定位: '徒弟', 性格: '机灵莽撞' }
    ],
    卷: [
      { 标题: '第一卷:上路', 走向: '老吴接下神秘货运单', 章数建议: 3 },
      { 标题: '第二卷:边境', 走向: '遭遇沙盗,师徒交心', 章数建议: 3 }
    ]
  }
  const variant = (patch: Record<string, unknown>): unknown => ({ ...valid, ...patch })

  it('合法 PlanDoc 原样归一(含人物/卷/章数建议)', () => {
    expect(normalizePlanDoc(valid)).toEqual(expected)
  })

  it('题材/世界观 缺失或空白 → null', () => {
    expect(normalizePlanDoc(variant({ 题材: undefined }))).toBeNull()
    expect(normalizePlanDoc(variant({ 世界观: '  ' }))).toBeNull()
  })

  it('卖点 缺失/非数组/含非字符串元素 → null', () => {
    expect(normalizePlanDoc(variant({ 卖点: undefined }))).toBeNull()
    expect(normalizePlanDoc(variant({ 卖点: '单条卖点' }))).toBeNull()
    expect(normalizePlanDoc(variant({ 卖点: ['师徒羁绊', 5] }))).toBeNull()
  })

  it('人物 缺失/非数组/元素字段残缺 → null', () => {
    expect(normalizePlanDoc(variant({ 人物: undefined }))).toBeNull()
    expect(normalizePlanDoc(variant({ 人物: '无人物' }))).toBeNull()
    expect(normalizePlanDoc(variant({ 人物: [{ 姓名: '老吴', 定位: '主角' }] }))).toBeNull()
  })

  it('卷 缺失/元素字段残缺/章数建议非法 → null', () => {
    expect(normalizePlanDoc(variant({ 卷: undefined }))).toBeNull()
    expect(normalizePlanDoc(variant({ 卷: [{ 标题: '一卷', 章数建议: 3 }] }))).toBeNull()
    expect(normalizePlanDoc(variant({ 卷: [{ 标题: '一卷', 走向: 'x', 章数建议: '3' }] }))).toBeNull()
    expect(normalizePlanDoc(variant({ 卷: [{ 标题: '一卷', 走向: 'x', 章数建议: 0 }] }))).toBeNull()
  })

  it('卖点/人物/卷 空数组允许(归一为空数组)', () => {
    const doc = normalizePlanDoc(variant({ 卖点: [], 人物: [], 卷: [] }))
    expect(doc).not.toBeNull()
    expect(doc!.卖点).toEqual([])
    expect(doc!.人物).toEqual([])
    expect(doc!.卷).toEqual([])
  })

  it('非对象输入(null/数字/undefined)→ null', () => {
    expect(normalizePlanDoc(null)).toBeNull()
    expect(normalizePlanDoc(42)).toBeNull()
    expect(normalizePlanDoc(undefined)).toBeNull()
  })
})

// ---- normalizeMenuCardList -------------------------------------------------

describe('normalizeMenuCardList:键兼容(一句话故事感/一句话)+卖点归一', () => {
  const expected = (over: Partial<MenuCard>): MenuCard => ({
    题材: '星际公路片',
    卖点: ['师徒羁绊'],
    一句话: '老船长带叛逆学徒跑最后一趟货',
    ...over
  })

  it('兼容 Task 2 提示词键「一句话故事感」', () => {
    const raw = [
      { 题材: '星际公路片', 卖点: '师徒羁绊', 一句话故事感: '老船长带叛逆学徒跑最后一趟货' }
    ]
    expect(normalizeMenuCardList(raw)).toEqual([expected({})])
  })

  it('兼容 Task 4 键「一句话」', () => {
    const raw = [{ 题材: '星际公路片', 卖点: '师徒羁绊', 一句话: '老船长带叛逆学徒跑最后一趟货' }]
    expect(normalizeMenuCardList(raw)).toEqual([expected({})])
  })

  it('两键并存时取「一句话」;「一句话」非法时回退「一句话故事感」', () => {
    expect(normalizeMenuCardList([{ 题材: 'A', 一句话: '新键', 一句话故事感: '旧键' }])[0].一句话).toBe(
      '新键'
    )
    expect(normalizeMenuCardList([{ 题材: 'A', 一句话: 42, 一句话故事感: '旧键' }])[0].一句话).toBe(
      '旧键'
    )
  })

  it('卖点:string → [string];缺失 → [];两键皆无 → 一句话空串', () => {
    expect(normalizeMenuCardList([{ 题材: 'A', 卖点: '一句抓人理由' }])[0].卖点).toEqual([
      '一句抓人理由'
    ])
    expect(normalizeMenuCardList([{ 题材: 'A' }])[0]).toEqual({ 题材: 'A', 卖点: [], 一句话: '' })
  })

  it('卖点:string[] 保留非空字符串项并剔除其余', () => {
    expect(normalizeMenuCardList([{ 题材: 'A', 卖点: ['a', '', 5, '  b'] }])[0].卖点).toEqual([
      'a',
      '  b'
    ])
  })

  it('坏元素(非对象/缺题材/题材空白/题材非法类型)被跳过', () => {
    const raw = [null, 42, '卡', { 卖点: '没题材' }, { 题材: '  ' }, { 题材: ['数组'] }]
    expect(normalizeMenuCardList(raw)).toEqual([])
  })

  it('混入坏元素时只保留好卡', () => {
    const raw = [
      { 题材: '好卡', 一句话: 'x' },
      { 卖点: '坏卡' },
      { 题材: '另一张', 一句话故事感: 'y' }
    ]
    expect(normalizeMenuCardList(raw)).toEqual([
      { 题材: '好卡', 卖点: [], 一句话: 'x' },
      { 题材: '另一张', 卖点: [], 一句话: 'y' }
    ])
  })

  it('输入不是数组(null/对象)→ []', () => {
    expect(normalizeMenuCardList(null as unknown as unknown[])).toEqual([])
    expect(normalizeMenuCardList({ 方向: [] } as unknown as unknown[])).toEqual([])
    expect(normalizeMenuCardList([])).toEqual([])
  })
})
