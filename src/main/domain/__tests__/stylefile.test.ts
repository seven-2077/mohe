// stylefile.ts 单测(M2b Task 4):书内 style.draft.md 读写 + 「采纳 = 备份旧档案 + 覆盖 style.md」。
//
// 覆盖:
// - readStyleDraft:书不存在/文件缺失 → null(容错,调用方按「无草稿」处理);
// - writeStyleDraft:书不存在 → 抛中文「书不存在」;非字符串入参 → 抛中文「草稿内容无效」且不写盘
//   (评审修复的守卫);全文替换(不追加,含空串);UTF-8 可读回;
// - adoptStyleDraft:草稿缺失/草稿全空白 → 抛中文且**不动** style.md;
//   正常路径 = 旧 style.md 复制为 style.md.bak-{ts}(ts 注入固定)、style.md 被草稿全文覆盖;
//   书从无 style.md 起步(手动删除)→ backup=null 且 style.md 被创建;
//   二次采纳(ts 不同)→ 两个备份各自留档;同 ts 重复采纳 → 覆盖同名备份不报 EEXIST;
//   返回的 backup 名与磁盘文件一一对应。
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { createBook } from '../library'
import {
  STYLE_BAK_PREFIX,
  STYLE_DRAFT_FILE,
  STYLE_FILE,
  adoptStyleDraft,
  readStyleDraft,
  styleDraftPath,
  writeStyleDraft
} from '../stylefile'

let root: string
let bookId: string
let bookRoot: string
/** createBook 预置的默认 style.md 原文(采纳时应被完整备份)。 */
let defaultStyle: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'stylefile-'))
  const book = await createBook(root, { title: '风格档案测试书' })
  bookId = book.id
  bookRoot = join(root, bookId)
  defaultStyle = await readFile(join(bookRoot, STYLE_FILE), 'utf8')
})

const DRAFT = '# 风格档案\n\n- **句式**:短句为主。\n\n## 统计参考\n\n| 句数 | 3 |\n'

describe('stylefile:草稿读写', () => {
  it('无草稿(新书)→ readStyleDraft 返回 null;writeStyleDraft 后读回全文', async () => {
    expect(await readStyleDraft(root, bookId)).toBeNull()
    await writeStyleDraft(root, bookId, DRAFT)
    expect(await readStyleDraft(root, bookId)).toBe(DRAFT)
    expect(await readFile(join(bookRoot, STYLE_DRAFT_FILE), 'utf8')).toBe(DRAFT)
  })

  it('readStyleDraft:书不存在 → null(读取容错,不抛)', async () => {
    expect(await readStyleDraft(root, '不存在的书')).toBeNull()
  })

  it('writeStyleDraft:书不存在 → 抛中文「书不存在」', async () => {
    await expect(writeStyleDraft(root, '不存在的书', DRAFT)).rejects.toThrow('书不存在')
  })

  it('全文替换语义:二次写入覆盖旧草稿,不追加、不留残余', async () => {
    await writeStyleDraft(root, bookId, '第一次草稿')
    await writeStyleDraft(root, bookId, '第二次草稿')
    expect(await readStyleDraft(root, bookId)).toBe('第二次草稿')
    // 允许空串(UI 清空编辑框后保存)
    await writeStyleDraft(root, bookId, '')
    expect(await readStyleDraft(root, bookId)).toBe('')
  })

  // 评审修复:非字符串入参不得回落空串(旧 IPC 层 `typeof text === 'string' ? text : ''` 会静默
  // 清空草稿 = 用户数据丢失)。IPC 层(ipc.ts)顶层 import electron 无法直测,故守卫在 domain 层
  // 可直测处再加一道,并在此锁定「非文本 → 抛中文且磁盘不动」不变式。
  it('非字符串入参 → 抛中文「草稿内容无效」,且不写盘、不覆盖既有草稿', async () => {
    await writeStyleDraft(root, bookId, DRAFT)
    for (const bad of [undefined, null, 42, {}, ['x'], true] as unknown[]) {
      await expect(writeStyleDraft(root, bookId, bad as string)).rejects.toThrow('草稿内容无效')
    }
    expect(await readStyleDraft(root, bookId)).toBe(DRAFT) // 草稿原样保留(未被清空)
    expect(await readFile(join(bookRoot, STYLE_DRAFT_FILE), 'utf8')).toBe(DRAFT)
  })

  it('书不存在时也不放过非字符串(类型守卫先于书校验:非法入参绝不写盘)', async () => {
    await expect(writeStyleDraft(root, '不存在的书', 123 as unknown as string)).rejects.toThrow(
      '草稿内容无效'
    )
  })

  it('草稿路径口径 = 书根/style.draft.md(与 styleDraftPath 一致)', () => {
    expect(styleDraftPath(root, bookId)).toBe(join(bookRoot, STYLE_DRAFT_FILE))
    expect(STYLE_DRAFT_FILE).toBe('style.draft.md')
    expect(STYLE_BAK_PREFIX).toBe('style.md.bak-')
  })
})

describe('stylefile:采纳(adoptStyleDraft)', () => {
  it('正常路径:旧 style.md 备份为 style.md.bak-{ts},style.md 被草稿全文覆盖', async () => {
    await writeStyleDraft(root, bookId, DRAFT)
    const res = await adoptStyleDraft(root, bookId, { now: () => 1700000000000 })
    expect(res).toEqual({ ok: true, backup: 'style.md.bak-1700000000000' })

    expect(await readFile(join(bookRoot, STYLE_FILE), 'utf8')).toBe(DRAFT) // 覆盖
    expect(await readFile(join(bookRoot, 'style.md.bak-1700000000000'), 'utf8')).toBe(defaultStyle) // 旧稿留档
    expect(await readdir(bookRoot)).toContain('style.md.bak-1700000000000')
  })

  it('无草稿 → 抛中文且 style.md 原样不动', async () => {
    await expect(adoptStyleDraft(root, bookId)).rejects.toThrow('风格草稿不存在')
    expect(await readFile(join(bookRoot, STYLE_FILE), 'utf8')).toBe(defaultStyle)
    expect((await readdir(bookRoot)).some((f) => f.startsWith(STYLE_BAK_PREFIX))).toBe(false)
  })

  it('草稿仅空白 → 抛中文且 style.md 原样不动(不允许采纳空档案)', async () => {
    await writeStyleDraft(root, bookId, '   \n\n\t ')
    await expect(adoptStyleDraft(root, bookId)).rejects.toThrow('风格草稿为空')
    expect(await readFile(join(bookRoot, STYLE_FILE), 'utf8')).toBe(defaultStyle)
  })

  it('书不存在 → 抛中文「书不存在」', async () => {
    await expect(adoptStyleDraft(root, '不存在的书')).rejects.toThrow('书不存在')
  })

  it('书从无 style.md 起步(手动删除)→ backup=null 且 style.md 由草稿创建', async () => {
    await rm(join(bookRoot, STYLE_FILE))
    await writeStyleDraft(root, bookId, DRAFT)
    const res = await adoptStyleDraft(root, bookId)
    expect(res.backup).toBeNull()
    expect(await readFile(join(bookRoot, STYLE_FILE), 'utf8')).toBe(DRAFT)
    expect((await readdir(bookRoot)).some((f) => f.startsWith(STYLE_BAK_PREFIX))).toBe(false)
  })

  it('二次采纳(不同 ts)→ 两个备份各自留档:第一个备份留住首次的旧稿', async () => {
    await writeStyleDraft(root, bookId, '第一版草稿')
    const first = await adoptStyleDraft(root, bookId, { now: () => 1000 })
    expect(first.backup).toBe('style.md.bak-1000')

    await writeStyleDraft(root, bookId, '第二版草稿')
    const second = await adoptStyleDraft(root, bookId, { now: () => 2000 })
    expect(second.backup).toBe('style.md.bak-2000')

    expect(await readFile(join(bookRoot, STYLE_FILE), 'utf8')).toBe('第二版草稿')
    expect(await readFile(join(bookRoot, 'style.md.bak-1000'), 'utf8')).toBe(defaultStyle) // 最初的旧稿
    expect(await readFile(join(bookRoot, 'style.md.bak-2000'), 'utf8')).toBe('第一版草稿') // 上一次采纳的档案
  })

  it('同 ts 重复采纳 → 覆盖同名备份(不因 EEXIST 失败),备份内容为最近一次的旧稿', async () => {
    await writeStyleDraft(root, bookId, '甲')
    await adoptStyleDraft(root, bookId, { now: () => 5000 })
    await writeStyleDraft(root, bookId, '乙')
    const res = await adoptStyleDraft(root, bookId, { now: () => 5000 })
    expect(res.backup).toBe('style.md.bak-5000')
    expect(await readFile(join(bookRoot, 'style.md.bak-5000'), 'utf8')).toBe('甲') // 最近一次的旧稿胜出
    expect(await readFile(join(bookRoot, STYLE_FILE), 'utf8')).toBe('乙')
    const baks = (await readdir(bookRoot)).filter((f) => f.startsWith(STYLE_BAK_PREFIX))
    expect(baks).toHaveLength(1)
  })

  it('采纳不影响草稿本身(草稿保留,便于对照与再次编辑)', async () => {
    await writeStyleDraft(root, bookId, DRAFT)
    await adoptStyleDraft(root, bookId, { now: () => 1 })
    expect(await readStyleDraft(root, bookId)).toBe(DRAFT)
  })

  it('未注入 now → 用毫秒时间戳(备份名形如 style.md.bak-<13 位数字>)', async () => {
    await writeStyleDraft(root, bookId, DRAFT)
    const res = await adoptStyleDraft(root, bookId)
    expect(res.backup).toMatch(/^style\.md\.bak-\d{13}$/)
    expect(await readFile(join(bookRoot, String(res.backup)), 'utf8')).toBe(defaultStyle)
  })
})

describe('stylefile:与冻结草稿的兼容', () => {
  it('外部直接落盘的草稿(非本模块写入)同样可被采纳', async () => {
    await writeFile(join(bookRoot, STYLE_DRAFT_FILE), '外部草稿内容', 'utf8')
    const res = await adoptStyleDraft(root, bookId, { now: () => 42 })
    expect(res.ok).toBe(true)
    expect(await readFile(join(bookRoot, STYLE_FILE), 'utf8')).toBe('外部草稿内容')
  })
})
