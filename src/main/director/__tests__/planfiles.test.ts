import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { createBook } from '../../domain/library'
import type { BookMeta } from '../../../shared/types'
import {
  appendPreference,
  clearPreferences,
  loadJson,
  readChapterPlan,
  readMenu,
  readPlan,
  readPreferences,
  readState,
  readSummary,
  saveChapterPlan,
  saveJson,
  saveMenu,
  savePlan,
  saveState,
  saveSummary,
  type ChapterPlan,
  type ChapterSummary,
  type PlanDoc
} from '../planfiles'

let root: string
const newBook = async (title: string): Promise<BookMeta> => createBook(root, { title })

const planDoc: PlanDoc = {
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

const chapterPlan: ChapterPlan = {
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

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'director-'))
})

describe('loadJson/saveJson 通用底层', () => {
  it('saveJson 写 UTF-8 缩进 JSON,loadJson 原样读回', async () => {
    const p = join(root, 'generic.json')
    const v = { 题材: '测试', n: 1, list: ['a', 'b'] }
    await saveJson(p, v)
    const raw = await readFile(p, 'utf8')
    expect(raw).toBe(JSON.stringify(v, null, 2))
    expect(await loadJson(p, null)).toEqual(v)
  })
  it('loadJson 文件不存在返回 fallback', async () => {
    expect(await loadJson(join(root, 'missing.json'), 42)).toBe(42)
  })
  it('loadJson 坏 JSON 返回 fallback', async () => {
    const p = join(root, 'bad.json')
    await writeFile(p, '{ not json', 'utf8')
    expect(await loadJson(p, 7)).toBe(7)
  })
})

describe('plan.json 全书规划', () => {
  it('savePlan 自动建 _plan 目录并 roundtrip 读回一致', async () => {
    const book = await newBook('规划书')
    await savePlan(root, book.id, planDoc)
    expect(await readPlan(root, book.id)).toEqual(planDoc)
    const raw = await readFile(join(root, book.id, '_plan', 'plan.json'), 'utf8')
    expect(raw).toBe(JSON.stringify(planDoc, null, 2))
  })
  it('readPlan 缺失返回 null', async () => {
    const book = await newBook('无规划书')
    expect(await readPlan(root, book.id)).toBeNull()
  })
  it('readPlan 遇坏 JSON 返回 null', async () => {
    const book = await newBook('坏规划书')
    await savePlan(root, book.id, planDoc)
    await writeFile(join(root, book.id, '_plan', 'plan.json'), 'oops', 'utf8')
    expect(await readPlan(root, book.id)).toBeNull()
  })
})

describe('章纲侧车 (章纲/*.json)', () => {
  it('saveChapterPlan 自动建 _plan/章纲 并按 sortKey 落盘可读回', async () => {
    const book = await newBook('章纲书')
    await saveChapterPlan(root, book.id, chapterPlan)
    expect(await readChapterPlan(root, book.id, '001')).toEqual(chapterPlan)
    const raw = await readFile(join(root, book.id, '_plan', '章纲', '001.json'), 'utf8')
    expect(raw).toBe(JSON.stringify(chapterPlan, null, 2))
  })
  it('readChapterPlan 缺失 sortKey 返回 null', async () => {
    const book = await newBook('无章纲书')
    await saveChapterPlan(root, book.id, chapterPlan)
    expect(await readChapterPlan(root, book.id, '999')).toBeNull()
  })
  it('不同 sortKey 的章纲互不覆盖', async () => {
    const book = await newBook('多章纲书')
    await saveChapterPlan(root, book.id, chapterPlan)
    const ch2: ChapterPlan = { ...chapterPlan, sortKey: '002', 目的: '第二段剧情' }
    await saveChapterPlan(root, book.id, ch2)
    expect((await readChapterPlan(root, book.id, '001'))!.目的).toBe('师徒登场,接下神秘货运单')
    expect((await readChapterPlan(root, book.id, '002'))!.目的).toBe('第二段剧情')
  })
})

const summaryDoc: ChapterSummary = {
  sortKey: '001',
  摘要: '师徒接下神秘货单,发现货箱里有活物,决定绕行暗区查清来历。',
  关键变化: ['接下神秘货单', '货箱里有不明动静', '决定绕行暗区'],
  出场人物: ['老吴', '小满'],
  情绪: '紧张里透着荒诞'
}

describe('章节摘要侧车 (摘要/*.json, M2a Task 2)', () => {
  it('saveSummary 自动建 _plan/摘要 并按 sortKey 落盘可读回', async () => {
    const book = await newBook('摘要书')
    await saveSummary(root, book.id, summaryDoc)
    expect(await readSummary(root, book.id, '001')).toEqual(summaryDoc)
    const raw = await readFile(join(root, book.id, '_plan', '摘要', '001.json'), 'utf8')
    expect(raw).toBe(JSON.stringify(summaryDoc, null, 2))
  })
  it('readSummary 缺失 sortKey 返回 null(该章尚未生成摘要)', async () => {
    const book = await newBook('无摘要书')
    await saveSummary(root, book.id, summaryDoc)
    expect(await readSummary(root, book.id, '999')).toBeNull()
  })
  it('不同 sortKey 的摘要互不覆盖(逐章独立落盘)', async () => {
    const book = await newBook('多摘要书')
    await saveSummary(root, book.id, summaryDoc)
    const s2: ChapterSummary = { ...summaryDoc, sortKey: '002', 摘要: '师徒抵达暗区边缘。' }
    await saveSummary(root, book.id, s2)
    expect((await readSummary(root, book.id, '001'))!.摘要).toBe(
      '师徒接下神秘货单,发现货箱里有活物,决定绕行暗区查清来历。'
    )
    expect((await readSummary(root, book.id, '002'))!.摘要).toBe('师徒抵达暗区边缘。')
  })
  it('readSummary 遇坏 JSON 返回 null(与其余侧车同容错语义)', async () => {
    const book = await newBook('坏摘要书')
    await saveSummary(root, book.id, summaryDoc)
    await writeFile(join(root, book.id, '_plan', '摘要', '001.json'), 'oops', 'utf8')
    expect(await readSummary(root, book.id, '001')).toBeNull()
  })
})

describe('DirectorState 状态.json', () => {
  it('readState 缺失返回默认 idle/currentKey null/reviewedKeys []/档位 每章/version 0', async () => {
    const book = await newBook('默认状态书')
    expect(await readState(root, book.id)).toEqual({
      step: 'idle',
      currentKey: null,
      reviewedKeys: [],
      档位: '每章',
      version: 0
    })
  })
  it('saveState 持久化 step/currentKey 且 version 每次保存 +1', async () => {
    const book = await newBook('状态书')
    const idle = await readState(root, book.id)
    expect(idle.version).toBe(0)
    await saveState(root, book.id, { ...idle, step: 'menu' })
    const menu = await readState(root, book.id)
    expect(menu).toEqual({
      step: 'menu',
      currentKey: null,
      reviewedKeys: [],
      档位: '每章',
      version: 1
    })
    await saveState(root, book.id, { ...menu, step: 'approved', currentKey: '001' })
    const approved = await readState(root, book.id)
    expect(approved).toEqual({
      step: 'approved',
      currentKey: '001',
      reviewedKeys: [],
      档位: '每章',
      version: 2
    })
  })
  it('状态.json 损坏时 readState 回退默认', async () => {
    const book = await newBook('坏状态书')
    await saveState(root, book.id, {
      step: 'idle',
      currentKey: null,
      reviewedKeys: [],
      档位: '每章',
      version: 0
    })
    await writeFile(join(root, book.id, '_plan', '状态.json'), 'not json', 'utf8')
    expect(await readState(root, book.id)).toEqual({
      step: 'idle',
      currentKey: null,
      reviewedKeys: [],
      档位: '每章',
      version: 0
    })
  })
  it('reviewedKeys/档位 roundtrip:saveState 持久化,读回一致(version 单调)', async () => {
    const book = await newBook('档位书')
    const st = await readState(root, book.id)
    await saveState(root, book.id, {
      ...st,
      step: 'awaiting-review',
      currentKey: '002',
      reviewedKeys: ['001', '002'],
      档位: '全自动'
    })
    const back = await readState(root, book.id)
    expect(back.reviewedKeys).toEqual(['001', '002'])
    expect(back.档位).toBe('全自动')
    expect(back.step).toBe('awaiting-review')
    expect(back.version).toBe(1)
  })
  it('旧版状态(缺 reviewedKeys/档位)迁移:补默认,不动既有进度', async () => {
    const book = await newBook('旧版状态书')
    // 先由 saveState 建好 _plan 目录,再覆写为 T8 及更早版本的 状态.json(无新字段)
    await saveState(root, book.id, await readState(root, book.id))
    await writeFile(
      join(root, book.id, '_plan', '状态.json'),
      JSON.stringify({ step: 'awaiting-review', currentKey: '001', version: 5 }),
      'utf8'
    )
    const migrated = await readState(root, book.id)
    expect(migrated.step).toBe('awaiting-review')
    expect(migrated.currentKey).toBe('001')
    expect(migrated.version).toBe(5) // 既有进度/版本原样保留
    expect(migrated.reviewedKeys).toEqual([])
    expect(migrated.档位).toBe('每章')
  })
  it('坏字段归一:reviewedKeys 只留三位数字串、档位非法回落每章', async () => {
    const book = await newBook('脏字段状态书')
    await saveState(root, book.id, await readState(root, book.id))
    await writeFile(
      join(root, book.id, '_plan', '状态.json'),
      JSON.stringify({
        step: 'approved',
        currentKey: null,
        reviewedKeys: ['001', 42, '../x', null, '00a'],
        档位: '手动档',
        version: 3
      }),
      'utf8'
    )
    const s = await readState(root, book.id)
    expect(s.reviewedKeys).toEqual(['001'])
    expect(s.档位).toBe('每章')
    expect(s.version).toBe(3)
  })
})

describe('menu.json 方向卡选择', () => {
  const card = {
    题材: '星际公路片',
    卖点: ['师徒羁绊', '黑色幽默'],
    一句话: '老船长与徒弟接下神秘货单'
  }

  it('saveMenu 自动建 _plan 并落盘 menu.json,readMenu roundtrip 一致', async () => {
    const book = await newBook('菜单书')
    await saveMenu(root, book.id, card)
    expect(await readMenu(root, book.id)).toEqual(card)
    const raw = await readFile(join(root, book.id, '_plan', 'menu.json'), 'utf8')
    expect(raw).toBe(JSON.stringify(card, null, 2))
  })

  it('readMenu 缺失返回 null(尚未选题)', async () => {
    const book = await newBook('未选题书')
    expect(await readMenu(root, book.id)).toBeNull()
  })

  it('重复选题覆盖旧卡(单向选择,不追加)', async () => {
    const book = await newBook('换选题书')
    await saveMenu(root, book.id, card)
    const next = { ...card, 题材: '小镇悬疑', 一句话: '旧案把记者卷回小镇' }
    await saveMenu(root, book.id, next)
    expect(await readMenu(root, book.id)).toEqual(next)
  })
})

describe('偏好.md 追加记录', () => {
  it('readPreferences 无偏好文件返回空串', async () => {
    const book = await newBook('无偏好书')
    expect(await readPreferences(root, book.id)).toBe('')
  })
  it('appendPreference 按序追加 [时间戳] 行,readPreferences 返回全文', async () => {
    const book = await newBook('偏好书')
    await appendPreference(root, book.id, '冲突前移,节奏加快')
    await appendPreference(root, book.id, '第二句:师徒互动多一点')
    const full = await readPreferences(root, book.id)
    const lines = full.split('\n').filter((l) => l.trim() !== '')
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatch(/^\[\d{4}-\d{2}-\d{2}T.+ 冲突前移,节奏加快$/)
    expect(lines[1]).toMatch(/^\[\d{4}-\d{2}-\d{2}T.+ 第二句:师徒互动多一点$/)
    expect(full.indexOf('冲突前移,节奏加快')).toBeLessThan(full.indexOf('第二句:师徒互动多一点'))
  })
})

describe('偏好.md 清空(M2c Task 5:clearPreferences 写回空串并保留文件)', () => {
  it('clearPreferences 清空全文:读回空串、文件仍存在(不删除)', async () => {
    const book = await newBook('清空偏好书')
    await appendPreference(root, book.id, '要清掉的第一条')
    await appendPreference(root, book.id, '要清掉的第二条')
    expect(await readPreferences(root, book.id)).toContain('要清掉的第二条')

    await clearPreferences(root, book.id)
    expect(await readPreferences(root, book.id)).toBe('')
    // 文件保留(写回空串而非删除):stat 可读、内容为空
    const raw = await readFile(join(root, book.id, '_plan', '偏好.md'), 'utf8')
    expect(raw).toBe('')
  })

  it('无偏好文件/空偏好时 clearPreferences 幂等不抛(自动建目录与空文件)', async () => {
    const book = await newBook('空偏好清空书')
    await expect(clearPreferences(root, book.id)).resolves.toBeUndefined()
    expect(await readPreferences(root, book.id)).toBe('')
    // 再次清空同样幂等
    await expect(clearPreferences(root, book.id)).resolves.toBeUndefined()
  })

  it('清空后 appendPreference 正常续行:只含新记录,旧记录不再出现', async () => {
    const book = await newBook('清空后续写书')
    await appendPreference(root, book.id, '旧反馈一')
    await clearPreferences(root, book.id)
    await appendPreference(root, book.id, '清空后的新反馈')
    const full = await readPreferences(root, book.id)
    expect(full).not.toContain('旧反馈一')
    expect(full).toContain('清空后的新反馈')
    const lines = full.split('\n').filter((l) => l.trim() !== '')
    expect(lines).toHaveLength(1) // 新记录独占首行(无残留空行/旧行)
  })
})

describe('偏好并发串行(M2a Task 7:per-book promise 队列,append/clear/read 顺序执行)', () => {
  /** 取偏好全文的非空行(去行首 [ISO] 前缀后的正文)。 */
  const prefBodies = (full: string): string[] =>
    full
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => l.replace(/^\[\d{4}-\d{2}-\d{2}T.+?\] /, ''))

  it('并发 N 次 append:全部落盘且顺序 = 调用顺序(无丢行、无交错)', async () => {
    const book = await newBook('并发追加书')
    const texts = Array.from({ length: 6 }, (_, i) => `并发反馈 ${i + 1}`)
    // 不 await 直接并发发起(顺序由调用顺序决定);全部 settle 后再读
    await Promise.all(texts.map((t) => appendPreference(root, book.id, t)))
    const bodies = prefBodies(await readPreferences(root, book.id))
    expect(bodies).toHaveLength(texts.length)
    expect(bodies).toEqual(texts) // 无丢行、无乱序(队列按调用顺序串行)
  })

  it('并发 append + clear:顺序执行,旧行绝不「复活」', async () => {
    const book = await newBook('清空并发书')
    // 预置旧反馈(清空与追加要并发的基线)
    await appendPreference(root, book.id, '旧反馈基线')
    // 同时发起 清空 与 两次追加(清空插在两次追加之间发起 → 读-改-写若不加队列会复活旧行)
    await Promise.all([
      clearPreferences(root, book.id),
      appendPreference(root, book.id, '并发追加甲'),
      appendPreference(root, book.id, '并发追加乙')
    ])
    const after = await readPreferences(root, book.id)
    expect(after).not.toContain('旧反馈基线') // 旧行被清空且未被任何并发 append 复活
    const bodies = prefBodies(after)
    // 结果只可能是两种合法顺序之一:全部追加被清空吞掉 → [];或(依调度)部分/全部追加落在清空后
    // 但每条至多出现一次、绝不与旧基线混杂、绝无半行交错 —— 见下方更强断言
    for (const t of ['并发追加甲', '并发追加乙']) {
      const n = bodies.filter((b) => b === t).length
      expect(n).toBeLessThanOrEqual(1)
    }
    expect(new Set(bodies).size).toBe(bodies.length) // 无重复行

    // 清空之后的新追加也必须干净续行(基线不可再出现)
    await appendPreference(root, book.id, '清空并发后的新反馈')
    const finalText = await readPreferences(root, book.id)
    expect(finalText).not.toContain('旧反馈基线')
    expect(prefBodies(finalText)).toContain('清空并发后的新反馈')
  })

  it('per-book 隔离:两本书并发追加互不串行(各自队列独立)', async () => {
    const bookA = await newBook('并发书甲')
    const bookB = await newBook('并发书乙')
    const aTexts = Array.from({ length: 4 }, (_, i) => `甲反馈 ${i + 1}`)
    const bTexts = Array.from({ length: 4 }, (_, i) => `乙反馈 ${i + 1}`)
    await Promise.all([
      ...aTexts.map((t) => appendPreference(root, bookA.id, t)),
      ...bTexts.map((t) => appendPreference(root, bookB.id, t))
    ])
    expect(prefBodies(await readPreferences(root, bookA.id))).toEqual(aTexts)
    expect(prefBodies(await readPreferences(root, bookB.id))).toEqual(bTexts)
  })

  it('clear 后立刻 read 读到的是已提交的空串(读也走同一队列)', async () => {
    const book = await newBook('读串行书')
    await appendPreference(root, book.id, '将被清空')
    // 不 await clear 单独完成:并发发起 clear 与 read,read 必须排在 clear 之后(队列顺序)
    const results = await Promise.all([
      clearPreferences(root, book.id).then(() => 'cleared'),
      readPreferences(root, book.id).then((t) => `read:${t}`)
    ])
    expect(results).toEqual(['cleared', 'read:'])
  })
})
