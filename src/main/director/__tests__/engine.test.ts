// engine.ts 单测:导演状态机核心编排(fake streamChat 按阶段回 canned JSON/正文)。
// 覆盖(计划 Task 4 + 裁决清单):
// - 主流程:menu(方向卡,两种键归一)→ chooseMenu(menu.json)→ generatePlan(plan+候选)
//   → approvePlan → planNextChapter(章纲含 3 标题候选,sortKey 回填)→ writeChapter
//   (自检通过即入库)→ review(偏好含 裁决/note)→ status;
// - 断点:state 落盘后 new Director(同一 io)status 恢复并可续跑下一章;
// - 上下文组装:outline 消息注入 style.md 原文【风格档案】/偏好尾/上一章末 ~600 字;
// - 旧稿覆盖前 forceSnapshot(快照内容 = 旧稿,正文 = 新稿);
// - 自检首次不过 → 自动重写 1 次;两次不过仍落盘(ok,selfCheckPass=false,issues 合并);
// - 自检 JSON 全程无法解析 → 不静默卡死:落盘 + issues 提示;
// - AI 解析失败重试(≤3,每次重采样):outline/menu 前几次坏 JSON 后一次好 → 成功;耗尽抛中文;
// - generatePlan 备选降级:主方案成功、备选三次坏 → 候选=[](不阻塞);
// - 护栏:非法 sortKey 抛错(防路径穿越)、未选题 generatePlan 抛错、无章纲 writeChapter 抛错、
//   书不存在各动作抛错、写锁占用/陈旧锁抢占、失败后 writing 态回退。
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createBook,
  createChapter,
  listChapters,
  listSnapshots,
  readChapter,
  restoreSnapshot,
  saveChapter,
  wordCount
} from '../../domain/library'
import type { ChatMsg, StreamOpts, StreamResult } from '../../ai/provider'
import { streamChat } from '../../ai/provider'
import { DIRECTOR_WRITE_TEXT } from '../../ai/mock'
import { readAudit } from '../../quality/audit' // M2a Task 4:账本断言
import {
  readChapterPlan,
  readMenu,
  readPreferences,
  readState,
  saveState,
  type 写作档位,
  type PlanDoc
} from '../planfiles'
import { dedupePlanCharacters, Director, type DirectorIO } from '../engine'
import { createSetting } from '../../domain/settingstore' // M2b Task 3:设定文件写入(临时书库)

// ---- readState 故障注入(锁泄漏回归:readState 抛错也必须释放写锁) -------------
// planfiles.readState 自身容错(ENOENT/坏 JSON 一律回退默认态),真实 fs 下几乎不抛;
// 因此用 vi.mock 在模块层包一层:仅 readStateFault.enabled 时抛中文 IO 错,其余原样透传
// 真实实现(engine 的 './planfiles' 与本文件的 '../planfiles' 解析到同一模块,一并被拦截)。
const readStateFault = vi.hoisted(() => ({ enabled: false }))

vi.mock('../planfiles', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../planfiles')>()
  return {
    ...actual,
    readState: async (root: string, bookId: string) => {
      if (readStateFault.enabled) throw new Error('状态文件读取失败:IO 错误(模拟)')
      return actual.readState(root, bookId)
    }
  }
})

afterEach(() => {
  readStateFault.enabled = false // 用例失败也不污染后续用例
})

// ---- canned 回包 -------------------------------------------------------------

const MENU_JSON = JSON.stringify({
  方向: [
    {
      题材: '星际公路片',
      卖点: ['师徒羁绊', '黑色幽默'],
      一句话故事感: '老船长与徒弟在太阳系边缘接下神秘货单' // Task 2 旧键,须归一
    },
    {
      题材: '小镇悬疑',
      卖点: ['多线叙事', '群像'],
      一句话: '一场旧案把返乡的记者卷回小镇' // Task 4 新键
    }
  ]
})

const PLAN_JSON = JSON.stringify({
  题材: '星际公路片',
  卖点: ['师徒羁绊', '黑色幽默', '旧飞船美学'],
  世界观: '太阳系边疆殖民地,老货运飞船跑短途线路,航道外是无人监管的暗区',
  人物: [
    { 姓名: '老吴', 定位: '主角船长', 性格: '嘴硬心软' },
    { 姓名: '小满', 定位: '徒弟', 性格: '机灵莽撞' }
  ],
  卷: [
    { 标题: '第一卷:上路', 走向: '接下神秘货运单,货箱秘密初显', 章数建议: 2 },
    { 标题: '第二卷:边境', 走向: '遭遇沙盗,师徒交心', 章数建议: 2 }
  ]
})

const OUTLINE_JSON = JSON.stringify({
  目的: '小满发现货箱里的动静,师徒决定先不声张',
  开头钩子: '深夜,货箱在货舱里发出一声闷响',
  节拍: [
    { 目标: '小满去货舱查看', 障碍: '老吴不许他多管闲事', 悬念: '货箱上出现不属于本船的刮痕' },
    { 目标: '老吴决定绕行暗区', 障碍: '燃料不够直航', 悬念: '通讯器里传来一段倒数的杂音' }
  ],
  情绪: '紧张里透着荒诞',
  章末钩子: '屏幕上跳出一行不存在的航线坐标',
  预计字数: 2000,
  标题候选: ['货箱在动', '不存在的航线', '闷响'] // 章纲含 3 标题
})

const BODY1 =
  '飞船引擎在凌晨三点熄了火。老吴把扳手搁在膝盖上,听着货舱深处传来一声闷响。小满从铺位上翻起来,光脚踩过冰凉的地板,贴着舱门听了一会儿,压低声音说:货箱在动。老吴没回头,只说了一句:先别声张。驾驶台屏幕亮着,一条不属于本船的航线坐标正慢慢浮现,像一粒慢慢睁开的眼睛。'
const BODY2 =
  '凌晨三点,飞船引擎发出一阵咳嗽,彻底没了声。老吴掀开引擎盖,火星子溅了他一手。小满蹲在一旁,手里攥着半截蜡烛,忽然指了指货舱:刚才,那里头有声音。两个人对视一眼,谁也没说话。窗外的星云缓缓移动,像一只闭上的眼睛。'

const SELFCHECK_PASS = JSON.stringify({ 通过: true, 问题: [], 建议: '' })
const SELFCHECK_FAIL = JSON.stringify({
  通过: false,
  问题: ['节拍二未写足'],
  建议: '补足障碍与悬念'
})

// ---- fake streamChat ---------------------------------------------------------

type FakePhase = 'menu' | 'plan' | 'outline' | 'write' | 'selfcheck'
type FakeHandler = (attempt: number, messages: ChatMsg[]) => string

interface FakeEnv {
  streamChat: DirectorIO['streamChat']
  calls: { phase: FakePhase; attempt: number; messages: ChatMsg[] }[]
  attempts: Partial<Record<FakePhase, number>>
}

/** 从消息文本识别导演阶段(system 的【当前任务】行是关键标识,唯一可判)。 */
function phaseOf(messages: ChatMsg[]): FakePhase {
  const all = messages.map((m) => m.content).join('\n')
  if (all.includes('质检总编')) return 'selfcheck'
  if (all.includes('执行编剧')) return 'write'
  if (all.includes('滚动规划')) return 'outline'
  if (all.includes('整本可执行的全书规划')) return 'plan'
  if (all.includes('题材方向提案')) return 'menu'
  throw new Error('fake:无法识别导演阶段')
}

function makeFake(handlers: Partial<Record<FakePhase, FakeHandler>>): FakeEnv {
  const env: FakeEnv = {
    streamChat: async (
      o: StreamOpts,
      deps: { fetchImpl?: typeof fetch; onChunk: (text: string) => void; signal?: AbortSignal }
    ): Promise<StreamResult> => {
      const phase = phaseOf(o.messages)
      const attempt = (env.attempts[phase] ?? 0) + 1
      env.attempts[phase] = attempt
      env.calls.push({ phase, attempt, messages: o.messages })
      const h = handlers[phase]
      if (h === undefined) throw new Error(`fake:${phase} 阶段未配置回包`)
      const text = h(attempt, o.messages)
      deps.onChunk(text)
      return { text, finishReason: 'stop' }
    },
    calls: [],
    attempts: {}
  }
  return env
}

/** 假想时钟:固定大值,便于陈旧锁/忙锁判定,又不依赖真实时间。 */
const NOW = 2_000_000_000

async function fixture(handlers: Partial<Record<FakePhase, FakeHandler>>): Promise<{
  root: string
  book: { id: string }
  env: FakeEnv
  io: DirectorIO
  director: Director
}> {
  const root = await mkdtemp(join(tmpdir(), 'engine-'))
  const settingsFile = join(root, 'settings.json')
  await writeFile(
    settingsFile,
    JSON.stringify({
      providers: [
        {
          id: 'fake',
          name: 'Fake',
          baseUrl: 'https://fake.local/v1',
          model: 'fake-model',
          apiKey: 'k',
          isDefault: true
        }
      ]
    }),
    'utf8'
  )
  const book = await createBook(root, { title: '引擎测试书' })
  const env = makeFake(handlers)
  const io: DirectorIO = {
    libraryRoot: root,
    settingsFile,
    streamChat: env.streamChat,
    now: () => NOW
  }
  return { root, book, env, io, director: new Director(io) }
}

/** 各阶段都给出「一次通过」默认回包的常用装配。 */
function happyHandlers(): Partial<Record<FakePhase, FakeHandler>> {
  return {
    menu: () => MENU_JSON,
    plan: () => PLAN_JSON,
    outline: () => OUTLINE_JSON,
    write: () => BODY1,
    selfcheck: () => SELFCHECK_PASS
  }
}

const pickCard = async (d: Director, bookId: string): Promise<void> => {
  const { 卡 } = await d.proposeMenu(bookId, '想写太空货运题材,有师徒搭档')
  await d.chooseMenu(bookId, 卡[0])
}

// ---- 用例 -------------------------------------------------------------------

describe('Director:方向提案 proposeMenu', () => {
  it('menu 回包经归一返回方向卡(兼容「一句话故事感」与「一句话」两键)', async () => {
    const { book, director } = await fixture(happyHandlers())
    const { 卡 } = await director.proposeMenu(book.id, '太空货运题材')
    expect(卡).toHaveLength(2)
    expect(卡[0].题材).toBe('星际公路片')
    expect(卡[0].卖点).toEqual(['师徒羁绊', '黑色幽默'])
    expect(卡[0].一句话).toBe('老船长与徒弟在太阳系边缘接下神秘货单')
    expect(卡[1].一句话).toBe('一场旧案把返乡的记者卷回小镇')
  })

  it('书不存在抛中文「书不存在」', async () => {
    const { director } = await fixture({ menu: () => MENU_JSON })
    await expect(director.proposeMenu('不存在的书')).rejects.toThrow('书不存在')
  })

  it('解析失败重试:前一次坏 JSON,第二次好 → 成功', async () => {
    const { book, director, env } = await fixture({
      menu: (attempt) => (attempt === 1 ? '{ 这不是 JSON' : MENU_JSON)
    })
    const { 卡 } = await director.proposeMenu(book.id)
    expect(卡).toHaveLength(2)
    expect(env.attempts.menu).toBe(2) // 重采样一次后命中
  })

  it('解析失败耗尽(3 次全坏)→ 抛中文,不静默返回空卡', async () => {
    const { book, director, env } = await fixture({ menu: () => 'not json at all' })
    await expect(director.proposeMenu(book.id)).rejects.toThrow(/AI 输出解析失败.*方向提案/)
    expect(env.attempts.menu).toBe(3)
  })
})

describe('Director:选题与规划 chooseMenu/generatePlan/approvePlan', () => {
  it('chooseMenu 落盘 menu.json 并推进 state=menu', async () => {
    const { root, book, director } = await fixture(happyHandlers())
    await pickCard(director, book.id)
    const stored = await readMenu(root, book.id)
    expect(stored).toEqual({
      题材: '星际公路片',
      卖点: ['师徒羁绊', '黑色幽默'],
      一句话: '老船长与徒弟在太阳系边缘接下神秘货单'
    })
    expect((await readState(root, book.id)).step).toBe('menu')
  })

  it('generatePlan 产出主方案+一版备选并推进 state=plan-review;approvePlan 落 plan.json+approved', async () => {
    const { root, book, director } = await fixture(happyHandlers())
    await pickCard(director, book.id)
    const { plan, 候选 } = await director.generatePlan(book.id)
    expect(plan.题材).toBe('星际公路片')
    expect(plan.卷).toHaveLength(2)
    expect(候选).toHaveLength(1)
    expect(候选[0]).toEqual(plan) // 同回包下主备一致(真实场景靠采样随机拉开)
    expect((await readState(root, book.id)).step).toBe('plan-review')

    await director.approvePlan(book.id, plan)
    const onDisk = JSON.parse(await readFile(join(root, book.id, '_plan', 'plan.json'), 'utf8'))
    expect(onDisk.题材).toBe('星际公路片')
    expect((await readState(root, book.id)).step).toBe('approved')
  })

  it('generatePlan 未选题时抛中文「尚未选定题材方向」', async () => {
    const { book, director } = await fixture(happyHandlers())
    await expect(director.generatePlan(book.id)).rejects.toThrow('尚未选定题材方向')
  })

  it('备选生成失败(主方案成功)降级 候选=[](不阻塞)', async () => {
    const { book, director, env } = await fixture({
      menu: () => MENU_JSON,
      plan: (attempt) => (attempt === 1 ? PLAN_JSON : 'broken json'),
      outline: () => OUTLINE_JSON,
      write: () => BODY1,
      selfcheck: () => SELFCHECK_PASS
    })
    await pickCard(director, book.id)
    const { plan, 候选 } = await director.generatePlan(book.id)
    expect(plan.题材).toBe('星际公路片')
    expect(候选).toEqual([])
    expect(env.attempts.plan).toBe(4) // 主方案 1 次 + 备选重试 3 次
  })
})

describe('Director:主流程(菜单到逐章审阅)', () => {
  it('全流程:menu→choose→plan→approve→outline→write→review→status', async () => {
    const { root, book, director, env } = await fixture(happyHandlers())
    await pickCard(director, book.id)
    const { plan } = await director.generatePlan(book.id)
    await director.approvePlan(book.id, plan)

    // planNextChapter:章纲含 3 标题候选 + sortKey 回填落盘
    const cp = await director.planNextChapter(book.id, '001')
    expect(cp.sortKey).toBe('001')
    expect(cp.标题候选).toEqual(['货箱在动', '不存在的航线', '闷响'])
    expect(cp.节拍).toHaveLength(2)
    expect(await readChapterPlan(root, book.id, '001')).toEqual(cp)
    expect((await readState(root, book.id)).step).toBe('rolling')

    // writeChapter:正文按章纲落盘到 章节/<sortKey>-<标题>.md,自检通过即入库
    const outcome = await director.writeChapter(book.id, '001')
    expect(outcome.ok).toBe(true)
    expect(outcome.selfCheckPass).toBe(true)
    expect(outcome.issues).toEqual([])
    expect(outcome.wordCount).toBe(wordCount(BODY1))
    const chapters = await listChapters(root, book.id)
    expect(chapters).toHaveLength(1)
    expect(chapters[0].sortKey).toBe('001')
    expect(await readChapter(root, book.id, chapters[0].id)).toBe(BODY1)
    const st = await readState(root, book.id)
    expect(st.step).toBe('awaiting-review')
    expect(st.currentKey).toBe('001')
    expect(env.calls.filter((c) => c.phase === 'write')).toHaveLength(1)

    // review:写偏好一行(含 sortKey/裁决/note)并把 001 记入 reviewedKeys
    await director.review(book.id, '001', { verdict: '继续', note: '节奏再快一点' })
    const prefs = await readPreferences(root, book.id)
    expect(prefs).toContain('【章节 001 审阅】')
    expect(prefs).toContain('裁决:继续')
    expect(prefs).toContain('节奏再快一点')
    expect((await readState(root, book.id)).reviewedKeys).toEqual(['001'])

    const status = await director.status(book.id)
    expect(status.planApproved).toBe(true)
    expect(status.plan!.题材).toBe('星际公路片')
    expect(status.step.step).toBe('awaiting-review')
    expect(status.awaitingKey).toBe('001')
  })

  it('断点:state 落盘后 new Director(同一 io)status 恢复,并可续跑下一章(前章末注入 outline)', async () => {
    const { root, book, env, io } = await fixture(happyHandlers())
    const d1 = new Director(io)
    await pickCard(d1, book.id)
    const { plan } = await d1.generatePlan(book.id)
    await d1.approvePlan(book.id, plan)
    await d1.planNextChapter(book.id, '001')
    await d1.writeChapter(book.id, '001')

    // 新实例:进度全部来自磁盘侧车
    const d2 = new Director(io)
    const status = await d2.status(book.id)
    expect(status.step.step).toBe('awaiting-review')
    expect(status.step.currentKey).toBe('001')
    expect(status.planApproved).toBe(true)
    expect(await readChapterPlan(root, book.id, '001')).not.toBeNull()

    // 续跑下一章:outline 注入上一章正文(衔接锚点)与 style.md 原文【风格档案】
    const before = env.calls.length
    const cp2 = await d2.planNextChapter(book.id, '002')
    expect(cp2.sortKey).toBe('002')
    const outlineCall = env.calls.slice(before).find((c) => c.phase === 'outline')
    expect(outlineCall).toBeDefined()
    const outlineUser = outlineCall!.messages[1].content
    expect(outlineUser).toContain('【前章末尾】')
    expect(outlineUser).toContain(BODY1.slice(0, 30)) // 上一章正文末尾
    expect(outlineUser).toContain('【风格档案】') // createBook 默认 style.md 原文已注入
    expect(outlineUser).toContain('留空使用通用文风')
    expect((await readState(root, book.id)).step).toBe('rolling')
  })

  it('审阅反馈在下一章 outline 中注入(偏好尾)', async () => {
    const { book, director, env } = await fixture(happyHandlers())
    await pickCard(director, book.id)
    const { plan } = await director.generatePlan(book.id)
    await director.approvePlan(book.id, plan)
    await director.planNextChapter(book.id, '001')
    await director.writeChapter(book.id, '001')
    await director.review(book.id, '001', { verdict: '整章重写', note: '主线往前推,别原地打转' })

    const before = env.calls.length
    await director.planNextChapter(book.id, '002')
    const outlineCall = env.calls.slice(before).find((c) => c.phase === 'outline')
    expect(outlineCall!.messages[1].content).toContain('主线往前推,别原地打转')
  })
})

describe('Director:writeChapter 自检与自动重写', () => {
  it('自检首次不过 → 自动重写 1 次 → 第二次通过;落盘重写后正文', async () => {
    const { root, book, director, env } = await fixture({
      menu: () => MENU_JSON,
      plan: () => PLAN_JSON,
      outline: () => OUTLINE_JSON,
      write: (attempt) => (attempt === 1 ? BODY1 : BODY2),
      selfcheck: (attempt) => (attempt === 1 ? SELFCHECK_FAIL : SELFCHECK_PASS)
    })
    await pickCard(director, book.id)
    const { plan } = await director.generatePlan(book.id)
    await director.approvePlan(book.id, plan)
    await director.planNextChapter(book.id, '001')

    const outcome = await director.writeChapter(book.id, '001')
    expect(outcome.ok).toBe(true)
    expect(outcome.selfCheckPass).toBe(false) // 重写后不再二次自审,首稿问题仍在报告里
    expect(outcome.issues.length).toBeGreaterThan(0)
    expect(outcome.wordCount).toBe(wordCount(BODY2))
    expect(env.attempts.write).toBe(2) // 首次 + 自动重写
    expect(env.attempts.selfcheck).toBe(1) // 只首稿自审(省 token,去掉重写后二次自审)

    const chapters = await listChapters(root, book.id)
    expect(await readChapter(root, book.id, chapters[0].id)).toBe(BODY2)
    expect((await readState(root, book.id)).step).toBe('awaiting-review')
  })

  it('自检两次都不通过 → 仍落盘(awaiting 人工裁决),selfCheckPass=false,issues 合并两轮问题', async () => {
    const { root, book, director } = await fixture({
      menu: () => MENU_JSON,
      plan: () => PLAN_JSON,
      outline: () => OUTLINE_JSON,
      write: (attempt) => (attempt === 1 ? BODY1 : BODY2),
      selfcheck: (attempt) =>
        JSON.stringify({
          通过: false,
          问题: [attempt === 1 ? '节拍二未写足' : '结尾没收在章末钩子上'],
          建议: '改'
        })
    })
    await pickCard(director, book.id)
    const { plan } = await director.generatePlan(book.id)
    await director.approvePlan(book.id, plan)
    await director.planNextChapter(book.id, '001')

    const outcome = await director.writeChapter(book.id, '001')
    expect(outcome.ok).toBe(true)
    expect(outcome.selfCheckPass).toBe(false)
    expect(outcome.issues).toEqual(['节拍二未写足']) // 只首稿自审(省 token),重写后不再二次自审
    const chapters = await listChapters(root, book.id)
    expect(await readChapter(root, book.id, chapters[0].id)).toBe(BODY2)
    expect((await readState(root, book.id)).step).toBe('awaiting-review')
  })

  it('带外部返修意见(质检一致性问题)重写:write 消息同时带上一稿正文与返修意见', async () => {
    const { book, director, env } = await fixture({
      menu: () => MENU_JSON,
      plan: () => PLAN_JSON,
      outline: () => OUTLINE_JSON,
      write: (a) => (a === 1 ? BODY1 : BODY2),
      selfcheck: () => SELFCHECK_PASS
    })
    await pickCard(director, book.id)
    const { plan } = await director.generatePlan(book.id)
    await director.approvePlan(book.id, plan)
    await director.planNextChapter(book.id, '001')
    await director.writeChapter(book.id, '001') // 首稿 BODY1 落盘

    const note = '一致性检查发现:人物年龄矛盾(本章说老吴40岁,设定卡是55岁),请改'
    const before = env.calls.length
    await director.writeChapter(book.id, '001', note)

    const secondWrite = env.calls.slice(before).find((c) => c.phase === 'write')
    expect(secondWrite).toBeDefined()
    const all = secondWrite!.messages.map((m) => m.content).join('\n')
    expect(all).toContain(note) // 外部返修意见进了 prompt
    expect(all).toContain(BODY1) // 旧稿作为【上一稿】一并注入(在原稿上修,不另起炉灶)
  })

  it('自检 JSON 全程无法解析 → 不静默卡死:重写后仍落盘,issues 提示解析失败', async () => {
    const { book, director, env } = await fixture({
      menu: () => MENU_JSON,
      plan: () => PLAN_JSON,
      outline: () => OUTLINE_JSON,
      write: (attempt) => (attempt === 1 ? BODY1 : BODY2),
      selfcheck: () => '完全不是 JSON'
    })
    await pickCard(director, book.id)
    const { plan } = await director.generatePlan(book.id)
    await director.approvePlan(book.id, plan)
    await director.planNextChapter(book.id, '001')

    const outcome = await director.writeChapter(book.id, '001')
    expect(outcome.ok).toBe(true)
    expect(outcome.selfCheckPass).toBe(false)
    expect(outcome.issues.join('')).toContain('无法解析')
    expect(env.attempts.selfcheck).toBe(3) // 一轮 × 3 次重采样(重写后不再二次自审)
    expect(env.attempts.write).toBe(2)
  })
})

describe('Director:旧稿兜底快照与防重入', () => {
  it('该 sortKey 已有旧稿:覆盖前先 forceSnapshot,快照内容=旧稿,正文=新稿', async () => {
    const { root, book, director } = await fixture(happyHandlers())
    await pickCard(director, book.id)
    const { plan } = await director.generatePlan(book.id)
    await director.approvePlan(book.id, plan)
    await director.planNextChapter(book.id, '001')

    // 预置旧稿:已有章节 001-第一章(人工旧稿,非空)
    const created = await createChapter(root, book.id, '第一章')
    expect(created.id).toBe('001-第一章')
    await saveChapter(root, book.id, created.id, '旧稿正文:师徒还在码头讨价还价。', {
      snapshotEveryMs: 0
    })

    const outcome = await director.writeChapter(book.id, '001')
    expect(outcome.ok).toBe(true)

    const snaps = await listSnapshots(root, book.id, created.id)
    expect(snaps).toHaveLength(1) // 覆盖旧稿前 forceSnapshot 恰好一份
    expect(await restoreSnapshot(root, book.id, created.id, snaps[0].name)).toBe(
      '旧稿正文:师徒还在码头讨价还价。'
    )
    expect(await readChapter(root, book.id, created.id)).toBe(BODY1) // 新稿已覆盖
  })

  it('写锁占用 → 抛「写锁存在」且不动 state;陈旧锁可抢占', async () => {
    const { root, book, director, env } = await fixture(happyHandlers())
    await pickCard(director, book.id)
    const { plan } = await director.generatePlan(book.id)
    await director.approvePlan(book.id, plan)
    await director.planNextChapter(book.id, '001')

    // 1) 新鲜锁(刚写入,时间=now):拒绝
    const lockFile = join(root, book.id, '_plan', '写锁.json')
    await writeFile(lockFile, JSON.stringify({ at: NOW }), 'utf8')
    await expect(director.writeChapter(book.id, '001')).rejects.toThrow('写锁存在')
    expect((await readState(root, book.id)).step).toBe('rolling') // state 未被污染

    // 2) 陈旧锁(时间远早于 now):自动抢占后正常执行
    await writeFile(lockFile, JSON.stringify({ at: 1000 }), 'utf8')
    const outcome = await director.writeChapter(book.id, '001')
    expect(outcome.ok).toBe(true)
    expect((await readState(root, book.id)).step).toBe('awaiting-review')
    expect(env.attempts.write).toBe(1)
  })

  it('正文生成中途抛错 → writing 态回退、锁释放,再次调用可成功', async () => {
    const { root, book, director } = await fixture({
      menu: () => MENU_JSON,
      plan: () => PLAN_JSON,
      outline: () => OUTLINE_JSON,
      write: (attempt) => {
        if (attempt === 1) throw new Error('网络中断')
        return BODY1
      },
      selfcheck: () => SELFCHECK_PASS
    })
    await pickCard(director, book.id)
    const { plan } = await director.generatePlan(book.id)
    await director.approvePlan(book.id, plan)
    await director.planNextChapter(book.id, '001')

    await expect(director.writeChapter(book.id, '001')).rejects.toThrow('网络中断')
    expect((await readState(root, book.id)).step).toBe('rolling') // writing 已回退

    const outcome = await director.writeChapter(book.id, '001') // 锁已释放,可重试
    expect(outcome.ok).toBe(true)
    expect((await readState(root, book.id)).step).toBe('awaiting-review')
  })
})

describe('Director:writeChapter 崩溃遗留自愈(锁先于态检查)', () => {
  // 装配:菜单→规划→批准→001 章纲就绪(rolling 态)
  const ready001 = async (d: Director, bookId: string): Promise<void> => {
    await pickCard(d, bookId)
    const { plan } = await d.generatePlan(bookId)
    await d.approvePlan(bookId, plan)
    await d.planNextChapter(bookId, '001')
  }
  // 模拟「上次进程在 saveState('writing') 后、释放锁前崩溃」:state=writing 残留(锁按参数摆)
  const crashResidue = async (root: string, bookId: string): Promise<void> => {
    const st = await readState(root, bookId)
    await saveState(root, bookId, { ...st, step: 'writing', currentKey: '001' })
  }

  it('state=writing + 陈旧锁 → 抢占后视为崩溃残留:复位 approved、记恢复日志并正常完成', async () => {
    const { root, book, director, env } = await fixture(happyHandlers())
    await ready001(director, book.id)
    await crashResidue(root, book.id)
    // 遗留陈旧锁(时间远早于假想时钟 now,可抢占)
    await writeFile(join(root, book.id, '_plan', '写锁.json'), JSON.stringify({ at: 1000 }), 'utf8')

    const outcome = await director.writeChapter(book.id, '001')
    expect(outcome.ok).toBe(true)
    expect(outcome.selfCheckPass).toBe(true)
    expect((await readState(root, book.id)).step).toBe('awaiting-review') // 未永久卡死,正常推进
    expect(await readPreferences(root, book.id)).toContain('[恢复] 中断的生成已复位 sortKey=001')
    expect(env.attempts.write).toBe(1)
    expect(await listChapters(root, book.id)).toHaveLength(1) // 正文确实落盘
  })

  it('state=writing 且无锁文件 → 视为崩溃残留:复位并正常完成', async () => {
    const { root, book, director } = await fixture(happyHandlers())
    await ready001(director, book.id)
    await crashResidue(root, book.id) // 不写任何锁文件

    const outcome = await director.writeChapter(book.id, '001')
    expect(outcome.ok).toBe(true)
    expect((await readState(root, book.id)).step).toBe('awaiting-review')
    expect(await readPreferences(root, book.id)).toContain('[恢复] 中断的生成已复位 sortKey=001')
  })

  it('正常运行时并发重入(持新鲜锁 + writing 态)→ 抛「正在生成」,不误复位、不删他人锁', async () => {
    const { root, book, director, env } = await fixture(happyHandlers())
    await ready001(director, book.id)
    await crashResidue(root, book.id)
    // 新鲜锁(时间=假想时钟 now)=并发写者正持有:必须拦截,绝不能误判为崩溃残留去复位
    const lockFile = join(root, book.id, '_plan', '写锁.json')
    await writeFile(lockFile, JSON.stringify({ at: NOW }), 'utf8')

    await expect(director.writeChapter(book.id, '001')).rejects.toThrow('正在生成')
    expect((await readState(root, book.id)).step).toBe('writing') // 状态未被复位/污染
    const lockBody = JSON.parse(await readFile(lockFile, 'utf8')) as { at: number }
    expect(lockBody.at).toBe(NOW) // 并发写者的锁未被误删
    expect(env.attempts.write).toBeUndefined() // 未发起任何正文生成
  })
})

describe('Director:writeChapter 锁泄漏回归(readState 抛错也释放锁)', () => {
  it('acquireLock 成功后 readState 抛错 → 抛中文错误、锁文件被清理,下次写入可正常完成', async () => {
    const { root, book, director, env } = await fixture(happyHandlers())
    await pickCard(director, book.id)
    const { plan } = await director.generatePlan(book.id)
    await director.approvePlan(book.id, plan)
    await director.planNextChapter(book.id, '001')
    const lockFile = join(root, book.id, '_plan', '写锁.json')

    // readState 抛错(模拟 IO/解析错):此时锁已被 acquireLock 拿到 → 若 readState 在 try 外,
    // finally 不执行,锁会遗留为「新鲜锁」10 分钟,期间该书一律报「正在生成中」。
    readStateFault.enabled = true
    await expect(director.writeChapter(book.id, '001')).rejects.toThrow('状态文件读取失败')
    readStateFault.enabled = false

    // finally 已清锁:锁文件不存在(不遗留至陈旧),且下一次调用可正常抢锁完成整章
    await expect(readFile(lockFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    const outcome = await director.writeChapter(book.id, '001')
    expect(outcome.ok).toBe(true)
    expect(outcome.selfCheckPass).toBe(true)
    expect(env.attempts.write).toBe(1)
    expect((await readState(root, book.id)).step).toBe('awaiting-review')
  })
})

describe('Director:护栏与错误路径', () => {
  it('outline 解析失败重试:前两次坏 JSON,第三次好 → 成功(每轮重采样同一阶段)', async () => {
    const { root, book, director, env } = await fixture({
      menu: () => MENU_JSON,
      plan: () => PLAN_JSON,
      outline: (attempt) => (attempt <= 2 ? 'garbage{{{' : OUTLINE_JSON),
      write: () => BODY1,
      selfcheck: () => SELFCHECK_PASS
    })
    await pickCard(director, book.id)
    const { plan } = await director.generatePlan(book.id)
    await director.approvePlan(book.id, plan)
    const cp = await director.planNextChapter(book.id, '001')
    expect(cp.sortKey).toBe('001')
    expect(env.attempts.outline).toBe(3)
    expect(await readChapterPlan(root, book.id, '001')).toEqual(cp)
  })

  it('非法 sortKey(非三位数字/路径穿越)在 planNext/writeChapter/review 一律抛「非法章节键」', async () => {
    const { book, director } = await fixture(happyHandlers())
    for (const bad of ['1', '01', '0012', '00a', '..', '../secret', '001/../../x']) {
      await expect(director.planNextChapter(book.id, bad)).rejects.toThrow('非法章节键')
      await expect(director.writeChapter(book.id, bad)).rejects.toThrow('非法章节键')
      await expect(director.review(book.id, bad, { verdict: '继续' })).rejects.toThrow('非法章节键')
    }
  })

  it('writeChapter 无章纲 → 抛「先生成章纲」;各动作对不存在的书抛「书不存在」', async () => {
    const { book, director } = await fixture(happyHandlers())
    await expect(director.writeChapter(book.id, '001')).rejects.toThrow('先生成章纲')
    await expect(director.writeChapter('不存在书', '001')).rejects.toThrow('书不存在')
    await expect(director.planNextChapter('不存在书', '001')).rejects.toThrow('书不存在')
    await expect(
      director.approvePlan('不存在书', { 题材: 'x', 卖点: [], 世界观: '', 人物: [], 卷: [] })
    ).rejects.toThrow('书不存在')
    await expect(director.review('不存在书', '001', { verdict: '继续' })).rejects.toThrow(
      '书不存在'
    )
  })

  it('review 三种裁决均写入偏好(含 note 与 sortKey),reviewedKeys 记账,不改 step', async () => {
    const { root, book, director } = await fixture(happyHandlers())
    await pickCard(director, book.id)
    const { plan } = await director.generatePlan(book.id)
    await director.approvePlan(book.id, plan)
    await director.planNextChapter(book.id, '001')
    const before = await readState(root, book.id)

    await director.review(book.id, '001', { verdict: '继续', note: '节奏加快' })
    await director.review(book.id, '001', { verdict: '整章重写', note: '换一条冲突线' })
    await director.review(book.id, '001', { verdict: '自定义', note: '对话要更密' })
    const prefs = await readPreferences(root, book.id)
    expect(prefs).toContain('裁决:继续;要求:节奏加快')
    expect(prefs).toContain('裁决:整章重写;要求:换一条冲突线')
    expect(prefs).toContain('裁决:自定义;要求:对话要更密')
    // 记账幂等:同章多次审阅 reviewedKeys 只一项;step 保持(awaiting 由下一次 writeChapter 推进)
    expect((await readState(root, book.id)).reviewedKeys).toEqual(['001'])
    expect((await readState(root, book.id)).step).toBe(before.step)
  })
})

describe('Director:mock:// 全流程冒烟(M1.5 Task 5,真实 mock 引擎而非 fake)', () => {
  // settings 默认 provider 的 baseUrl='mock://' → 引擎 chatText 内部分流到内置 mockStream
  // (导演各阶段 canned);io.streamChat 传真实 provider.streamChat 但全程不被触碰(零网络)。
  // 该场景等价于 M1.5 验收的「mock:// 从空书冷启动到审阅点」的引擎级单测。
  async function mockFixture(): Promise<{ root: string; book: { id: string }; io: DirectorIO }> {
    const root = await mkdtemp(join(tmpdir(), 'engine-mock-'))
    const settingsFile = join(root, 'settings.json')
    await writeFile(
      settingsFile,
      JSON.stringify({
        providers: [
          {
            id: 'mock',
            name: 'Mock',
            baseUrl: 'mock://local',
            model: 'mock-model',
            apiKey: '',
            isDefault: true
          }
        ]
      }),
      'utf8'
    )
    const book = await createBook(root, { title: '导演冒烟书' })
    const io: DirectorIO = { libraryRoot: root, settingsFile, streamChat, now: () => NOW }
    return { root, book, io }
  }

  it('全流程:proposeMenu→choose→generatePlan→approve→planNextChapter→writeChapter→awaiting-review(零网络)', async () => {
    const { root, book, io } = await mockFixture()
    const director = new Director(io)

    // 1) 菜单:2 张方向卡(引擎走 mockStream 的 menu canned,而非 fake handler)
    const { 卡 } = await director.proposeMenu(book.id, '太空货运题材,师徒搭档')
    expect(卡).toHaveLength(2)
    expect(卡[0].题材).toContain('星际公路片')
    await director.chooseMenu(book.id, 卡[0])

    // 2) 规划:PlanDoc 1 卷 / 2 人物;备选与主方案同源(mock 每次回同样 canned)
    const { plan, 候选 } = await director.generatePlan(book.id)
    expect(plan.题材).toBe('星际公路片')
    expect(plan.人物).toHaveLength(2)
    expect(plan.人物[0].姓名).toBe('老吴')
    expect(plan.卷).toHaveLength(1)
    expect(候选).toHaveLength(1)
    await director.approvePlan(book.id, plan)
    expect((await readState(root, book.id)).step).toBe('approved')

    // 3) 章纲:节拍 2 / 标题候选 3 / sortKey 回填落盘(章节键与标题候选解耦)
    const cp = await director.planNextChapter(book.id, '001')
    expect(cp.sortKey).toBe('001')
    expect(cp.节拍).toHaveLength(2)
    expect(cp.标题候选).toHaveLength(3)
    expect(cp.预计字数).toBe(2000)
    expect(await readChapterPlan(root, book.id, '001')).toEqual(cp)
    expect((await readState(root, book.id)).step).toBe('rolling')

    // 4) 正文:自检一次通过 → 章节落盘内容 == mock write canned(200-300 字)
    const outcome = await director.writeChapter(book.id, '001')
    expect(outcome.ok).toBe(true)
    expect(outcome.selfCheckPass).toBe(true)
    expect(outcome.issues).toEqual([])
    expect(outcome.wordCount).toBe(wordCount(DIRECTOR_WRITE_TEXT))
    const chapters = await listChapters(root, book.id)
    expect(chapters).toHaveLength(1)
    expect(chapters[0].sortKey).toBe('001')
    expect(await readChapter(root, book.id, chapters[0].id)).toBe(DIRECTOR_WRITE_TEXT)

    // 5) 状态与断点:awaiting-review + currentKey=001;新实例(同一 io)从磁盘恢复同一进度
    const status = await director.status(book.id)
    expect(status.step.step).toBe('awaiting-review')
    expect(status.step.currentKey).toBe('001')
    expect(status.planApproved).toBe(true)
    expect(status.plan!.题材).toBe('星际公路片')

    const d2 = new Director(io)
    const resumed = await d2.status(book.id)
    expect(resumed.step.step).toBe('awaiting-review')
    expect(resumed.awaitingKey).toBe('001')
  })

  it('审阅反馈经 mock 流程写入偏好并记账 reviewedKeys(step 保持 awaiting-review)', async () => {
    const { root, book, io } = await mockFixture()
    const director = new Director(io)
    const { 卡 } = await director.proposeMenu(book.id, '太空货运')
    await director.chooseMenu(book.id, 卡[0])
    const { plan } = await director.generatePlan(book.id)
    await director.approvePlan(book.id, plan)
    await director.planNextChapter(book.id, '001')
    await director.writeChapter(book.id, '001')

    await director.review(book.id, '001', { verdict: '继续', note: '节奏加快' })
    const prefs = await readPreferences(root, book.id)
    expect(prefs).toContain('【章节 001 审阅】')
    expect(prefs).toContain('裁决:继续;要求:节奏加快')
    const st = await readState(root, book.id)
    expect(st.step).toBe('awaiting-review')
    expect(st.reviewedKeys).toEqual(['001'])
  })

  it('账本:io.auditFile 提供时,每次导演 AI 调用(mock://)记一行 {director/动作/mock}(M2a Task 4)', async () => {
    const { root, book, io } = await mockFixture()
    const auditFile = join(root, 'ai-audit.jsonl')
    const director = new Director({ ...io, auditFile })

    // proposeMenu = 1 次 AI 调用(chatJson 'menu' → chatText 动作 '方向提案')
    const { 卡 } = await director.proposeMenu(book.id, '太空货运题材,师徒搭档')
    expect(卡).toHaveLength(2)

    const entries = await readAudit(auditFile)
    expect(entries).toHaveLength(1)
    expect(entries[0].场景).toBe('director')
    expect(entries[0].动作).toBe('方向提案')
    expect(entries[0].provider).toBe('mock') // baseUrl=mock://local → provider='mock'
    expect(entries[0].ok).toBe(true)
    expect(entries[0].chars).toBeGreaterThan(0)

    // 再走一次 writeChapter:正文生成 + 自检 = 各自独立调用 → 行数递增且动作可区分
    await director.chooseMenu(book.id, 卡[0])
    const { plan } = await director.generatePlan(book.id)
    await director.approvePlan(book.id, plan)
    await director.planNextChapter(book.id, '001')
    const outcome = await director.writeChapter(book.id, '001')
    expect(outcome.ok).toBe(true)
    const actions = (await readAudit(auditFile)).map((e) => e.动作)
    expect(actions).toContain('正文生成')
    expect(actions).toContain('自审检查')
    expect(actions).toContain('章纲')
    expect(actions).toContain('全书规划')
  })
})

describe('Director:审阅幂等 reviewedKeys 与自动档位(Task 8/9 收口)', () => {
  it('review 幂等记账:同章重复审阅不重复(偏好覆盖式追加),新实例可见已审', async () => {
    const { root, book, io, director } = await fixture(happyHandlers())
    await pickCard(director, book.id)
    const { plan } = await director.generatePlan(book.id)
    await director.approvePlan(book.id, plan)
    await director.planNextChapter(book.id, '001')
    await director.writeChapter(book.id, '001')
    expect((await readState(root, book.id)).reviewedKeys).toEqual([])

    await director.review(book.id, '001', { verdict: '继续', note: '节奏加快' })
    expect((await readState(root, book.id)).reviewedKeys).toEqual(['001'])

    await director.review(book.id, '001', { verdict: '自定义', note: '对话再密一点' })
    expect((await readState(root, book.id)).reviewedKeys).toEqual(['001']) // 幂等:仍一项
    const prefs = await readPreferences(root, book.id)
    expect(prefs.match(/【章节 001 审阅】/g)).toHaveLength(2) // 覆盖式追加仍在偏好留痕

    // 新实例(模拟重启):reviewedKeys 从侧车恢复,awaitingKey 仍指向 001 → UI 幂等解锁写下一章
    const d2 = new Director(io)
    const status = await d2.status(book.id)
    expect(status.step.reviewedKeys).toEqual(['001'])
    expect(status.awaitingKey).toBe('001')
  })

  it('多章各自记账:002 review 后 reviewedKeys=[001,002],互不覆盖', async () => {
    const { root, book, director } = await fixture(happyHandlers())
    await pickCard(director, book.id)
    const { plan } = await director.generatePlan(book.id)
    await director.approvePlan(book.id, plan)
    await director.planNextChapter(book.id, '001')
    await director.writeChapter(book.id, '001')
    await director.review(book.id, '001', { verdict: '继续' })
    await director.planNextChapter(book.id, '002')
    await director.writeChapter(book.id, '002')
    await director.review(book.id, '002', { verdict: '继续', note: '保持节奏' })
    expect((await readState(root, book.id)).reviewedKeys).toEqual(['001', '002'])
  })

  it('setGear:非法字面量拒绝并保持原档位;合法持久化,新实例(重启)续用', async () => {
    const { root, book, io, director } = await fixture(happyHandlers())
    await pickCard(director, book.id)

    await expect(director.setGear(book.id, '乱写档' as 写作档位)).rejects.toThrow('非法档位')
    expect((await readState(root, book.id)).档位).toBe('每章') // 默认,拒绝后未被污染

    await director.setGear(book.id, '全自动')
    expect((await readState(root, book.id)).档位).toBe('全自动')
    expect((await readState(root, book.id)).version).toBe(2) // 落盘递增

    const d2 = new Director(io)
    const status = await d2.status(book.id)
    expect(status.step.档位).toBe('全自动')
  })

  it('档位与 reviewedKeys 一起持久化:切档位不丢已审记录', async () => {
    const { root, book, director } = await fixture(happyHandlers())
    await pickCard(director, book.id)
    const { plan } = await director.generatePlan(book.id)
    await director.approvePlan(book.id, plan)
    await director.planNextChapter(book.id, '001')
    await director.writeChapter(book.id, '001')
    await director.review(book.id, '001', { verdict: '继续' })
    await director.setGear(book.id, '每卷')
    const st = await readState(root, book.id)
    expect(st.reviewedKeys).toEqual(['001'])
    expect(st.档位).toBe('每卷')
  })
})

describe('Director:偏好记录查看与清空(M2c Task 5)', () => {
  it('review 后 preferences 返回全文;clearPreferences 清空偏好.md(文件保留)且只影响偏好,不动导演进度', async () => {
    const { root, book, director } = await fixture(happyHandlers())
    await pickCard(director, book.id)
    const { plan } = await director.generatePlan(book.id)
    await director.approvePlan(book.id, plan)
    await director.planNextChapter(book.id, '001')
    await director.writeChapter(book.id, '001')

    // 尚未产生偏好:preferences 返回空串
    expect(await director.preferences(book.id)).toEqual({ text: '' })

    await director.review(book.id, '001', { verdict: '继续', note: '节奏加快' })
    const before = await director.preferences(book.id)
    expect(before.text).toContain('【章节 001 审阅】')
    expect(before.text).toContain('节奏加快')

    // 清空:文本空、偏好.md 文件仍存在(写回空串而非删除)、进度(reviewedKeys/step)不受影响
    await director.clearPreferences(book.id)
    expect(await director.preferences(book.id)).toEqual({ text: '' })
    expect(await readPreferences(root, book.id)).toBe('')
    const st = await readState(root, book.id)
    expect(st.reviewedKeys).toEqual(['001'])
    expect(st.step).toBe('awaiting-review')

    // 清空后再 review:偏好只含新记录(旧记录不再注入)
    await director.review(book.id, '001', { verdict: '自定义', note: '清空后新要求' })
    const after = await director.preferences(book.id)
    expect(after.text).toContain('清空后新要求')
    expect(after.text).not.toContain('节奏加快')
  })

  it('书不存在:preferences / clearPreferences 抛中文「书不存在」', async () => {
    const { director } = await fixture(happyHandlers())
    await expect(director.preferences('不存在的书')).rejects.toThrow('书不存在')
    await expect(director.clearPreferences('不存在的书')).rejects.toThrow('书不存在')
  })
})

// ---- M2b Task 3:角色/世界观设定注入(【书中设定】段 + plan 人物卡同名去重) -------------

describe('Director:角色/世界观设定注入(M2b Task 3)', () => {
  /** 跑通 menu→plan→approve;返回可直接 planNextChapter 的夹具。 */
  async function approved(director: Director, bookId: string): Promise<void> {
    await pickCard(director, bookId)
    const { plan } = await director.generatePlan(bookId)
    await director.approvePlan(bookId, plan)
  }

  /** 取最后一次某阶段的 user 消息文本(消息构成为 [system, user],设定段落在 user)。 */
  function userTextOf(
    env: { calls: { phase: FakePhase; messages: ChatMsg[] }[] },
    phase: FakePhase
  ): string {
    const call = [...env.calls].reverse().find((c) => c.phase === phase)
    if (call === undefined) throw new Error(`fake:未见 ${phase} 阶段调用`)
    return call.messages.map((m) => m.content).join('\n')
  }

  it('write 正文生成消息注入 角色/世界观 档案文本(设定进入导演正文生成上下文)', async () => {
    const { root, book, director, env } = await fixture(happyHandlers())
    await createSetting(root, book.id, 'char', '老吴', '老船长,嘴硬心软,年轻时在边疆跑过私货。')
    await createSetting(root, book.id, 'char', '小满', '徒弟,机灵莽撞,总想证明自己。')
    await createSetting(
      root,
      book.id,
      'world',
      '暗区',
      '航道外是无人监管的暗区,货单上常有神秘标记。'
    )
    await approved(director, book.id)
    await director.planNextChapter(book.id, '001')
    await director.writeChapter(book.id, '001')

    const user = userTextOf(env, 'write')
    expect(user).toContain('【书中设定】')
    expect(user).toContain('◆ 老吴')
    expect(user).toContain('年轻时在边疆跑过私货')
    expect(user).toContain('◆ 小满')
    expect(user).toContain('总想证明自己')
    expect(user).toContain('◆ 暗区')
    expect(user).toContain('航道外是无人监管的暗区')
    // write 阶段不渲染全书规划:人物卡文本不应出现(无重复注入面)
    expect(user).not.toContain('老吴——主角船长')
  })

  it('outline 章纲消息注入设定;同名去重策略生效:角色文件优先于 plan 人物卡', async () => {
    const { root, book, director, env } = await fixture(happyHandlers())
    // 老吴:plan 人物卡与 角色档案 同名 → 档案优先,plan 卡那行剔除
    await createSetting(root, book.id, 'char', '老吴', '老船长档案:背负旧债,沉默寡言。')
    // 路人甲:仅档案(plan 无此人,正常注入)
    await createSetting(root, book.id, 'char', '路人甲', '客串角色,不参与主线。')
    // 小满:plan 有人物卡但无档案 → 人物卡保留
    await createSetting(root, book.id, 'world', '暗区', '航道外的无人区。')
    await approved(director, book.id)
    await director.planNextChapter(book.id, '001')

    const user = userTextOf(env, 'outline')
    expect(user).toContain('【书中设定】')
    expect(user).toContain('◆ 老吴\n老船长档案:背负旧债,沉默寡言。')
    expect(user).not.toContain('老吴——主角船长') // plan 人物卡被同名档案剔除
    expect(user).toContain('小满——徒弟,性格机灵莽撞') // 无档案角色卡保留
    expect(user).toContain('◆ 路人甲')
    expect(user).toContain('◆ 暗区\n航道外的无人区。')
  })

  it('无设定文件:outline/write 消息不渲染【书中设定】段(不改变既有上下文组装)', async () => {
    const { book, director, env } = await fixture(happyHandlers())
    await approved(director, book.id)
    await director.planNextChapter(book.id, '001')
    await director.writeChapter(book.id, '001')
    expect(userTextOf(env, 'outline')).not.toContain('【书中设定】')
    expect(userTextOf(env, 'write')).not.toContain('【书中设定】')
  })

  it('dedupePlanCharacters 纯函数:命中档案名的卡剔除、其余保留;无命中/空集返回原引用', () => {
    const plan: PlanDoc = {
      题材: 'x',
      卖点: [],
      世界观: '',
      人物: [
        { 姓名: '老吴', 定位: '主角', 性格: '硬' },
        { 姓名: '小满', 定位: '徒弟', 性格: '莽' }
      ],
      卷: []
    }
    const deduped = dedupePlanCharacters(plan, new Set(['老吴', '不在卡里']))
    expect(deduped).not.toBe(plan)
    expect(deduped.人物.map((c) => c.姓名)).toEqual(['小满'])
    // 空集 / 无交集 → 原引用(零拷贝),既有调用零行为变化
    expect(dedupePlanCharacters(plan, new Set())).toBe(plan)
    expect(dedupePlanCharacters(plan, new Set(['无关人名']))).toBe(plan)
  })
})
