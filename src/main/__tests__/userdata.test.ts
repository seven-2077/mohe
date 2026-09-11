// userdata.ts 单测(M4 Task 1 ②③):改名「墨河」后的数据目录**零丢失**策略与迁移工具。
//
// 覆盖:
// - resolveUserDataDir 决策矩阵(4 种存在性组合,纯函数,存在性判定注入):
//   ① 旧在/新不在 → 沿用旧目录(reason 'legacy-exists',canMigrate=true);
//   ② 旧在/新也在 → 仍沿用旧目录(优先零风险),canMigrate=false(不合并进已占用的新目录);
//   ③ 旧不在/新在   → 用新目录('new-exists',canMigrate=false;上一次迁移完成后的常态);
//   ④ 都不在       → 用新目录('fresh-install',首次安装)。
//   目录构成恒为 `<appData>/AI写作助手` 与 `<appData>/墨河`;默认存在性判定走真实文件系统。
// - verifyUserDataCopy:关键文件校验(settings.json 若存在则**逐字节**相等;书库目录存在则
//   `listBooks` 数量一致);旧目录缺该文件/目录 → 跳过该项而不是失败;不一致 → 中文错误。
// - migrateUserDataToNewDir:
//   成功路径 = 递归复制(不删旧)→ 校验 → 旧目录改名为 `<旧>.bak-{YYYYMMDD-HHmmss}`;返回
//     { ok:true, newDir, backupDir, books, settingsBytes };新目录内容与旧目录一致(含 .search/账本);
//   守卫:新目录已存在 → 中文拒绝且新旧目录都原样(不覆盖不合并);旧目录不存在 → 中文拒绝;
//   失败回滚:复制失败 / 校验失败 / 备份重命名失败 → 新目录被删除(回滚)、旧目录原样保留、
//     返回中文错误;回滚自身失败 → 仍返回中文错误并提示手工清理新目录(旧目录依旧不动);
//   迁移后重启语义:旧目录不存在 + 新目录存在 → resolveUserDataDir 选新目录。
// - 迁移静默期(M4 Task 1 ⑤;评审 P1):迁移全程持有闸门 → 写操作中文被拒;成功/失败都解除;
//   并发迁移被中文拒绝;写在途时 begin 先等在途写结束(见 migrationGate.test.ts 的闸门单测)。
// - 校验加强(评审 P1):章节正文**抽样**逐字节 + 章节清单 + 书籍 id + `_plan/状态.json`/`偏好.md`;
//   派生数据(`.search/index.sqlite`、`ai-audit.jsonl`)**不参与**强校验(改坏也能迁移成功)。
// - 备份目录名防碰撞:同名已存在 → 追加 `-2`(备份永不覆盖备份)。
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { createBook, listBooks } from '../domain/library'
import { MIGRATION_BUSY_ERROR, createMigrationGate } from '../migrationGate'
import {
  CHAPTER_CONTENT_SAMPLE_LIMIT,
  LEGACY_USER_DATA_DIR_NAME,
  MIGRATION_MARKER_FILE,
  NEW_USER_DATA_DIR_NAME,
  migrateUserDataToNewDir,
  nodeMigrationIo,
  pickSamples,
  resolveUserDataDir,
  uniqueBackupDir,
  verifyUserDataCopy
} from '../userdata'

let appDataDir: string
beforeEach(async () => {
  appDataDir = await mkdtemp(join(tmpdir(), 'userdata-'))
})

const legacyDir = (): string => join(appDataDir, LEGACY_USER_DATA_DIR_NAME)
const newDir = (): string => join(appDataDir, NEW_USER_DATA_DIR_NAME)

/** 存在性判定注入:给定「哪些路径存在」的集合(纯函数决策矩阵用,不碰磁盘)。 */
const existsOf =
  (...paths: string[]) =>
  (p: string): boolean =>
    paths.includes(p)

/** 造一份「旧目录」:两本书(含章节正文与导演侧车)+ settings.json(含 key)+ 账本 + 检索索引。 */
const SETTINGS_TEXT = '{"providers":[{"id":"deepseek","apiKey":"sk-test-123"}]}'
const CHAPTER_1_TEXT = '# 开篇\n\n雪落在山脊上,他把围巾往上拉了拉。\n'
const CHAPTER_2_TEXT = '# 雪谷\n\n谷底的雾还没散。\n'
const DIRECTOR_STATE_TEXT = JSON.stringify({ step: 'awaiting-review', currentKey: '001' }, null, 2)
const PREFERENCES_TEXT = '[2026-09-05T00:00:00.000Z] 开篇节奏太慢,第三章再交代身世\n'
async function seedLegacy(): Promise<void> {
  const root = legacyDir()
  await mkdir(join(root, '书库'), { recursive: true })
  await createBook(join(root, '书库'), { title: '旧书甲' })
  await createBook(join(root, '书库'), { title: '旧书乙' })
  // 章节正文(校验抽样口径)+ 导演侧车(_plan/状态.json、偏好.md:存在则全比)
  await mkdir(join(root, '书库', '旧书甲', '章节'), { recursive: true })
  await writeFile(join(root, '书库', '旧书甲', '章节', '001-开篇.md'), CHAPTER_1_TEXT, 'utf8')
  await writeFile(join(root, '书库', '旧书甲', '章节', '002-雪谷.md'), CHAPTER_2_TEXT, 'utf8')
  await mkdir(join(root, '书库', '旧书甲', '_plan'), { recursive: true })
  await writeFile(join(root, '书库', '旧书甲', '_plan', '状态.json'), DIRECTOR_STATE_TEXT, 'utf8')
  await writeFile(join(root, '书库', '旧书甲', '_plan', '偏好.md'), PREFERENCES_TEXT, 'utf8')
  await writeFile(join(root, 'settings.json'), SETTINGS_TEXT, 'utf8')
  await writeFile(join(root, 'ai-audit.jsonl'), '{"场景":"test"}\n', 'utf8')
  await mkdir(join(root, '.search'), { recursive: true })
  await writeFile(join(root, '.search', 'index.sqlite'), 'SQLite format 3', 'utf8')
}

/** 迁移用固定时钟(备份目录名可精确断言)。 */
const NOW = new Date(2026, 8, 5, 12, 34, 56).getTime() // 20260905-123456
const STAMP = '20260905-123456'

describe('数据目录决策(resolveUserDataDir)', () => {
  it('④ 旧目录与新目录都不存在 → 用新目录(首次安装),无需迁移', () => {
    const d = resolveUserDataDir({ appDataDir, exists: existsOf() })
    expect(d.dir).toBe(newDir())
    expect(d.reason).toBe('fresh-install')
    expect(d.canMigrate).toBe(false)
  })

  it('① 旧目录存在 → 沿用旧目录(零风险),提供迁移动作', () => {
    const d = resolveUserDataDir({ appDataDir, exists: existsOf(legacyDir()) })
    expect(d.dir).toBe(legacyDir())
    expect(d.reason).toBe('legacy-exists')
    expect(d.canMigrate).toBe(true)
    expect(d.legacyDir).toBe(legacyDir())
    expect(d.newDir).toBe(newDir())
  })

  it('② 旧目录存在且新目录也已存在 → 仍沿用旧目录,但不提供迁移(不合并进已占用目录)', () => {
    const d = resolveUserDataDir({ appDataDir, exists: existsOf(legacyDir(), newDir()) })
    expect(d.dir).toBe(legacyDir())
    expect(d.reason).toBe('legacy-exists')
    expect(d.canMigrate).toBe(false)
  })

  it('③ 旧目录不存在而新目录存在 → 用新目录(上次迁移完成后的常态)', () => {
    const d = resolveUserDataDir({ appDataDir, exists: existsOf(newDir()) })
    expect(d.dir).toBe(newDir())
    expect(d.reason).toBe('new-exists')
    expect(d.canMigrate).toBe(false)
  })

  it('⑤ 新目录带「已采纳」标记(迁移完成过)→ 用新目录,即使旧目录因残留又出现', () => {
    const marker = join(newDir(), MIGRATION_MARKER_FILE)
    const d = resolveUserDataDir({ appDataDir, exists: existsOf(legacyDir(), newDir(), marker) })
    expect(d.dir).toBe(newDir())
    expect(d.reason).toBe('migrated')
    expect(d.canMigrate).toBe(false)
    expect(d.legacyExists).toBe(true)
    expect(d.newExists).toBe(true)
  })

  it('没有标记时行为不变(标记只认新目录里的那一个文件)', () => {
    const d = resolveUserDataDir({
      appDataDir,
      exists: existsOf(legacyDir(), newDir(), join(legacyDir(), MIGRATION_MARKER_FILE))
    })
    expect(d.reason).toBe('legacy-exists')
    expect(d.dir).toBe(legacyDir())
  })

  it('目录名常量与决策一致(旧/新名即数据目录的最后一段)', () => {
    expect(LEGACY_USER_DATA_DIR_NAME).toBe('AI写作助手')
    expect(NEW_USER_DATA_DIR_NAME).toBe('墨河')
    expect(legacyDir().endsWith('AI写作助手')).toBe(true)
    expect(newDir().endsWith('墨河')).toBe(true)
  })

  it('默认存在性判定走真实文件系统(不注入 exists 也能正确决策)', async () => {
    expect(resolveUserDataDir({ appDataDir }).reason).toBe('fresh-install')
    await mkdir(legacyDir(), { recursive: true })
    const d = resolveUserDataDir({ appDataDir })
    expect(d.reason).toBe('legacy-exists')
    expect(d.dir).toBe(legacyDir())
  })
})

describe('迁移校验(verifyUserDataCopy)', () => {
  it('复制完整 → 校验通过,返回书库本数与 settings.json 字节数', async () => {
    await seedLegacy()
    await migrateCopyForTest()
    const res = await verifyUserDataCopy(legacyDir(), newDir(), nodeMigrationIo)
    expect(res).toEqual({ ok: true, books: 2, settingsBytes: Buffer.byteLength(SETTINGS_TEXT) })
  })

  it('旧目录没有 settings.json → 跳过该检查(不因缺文件失败)', async () => {
    await seedLegacy()
    await rm(join(legacyDir(), 'settings.json'))
    await migrateCopyForTest()
    const res = await verifyUserDataCopy(legacyDir(), newDir(), nodeMigrationIo)
    expect(res).toEqual({ ok: true, books: 2, settingsBytes: 0 })
  })

  it('旧目录没有书库目录 → 跳过书库检查(books=0)', async () => {
    await seedLegacy()
    await rm(join(legacyDir(), '书库'), { recursive: true })
    await migrateCopyForTest()
    const res = await verifyUserDataCopy(legacyDir(), newDir(), nodeMigrationIo)
    expect(res).toEqual({ ok: true, books: 0, settingsBytes: Buffer.byteLength(SETTINGS_TEXT) })
  })

  it('settings.json 内容不一致 → 中文错误(含「设置文件」)', async () => {
    await seedLegacy()
    await migrateCopyForTest()
    await writeFile(join(newDir(), 'settings.json'), '{"providers":[]}', 'utf8')
    const res = await verifyUserDataCopy(legacyDir(), newDir(), nodeMigrationIo)
    expect(res.ok).toBe(false)
    if (res.ok) throw new Error('unreachable')
    expect(res.error).toContain('设置文件')
  })

  it('新目录缺 settings.json → 中文错误(含「设置文件」)', async () => {
    await seedLegacy()
    await migrateCopyForTest()
    await rm(join(newDir(), 'settings.json'))
    const res = await verifyUserDataCopy(legacyDir(), newDir(), nodeMigrationIo)
    expect(res.ok).toBe(false)
    if (res.ok) throw new Error('unreachable')
    expect(res.error).toContain('设置文件')
  })

  it('新目录书库少一本书 → 中文错误(含「书库」与原/新本数)', async () => {
    await seedLegacy()
    await migrateCopyForTest()
    await rm(join(newDir(), '书库', '旧书乙'), { recursive: true })
    const res = await verifyUserDataCopy(legacyDir(), newDir(), nodeMigrationIo)
    expect(res.ok).toBe(false)
    if (res.ok) throw new Error('unreachable')
    expect(res.error).toContain('书库')
    expect(res.error).toContain('2')
    expect(res.error).toContain('1')
  })

  it('本数相同但换了另一本书(id 集合不一致)→ 中文错误(数量不是"同一批书"的证据)', async () => {
    await seedLegacy()
    await migrateCopyForTest()
    await rm(join(newDir(), '书库', '旧书乙'), { recursive: true })
    await createBook(join(newDir(), '书库'), { title: '冒出来的新书' })
    const res = await verifyUserDataCopy(legacyDir(), newDir(), nodeMigrationIo)
    expect(res.ok).toBe(false)
    if (res.ok) throw new Error('unreachable')
    expect(res.error).toContain('书籍不一致')
  })

  it('章节正文被改坏(抽样命中)→ 中文错误含「章节文件」', async () => {
    await seedLegacy()
    await migrateCopyForTest()
    await writeFile(join(newDir(), '书库', '旧书甲', '章节', '001-开篇.md'), '被改坏', 'utf8')
    const res = await verifyUserDataCopy(legacyDir(), newDir(), nodeMigrationIo)
    expect(res.ok).toBe(false)
    if (res.ok) throw new Error('unreachable')
    expect(res.error).toContain('章节文件')
    expect(res.error).toContain('旧书甲')
  })

  it('章节清单不一致(新目录少一个章节文件)→ 中文错误含「章节清单」', async () => {
    await seedLegacy()
    await migrateCopyForTest()
    await rm(join(newDir(), '书库', '旧书甲', '章节', '002-雪谷.md'))
    const res = await verifyUserDataCopy(legacyDir(), newDir(), nodeMigrationIo)
    expect(res.ok).toBe(false)
    if (res.ok) throw new Error('unreachable')
    expect(res.error).toContain('章节清单')
  })

  it('_plan/状态.json 不一致(导演进度落后)→ 中文错误含「状态.json」', async () => {
    await seedLegacy()
    await migrateCopyForTest()
    await writeFile(
      join(newDir(), '书库', '旧书甲', '_plan', '状态.json'),
      '{"step":"idle"}',
      'utf8'
    )
    const res = await verifyUserDataCopy(legacyDir(), newDir(), nodeMigrationIo)
    expect(res.ok).toBe(false)
    if (res.ok) throw new Error('unreachable')
    expect(res.error).toContain('状态.json')
    expect(res.error).toContain('旧书甲')
  })

  it('_plan/偏好.md 缺失 → 中文错误含「偏好.md」', async () => {
    await seedLegacy()
    await migrateCopyForTest()
    await rm(join(newDir(), '书库', '旧书甲', '_plan', '偏好.md'))
    const res = await verifyUserDataCopy(legacyDir(), newDir(), nodeMigrationIo)
    expect(res.ok).toBe(false)
    if (res.ok) throw new Error('unreachable')
    expect(res.error).toContain('偏好.md')
  })

  it('旧目录本来就没有状态.json/偏好.md → 跳过该项(不因"本来就没有"失败)', async () => {
    await seedLegacy()
    await rm(join(legacyDir(), '书库', '旧书甲', '_plan'), { recursive: true })
    await migrateCopyForTest()
    const res = await verifyUserDataCopy(legacyDir(), newDir(), nodeMigrationIo)
    expect(res).toEqual({ ok: true, books: 2, settingsBytes: Buffer.byteLength(SETTINGS_TEXT) })
  })

  it('派生数据不参与强校验:.search/index.sqlite 与 ai-audit.jsonl 被改坏也照样通过', async () => {
    await seedLegacy()
    await migrateCopyForTest()
    await writeFile(join(newDir(), '.search', 'index.sqlite'), '坏掉的索引', 'utf8')
    await writeFile(join(newDir(), 'ai-audit.jsonl'), '账本缺行\n', 'utf8')
    const res = await verifyUserDataCopy(legacyDir(), newDir(), nodeMigrationIo)
    expect(res.ok).toBe(true) // 索引可重建、账本可丢 —— 不算迁移失败
  })
})

describe('迁移(migrateUserDataToNewDir)', () => {
  it('成功:新目录含全部用户数据,settings.json 逐字节相等,旧目录改名为 .bak-{时间戳}', async () => {
    await seedLegacy()
    const res = await migrateUserDataToNewDir({
      legacyDir: legacyDir(),
      newDir: newDir(),
      nowMs: NOW
    })
    expect(res.ok).toBe(true)
    if (!res.ok) throw new Error(`unreachable: ${res.error}`)
    const backupDir = `${legacyDir()}.bak-${STAMP}`
    expect(res).toEqual({
      ok: true,
      newDir: newDir(),
      backupDir,
      books: 2,
      settingsBytes: Buffer.byteLength(SETTINGS_TEXT)
    })

    // 关键文件逐字节相等
    expect(await readFile(join(newDir(), 'settings.json'), 'utf8')).toBe(SETTINGS_TEXT)
    // 账本与检索索引一并搬过去(不丢旁路数据)
    expect(await readFile(join(newDir(), 'ai-audit.jsonl'), 'utf8')).toBe('{"场景":"test"}\n')
    expect(await readFile(join(newDir(), '.search', 'index.sqlite'), 'utf8')).toBe(
      'SQLite format 3'
    )
    // 书库里两本书都在(meta.json 可读)
    const titles = (await listBooks(join(newDir(), '书库'))).map((b) => b.title)
    expect(titles).toHaveLength(2)
    expect(titles).toEqual(expect.arrayContaining(['旧书甲', '旧书乙']))
    // 旧目录**改名**(不是删除):备份目录里数据原样,原路径不再存在
    expect(existsSync(legacyDir())).toBe(false)
    expect(existsSync(backupDir)).toBe(true)
    expect(await readFile(join(backupDir, 'settings.json'), 'utf8')).toBe(SETTINGS_TEXT)
    expect((await listBooks(join(backupDir, '书库'))).length).toBe(2)
  })

  it('迁移后重启语义:新目录带「已采纳」标记 → 选新目录(不再提示迁移)', async () => {
    await seedLegacy()
    await migrateUserDataToNewDir({ legacyDir: legacyDir(), newDir: newDir(), nowMs: NOW })
    const d = resolveUserDataDir({ appDataDir })
    expect(d.dir).toBe(newDir())
    expect(d.reason).toBe('migrated')
    expect(d.canMigrate).toBe(false)
  })

  it('迁移后旧目录被"重建"(改名后残留顶层目录)→ 仍选新目录,不回退到空目录', async () => {
    await seedLegacy()
    await migrateUserDataToNewDir({ legacyDir: legacyDir(), newDir: newDir(), nowMs: NOW })
    // 模拟:改名后仍在运行的 Chromium/进程又往旧路径写了缓存目录(用户数据不在里面)
    await mkdir(join(legacyDir(), 'Cache'), { recursive: true })
    const d = resolveUserDataDir({ appDataDir })
    expect(d.dir).toBe(newDir())
    expect(d.reason).toBe('migrated')
    expect(d.legacyExists).toBe(true) // 残留被如实报告(日志/UI 可提示),但不影响选目录
  })

  it('成功迁移把「已采纳」标记写进新目录(记录来源与备份路径,供下次启动判定)', async () => {
    await seedLegacy()
    await migrateUserDataToNewDir({ legacyDir: legacyDir(), newDir: newDir(), nowMs: NOW })
    const raw = await readFile(join(newDir(), MIGRATION_MARKER_FILE), 'utf8')
    const marker = JSON.parse(raw) as { from: string; backupDir: string; books: number }
    expect(marker.from).toBe(legacyDir())
    expect(marker.backupDir).toBe(`${legacyDir()}.bak-${STAMP}`)
    expect(marker.books).toBe(2)
  })

  it('目标目录已存在 → 中文拒绝,且新旧目录内容都原样(不覆盖、不合并)', async () => {
    await seedLegacy()
    await mkdir(newDir(), { recursive: true })
    await writeFile(join(newDir(), '哨兵.txt'), '新目录原有内容', 'utf8')
    const res = await migrateUserDataToNewDir({
      legacyDir: legacyDir(),
      newDir: newDir(),
      nowMs: NOW
    })
    expect(res.ok).toBe(false)
    if (res.ok) throw new Error('unreachable')
    expect(res.error).toContain('目标目录已存在')
    expect(await readdir(newDir())).toEqual(['哨兵.txt'])
    expect(await readFile(join(legacyDir(), 'settings.json'), 'utf8')).toBe(SETTINGS_TEXT)
    expect(existsSync(`${legacyDir()}.bak-${STAMP}`)).toBe(false)
  })

  it('旧目录不存在 → 中文拒绝(无可迁移数据)', async () => {
    const res = await migrateUserDataToNewDir({
      legacyDir: legacyDir(),
      newDir: newDir(),
      nowMs: NOW
    })
    expect(res.ok).toBe(false)
    if (res.ok) throw new Error('unreachable')
    expect(res.error).toContain('既有数据目录不存在')
    expect(existsSync(newDir())).toBe(false)
  })

  it('复制中途失败 → 回滚:新目录被清掉、旧目录原样、返回中文错误', async () => {
    await seedLegacy()
    const res = await migrateUserDataToNewDir({
      legacyDir: legacyDir(),
      newDir: newDir(),
      nowMs: NOW,
      io: {
        ...nodeMigrationIo,
        copyDir: async (src, dest) => {
          await nodeMigrationIo.copyDir(src, dest) // 先复制出一份"半个新目录"
          throw new Error('模拟:磁盘写入失败')
        }
      }
    })
    expect(res.ok).toBe(false)
    if (res.ok) throw new Error('unreachable')
    expect(res.error).toContain('已回滚')
    expect(res.error).toContain('模拟:磁盘写入失败')
    expect(existsSync(newDir())).toBe(false) // 回滚:部分复制的内容全清
    expect(existsSync(legacyDir())).toBe(true) // 旧目录原样保留
    expect(await readFile(join(legacyDir(), 'settings.json'), 'utf8')).toBe(SETTINGS_TEXT)
    expect((await listBooks(join(legacyDir(), '书库'))).length).toBe(2)
    expect(existsSync(`${legacyDir()}.bak-${STAMP}`)).toBe(false)
  })

  it('校验失败(settings.json 被写坏)→ 回滚:新目录删除、旧目录原样、中文错误含「设置文件」', async () => {
    await seedLegacy()
    const res = await migrateUserDataToNewDir({
      legacyDir: legacyDir(),
      newDir: newDir(),
      nowMs: NOW,
      io: {
        ...nodeMigrationIo,
        copyDir: async (src, dest) => {
          await nodeMigrationIo.copyDir(src, dest)
          await writeFile(join(dest, 'settings.json'), '{"providers":[]}', 'utf8') // 破坏关键文件
        }
      }
    })
    expect(res.ok).toBe(false)
    if (res.ok) throw new Error('unreachable')
    expect(res.error).toContain('已回滚')
    expect(res.error).toContain('设置文件')
    expect(existsSync(newDir())).toBe(false)
    expect(existsSync(legacyDir())).toBe(true)
    expect(existsSync(`${legacyDir()}.bak-${STAMP}`)).toBe(false)
  })

  it('校验失败(书库少一本书)→ 回滚,错误含「书库」', async () => {
    await seedLegacy()
    const res = await migrateUserDataToNewDir({
      legacyDir: legacyDir(),
      newDir: newDir(),
      nowMs: NOW,
      io: {
        ...nodeMigrationIo,
        copyDir: async (src, dest) => {
          await nodeMigrationIo.copyDir(src, dest)
          await rm(join(dest, '书库', '旧书乙'), { recursive: true })
        }
      }
    })
    expect(res.ok).toBe(false)
    if (res.ok) throw new Error('unreachable')
    expect(res.error).toContain('已回滚')
    expect(res.error).toContain('书库')
    expect(existsSync(newDir())).toBe(false)
    expect((await listBooks(join(legacyDir(), '书库'))).length).toBe(2)
  })

  it('备份重命名失败 → 回滚(新目录删除),旧目录未被改名,返回中文错误', async () => {
    await seedLegacy()
    const res = await migrateUserDataToNewDir({
      legacyDir: legacyDir(),
      newDir: newDir(),
      nowMs: NOW,
      io: {
        ...nodeMigrationIo,
        renameDir: async () => {
          throw new Error('模拟:目录被占用')
        }
      }
    })
    expect(res.ok).toBe(false)
    if (res.ok) throw new Error('unreachable')
    expect(res.error).toContain('已回滚')
    expect(existsSync(newDir())).toBe(false)
    expect(existsSync(legacyDir())).toBe(true) // 备份改名失败 = 旧目录仍在原处
    expect(await readFile(join(legacyDir(), 'settings.json'), 'utf8')).toBe(SETTINGS_TEXT)
  })

  it('回滚自身失败 → 仍返回中文错误并提示手工清理,旧目录不动', async () => {
    await seedLegacy()
    const res = await migrateUserDataToNewDir({
      legacyDir: legacyDir(),
      newDir: newDir(),
      nowMs: NOW,
      io: {
        ...nodeMigrationIo,
        copyDir: async () => {
          throw new Error('模拟:复制失败')
        },
        removeDir: async () => {
          throw new Error('模拟:删除失败')
        }
      }
    })
    expect(res.ok).toBe(false)
    if (res.ok) throw new Error('unreachable')
    expect(res.error).toContain('手工')
    expect(res.error).toContain(newDir())
    expect(existsSync(legacyDir())).toBe(true)
  })

  it('复制保留原文件 mtime(书库章节目录看起来没有"被改动")', async () => {
    await seedLegacy()
    const target = join(legacyDir(), '书库', '旧书甲', 'meta.json')
    const before = (await stat(target)).mtimeMs
    await migrateUserDataToNewDir({ legacyDir: legacyDir(), newDir: newDir(), nowMs: NOW })
    const after = (await stat(join(newDir(), '书库', '旧书甲', 'meta.json'))).mtimeMs
    expect(Math.abs(after - before)).toBeLessThan(2000) // 保留原时间戳(而非复制时刻)
  })
})

// ---------------------------------------------------------------------------
// 迁移静默期(M4 Task 1 ⑤;评审 P1「迁移期写丢失风险」)
// 闸门自身的状态机单测见 migrationGate.test.ts;这里验证**编排层真的在迁移全程持有闸门**:
// 复制阶段与改名阶段(旧目录消失前的最后一刻)都在静默期内,且成功/失败都会解除静默期。
// ---------------------------------------------------------------------------
describe('迁移静默期(migrateUserDataToNewDir 持有闸门)', () => {
  it('复制与改名阶段都在静默期内:写操作被中文拒绝;成功后自动解除', async () => {
    await seedLegacy()
    const gate = createMigrationGate()
    const observed: string[] = []
    const res = await migrateUserDataToNewDir({
      legacyDir: legacyDir(),
      newDir: newDir(),
      nowMs: NOW,
      gate,
      io: {
        ...nodeMigrationIo,
        copyDir: async (src, dest) => {
          observed.push(`copy:migrating=${gate.isMigrating()}`)
          expect(() => gate.assertIdle()).toThrow(MIGRATION_BUSY_ERROR)
          await expect(gate.runWrite(() => 'chapter:save')).rejects.toThrow(MIGRATION_BUSY_ERROR)
          await nodeMigrationIo.copyDir(src, dest)
        },
        renameDir: async (from, to) => {
          observed.push(`rename:migrating=${gate.isMigrating()}`)
          expect(() => gate.assertIdle()).toThrow(MIGRATION_BUSY_ERROR)
          await nodeMigrationIo.renameDir(from, to)
        }
      }
    })
    expect(res.ok).toBe(true)
    expect(observed).toEqual(['copy:migrating=true', 'rename:migrating=true'])
    expect(gate.isMigrating()).toBe(false) // 成功路径解除写保护
    await expect(gate.runWrite(() => 'chapter:save')).resolves.toBe('chapter:save')
  })

  it('被拒的写操作不会留下任何痕迹(业务逻辑零执行)', async () => {
    await seedLegacy()
    const gate = createMigrationGate()
    let saved = false
    const res = await migrateUserDataToNewDir({
      legacyDir: legacyDir(),
      newDir: newDir(),
      nowMs: NOW,
      gate,
      io: {
        ...nodeMigrationIo,
        copyDir: async (src, dest) => {
          await expect(
            gate.runWrite(async () => {
              saved = true
            })
          ).rejects.toThrow(MIGRATION_BUSY_ERROR)
          await nodeMigrationIo.copyDir(src, dest)
        }
      }
    })
    expect(res.ok).toBe(true)
    expect(saved).toBe(false)
  })

  it('迁移失败也解除静默期(不把写操作永久拒死)', async () => {
    await seedLegacy()
    const gate = createMigrationGate()
    const res = await migrateUserDataToNewDir({
      legacyDir: legacyDir(),
      newDir: newDir(),
      nowMs: NOW,
      gate,
      io: {
        ...nodeMigrationIo,
        copyDir: async () => {
          throw new Error('模拟:磁盘写入失败')
        }
      }
    })
    expect(res.ok).toBe(false)
    expect(gate.isMigrating()).toBe(false)
    await expect(gate.runWrite(() => 'ok')).resolves.toBe('ok')
  })

  it('并发迁移:第二次调用被中文拒绝,且连复制都不做', async () => {
    await seedLegacy()
    const gate = createMigrationGate()
    // 容器对象承接闭包内赋值(避免 TS 对可空 let 的多余收窄)
    const captured: { second: Awaited<ReturnType<typeof migrateUserDataToNewDir>> | null } = {
      second: null
    }
    const res = await migrateUserDataToNewDir({
      legacyDir: legacyDir(),
      newDir: newDir(),
      nowMs: NOW,
      gate,
      io: {
        ...nodeMigrationIo,
        copyDir: async (src, dest) => {
          // 第一次迁移尚未结束时,第二次迁移(另一个目标目录)必须被闸门挡下
          captured.second = await migrateUserDataToNewDir({
            legacyDir: legacyDir(),
            newDir: `${newDir()}-2`,
            nowMs: NOW,
            gate
          })
          await nodeMigrationIo.copyDir(src, dest)
        }
      }
    })
    expect(res.ok).toBe(true)
    expect(captured.second).not.toBeNull()
    const second = captured.second
    if (second === null) throw new Error('unreachable:第二次迁移没有被执行')
    expect(second.ok).toBe(false)
    if (second.ok) throw new Error('unreachable')
    expect(second.error).toContain('正在进行')
    expect(existsSync(`${newDir()}-2`)).toBe(false) // 第二次没有复制出任何东西
  })
})

// ---------------------------------------------------------------------------
// 备份目录名防碰撞(顺手项):同一秒内重复迁移 / 上一轮备份恰好在同一秒
// ---------------------------------------------------------------------------
describe('备份目录名防碰撞(uniqueBackupDir 与迁移)', () => {
  it('同名不存在 → 直接用时间戳名', () => {
    expect(uniqueBackupDir('C:\\data\\旧', STAMP, existsOf())).toBe(`C:\\data\\旧.bak-${STAMP}`)
  })

  it('同名已存在 → 依次追加 -2 / -3', () => {
    const base = `C:\\data\\旧.bak-${STAMP}`
    expect(uniqueBackupDir('C:\\data\\旧', STAMP, existsOf(base))).toBe(`${base}-2`)
    expect(uniqueBackupDir('C:\\data\\旧', STAMP, existsOf(base, `${base}-2`))).toBe(`${base}-3`)
  })

  it('超过 maxSeq 后退化为毫秒戳(仍不与既有目录重名)', () => {
    const base = `C:\\data\\旧.bak-${STAMP}`
    const taken = [base, ...Array.from({ length: 2 }, (_, i) => `${base}-${i + 2}`)]
    const got = uniqueBackupDir('C:\\data\\旧', STAMP, existsOf(...taken), 3)
    expect(taken.includes(got)).toBe(false)
    expect(got.startsWith(base)).toBe(true)
  })

  it('迁移时同名备份已存在 → 用 -2,且旧备份原样不动、标记里记的是实际备份路径', async () => {
    await seedLegacy()
    const firstBackup = `${legacyDir()}.bak-${STAMP}`
    await mkdir(firstBackup, { recursive: true })
    await writeFile(join(firstBackup, '上一轮备份.txt'), '上一轮迁移留下的备份', 'utf8')

    const res = await migrateUserDataToNewDir({
      legacyDir: legacyDir(),
      newDir: newDir(),
      nowMs: NOW
    })
    expect(res.ok).toBe(true)
    if (!res.ok) throw new Error(`unreachable: ${res.error}`)
    expect(res.backupDir).toBe(`${firstBackup}-2`)
    // 既有备份一个字节都没变(备份永不覆盖备份)
    expect(await readFile(join(firstBackup, '上一轮备份.txt'), 'utf8')).toBe('上一轮迁移留下的备份')
    expect(await readFile(join(res.backupDir, 'settings.json'), 'utf8')).toBe(SETTINGS_TEXT)
    const marker = JSON.parse(await readFile(join(newDir(), MIGRATION_MARKER_FILE), 'utf8')) as {
      backupDir: string
    }
    expect(marker.backupDir).toBe(res.backupDir)
  })
})

// ---------------------------------------------------------------------------
// 校验抽样(pickSamples):章节正文按"排序后均匀取 ≤3 个"抽查
// ---------------------------------------------------------------------------
describe('校验抽样(pickSamples)', () => {
  it('数量 ≤ max → 全取(短书库不缺项)', () => {
    expect(pickSamples(['a'])).toEqual(['a'])
    expect(pickSamples(['a', 'b', 'c'])).toEqual(['a', 'b', 'c'])
    expect(pickSamples([])).toEqual([])
  })

  it('数量 > max → 取首/中/尾(与常量一致)', () => {
    expect(CHAPTER_CONTENT_SAMPLE_LIMIT).toBe(3)
    expect(pickSamples(['a', 'b', 'c', 'd', 'e'])).toEqual(['a', 'c', 'e'])
    expect(pickSamples([...'abcdefghij'])).toEqual(['a', 'f', 'j'])
  })

  it('max=1 只取第一个;max≤0 取空', () => {
    expect(pickSamples(['a', 'b', 'c'], 1)).toEqual(['a'])
    expect(pickSamples(['a', 'b', 'c'], 0)).toEqual([])
  })
})

/** 测试内直用默认 io 复制一份(校验函数单测的前置:先造出"复制好了"的新目录)。 */
async function migrateCopyForTest(): Promise<void> {
  await nodeMigrationIo.copyDir(legacyDir(), newDir())
}

describe('nodeMigrationIo(默认 io 契约)', () => {
  it('copyDir 递归复制目录树、exists 如实判定、removeDir 递归删除', async () => {
    await seedLegacy()
    expect(nodeMigrationIo.exists(legacyDir())).toBe(true)
    await migrateCopyForTest()
    expect(nodeMigrationIo.exists(newDir())).toBe(true)
    expect([...(await readdir(join(newDir(), '书库')))].sort()).toEqual(['旧书乙', '旧书甲'])
    await nodeMigrationIo.removeDir(newDir())
    expect(nodeMigrationIo.exists(newDir())).toBe(false)
  })

  it('listBooks 读的是注入根目录下的书库', async () => {
    await seedLegacy()
    expect(await nodeMigrationIo.listBooks(join(legacyDir(), '书库'))).toHaveLength(2)
  })
})
