// settingstore.ts 单测:角色/世界观设定文档 CRUD(临时书库,纯 fs)与导演注入组装纯函数。
// 覆盖(计划 M2b Task 3):
// - CRUD:create/list/read/update(改正文/改名=rename 文件)/remove,两 kind(角色/世界观)隔离;
// - 消毒:名称 sanitizeName 语义(非法字符 → '-',空 → 未命名)即文件名;
// - 重名保护:create / 改名 命中既有文件抛中文「已存在」;改/删不存在文件抛中文「不存在」;
// - 书不存在(变更类操作)抛中文;kind 越界抛中文;list 目录缺失 → [];read 缺失 → null;remove 幂等;
// - 注入组装 composeSettingSection:空/跳过空正文/名字序/每类 ≤ SETTING_KIND_MAX_CHARS 取前截断。
import { mkdtemp, readFile, readdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createBook } from '../library'
import {
  SETTING_KIND_MAX_CHARS,
  composeSettingSection,
  createSetting,
  listSettings,
  readSetting,
  removeSetting,
  updateSetting
} from '../settingstore'
import type { SettingInfo } from '../../../shared/types'

const roots: string[] = []

async function fixture(): Promise<{ root: string; bookId: string }> {
  const root = await mkdtemp(join(tmpdir(), 'settingstore-'))
  roots.push(root)
  const book = await createBook(root, { title: '设定测试书' })
  return { root, bookId: book.id }
}

afterEach(() => {
  // 临时根目录留待系统清理(与既有测试同法);失败不阻塞
})

describe('settingstore:角色/世界观 CRUD', () => {
  it('create 落盘 书/角色/<消毒名>.md 并返回 name/body/mtime;list 读回同名同内容', async () => {
    const { root, bookId } = await fixture()
    const created = await createSetting(root, bookId, 'char', '林晚', '女主,温柔坚定。')
    expect(created.name).toBe('林晚')
    expect(created.body).toBe('女主,温柔坚定。')
    expect(Number.isNaN(Date.parse(created.mtime))).toBe(false)

    const file = join(root, bookId, '角色', '林晚.md')
    expect(await readFile(file, 'utf8')).toBe('女主,温柔坚定。')
    expect((await stat(file)).isFile()).toBe(true)

    const list = await listSettings(root, bookId, 'char')
    expect(list).toHaveLength(1)
    expect(list[0]).toEqual(created)
  })

  it('两类目录隔离:同名「林晚」在 角色 与 世界观 可并存(互不判重)', async () => {
    const { root, bookId } = await fixture()
    await createSetting(root, bookId, 'char', '林晚', '角色档案')
    const world = await createSetting(root, bookId, 'world', '林晚', '世界观档案(撞名但不同类)')
    expect(world.name).toBe('林晚')
    expect(await readFile(join(root, bookId, '世界观', '林晚.md'), 'utf8')).toBe(
      '世界观档案(撞名但不同类)'
    )
    expect(await listSettings(root, bookId, 'char')).toHaveLength(1)
    expect(await listSettings(root, bookId, 'world')).toHaveLength(1)
  })

  it('重名保护:同类下 create 同名抛中文「已存在」(角色/世界观各验一次)', async () => {
    const { root, bookId } = await fixture()
    await createSetting(root, bookId, 'char', '林晚', '一')
    await expect(createSetting(root, bookId, 'char', '林晚', '二')).rejects.toThrow(
      '角色「林晚」已存在'
    )
    await createSetting(root, bookId, 'world', '灵力体系', '一')
    await expect(createSetting(root, bookId, 'world', '灵力体系', '二')).rejects.toThrow(
      '世界观「灵力体系」已存在'
    )
    // 失败不落盘:原文件内容不变
    expect(await readFile(join(root, bookId, '角色', '林晚.md'), 'utf8')).toBe('一')
  })

  it('名称消毒语义:非法字符 → "-"(文件名与展示名一致);空串 → 「未命名」', async () => {
    const { root, bookId } = await fixture()
    const c = await createSetting(root, bookId, 'char', '林晚/雪', '雪夜剑客')
    expect(c.name).toBe('林晚-雪')
    expect(await readFile(join(root, bookId, '角色', '林晚-雪.md'), 'utf8')).toBe('雪夜剑客')

    const un = await createSetting(root, bookId, 'char', '   ', '空名回落未命名')
    expect(un.name).toBe('未命名')
    // 与已存在「未命名」冲突则抛中文重名
    await expect(createSetting(root, bookId, 'char', ' ', '再一个')).rejects.toThrow(
      '角色「未命名」已存在'
    )
  })

  it('书不存在(create/update/remove)抛中文「书不存在」;list/read 容错返回 []/null', async () => {
    const { root } = await fixture()
    await expect(createSetting(root, '没有的书', 'char', '林晚', '')).rejects.toThrow('书不存在')
    await expect(updateSetting(root, '没有的书', 'char', '林晚', { body: '' })).rejects.toThrow(
      '书不存在'
    )
    await expect(removeSetting(root, '没有的书', 'char', '林晚')).rejects.toThrow('书不存在')
    expect(await listSettings(root, '没有的书', 'char')).toEqual([])
    expect(await readSetting(root, '没有的书', 'char', '林晚')).toBeNull()
  })

  it('kind 越界抛中文「非法设定类型」(list/create/update/remove 统一守卫)', async () => {
    const { root, bookId } = await fixture()
    await expect(listSettings(root, bookId, 'bogus')).rejects.toThrow('非法设定类型')
    await expect(createSetting(root, bookId, 'bogus' as 'char', 'x', '')).rejects.toThrow(
      '非法设定类型'
    )
    await expect(updateSetting(root, bookId, 'bogus' as 'char', 'x', {})).rejects.toThrow(
      '非法设定类型'
    )
    await expect(removeSetting(root, bookId, 'bogus' as 'char', 'x')).rejects.toThrow(
      '非法设定类型'
    )
  })

  it('readSetting:存在返回内容;缺失/目录不存在 → null', async () => {
    const { root, bookId } = await fixture()
    await createSetting(root, bookId, 'char', '林晚', '正文A')
    expect(await readSetting(root, bookId, 'char', '林晚')).toEqual({
      name: '林晚',
      body: '正文A',
      mtime: expect.any(String)
    })
    expect(await readSetting(root, bookId, 'char', '不存在')).toBeNull()
    expect(await readSetting(root, bookId, 'world', '林晚')).toBeNull()
  })

  it('update 只改正文:名字不变、正文覆盖,旧文件原地更新', async () => {
    const { root, bookId } = await fixture()
    await createSetting(root, bookId, 'char', '林晚', '旧正文')
    const updated = await updateSetting(root, bookId, 'char', '林晚', { body: '新正文' })
    expect(updated.name).toBe('林晚')
    expect(updated.body).toBe('新正文')
    expect(await readFile(join(root, bookId, '角色', '林晚.md'), 'utf8')).toBe('新正文')
    expect(await readdir(join(root, bookId, '角色'))).toEqual(['林晚.md'])
  })

  it('update 改名:文件 rename,旧文件消失、新消毒名落盘;改后内容保留', async () => {
    const { root, bookId } = await fixture()
    await createSetting(root, bookId, 'char', '林晚', '正文')
    const renamed = await updateSetting(root, bookId, 'char', '林晚', { name: '林晚.新' })
    expect(renamed.name).toBe('林晚.新')
    expect(renamed.body).toBe('正文')
    expect(await readFile(join(root, bookId, '角色', '林晚.新.md'), 'utf8')).toBe('正文')
    expect(await readdir(join(root, bookId, '角色'))).toEqual(['林晚.新.md'])
  })

  it('update 同时改名+改正文:写新文件,返回新名新内容', async () => {
    const { root, bookId } = await fixture()
    await createSetting(root, bookId, 'world', '旧体系', '旧规则')
    const updated = await updateSetting(root, bookId, 'world', '旧体系', {
      name: '新体系/上卷',
      body: '新规则全文'
    })
    expect(updated.name).toBe('新体系-上卷')
    expect(updated.body).toBe('新规则全文')
    expect(await readFile(join(root, bookId, '世界观', '新体系-上卷.md'), 'utf8')).toBe(
      '新规则全文'
    )
  })

  it('改名重名保护:目标名撞既有文件抛中文,原文件不动;改名到原名字 = 无操作', async () => {
    const { root, bookId } = await fixture()
    await createSetting(root, bookId, 'char', '林晚', 'A')
    await createSetting(root, bookId, 'char', '陆沉', 'B')
    await expect(updateSetting(root, bookId, 'char', '林晚', { name: '陆沉' })).rejects.toThrow(
      '角色「陆沉」已存在'
    )
    expect(await readFile(join(root, bookId, '角色', '林晚.md'), 'utf8')).toBe('A')
    const noop = await updateSetting(root, bookId, 'char', '林晚', { name: '林晚' })
    expect(noop.name).toBe('林晚')
    expect(noop.body).toBe('A')
  })

  it('update 目标不存在抛中文「不存在」;空 patch(不改名不改正文)= 无操作返回现状', async () => {
    const { root, bookId } = await fixture()
    await expect(updateSetting(root, bookId, 'char', '路人甲', { body: 'x' })).rejects.toThrow(
      '角色「路人甲」不存在'
    )
    await createSetting(root, bookId, 'world', '规则', '内容')
    const cur = await updateSetting(root, bookId, 'world', '规则', {})
    expect(cur.body).toBe('内容')
  })

  it('remove 删除文件并幂等(重复删不抛);list 随删随空', async () => {
    const { root, bookId } = await fixture()
    await createSetting(root, bookId, 'world', '天象规则', '正文')
    await removeSetting(root, bookId, 'world', '天象规则')
    expect(await readdir(join(root, bookId, '世界观'))).toEqual([])
    expect(await listSettings(root, bookId, 'world')).toEqual([])
    await removeSetting(root, bookId, 'world', '天象规则') // 幂等
    await expect(removeSetting(root, bookId, 'world', '别的规则')).resolves.toBeUndefined()
  })

  it('listSettings 按名称升序返回并带 mtime;目录缺失 → []', async () => {
    const { root, bookId } = await fixture()
    await createSetting(root, bookId, 'char', 'c-角色', 'c')
    await createSetting(root, bookId, 'char', 'a-角色', 'a')
    await createSetting(root, bookId, 'char', 'b-角色', 'b')
    const list = await listSettings(root, bookId, 'char')
    expect(list.map((s) => s.name)).toEqual(['a-角色', 'b-角色', 'c-角色']) // 名称升序
    for (const s of list) {
      expect(s.body).not.toBe('')
      expect(Number.isNaN(Date.parse(s.mtime))).toBe(false)
    }
    // 从未创建目录的类 → []
    expect(await listSettings(root, bookId, 'world')).toEqual([])
  })
})

describe('settingstore:注入组装 composeSettingSection(纯函数)', () => {
  const item = (name: string, body: string): SettingInfo => ({
    name,
    body,
    mtime: '2026-01-01T00:00:00.000Z'
  })

  it('空输入 / 全空正文 → 返回空串(调用方不渲染该段)', () => {
    expect(composeSettingSection([], [])).toBe('')
    expect(composeSettingSection([item('空角色', '   ')], [item('空规则', '\n')])).toBe('')
  })

  it('角色与世界观分块输出,顺序与输入无关(名字序稳定)', () => {
    const chars = [item('b-角色', '乙正文'), item('a-角色', '甲正文')]
    const worlds = [item('灵力', '灵规则')]
    const text = composeSettingSection(chars, worlds)
    expect(text).toContain('【角色】')
    expect(text).toContain('【世界观】')
    // 名字序:a-角色 先于 b-角色(与输入相反仍稳定);块间以空行分隔
    expect(text.indexOf('◆ a-角色')).toBeLessThan(text.indexOf('◆ b-角色'))
    expect(text).toContain('◆ 灵力\n灵规则')
  })

  it('空正文文件跳过,但非空文件照常注入(不入上下文≠不在面板)', () => {
    const chars = [item('有料', '正文'), item('空壳', '')]
    const text = composeSettingSection(chars, [])
    expect(text).toContain('◆ 有料')
    expect(text).not.toContain('空壳')
  })

  it('上限生效:单类超 SETTING_KIND_MAX_CHARS 时取前截断,输出恰为上限长', () => {
    const long = item('超长角色', '甲'.repeat(4000))
    const text = composeSettingSection([long], [])
    expect(text.length).toBe(SETTING_KIND_MAX_CHARS) // 【角色】 块整体被裁到 1500
    expect(text.startsWith('【角色】')).toBe(true)
    expect(text.slice(SETTING_KIND_MAX_CHARS - 3)).toBe('甲甲甲') // 尾部为正文截断点
  })

  it('两类各自独立预算:世界观的短正文不被角色长档案挤掉', () => {
    const chars = [item('长角色', '甲'.repeat(2000))]
    const worlds = [item('短规则', '规则正文')]
    const text = composeSettingSection(chars, worlds)
    expect(text).toContain('◆ 短规则\n规则正文') // 世界观整段在
    expect(text.length).toBeLessThanOrEqual(SETTING_KIND_MAX_CHARS * 2 + 40)
    // 角色块被裁 ≤1500:世界滑块之后的总长 ≤ 1500(标签) + 1500(裁后) + 短块
    expect(text.length).toBeGreaterThan(1500) // 世界观段保留 → 整体 > 单一角色上限
  })
})
