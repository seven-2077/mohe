// M2b Task 2:indexer 单测 —— 真临时目录 + 真 node:sqlite 建库(系统 Node 24 内置 node:sqlite,
// 与 Electron 内置同 API 面;见内部决策记录 §1.3)。不 mock 任何文件/sqlite 调用。
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { BookMeta } from '../../../shared/types'
import {
  indexBook,
  indexDbPath,
  isFtsQuerySafe,
  normalizeQuery,
  rebuildIndex,
  searchIndex,
  snippetOf,
  TRIGRAM_MIN_QUERY_LEN
} from '../indexer'

let root: string
let dbPath: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'm2b-search-root-'))
  const dbDir = await mkdtemp(join(tmpdir(), 'm2b-search-db-'))
  dbPath = join(dbDir, 'index.sqlite')
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
  await rm(dbPath, { force: true })
})

/** 最小 BookMeta(match domain/library 的 meta.json 形状;indexer 只用 id/title)。 */
function metaOf(id: string, title: string): BookMeta {
  return {
    id,
    title,
    genre: '',
    synopsis: '',
    styleNote: '',
    publish: 'off',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  }
}

/** 直接按书库文件布局播种一书(chapters = [sortKey, title, body][]);返回章节 id 列表。 */
async function seedBook(
  libRoot: string,
  bookId: string,
  bookTitle: string,
  chapters: Array<[string, string, string]>
): Promise<string[]> {
  const bookDir = join(libRoot, bookId)
  await mkdir(join(bookDir, '章节'), { recursive: true })
  await writeFile(join(bookDir, 'meta.json'), JSON.stringify(metaOf(bookId, bookTitle)), 'utf8')
  const ids: string[] = []
  for (const [sortKey, title, body] of chapters) {
    const id = `${sortKey}-${title}`
    ids.push(id)
    await writeFile(join(bookDir, '章节', `${id}.md`), body, 'utf8')
  }
  return ids
}

/** 往某书追加/改写一章(不经过 indexer,模拟「磁盘文件变了但索引未动」的增量场景)。 */
async function writeChapter(
  libRoot: string,
  bookId: string,
  sortKey: string,
  title: string,
  body: string
): Promise<string> {
  const id = `${sortKey}-${title}`
  await writeFile(join(libRoot, bookId, '章节', `${id}.md`), body, 'utf8')
  return id
}

describe('indexDbPath / 常量', () => {
  it('索引库路径 = userData/.search/index.sqlite', () => {
    expect(indexDbPath('C:\\u')).toBe(join('C:\\u', '.search', 'index.sqlite'))
  })
  it('trigram 最短查询长度语义常量', () => {
    expect(TRIGRAM_MIN_QUERY_LEN).toBe(3)
  })
})

describe('rebuildIndex 全量重建', () => {
  it('空书库 → 0 书 0 章,检索空结果且不炸', async () => {
    const stats = await rebuildIndex(dbPath, root)
    expect(stats).toEqual({ books: 0, chapters: 0, dbPath })
    expect(searchIndex(dbPath, '剑')).toEqual([])
    expect(searchIndex(dbPath, '少年剑客')).toEqual([])
  })

  it('多书多章全量入索引:中文 ≥3 字 FTS 命中 + 字段正确', async () => {
    await seedBook(root, 'b1', '少年剑客传', [
      ['001', '楔子', '风雪夜,少年剑客背着一柄旧剑走进小镇。'],
      ['002', '第一章', '少年剑客在风雪中遇见了刀客,刀客说剑客之道不在剑。']
    ])
    await seedBook(root, 'b2', '普通故事', [['001', '开篇', '今天天气很好,我们爬山去吧。']])
    const stats = await rebuildIndex(dbPath, root)
    expect(stats.books).toBe(2)
    expect(stats.chapters).toBe(3)

    const hits = searchIndex(dbPath, '少年剑客')
    expect(hits).toHaveLength(2)
    expect(hits.every((h) => h.bookId === 'b1' && h.bookTitle === '少年剑客传')).toBe(true)
    expect(hits.map((h) => h.sortKey).sort()).toEqual(['001', '002'])
    // 片段纯文本(无高亮标记)、含命中词
    for (const h of hits) {
      expect(h.snippet).toContain('少年剑客')
      expect(h.snippet).not.toContain('<<')
      expect(h.snippet).not.toContain('>>')
    }
  })

  it('范围红线:不索引 .snapshots/、_plan/ 与无 meta 的目录', async () => {
    const bookDir = join(root, 'b1')
    await mkdir(join(bookDir, '章节'), { recursive: true })
    await mkdir(join(bookDir, '.snapshots'), { recursive: true })
    await mkdir(join(bookDir, '_plan'), { recursive: true })
    await writeFile(join(bookDir, 'meta.json'), JSON.stringify(metaOf('b1', '红线书')), 'utf8')
    await writeFile(join(bookDir, '章节', '001-正文.md'), '正常正文不包含机密短语。', 'utf8')
    // 脏目录:快照与计划文件都含检索词,绝不能被索引
    await writeFile(
      join(bookDir, '.snapshots', '001-1700000000000.md'),
      '机密咒语全文:太上老君急急如律令',
      'utf8'
    )
    await writeFile(join(bookDir, '_plan', '草稿.md'), '机密咒语的创作计划草稿', 'utf8')
    // 无 meta.json 的目录:不算书
    await mkdir(join(root, '杂物夹'), { recursive: true })
    await writeFile(join(root, '杂物夹', '001-x.md'), '机密咒语藏在没有meta的目录里', 'utf8')

    await rebuildIndex(dbPath, root)
    const hits = searchIndex(dbPath, '机密咒语')
    expect(hits).toHaveLength(0)
    // 正常章节仍可检索
    expect(searchIndex(dbPath, '正常正文')).toHaveLength(1)
  })

  it('重复 rebuild 幂等(统计与结果一致)', async () => {
    await seedBook(root, 'b1', '幂等书', [['001', '一', '内容包含 幂等关键词 的一次']])
    const s1 = await rebuildIndex(dbPath, root)
    const s2 = await rebuildIndex(dbPath, root)
    expect(s2).toEqual(s1)
    expect(searchIndex(dbPath, '幂等关键词')).toHaveLength(1)
  })
})

describe('indexBook 增量(文件遍历为准,删行重建)', () => {
  it('新增章节后可搜;删章后即剔除;不影响其他书', async () => {
    await seedBook(root, 'b1', '增量书', [['001', '旧章', '旧章里讲的是 春风得意马蹄疾。']])
    await seedBook(root, 'b2', '别的书', [['001', '旧章', '别的书里的 春风得意。']])
    await rebuildIndex(dbPath, root)

    // 新增一章(磁盘写入,索引未动)
    await writeChapter(root, 'b1', '002', '新章', '金色罗盘指向星图的中心。')
    expect(searchIndex(dbPath, '金色罗盘')).toHaveLength(0) // 未重建 → 尚不可搜(由 IPC 新鲜度负责触发)

    const stats = await indexBook(dbPath, root, 'b1')
    expect(stats.books).toBe(1)
    expect(stats.chapters).toBe(2)
    const hits = searchIndex(dbPath, '金色罗盘')
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({ bookId: 'b1', sortKey: '002', chapterTitle: '新章' })
    // 别的书不受影响
    expect(searchIndex(dbPath, '春风得意')).toHaveLength(2)
  })

  it('删除章节文件后 indexBook 剔除旧命中', async () => {
    await seedBook(root, 'b1', '删章书', [
      ['001', '甲', '含 将被删除的段落 甲'],
      ['002', '乙', '乙章没有那个词']
    ])
    await rebuildIndex(dbPath, root)
    expect(searchIndex(dbPath, '将被删除')).toHaveLength(1)

    await rm(join(root, 'b1', '章节', '001-甲.md'), { force: true })
    await indexBook(dbPath, root, 'b1')
    expect(searchIndex(dbPath, '将被删除')).toHaveLength(0)
    expect(searchIndex(dbPath, '乙章')).toHaveLength(1)
  })

  it('书目录已删(无 meta)→ 清残留行并返回 0 统计', async () => {
    await seedBook(root, 'b1', '将删书', [['001', '甲', '残留关键词 乙']])
    await rebuildIndex(dbPath, root)
    await rm(join(root, 'b1'), { recursive: true, force: true })
    const stats = await indexBook(dbPath, root, 'b1')
    expect(stats.books).toBe(0)
    expect(stats.chapters).toBe(0)
    expect(searchIndex(dbPath, '残留关键词')).toHaveLength(0)
  })
})

describe('中文检索与片段', () => {
  it('片段 = 命中位置前后各约 30 字,纯文本', () => {
    const body = '前'.repeat(40) + '少年剑客' + '后'.repeat(40)
    const snip = snippetOf(body, '少年剑客')
    expect(snip).toContain('少年剑客')
    expect(snip.startsWith('前')).toBe(true)
    expect(snip.endsWith('后')).toBe(true)
    expect(snip.length).toBeLessThanOrEqual(64) // (30前 + 4 + 30后),换行折叠只会更短
    expect(snip).not.toMatch(/<<|>>/)
  })
  it('正文无命中词(仅标题命中)→ 回退正文开头 ~60 字', () => {
    const body = '一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十'
    const snip = snippetOf(body, '不存在的词')
    expect(snip.length).toBeLessThanOrEqual(60)
    expect(snip.startsWith('一二三四')).toBe(true)
  })
  it('snippet 折叠换行/空白为单空格', () => {
    const body = 'a\n\n\nb c  少年剑客  d\te'
    expect(snippetOf(body, '少年剑客')).toBe('a b c 少年剑客 d e')
  })
  it('标题命中(chapter title 含查询词)且书/章字段正确', async () => {
    await seedBook(root, 'b1', '题目书', [
      ['001', '初见故人', '正文并不包含这个词,只有标题有。'],
      ['002', '风雪山神庙', '风雪一更,山神庙里的灯笼忽明忽暗。']
    ])
    await rebuildIndex(dbPath, root)
    const hits = searchIndex(dbPath, '初见故人')
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({
      bookId: 'b1',
      bookTitle: '题目书',
      sortKey: '001',
      chapterTitle: '初见故人'
    })
    // 片段回退到正文开头(标题命中,正文无该词)
    expect(hits[0].snippet.startsWith('正文并不包含')).toBe(true)
  })
})

describe('1–2 字短词 LIKE 兜底', () => {
  it('单字与双字中文命中正文', async () => {
    await seedBook(root, 'b1', '短词书', [
      ['001', '起', '风雪夜,少年剑客背着一柄旧剑走进小镇。'],
      ['002', '承', '刀客没有回头。']
    ])
    await rebuildIndex(dbPath, root)
    const hits = searchIndex(dbPath, '剑')
    expect(hits).toHaveLength(1)
    expect(hits[0].sortKey).toBe('001')
    expect(hits[0].snippet).toContain('剑')

    const two = searchIndex(dbPath, '风雪')
    expect(two).toHaveLength(1)
    expect(two[0].snippet).toContain('风雪')
  })
  it('1–2 字短词命中标题(LIKE 扫 title)', async () => {
    await seedBook(root, 'b1', '题短', [
      ['001', '楔子', '没有任何字。'],
      ['002', '落笔', '正文有 落笔 一次。']
    ])
    await rebuildIndex(dbPath, root)
    // 「楔子」只出现在标题 → LIKE 命中 title
    expect(searchIndex(dbPath, '楔子')).toHaveLength(1)
  })
})

describe('查询归一与特殊字符(不崩 + 不注入)', () => {
  it('normalizeQuery:去空白与 NUL', () => {
    expect(normalizeQuery('  少年 剑客\t\n ')).toBe('少年剑客')
    expect(normalizeQuery('a\u0000b')).toBe('ab')
    expect(normalizeQuery('')).toBe('')
  })
  it('isFtsQuerySafe 边界', () => {
    expect(isFtsQuerySafe('少年剑客')).toBe(true)
    expect(isFtsQuerySafe('abc')).toBe(true)
    expect(isFtsQuerySafe('少年!')).toBe(false) // 含标点 → LIKE 分支
    expect(isFtsQuerySafe('剑')).toBe(false) // 1 字
    expect(isFtsQuerySafe('😀😀😀')).toBe(false)
  })
  it('引号/空格/关键字注入形查询不崩且不返回全表', async () => {
    await seedBook(root, 'b1', '注入书', [
      ['001', '一', '他说"我确实写了这些句子"来敷衍我。'],
      ['002', '二', '干干净净的正文。']
    ])
    await rebuildIndex(dbPath, root)
    // 直接带 sql 语法的查询(曾经会 fts5 syntax error/匹配全表) → 安全走 LIKE,命中 0
    expect(searchIndex(dbPath, '" OR 1=1 --')).toEqual([])
    expect(searchIndex(dbPath, "x' OR '1'='1")).toEqual([])
    // 正常中文检索仍可用(FTS 分支)
    expect(searchIndex(dbPath, '确实写了')).toHaveLength(1)
    // 含引号内容可经 LIKE 精确命中
    expect(searchIndex(dbPath, '他说"我确实')).toHaveLength(1)
  })
  it('查询含 % _ 通配符按字面量处理(ESCAPE 转义)', async () => {
    await seedBook(root, 'b1', '通配书', [
      ['001', '一', '进度表显示 80%_完成 与 20%_剩余。'],
      ['002', '二', '八十度角。']
    ])
    await rebuildIndex(dbPath, root)
    // 若未转义,%/_ 会把 002 也卷入;字面量语义下只命中 001
    const hits = searchIndex(dbPath, '80%_完')
    expect(hits).toHaveLength(1)
    expect(hits[0].sortKey).toBe('001')
    expect(hits[0].snippet).toContain('80%_完成')
  })
  it('emoji/纯标点查询不崩', async () => {
    await seedBook(root, 'b1', '符号书', [['001', '一', '路标:→ 指向北方,星号 * 是装饰。']])
    await rebuildIndex(dbPath, root)
    expect(searchIndex(dbPath, '😀😀😀')).toEqual([])
    expect(searchIndex(dbPath, '!?')).toEqual([])
    expect(searchIndex(dbPath, '*')).toHaveLength(1) // 正文含字面 '*' → LIKE 字面量命中
    expect(searchIndex(dbPath, '路标:→')).toHaveLength(1) // 含标点 → LIKE 分支精确命中
  })
})

describe('排序 / 去重 / limit', () => {
  it('同章多处命中只返回一行(去重)', async () => {
    await seedBook(root, 'b1', '重复书', [['001', '一', '少年剑客来了,少年剑客又走了。']])
    await rebuildIndex(dbPath, root)
    expect(searchIndex(dbPath, '少年剑客')).toHaveLength(1)
  })
  it('FTS 命中按书/章稳定排序(rank tiebreak)', async () => {
    await seedBook(root, 'a', 'A书', [
      ['002', '乙', '共同词 一'],
      ['001', '甲', '共同词 二']
    ])
    await seedBook(root, 'b', 'B书', [['001', '一', '共同词 三']])
    await rebuildIndex(dbPath, root)
    const hits = searchIndex(dbPath, '共同词')
    expect(hits.map((h) => `${h.bookId}/${h.sortKey}`)).toEqual(['a/001', 'a/002', 'b/001'])
  })
  it('limit 默认 30、钳制 [1,100]', async () => {
    const chapters: Array<[string, string, string]> = []
    for (let i = 1; i <= 5; i++) {
      chapters.push([String(i).padStart(3, '0'), `章${i}`, `第 ${i} 章包含 计数词`])
    }
    await seedBook(root, 'b1', '限量书', chapters)
    await rebuildIndex(dbPath, root)
    expect(searchIndex(dbPath, '计数词')).toHaveLength(5)
    expect(searchIndex(dbPath, '计数词', { limit: 3 })).toHaveLength(3)
    expect(searchIndex(dbPath, '计数词', { limit: 0 })).toHaveLength(1) // 钳到 1
    expect(searchIndex(dbPath, '计数词', { limit: 999 })).toHaveLength(5) // 上限 100,实际 5
  })
  it('bookTitle 随书回填(改书名后 rebuild 生效)', async () => {
    await seedBook(root, 'b1', '旧书名', [['001', '一', '内容是 追风少年 的故事。']])
    await rebuildIndex(dbPath, root)
    expect(searchIndex(dbPath, '追风少年')[0].bookTitle).toBe('旧书名')
    // 改 meta.title 后全量重建 → 新书名回填
    await writeFile(
      join(root, 'b1', 'meta.json'),
      JSON.stringify(metaOf('b1', '新书名也叫追风')),
      'utf8'
    )
    await rebuildIndex(dbPath, root)
    expect(searchIndex(dbPath, '追风少年')[0].bookTitle).toBe('新书名也叫追风')
  })
})
