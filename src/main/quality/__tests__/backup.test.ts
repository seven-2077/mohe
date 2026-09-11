// backup.ts 单测(M2b Task 5):整书备份(txt + json)与节流自动备份。
//
// 覆盖:
// - backupBook 默认目标 = 书库根 `_backup/`:产出同名 txt/json 两个文件,文件名 = 消毒书名 +
//   注入时钟的 YYYYMMDD-HHmmss,返回 { 目录, 文件:[txt,json](绝对路径), 章节数, 字数 };
// - txt:含书名/类型/梗概/导出时间与各章标题,且**按章节顺序**拼接(001 在 002 之前);
// - json:meta / style / 设定{角色,世界观} / 章节[{sortKey,title,正文,摘要}] / plan / 生成时间
//   齐备;有摘要的章带摘要对象、无摘要的章为 null;文件内容与 buildBackupDocument 一致;
// - 内容缺失容错:无 style.md / 无设定目录 / 无摘要 / 无 plan / 一本书零章节 → 照常导出
//   (空值字段),绝不因「缺文件」失败;
// - 自定义 目标目录:文件落指定目录,默认 `_backup/` 不产生;
// - 书不存在 → 抛中文「书不存在」,且不创建备份目录、不落任何文件;
// - 节流(runAutoBackupIfDue,now 注入):首次 backed → 窗口内(5 分钟内)skipped 且不新增文件
//   → 超窗后再次 backed;0 分钟 = 不节流;同 root 并发两次只备份一份(per-root 串行队列);
//   不同书互不影响;系统时钟回拨(now 早于上次备份时刻)→ 视为到期照常备份(不被负差值长久跳过);
// - 同名避让:同一秒内两次手动备份产出两份独立文件(base 与 base-2),旧文件内容原样保留;
// - 轮转:同一书每次备份成功后按文件名时间戳只保留最近 KEEP_BACKUPS(20)份,更旧的整对删除,
//   恰好 20 份不删;按书各自轮转(另一本书不受影响)、手放的非备份文件不参与轮转;
// - 状态:_backup/.state.json 记录时间/目录/文件,readBackupStatus 反映;从未备份 → null;
//   状态文件坏 JSON → status 回落 null 且节流视为「可备份」(只降级不抛错);
// - 不污染书库:备份后 listBooks(root) 仍只有那一本书(无 meta.json 的 `_backup/` 不作为书出现),
//   且备份不改动任何章节文件(内容原样)。
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import type { BackupDocument } from '../../../shared/types'
import { savePlan, saveSummary } from '../../director/planfiles'
import {
  createBook,
  createChapter,
  listBooks,
  readChapter,
  saveChapter
} from '../../domain/library'
import { createSetting } from '../../domain/settingstore'
import { STYLE_FILE } from '../../domain/stylefile'
import {
  BACKUP_DIR_NAME,
  BACKUP_STATE_FILE,
  DEFAULT_THROTTLE_MINUTES,
  KEEP_BACKUPS,
  backupBook,
  backupDirOf,
  backupFileBase,
  buildBackupDocument,
  buildBackupJson,
  buildBackupTxt,
  countWordsOf,
  pruneBackups,
  readBackupStatus,
  runAutoBackupIfDue,
  runBackup,
  stampOf,
  uniqueBackupBase
} from '../backup'

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'backup-'))
})

// ---- 夹具 -----------------------------------------------------------------

const 书名 = '测试书'
/** 固定时钟:本地 2026-09-05 12:34:56(文件名与「生成时间」同源)。 */
const NOW = new Date(2026, 8, 5, 12, 34, 56).getTime()
/** 书名固定且初始标题相同 → 文件名可精确断言。 */
const BASE = `${书名}-备份-20260905-123456`
/** 两章正文(字数口径 = 非空白字符数)。 */
const CH1 = '第一章正文。风起了。'
const CH2 = '第二章正文。雨落了。'

interface SeedOptions {
  章节?: boolean
  style?: boolean
  设定?: boolean
  摘要?: boolean
  plan?: boolean
}

/** 造一本临时书(默认组件齐全;用 over 关掉某组件测容错)。返回 bookId。 */
async function seedBook(over: SeedOptions = {}): Promise<string> {
  const on = { 章节: true, style: true, 设定: true, 摘要: true, plan: true, ...over }
  const meta = await createBook(root, { title: 书名, genre: '悬疑', synopsis: '一句话梗概' })
  if (on.章节) {
    const c1 = await createChapter(root, meta.id, '开篇')
    await saveChapter(root, meta.id, c1.id, CH1)
    const c2 = await createChapter(root, meta.id, '转折')
    await saveChapter(root, meta.id, c2.id, CH2)
  }
  if (on.style) {
    await writeFile(join(root, meta.id, STYLE_FILE), '# 风格档案\n\n冷硬白描。\n', 'utf8')
  } else {
    // createBook 预置了一份占位 style.md;此处删除以模拟「书内没有风格档案文件」
    await rm(join(root, meta.id, STYLE_FILE), { force: true })
  }
  if (on.设定) {
    await createSetting(root, meta.id, 'char', '林安', '主角,沉默。')
    await createSetting(root, meta.id, 'world', '大陆', '常年积雪。')
  }
  if (on.摘要) {
    await saveSummary(root, meta.id, {
      sortKey: '001',
      摘要: '开篇摘要',
      关键变化: ['风起了'],
      出场人物: ['林安'],
      情绪: '压抑'
    })
  }
  if (on.plan) {
    await savePlan(root, meta.id, {
      题材: '悬疑',
      卖点: ['冷硬'],
      世界观: '雪原',
      人物: [],
      卷: []
    })
  }
  return meta.id
}

/** 备份目录下的产出文件(排除 .state.json 等隐藏状态文件;排序保证确定性)。 */
async function backupFiles(dir = join(root, BACKUP_DIR_NAME)): Promise<string[]> {
  const names = await readdir(dir).catch(() => [] as string[])
  return names
    .filter((n) => !n.startsWith('.') && (n.endsWith('.txt') || n.endsWith('.json')))
    .sort()
}

// ---- 落盘与命名 -----------------------------------------------------------

describe('backupBook:默认目录与产出文件', () => {
  it('默认落书库根 _backup/,产出同名 txt+json,并回填章节数与字数', async () => {
    const bookId = await seedBook()
    const r = await backupBook(root, bookId, { now: () => NOW })
    expect(r.目录).toBe(join(root, BACKUP_DIR_NAME))
    expect(r.文件).toEqual([join(r.目录, `${BASE}.txt`), join(r.目录, `${BASE}.json`)])
    expect(r.章节数).toBe(2)
    expect(r.字数).toBe(CH1.length + CH2.length)
    expect(await backupFiles()).toEqual([`${BASE}.json`, `${BASE}.txt`])
  })

  it('文件名含消毒书名与注入时钟的 YYYYMMDD-HHmmss(uuid 无关、可精确定位)', () => {
    expect(stampOf(NOW)).toBe('20260905-123456')
    expect(backupFileBase(书名, NOW)).toBe(BASE)
    // 书名含非法文件名字符 → 消毒为 '-'(与 createBook 的目录名消毒同语义)
    expect(backupFileBase('雪/原:纪', NOW)).toBe('雪-原-纪-备份-20260905-123456')
  })

  it('注入时钟决定文件名与 json 的「生成时间」(两者同源)', async () => {
    const bookId = await seedBook()
    const r = await backupBook(root, bookId, { now: () => NOW })
    const doc = JSON.parse(await readFile(r.文件[1], 'utf8')) as BackupDocument
    expect(doc.生成时间).toBe(new Date(NOW).toISOString())
    expect(r.文件[0].endsWith(`${BASE}.txt`)).toBe(true)
  })

  it('自定义 目标目录:文件落指定目录,默认 _backup/ 不产生(不含状态文件)', async () => {
    const bookId = await seedBook()
    const custom = join(root, '我给作者的备份')
    const r = await backupBook(root, bookId, { 目标目录: custom, now: () => NOW })
    expect(r.目录).toBe(custom)
    expect(await backupFiles(custom)).toEqual([`${BASE}.json`, `${BASE}.txt`])
    // backupBook 只落备份文件、不写节流状态 → 默认 _backup/ 完全不存在
    expect(existsSync(join(root, BACKUP_DIR_NAME))).toBe(false)
    // 空白目标目录按缺省处理
    expect(backupDirOf(root, '   ')).toBe(join(root, BACKUP_DIR_NAME))
  })

  it('同名避让:同一秒内第二次备份落到 -2,两份内容独立(不覆盖旧备份)', async () => {
    const bookId = await seedBook()
    const first = await backupBook(root, bookId, { now: () => NOW })
    expect(first.文件).toEqual([join(first.目录, `${BASE}.txt`), join(first.目录, `${BASE}.json`)])
    const 首份 = await readFile(first.文件[0], 'utf8')
    // 改写书稿后再备一次(同一秒)→ 新一份避让为 -2,老一份原样保留
    await saveChapter(root, bookId, '001-开篇', '改写后的第一章。')
    const second = await backupBook(root, bookId, { now: () => NOW })
    expect(second.文件).toEqual([
      join(second.目录, `${BASE}-2.txt`),
      join(second.目录, `${BASE}-2.json`)
    ])
    expect(await readFile(first.文件[0], 'utf8')).toBe(首份)
    const 次份 = await readFile(second.文件[0], 'utf8')
    expect(次份).toContain('改写后的第一章。')
    expect(次份).not.toBe(首份)
    // 两份备份四个文件并存(旧备份未被覆盖)
    expect(await backupFiles()).toEqual([
      `${BASE}-2.json`,
      `${BASE}-2.txt`,
      `${BASE}.json`,
      `${BASE}.txt`
    ])
  })

  it('uniqueBackupBase:被占用则依次 -2/-3(txt 或 json 任一占用都算),目录不存在视为未占用', async () => {
    const dir = join(root, '还不存在的目录')
    expect(await uniqueBackupBase(dir, BASE)).toBe(BASE)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, `${BASE}.txt`), '占位', 'utf8')
    expect(await uniqueBackupBase(dir, BASE)).toBe(`${BASE}-2`)
    await writeFile(join(dir, `${BASE}-2.json`), '占位', 'utf8') // 只占 .json 也算占用
    expect(await uniqueBackupBase(dir, BASE)).toBe(`${BASE}-3`)
  })
})

// ---- txt 内容 -------------------------------------------------------------

describe('backupBook:txt(人读,分章顺序拼接)', () => {
  it('含书名/类型/梗概/导出时间与各章标题,且按章节顺序拼接', async () => {
    const bookId = await seedBook()
    const r = await backupBook(root, bookId, { now: () => NOW })
    const txt = await readFile(r.文件[0], 'utf8')
    expect(txt).toContain(`《${书名}》`)
    expect(txt).toContain('类型:悬疑')
    expect(txt).toContain('梗概:一句话梗概')
    expect(txt).toContain(`导出时间:${new Date(NOW).toISOString()}`)
    expect(txt).toContain('—— 第 001 章 开篇 ——')
    expect(txt).toContain('—— 第 002 章 转折 ——')
    expect(txt).toContain(CH1)
    expect(txt).toContain(CH2)
    // 顺序:第一章标题/正文都排在第二章之前
    expect(txt.indexOf('—— 第 001 章 开篇 ——')).toBeLessThan(txt.indexOf('—— 第 002 章 转折 ——'))
    expect(txt.indexOf(CH1)).toBeLessThan(txt.indexOf(CH2))
    // 文件内容 == 纯函数渲染结果(格式被锁死)
    expect(txt).toBe(buildBackupTxt(await buildBackupDocument(root, bookId, { now: () => NOW })))
  })

  it('空正文章节:只留标题行,不伪造正文', async () => {
    const bookId = await seedBook({ 章节: false })
    const c = await createChapter(root, bookId, '空章')
    const r = await backupBook(root, bookId, { now: () => NOW })
    const txt = await readFile(r.文件[0], 'utf8')
    expect(txt).toContain('—— 第 001 章 空章 ——')
    expect(txt.includes('(暂无正文)')).toBe(false)
    expect(txt.trimEnd().endsWith('—— 第 001 章 空章 ——')).toBe(true)
    expect(c.wordCount).toBe(0)
  })
})

// ---- json 内容 ------------------------------------------------------------

describe('backupBook:json(机读,结构化全量)', () => {
  it('meta/style/设定/章节(含摘要)/plan/生成时间 齐备且与采集函数一致', async () => {
    const bookId = await seedBook()
    const r = await backupBook(root, bookId, { now: () => NOW })
    const doc = JSON.parse(await readFile(r.文件[1], 'utf8')) as BackupDocument
    expect(doc).toEqual(await buildBackupDocument(root, bookId, { now: () => NOW }))
    expect(doc.meta.title).toBe(书名)
    expect(doc.meta.genre).toBe('悬疑')
    expect(doc.style).toContain('冷硬白描')
    expect(doc.设定.角色.map((s) => s.name)).toEqual(['林安'])
    expect(doc.设定.世界观.map((s) => s.name)).toEqual(['大陆'])
    expect(doc.章节.map((c) => c.sortKey)).toEqual(['001', '002'])
    expect(doc.章节.map((c) => c.title)).toEqual(['开篇', '转折'])
    expect(doc.章节[0].正文).toBe(CH1)
    expect(doc.章节[0].摘要?.摘要).toBe('开篇摘要')
    expect(doc.章节[0].摘要?.出场人物).toEqual(['林安'])
    expect(doc.章节[1].摘要).toBeNull()
    expect(doc.plan?.题材).toBe('悬疑')
    expect(doc.生成时间).toBe(new Date(NOW).toISOString())
    // 文件内容 == 纯函数渲染结果
    expect(await readFile(r.文件[1], 'utf8')).toBe(buildBackupJson(doc))
  })

  it('字数按各章非空白字符数求和(与章节列表同口径)', async () => {
    const bookId = await seedBook()
    const doc = await buildBackupDocument(root, bookId, { now: () => NOW })
    expect(countWordsOf(doc)).toBe(CH1.length + CH2.length)
  })
})

// ---- 缺组件容错 -----------------------------------------------------------

describe('backupBook:内容缺失容错', () => {
  it('无 style/设定/摘要/plan → 对应字段为空值,备份照常成功', async () => {
    const bookId = await seedBook({ style: false, 设定: false, 摘要: false, plan: false })
    const r = await backupBook(root, bookId, { now: () => NOW })
    const doc = JSON.parse(await readFile(r.文件[1], 'utf8')) as BackupDocument
    expect(doc.style).toBeNull()
    expect(doc.设定).toEqual({ 角色: [], 世界观: [] })
    expect(doc.plan).toBeNull()
    expect(doc.章节.map((c) => c.摘要)).toEqual([null, null])
    expect(r.章节数).toBe(2)
  })

  it('零章节书 → 章节数/字数 0,两文件仍产出(只有书名头)', async () => {
    const bookId = await seedBook({ 章节: false, 摘要: false })
    const r = await backupBook(root, bookId, { now: () => NOW })
    expect(r.章节数).toBe(0)
    expect(r.字数).toBe(0)
    expect(await backupFiles()).toHaveLength(2)
    const txt = await readFile(r.文件[0], 'utf8')
    expect(txt).toContain(`《${书名}》`)
    expect(txt.includes('—— 第')).toBe(false)
  })

  it('书不存在 → 抛中文「书不存在」,不建目录、不落文件', async () => {
    await expect(backupBook(root, '不存在的书', { now: () => NOW })).rejects.toThrow('书不存在')
    expect(existsSync(join(root, BACKUP_DIR_NAME))).toBe(false)
    await expect(runBackup(root, '不存在的书', { now: () => NOW })).rejects.toThrow('书不存在')
  })
})

// ---- 节流自动备份 ---------------------------------------------------------

describe('runAutoBackupIfDue:节流(now 注入)', () => {
  it('首次 backed → 窗口内 skipped(不新增文件)→ 超窗后再次 backed', async () => {
    const bookId = await seedBook()
    const first = await runAutoBackupIfDue(root, bookId, { now: () => NOW })
    expect(first.skipped).toBe(false)
    expect(first.skipped === false && first.结果.章节数).toBe(2)
    expect(await backupFiles()).toHaveLength(2)

    // 节流窗口内(4 分钟):直接跳过,不写任何文件
    const inside = await runAutoBackupIfDue(root, bookId, { now: () => NOW + 4 * 60_000 })
    expect(inside).toEqual({
      skipped: true,
      上次备份时间: new Date(NOW).toISOString(),
      上次备份路径: join(root, BACKUP_DIR_NAME, `${BASE}.txt`)
    })
    expect(await backupFiles()).toHaveLength(2)

    // 超窗(6 分钟):产出第二对文件(时间戳不同,不覆盖旧备份)
    const later = await runAutoBackupIfDue(root, bookId, { now: () => NOW + 6 * 60_000 })
    expect(later.skipped).toBe(false)
    const files = await backupFiles()
    expect(files).toHaveLength(4)
    expect(files).toContain(`${书名}-备份-20260905-124056.txt`)
  })

  it('节流分钟 = 0 → 不节流(每次触发都备份)', async () => {
    const bookId = await seedBook()
    const a = await runAutoBackupIfDue(root, bookId, { 节流分钟: 0, now: () => NOW })
    const b = await runAutoBackupIfDue(root, bookId, { 节流分钟: 0, now: () => NOW + 1000 })
    expect([a.skipped, b.skipped]).toEqual([false, false])
    // 两次时间戳不同 → 4 个文件(1 秒差,stamp 精确到秒)
    expect(await backupFiles()).toHaveLength(4)
  })

  it('默认节流 5 分钟(窗口边界:恰 5 分钟即到期)', async () => {
    expect(DEFAULT_THROTTLE_MINUTES).toBe(5)
    const bookId = await seedBook()
    await runAutoBackupIfDue(root, bookId, { now: () => NOW })
    const justBefore = await runAutoBackupIfDue(root, bookId, { now: () => NOW + 5 * 60_000 - 1 })
    expect(justBefore.skipped).toBe(true)
    const at = await runAutoBackupIfDue(root, bookId, { now: () => NOW + 5 * 60_000 })
    expect(at.skipped).toBe(false)
  })

  it('同 root 并发两次 → 只备份一份(per-root 串行队列保「判→写」原子)', async () => {
    const bookId = await seedBook()
    const [a, b] = await Promise.all([
      runAutoBackupIfDue(root, bookId, { now: () => NOW }),
      runAutoBackupIfDue(root, bookId, { now: () => NOW })
    ])
    expect([a.skipped, b.skipped].filter((s) => s === false)).toHaveLength(1)
    expect(await backupFiles()).toHaveLength(2)
  })

  it('两本书各自独立节流(一本书的备份不跳过另一本)', async () => {
    const a = await seedBook()
    const meta = await createBook(root, { title: '另一本' })
    const r1 = await runAutoBackupIfDue(root, a, { now: () => NOW })
    const r2 = await runAutoBackupIfDue(root, meta.id, { now: () => NOW })
    expect([r1.skipped, r2.skipped]).toEqual([false, false])
    expect(await backupFiles()).toHaveLength(4)
  })

  it('系统时钟回拨(now 早于上次备份时刻)→ 视为到期,照常备份', async () => {
    const bookId = await seedBook()
    const first = await runAutoBackupIfDue(root, bookId, { now: () => NOW })
    expect(first.skipped).toBe(false)
    // 系统时间被改早 10 分钟:at - entry.at 为负,只判差值会被节流窗口「长久跳过」
    const rolled = await runAutoBackupIfDue(root, bookId, { now: () => NOW - 10 * 60_000 })
    expect(rolled.skipped).toBe(false)
    expect(await backupFiles()).toHaveLength(4)
    // 状态回写为回拨后的时刻 → 之后在同一条时间线上仍按正常窗口节流
    expect((await readBackupStatus(root, bookId)).上次备份时间).toBe(
      new Date(NOW - 10 * 60_000).toISOString()
    )
    const again = await runAutoBackupIfDue(root, bookId, { now: () => NOW - 10 * 60_000 + 60_000 })
    expect(again.skipped).toBe(true)
    expect(await backupFiles()).toHaveLength(4)
  })
})

// ---- 轮转(保留最近 N 份) -------------------------------------------------

describe('轮转:每本书只保留最近 KEEP_BACKUPS 份', () => {
  it('第 21 份备份后按时间戳删除最旧一份(整对删除,仍保留 20 份)', async () => {
    expect(KEEP_BACKUPS).toBe(20)
    const bookId = await seedBook()
    for (let i = 0; i < KEEP_BACKUPS + 1; i++) {
      await backupBook(root, bookId, { now: () => NOW + i * 60_000 })
    }
    const files = await backupFiles()
    expect(files).toHaveLength(KEEP_BACKUPS * 2)
    // 最新的第 21 份(NOW + 20 分 = 12:54:56)在;最旧的(NOW = 12:34:56)已删
    expect(files).toContain(`${书名}-备份-20260905-125456.txt`)
    expect(files.filter((f) => f.startsWith(BASE))).toEqual([])
    // 每一份都成对(绝不拆散 txt/json 半对)
    expect(files.filter((f) => f.endsWith('.txt'))).toHaveLength(KEEP_BACKUPS)
    expect(files.filter((f) => f.endsWith('.json'))).toHaveLength(KEEP_BACKUPS)
  })

  it('恰好 20 份(边界)→ 不删任何文件', async () => {
    const bookId = await seedBook()
    for (let i = 0; i < KEEP_BACKUPS; i++) {
      await backupBook(root, bookId, { now: () => NOW + i * 60_000 })
    }
    const files = await backupFiles()
    expect(files).toHaveLength(KEEP_BACKUPS * 2)
    expect(files).toContain(`${BASE}.txt`)
    expect(files).toContain(`${书名}-备份-20260905-125356.json`)
  })

  it('按书各自轮转:另一本书的备份不被挤掉;手放的非备份文件不参与轮转', async () => {
    const a = await seedBook()
    const other = await createBook(root, { title: '另一本' })
    await backupBook(root, other.id, { now: () => NOW })
    await backupBook(root, other.id, { now: () => NOW + 60_000 })
    await writeFile(join(root, BACKUP_DIR_NAME, '说明.txt'), '手放的说明,不是备份\n', 'utf8')
    for (let i = 0; i < KEEP_BACKUPS + 1; i++) {
      await backupBook(root, a, { now: () => NOW + i * 60_000 })
    }
    const files = await backupFiles()
    // 另一本两份都在(轮转按书分组,不全局截断)
    expect(files).toContain('另一本-备份-20260905-123456.txt')
    expect(files).toContain('另一本-备份-20260905-123556.json')
    expect(files.filter((f) => f.startsWith(书名))).toHaveLength(KEEP_BACKUPS * 2)
    // 不符合备份命名的文件不动
    expect(files).toContain('说明.txt')
    expect(await readFile(join(root, BACKUP_DIR_NAME, '说明.txt'), 'utf8')).toBe(
      '手放的说明,不是备份\n'
    )
  })

  it('pruneBackups(keep 显式传入):更小的上限立即生效,且返回被删文件名单', async () => {
    const bookId = await seedBook()
    for (let i = 0; i < 4; i++) {
      await backupBook(root, bookId, { now: () => NOW + i * 60_000 })
    }
    const 删除 = await pruneBackups(join(root, BACKUP_DIR_NAME), 2)
    expect(删除).toEqual([
      `${BASE}.json`,
      `${BASE}.txt`,
      `${书名}-备份-20260905-123556.json`,
      `${书名}-备份-20260905-123556.txt`
    ])
    expect(await backupFiles()).toEqual([
      `${书名}-备份-20260905-123656.json`,
      `${书名}-备份-20260905-123656.txt`,
      `${书名}-备份-20260905-123756.json`,
      `${书名}-备份-20260905-123756.txt`
    ])
  })
})

// ---- 状态 -----------------------------------------------------------------

describe('备份状态(_backup/.state.json 与 readBackupStatus)', () => {
  it('runBackup 记录状态;status 反映时间/目录/路径;从未备份 → 三个「上次」为 null', async () => {
    const bookId = await seedBook()
    const before = await readBackupStatus(root, bookId)
    expect(before.上次备份时间).toBeNull()
    expect(before.上次备份路径).toBeNull()
    expect(before.上次备份目录).toBeNull()
    expect(before.目录).toBe(join(root, BACKUP_DIR_NAME))
    expect(before.节流分钟).toBe(DEFAULT_THROTTLE_MINUTES)

    const r = await runBackup(root, bookId, { now: () => NOW })
    const after = await readBackupStatus(root, bookId)
    expect(after.上次备份时间).toBe(new Date(NOW).toISOString())
    expect(after.上次备份路径).toBe(r.文件[0])
    expect(after.上次备份目录).toBe(r.目录)

    const state = JSON.parse(
      await readFile(join(root, BACKUP_DIR_NAME, BACKUP_STATE_FILE), 'utf8')
    ) as { version: number; 书: Record<string, { at: number; 文件: string[] }> }
    expect(state.version).toBe(1)
    expect(state.书[bookId].at).toBe(NOW)
    expect(state.书[bookId].文件).toEqual(r.文件)
  })

  it('手动备份后窗口内不重复自动备份(状态共享同一节流口径)', async () => {
    const bookId = await seedBook()
    await runBackup(root, bookId, { now: () => NOW })
    const auto = await runAutoBackupIfDue(root, bookId, { now: () => NOW + 60_000 })
    expect(auto.skipped).toBe(true)
    expect(await backupFiles()).toHaveLength(2)
  })

  it('同一秒内连点「立即备份」三次 → 三份备份并存(UI 文案「不会覆盖旧备份」成立)', async () => {
    const bookId = await seedBook()
    const a = await runBackup(root, bookId, { now: () => NOW })
    const b = await runBackup(root, bookId, { now: () => NOW })
    const c = await runBackup(root, bookId, { now: () => NOW })
    expect(a.文件[0].endsWith(`${BASE}.txt`)).toBe(true)
    expect(b.文件[0].endsWith(`${BASE}-2.txt`)).toBe(true)
    expect(c.文件[0].endsWith(`${BASE}-3.txt`)).toBe(true)
    expect(await backupFiles()).toHaveLength(6)
    // 状态指向最新一份(再次触发节流/展示都用它)
    expect((await readBackupStatus(root, bookId)).上次备份路径).toBe(c.文件[0])
  })

  it('状态文件坏 JSON → status 回落 null 且节流视为可备份(只降级不抛错)', async () => {
    const bookId = await seedBook()
    await mkdir(join(root, BACKUP_DIR_NAME), { recursive: true })
    await writeFile(join(root, BACKUP_DIR_NAME, BACKUP_STATE_FILE), '{ 不是 JSON', 'utf8')
    const status = await readBackupStatus(root, bookId)
    expect(status.上次备份时间).toBeNull()
    const auto = await runAutoBackupIfDue(root, bookId, { now: () => NOW })
    expect(auto.skipped).toBe(false)
    // 覆盖坏文件后状态恢复可用
    expect((await readBackupStatus(root, bookId)).上次备份时间).toBe(new Date(NOW).toISOString())
  })
})

// ---- 不污染书库 -----------------------------------------------------------

describe('备份不污染书库(列表 / 索引源 / 章节文件)', () => {
  it('备份后 listBooks 仍只有那一本书,_backup 不作为书出现(无 meta.json)', async () => {
    const bookId = await seedBook()
    await runBackup(root, bookId, { now: () => NOW })
    const books = await listBooks(root)
    expect(books.map((b) => b.id)).toEqual([bookId])
    expect(books.some((b) => b.id === BACKUP_DIR_NAME)).toBe(false)
    // 备份目录内没有 meta.json → 后续任何 listBooks(索引全量重建的唯一取书入口)都看不到它
    expect(existsSync(join(root, BACKUP_DIR_NAME, 'meta.json'))).toBe(false)
    expect((await readdir(join(root, BACKUP_DIR_NAME))).sort()).toContain(BACKUP_STATE_FILE)
    expect(await listBooks(root)).toHaveLength(1)
  })

  it('备份只读不写:章节文件内容与备份前一致', async () => {
    const bookId = await seedBook()
    const before = await readChapter(root, bookId, '001-开篇')
    await runBackup(root, bookId, { now: () => NOW })
    expect(await readChapter(root, bookId, '001-开篇')).toBe(before)
  })
})
