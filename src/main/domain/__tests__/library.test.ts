import { mkdtemp, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, beforeEach } from 'vitest'
import {
  listBooks,
  createBook,
  sanitizeName,
  readBook,
  updateBookMeta,
  deleteBook,
  listChapters,
  createChapter,
  readChapter,
  wordCount,
  saveChapter,
  listSnapshots,
  restoreSnapshot,
  forceSnapshot,
  renameChapter,
  deleteChapter,
  RESERVED_BOOK_NAMES,
  RESERVED_BOOK_NAME_ERROR,
  isReservedBookName
} from '../library'

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'lib-'))
})

describe('book 服务', () => {
  it('空书库返回空数组', async () => {
    expect(await listBooks(root)).toEqual([])
  })
  it('创建书会写 meta.json 且 publish 默认 off', async () => {
    const b = await createBook(root, { title: '测试之书', genre: 'BL' })
    expect(b.publish).toBe('off')
    const raw = JSON.parse(await readFile(join(root, '测试之书', 'meta.json'), 'utf8'))
    expect(raw.title).toBe('测试之书')
  })
  it('重名创建抛错', async () => {
    await createBook(root, { title: '同名' })
    await expect(createBook(root, { title: '同名' })).rejects.toThrow('书名已存在')
  })
  it('sanitizeName 过滤非法字符', () => {
    expect(sanitizeName('a/b\\c:*?"<>|d')).toBe('a-b-c-------d')
  })
  it('updateBookMeta 只改传入字段并刷新 updatedAt', async () => {
    const b = await createBook(root, { title: '改' })
    const next = await updateBookMeta(root, b.id, { genre: '悬疑' })
    expect(next.genre).toBe('悬疑')
    expect(next.title).toBe('改')
  })
  it('deleteBook 删除整本书', async () => {
    const b = await createBook(root, { title: '删' })
    await deleteBook(root, b.id)
    expect(await readBook(root, b.id)).toBeNull()
  })
  it('createChapter 分配三位前缀并按序排列', async () => {
    const b = await createBook(root, { title: '连载' })
    const c1 = await createChapter(root, b.id, '第一章')
    const c2 = await createChapter(root, b.id, '番外一')
    const list = await listChapters(root, b.id)
    expect(c1.sortKey).toBe('001')
    expect(c2.sortKey).toBe('002')
    expect(list.map((c) => c.title)).toEqual(['第一章', '番外一'])
    expect(list[0].wordCount).toBe(0)
  })
  it('wordCount 按非空白字符计数', () => {
    expect(wordCount('你好 world foo')).toBe(10)
    expect(wordCount('')).toBe(0)
  })
  it('readChapter 返回文件内容(空章为空串)', async () => {
    const b = await createBook(root, { title: '读章' })
    const c = await createChapter(root, b.id, 'x')
    expect(await readChapter(root, b.id, c.id)).toBe('')
  })
})

describe('章节快照服务', () => {
  it('saveChapter 写入内容并返回是否快照', async () => {
    const b = await createBook(root, { title: '快照书' })
    const c = await createChapter(root, b.id, 'A')
    let t = 1000
    const now = (): number => t
    const r1 = await saveChapter(root, b.id, c.id, '第一版', { now, snapshotEveryMs: 0 })
    expect(r1.snapshotTaken).toBe(false) // 首次无旧内容
    t += 1
    const r2 = await saveChapter(root, b.id, c.id, '第二版', { now, snapshotEveryMs: 0 })
    expect(r2.snapshotTaken).toBe(true)
    expect(await readChapter(root, b.id, c.id)).toBe('第二版')
  })
  it('快照可列出并可恢复', async () => {
    const b = await createBook(root, { title: '恢复书' })
    const c = await createChapter(root, b.id, 'B')
    let t = 0
    const now = (): number => t++
    await saveChapter(root, b.id, c.id, 'v1', { now, snapshotEveryMs: 0 })
    await saveChapter(root, b.id, c.id, 'v2', { now, snapshotEveryMs: 0 })
    const snaps = await listSnapshots(root, b.id, c.id)
    expect(snaps.length).toBe(1)
    expect(await restoreSnapshot(root, b.id, c.id, snaps[0].name)).toBe('v1')
  })
})

describe('forceSnapshot 强制快照(采纳前)', () => {
  it('有内容时无条件生成快照:内容=当前正文且 listSnapshots 可见', async () => {
    const b = await createBook(root, { title: '强制书' })
    const c = await createChapter(root, b.id, 'F')
    await saveChapter(root, b.id, c.id, '草稿正文(待替换)', { snapshotEveryMs: 0 })
    const snap = await forceSnapshot(root, b.id, c.id)
    expect(snap).not.toBeNull()
    expect(snap!.name.startsWith(`${c.id}-`)).toBe(true)
    expect(snap!.name.endsWith('.md')).toBe(true)
    expect(snap!.bytes).toBeGreaterThan(0)
    expect(await restoreSnapshot(root, b.id, c.id, snap!.name)).toBe('草稿正文(待替换)')
    expect(await readChapter(root, b.id, c.id)).toBe('草稿正文(待替换)') // 不覆盖正文
    const snaps = await listSnapshots(root, b.id, c.id)
    expect(snaps.map((s) => s.name)).toContain(snap!.name)
  })
  it('空正文返回 null 且不产生新快照', async () => {
    const b = await createBook(root, { title: '空章书' })
    const c = await createChapter(root, b.id, 'E')
    expect(await readChapter(root, b.id, c.id)).toBe('')
    expect(await forceSnapshot(root, b.id, c.id)).toBeNull()
    expect(await listSnapshots(root, b.id, c.id)).toEqual([])
  })
  it('章节不存在抛中文「章节不存在」', async () => {
    const b = await createBook(root, { title: '缺章书' })
    await expect(forceSnapshot(root, b.id, '999-不存在')).rejects.toThrow('章节不存在')
  })
})

describe('章节改名与删除', () => {
  it('renameChapter 保留前缀改标题', async () => {
    const b = await createBook(root, { title: '改章' })
    const c = await createChapter(root, b.id, '旧名')
    const next = await renameChapter(root, b.id, c.id, '新名')
    expect(next.sortKey).toBe(c.sortKey)
    expect(next.title).toBe('新名')
    expect((await listChapters(root, b.id))[0].title).toBe('新名')
  })
  it('renameChapter 迁移旧前缀快照:新 id 可列出、时间戳不变、内容=旧快照', async () => {
    const b = await createBook(root, { title: '迁移书' })
    const c = await createChapter(root, b.id, '旧名')
    let t = 0
    const now = (): number => t++
    await saveChapter(root, b.id, c.id, 'v1', { now, snapshotEveryMs: 0 })
    await saveChapter(root, b.id, c.id, 'v2', { now, snapshotEveryMs: 0 }) // 旧内容 v1 → 快照 ts=1(首次 save 的 updatedAt 已耗用 t=0)
    const oldSnaps = await listSnapshots(root, b.id, c.id)
    expect(oldSnaps).toHaveLength(1)
    const next = await renameChapter(root, b.id, c.id, '新名')
    expect(next.id).toBe('001-新名')
    // 旧前缀不再滞留,新前缀可见且时间戳沿用旧快照
    expect(await listSnapshots(root, b.id, c.id)).toEqual([])
    const migrated = await listSnapshots(root, b.id, next.id)
    expect(migrated.map((s) => s.name)).toEqual([`${next.id}-1.md`])
    expect(migrated[0].at).toBe(oldSnaps[0].at)
    expect(await restoreSnapshot(root, b.id, next.id, migrated[0].name)).toBe('v1')
  })
  it('renameChapter 同名(sanitize 后 id 不变)跳过迁移且不报错', async () => {
    const b = await createBook(root, { title: '同名书' })
    const c = await createChapter(root, b.id, '固定名')
    let t = 0
    const now = (): number => t++
    await saveChapter(root, b.id, c.id, 'v1', { now, snapshotEveryMs: 0 })
    await saveChapter(root, b.id, c.id, 'v2', { now, snapshotEveryMs: 0 })
    const next = await renameChapter(root, b.id, c.id, '固定名 ')
    expect(next.id).toBe(c.id)
    const snaps = await listSnapshots(root, b.id, c.id)
    expect(snaps.map((s) => s.name)).toEqual([`${c.id}-1.md`])
    expect(await restoreSnapshot(root, b.id, c.id, snaps[0].name)).toBe('v1')
  })
  it('改名迁移后的快照随删除新 id 章节一并清除', async () => {
    const b = await createBook(root, { title: '删迁书' })
    const c = await createChapter(root, b.id, '旧名')
    let t = 0
    const now = (): number => t++
    await saveChapter(root, b.id, c.id, 'v1', { now, snapshotEveryMs: 0 })
    await saveChapter(root, b.id, c.id, 'v2', { now, snapshotEveryMs: 0 })
    const next = await renameChapter(root, b.id, c.id, '新名')
    expect(await listSnapshots(root, b.id, next.id)).toHaveLength(1)
    await deleteChapter(root, b.id, next.id)
    expect(await listChapters(root, b.id)).toEqual([])
    expect(await listSnapshots(root, b.id, next.id)).toEqual([])
    expect(await listSnapshots(root, b.id, c.id)).toEqual([])
    expect(await readdir(join(root, b.id, '.snapshots'))).toEqual([]) // 磁盘无迁移残留
  })
  it('deleteChapter 删除文件与快照', async () => {
    const b = await createBook(root, { title: '删章' })
    const c = await createChapter(root, b.id, 'x')
    let t = 0
    const now = (): number => t++
    await saveChapter(root, b.id, c.id, 'v1', { now, snapshotEveryMs: 0 })
    await saveChapter(root, b.id, c.id, 'v2', { now, snapshotEveryMs: 0 })
    expect(await listSnapshots(root, b.id, c.id)).toHaveLength(1)
    await deleteChapter(root, b.id, c.id)
    expect(await listChapters(root, b.id)).toEqual([])
    expect(await listSnapshots(root, b.id, c.id)).toEqual([])
  })
  it('删除中间章节后新建章节编号取 max+1 不产生重复前缀', async () => {
    const b = await createBook(root, { title: '编号书' })
    await createChapter(root, b.id, 'A') // 001
    const c2 = await createChapter(root, b.id, 'B') // 002
    await createChapter(root, b.id, 'C') // 003
    await deleteChapter(root, b.id, c2.id) // 删除中间章 002
    const c4 = await createChapter(root, b.id, 'D')
    expect(c4.sortKey).toBe('004')
    const keys = (await listChapters(root, b.id)).map((c) => c.sortKey)
    expect(new Set(keys).size).toBe(keys.length)
  })
})

// M3 Task 1 ②:书名保留名校验(`_backup` / `_plan` / `_publish` / `.search` 不得作为书目录名)
describe('book 服务:保留名校验(M3 Task 1 ②)', () => {
  it('保留名清单含 _backup/_plan/_publish/.search,且 isReservedBookName 大小写不敏感', () => {
    // `_publish` 于 M3 Task 4 补入:私密内容包输出目录(与 `_backup` 平级的书库根旁路目录)
    expect([...RESERVED_BOOK_NAMES]).toEqual(['_backup', '_plan', '_publish', '.search'])
    expect(isReservedBookName('_backup')).toBe(true)
    expect(isReservedBookName('  _backup  ')).toBe(true) // 先 trim 再判
    expect(isReservedBookName('_Backup')).toBe(true) // Windows 大小写不敏感
    expect(isReservedBookName('_plan')).toBe(true)
    expect(isReservedBookName('_publish')).toBe(true)
    expect(isReservedBookName('_Publish')).toBe(true)
    expect(isReservedBookName('.search')).toBe(true)
    expect(isReservedBookName('备份')).toBe(false)
    expect(isReservedBookName('_backup2')).toBe(false)
    expect(isReservedBookName('我的_backup')).toBe(false)
  })

  it('createBook 书名 _backup → 抛中文错误且磁盘不落任何目录(书库仍为空)', async () => {
    for (const name of ['_backup', '_plan', '_publish', '.search', '_Backup']) {
      await expect(createBook(root, { title: name })).rejects.toThrow(RESERVED_BOOK_NAME_ERROR)
      await expect(createBook(root, { title: name })).rejects.toThrow(
        '书名与系统保留目录冲突,请换一个'
      )
    }
    expect(await readdir(root)).toEqual([]) // 未 mkdir、未写 meta.json/style.md
    expect(await listBooks(root)).toEqual([])
    expect(await readBook(root, '_backup')).toBeNull()
  })

  it('正常书名不受影响(仍能建书、写 meta 与默认 style.md)', async () => {
    const b = await createBook(root, { title: '星海拾遗', genre: '科幻' })
    expect(b.id).toBe('星海拾遗')
    expect((await readBook(root, '星海拾遗'))?.title).toBe('星海拾遗')
    expect(await readFile(join(root, '星海拾遗', 'style.md'), 'utf8')).toContain('# 风格档案')
    expect((await listBooks(root)).map((x) => x.id)).toEqual(['星海拾遗'])
  })

  it('updateBookMeta 改书名命中保留名 → 抛中文错误,meta 不被改写', async () => {
    const b = await createBook(root, { title: '原书名' })
    await expect(updateBookMeta(root, b.id, { title: '_backup' })).rejects.toThrow(
      RESERVED_BOOK_NAME_ERROR
    )
    expect((await readBook(root, b.id))?.title).toBe('原书名')
    // 非保留名的改名照旧可用
    const renamed = await updateBookMeta(root, b.id, { title: '新书名' })
    expect(renamed.title).toBe('新书名')
  })
})
