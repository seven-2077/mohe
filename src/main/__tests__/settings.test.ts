import { mkdtemp, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, beforeEach } from 'vitest'
import {
  loadSettings,
  saveSettings,
  defaultProviders,
  setDefault,
  upsertProvider,
  upsertProviderSafe,
  removeProvider,
  loadOrSeedDefault,
  maskKey,
  toProviderInfo,
  toSettingsView,
  DEFAULT_PUBLISH_BRANCH,
  defaultPublishConfig,
  normalizePublish,
  readPublishConfig,
  readPublishConfigView,
  setPublishConfig,
  toPublishConfigView
} from '../settings'
import type { ProviderConfig, PublishConfig } from '../settings'
import type { PublishConfigPatch } from '../../shared/types'

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'settings-'))
})

const file = (name = 'settings.json'): string => join(root, name)

const deepseekLike = (over: Partial<ProviderConfig> = {}): ProviderConfig => ({
  id: 'deepseek',
  name: 'DeepSeek',
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-chat',
  apiKey: '',
  isDefault: true,
  ...over
})

describe('设置存储', () => {
  it('文件不存在时返回空 providers', async () => {
    expect(await loadSettings(file('nope.json'))).toEqual({ providers: [] })
  })
  it('坏 JSON / 空文件 / 形状不对时容错返回空 providers', async () => {
    await writeFile(file(), '{ 这不是 JSON', 'utf8')
    expect(await loadSettings(file())).toEqual({ providers: [] })
    await writeFile(file(), '', 'utf8')
    expect(await loadSettings(file())).toEqual({ providers: [] })
    await writeFile(file(), JSON.stringify({ providers: 'oops' }), 'utf8')
    expect(await loadSettings(file())).toEqual({ providers: [] })
  })
  it('保存后可原样重读', async () => {
    const s = {
      providers: [deepseekLike(), deepseekLike({ id: 'x2', name: '备胎', isDefault: false })]
    }
    await saveSettings(file(), s)
    expect(await loadSettings(file())).toEqual(s)
    const raw = await readFile(file(), 'utf8')
    expect(JSON.parse(raw)).toEqual(s)
  })
  it('saveSettings 自动创建不存在的目录', async () => {
    const s = { providers: [deepseekLike()] }
    await saveSettings(file('cfg/sub/dir/settings.json'), s)
    expect(await loadSettings(file('cfg/sub/dir/settings.json'))).toEqual(s)
  })
  it('defaultProviders 返回一条 DeepSeek 模板', () => {
    expect(defaultProviders()).toEqual([deepseekLike()])
  })
})

describe('upsertProvider', () => {
  it('同 id 覆盖且不新增(保持原位置)', async () => {
    await upsertProvider(file(), deepseekLike({ id: 'a', name: 'A' }))
    await upsertProvider(file(), deepseekLike({ id: 'b', name: 'B', isDefault: false }))
    await upsertProvider(
      file(),
      deepseekLike({ id: 'a', name: 'A2', baseUrl: 'https://a.example.com' })
    )
    const s = await loadSettings(file())
    expect(s.providers.map((p) => p.id)).toEqual(['a', 'b'])
    expect(s.providers[0].name).toBe('A2')
    expect(s.providers[0].baseUrl).toBe('https://a.example.com')
    expect(s.providers[0].isDefault).toBe(true)
  })
  it('追加时自动分配 UUID(空 id)', async () => {
    const s1 = await upsertProvider(
      file(),
      deepseekLike({ id: '', name: '新家', isDefault: false })
    )
    const uuid = s1.providers[0].id
    expect(uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
    await upsertProvider(file(), deepseekLike({ id: '', name: '又一家', isDefault: false }))
    const s2 = await loadSettings(file())
    expect(s2.providers).toHaveLength(2)
    expect(s2.providers[0].id).not.toBe(s2.providers[1].id)
  })
  it('新 default 会把其余 provider 的 isDefault 清掉', async () => {
    await upsertProvider(file(), deepseekLike({ id: 'a', name: 'A' }))
    await upsertProvider(file(), deepseekLike({ id: 'b', name: 'B', isDefault: true }))
    const s = await loadSettings(file())
    const defs = s.providers.filter((p) => p.isDefault === true)
    expect(defs).toHaveLength(1)
    expect(defs[0].id).toBe('b')
    expect(s.providers.find((p) => p.id === 'a')?.isDefault).not.toBe(true)
  })
  it('追加非默认 provider 不清既有默认', async () => {
    await upsertProvider(file(), deepseekLike({ id: 'a', name: 'A' }))
    await upsertProvider(file(), deepseekLike({ id: 'b', name: 'B', isDefault: false }))
    const s = await loadSettings(file())
    const defs = s.providers.filter((p) => p.isDefault === true)
    expect(defs).toHaveLength(1)
    expect(defs[0].id).toBe('a')
  })
})

describe('setDefault', () => {
  it('把指定 id 设为默认并清其他', async () => {
    await upsertProvider(file(), deepseekLike({ id: 'a', name: 'A', isDefault: true }))
    await upsertProvider(file(), deepseekLike({ id: 'b', name: 'B', isDefault: false }))
    const s = await setDefault(file(), 'b')
    expect(s.providers.find((p) => p.id === 'b')?.isDefault).toBe(true)
    expect(s.providers.filter((p) => p.isDefault === true)).toHaveLength(1)
    expect(s.providers.find((p) => p.id === 'a')?.isDefault).not.toBe(true)
  })
  it('未知 id 时原样返回且不落盘改动', async () => {
    await upsertProvider(file(), deepseekLike())
    const before = await loadSettings(file())
    const s = await setDefault(file(), 'no-such-id')
    expect(s).toEqual(before)
    expect(await loadSettings(file())).toEqual(before)
  })
})

describe('removeProvider', () => {
  it('删除指定 id 并落盘,其余原样保留', async () => {
    await upsertProvider(file(), deepseekLike({ id: 'a', name: 'A', isDefault: true }))
    await upsertProvider(file(), deepseekLike({ id: 'b', name: 'B', isDefault: false }))
    const s = await removeProvider(file(), 'a')
    expect(s.providers.map((p) => p.id)).toEqual(['b'])
    expect(await loadSettings(file())).toEqual(s)
  })
  it('删除默认 provider 不清其余默认标记(允许无默认)', async () => {
    await upsertProvider(file(), deepseekLike({ id: 'a', name: 'A', isDefault: true }))
    await upsertProvider(file(), deepseekLike({ id: 'b', name: 'B', isDefault: false }))
    const s = await removeProvider(file(), 'a')
    expect(s.providers).toHaveLength(1)
    expect(s.providers.filter((p) => p.isDefault === true)).toHaveLength(0)
  })
  it('未知 id 时原样返回且不落盘改动', async () => {
    await upsertProvider(file(), deepseekLike())
    const before = await loadSettings(file())
    const s = await removeProvider(file(), 'no-such-id')
    expect(s).toEqual(before)
    expect(await loadSettings(file())).toEqual(before)
  })
  it('允许删光最后一个(providers 可为空)', async () => {
    await upsertProvider(file(), deepseekLike())
    const s = await removeProvider(file(), 'deepseek')
    expect(s).toEqual({ providers: [] })
    expect(await loadSettings(file())).toEqual({ providers: [] })
  })
})

describe('loadOrSeedDefault(首次启动引导)', () => {
  it('文件不存在 → 落 DeepSeek 默认模板并返回', async () => {
    const f = file('fresh.json')
    const s = await loadOrSeedDefault(f)
    expect(s).toEqual({ providers: defaultProviders() })
    expect(await loadSettings(f)).toEqual({ providers: defaultProviders() })
  })
  it('文件已存在但 providers 被用户清空 → 不自动回填', async () => {
    await saveSettings(file(), { providers: [] })
    const s = await loadOrSeedDefault(file())
    expect(s).toEqual({ providers: [] })
    expect(await loadSettings(file())).toEqual({ providers: [] })
  })
  it('文件已存在且有数据 → 原样返回(不覆盖)', async () => {
    const custom = deepseekLike({ id: 'x', name: '自定义', isDefault: true })
    await saveSettings(file(), { providers: [custom] })
    const s = await loadOrSeedDefault(file())
    expect(s).toEqual({ providers: [custom] })
  })
})

describe('并发写', () => {
  it('并发 save 串行化,文件内容为最后一次且可合法解析', async () => {
    const s1 = { providers: [deepseekLike({ id: 'a', name: '一', isDefault: true })] }
    const s2 = { providers: [deepseekLike({ id: 'a', name: '二', isDefault: true })] }
    await Promise.all([saveSettings(file(), s1), saveSettings(file(), s2)])
    expect(await loadSettings(file())).toEqual(s2)
  })
  it('并发 upsert 不丢数据(队列串行,两条都生效)', async () => {
    await Promise.all([
      upsertProvider(file(), deepseekLike({ id: '', name: '甲', isDefault: false })),
      upsertProvider(file(), deepseekLike({ id: '', name: '乙', isDefault: false }))
    ])
    const s = await loadSettings(file())
    // 默认 sort 按 UTF-16 码点:乙(U+4E59) < 甲(U+7532)
    expect(s.providers.map((p) => p.name).sort()).toEqual(['乙', '甲'])
  })
})

// ---- M2a Task 6:Key 掩码化 + 脱敏视图(settings:* IPC 出口不再带明文 apiKey) ----
describe('maskKey(掩码纯函数)', () => {
  it('空 key → 未设置', () => {
    expect(maskKey('')).toBe('未设置')
  })
  it('长度 ≤8 的短 key → 全掩码(不露出任何字符)', () => {
    expect(maskKey('short')).toBe('••••')
    expect(maskKey('sk-12')).toBe('••••')
    expect(maskKey('sk-1234')).toBe('••••')
  })
  it('长度 >8 且 sk- 开头 → 保留 sk- 前缀 + 掩码 + 末 4 位', () => {
    expect(maskKey('sk-abcdefghij')).toBe('sk-••••ghij')
    expect(maskKey('sk-1234567890123456')).toBe('sk-••••3456')
  })
  it('长度 >8 且无 sk- 前缀 → 纯掩码 + 末 4 位', () => {
    expect(maskKey('0123456789abcdef')).toBe('••••cdef')
  })
})

describe('toProviderInfo / toSettingsView(脱敏视图,绝无 apiKey 字段路径)', () => {
  it('有 key → hasKey:true + keyMasked 掩码(不露明文);无 key → hasKey:false + keyMasked 未设置', () => {
    const withKey = toProviderInfo(
      deepseekLike({ apiKey: 'sk-明文秘密-1234', name: 'DeepSeek 主', id: 'ds' })
    )
    expect(withKey).toEqual({
      id: 'ds',
      name: 'DeepSeek 主',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      hasKey: true,
      keyMasked: 'sk-••••1234',
      isDefault: true
    })
    expect(Object.keys(withKey)).not.toContain('apiKey')

    const shortKey = toProviderInfo(deepseekLike({ apiKey: 'k3', isDefault: false }))
    expect(shortKey).toEqual({
      id: 'deepseek',
      name: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      hasKey: true,
      keyMasked: '••••'
    })

    const noKey = toProviderInfo(deepseekLike({ apiKey: '' }))
    expect(noKey.hasKey).toBe(false)
    expect(noKey.keyMasked).toBe('未设置')
    expect(Object.keys(noKey)).not.toContain('apiKey')
  })
  it('toSettingsView:每项均为 ProviderInfo 形状,序列化结果不含任何明文 key 内容', () => {
    const secret = 'sk-topsecret-末尾9876'
    const s = {
      providers: [
        deepseekLike({ apiKey: secret }),
        deepseekLike({ id: 'x', name: '无 Key 家', isDefault: false, apiKey: '' })
      ]
    }
    const view = toSettingsView(s)
    expect(view.providers).toEqual([
      {
        id: 'deepseek',
        name: 'DeepSeek',
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-chat',
        hasKey: true,
        keyMasked: 'sk-••••9876',
        isDefault: true
      },
      {
        id: 'x',
        name: '无 Key 家',
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-chat',
        hasKey: false,
        keyMasked: '未设置'
      }
    ])
    expect(JSON.stringify(view)).not.toContain('topsecret')
    for (const p of view.providers) expect(Object.keys(p)).not.toContain('apiKey')
  })
})

describe('upsertProviderSafe(M2a Task 6:key 缺省/空串 = 保留旧值;返回脱敏视图)', () => {
  const patchOf = (
    over: Partial<{ id: string; name: string; baseUrl: string; model: string; key?: string }>
  ): { id: string; name: string; baseUrl: string; model: string; key?: string } => ({
    id: '',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    ...over
  })

  it('编辑既有服务商:key 省略 → 磁盘旧明文 Key 原样保留(渲染层留空不丢 Key)', async () => {
    await upsertProvider(file(), deepseekLike({ id: 'a', apiKey: 'sk-旧明文-0000' }))
    const view = await upsertProviderSafe(
      file(),
      patchOf({ id: 'a', name: 'A2', baseUrl: 'https://new.example.com', model: 'm2' })
    )
    // 返回的是脱敏视图:无明文
    expect(view.providers[0]).toMatchObject({
      id: 'a',
      name: 'A2',
      baseUrl: 'https://new.example.com',
      model: 'm2',
      hasKey: true,
      keyMasked: 'sk-••••0000',
      isDefault: true
    })
    expect(Object.keys(view.providers[0])).not.toContain('apiKey')
    // 磁盘明文仍在(按 id 合并保留)
    const onDisk = await loadSettings(file())
    expect(onDisk.providers).toHaveLength(1)
    expect(onDisk.providers[0].apiKey).toBe('sk-旧明文-0000')
    expect(onDisk.providers[0].isDefault).toBe(true) // 编辑不丢默认
  })

  it('编辑既有服务商:key 显式空串也保留旧值;填了新 key → 替换并落盘', async () => {
    await upsertProvider(file(), deepseekLike({ id: 'a', apiKey: 'sk-旧明文-0000' }))
    await upsertProviderSafe(file(), patchOf({ id: 'a', key: '' }))
    expect((await loadSettings(file())).providers[0].apiKey).toBe('sk-旧明文-0000')

    await upsertProviderSafe(file(), patchOf({ id: 'a', key: 'sk-新明文-1111' }))
    const s = await loadSettings(file())
    expect(s.providers[0].apiKey).toBe('sk-新明文-1111')
    expect(s.providers[0].name).toBe('DeepSeek')
  })

  it('编辑原本无 Key 的服务商:留空仍为无 Key(hasKey:false)', async () => {
    await upsertProvider(file(), deepseekLike({ id: 'a', apiKey: '' }))
    const view = await upsertProviderSafe(file(), patchOf({ id: 'a', name: 'A3' }))
    expect(view.providers[0].hasKey).toBe(false)
    expect(view.providers[0].keyMasked).toBe('未设置')
  })

  it('新增:空 id 自动分配 UUID;第一个自动成为默认(无 key 也允许,后续可补)', async () => {
    const view = await upsertProviderSafe(file(), patchOf({ name: '新家' }))
    expect(view.providers).toHaveLength(1)
    expect(view.providers[0].id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    )
    expect(view.providers[0].isDefault).toBe(true)
    expect(view.providers[0].hasKey).toBe(false)
    const onDisk = await loadSettings(file())
    expect(onDisk.providers[0].apiKey).toBe('')
    expect(onDisk.providers[0].isDefault).toBe(true)
  })

  it('新增:已有默认时新服务商不抢默认;填 key 落盘明文', async () => {
    await upsertProvider(file(), deepseekLike({ id: 'a', apiKey: 'sk-a-1111', isDefault: true }))
    const view = await upsertProviderSafe(
      file(),
      patchOf({ name: '备胎', baseUrl: 'https://b.example.com', key: 'sk-b-2222' })
    )
    expect(view.providers).toHaveLength(2)
    const added = view.providers.find((p) => p.name === '备胎')
    expect(added?.isDefault).toBeUndefined()
    expect(added?.hasKey).toBe(true)
    expect(view.providers.find((p) => p.id === 'a')?.isDefault).toBe(true)
    const onDisk = await loadSettings(file())
    expect(onDisk.providers.find((p) => p.name === '备胎')?.apiKey).toBe('sk-b-2222')
  })
})

// ---- M3 Task 4:发布配置(明文入盘 / 脱敏出 IPC;Token 语义与 M2a 的 key 一致) ----------
describe('发布配置:读写与脱敏视图', () => {
  const publishPatch = (over: Partial<PublishConfigPatch> = {}): PublishConfigPatch => ({ ...over })
  const PAT = 'ghp_abcdefghijklmnop1234'

  it('未配置过 → 缺省值(repoUrl 空 / 分支 main / 无 Token / 不自动发布 / 无目录覆盖)', async () => {
    const f = file('fresh.json')
    expect(await readPublishConfig(f)).toEqual(defaultPublishConfig())
    expect(await readPublishConfigView(f)).toEqual({
      repoUrl: '',
      branch: DEFAULT_PUBLISH_BRANCH,
      hasToken: false,
      tokenMasked: '未设置',
      autoPublish: false,
      publishDir: ''
    })
    expect(defaultPublishConfig().branch).toBe('main')
  })

  it('setPublishConfig:明文落盘 + 只回脱敏视图(无 token 字段,序列化不含明文)', async () => {
    const view = await setPublishConfig(
      file(),
      publishPatch({
        repoUrl: 'https://github.com/alice/novel.git',
        branch: 'gh-pages',
        token: PAT,
        autoPublish: true,
        publishDir: 'D:/发布'
      })
    )
    expect(view).toEqual({
      repoUrl: 'https://github.com/alice/novel.git',
      branch: 'gh-pages',
      hasToken: true,
      tokenMasked: '••••1234',
      autoPublish: true,
      publishDir: 'D:/发布'
    })
    expect(Object.keys(view)).not.toContain('token')
    expect(JSON.stringify(view)).not.toContain(PAT)

    // 磁盘上是明文(main 进程要拿它拼一次性推送 URL),且与 providers 域并存
    const onDisk = await loadSettings(file())
    expect(onDisk.publish?.token).toBe(PAT)
    expect(onDisk.publish?.repoUrl).toBe('https://github.com/alice/novel.git')
    expect(await readPublishConfig(file())).toMatchObject({ token: PAT, autoPublish: true })
  })

  it('Token 语义:省略/空串 = 保留旧明文;非空 = 替换(界面留空不丢 Token)', async () => {
    await setPublishConfig(file(), publishPatch({ repoUrl: 'https://github.com/a/b.git', token: PAT }))

    // 省略 token(只改其它字段)
    const v1 = await setPublishConfig(file(), publishPatch({ branch: 'main' }))
    expect(v1.hasToken).toBe(true)
    expect(v1.tokenMasked).toBe('••••1234')
    expect((await loadSettings(file())).publish?.token).toBe(PAT)

    // 显式空串(UI 留空保存)
    const v2 = await setPublishConfig(file(), publishPatch({ token: '' }))
    expect(v2.hasToken).toBe(true)
    expect((await loadSettings(file())).publish?.token).toBe(PAT)

    // 非空 = 替换
    const v3 = await setPublishConfig(file(), publishPatch({ token: 'ghp_new_token_9999' }))
    expect(v3.tokenMasked).toBe('••••9999')
    expect((await loadSettings(file())).publish?.token).toBe('ghp_new_token_9999')
  })

  it('省略字段保留旧值;显式空串可清空 repoUrl / publishDir;分支空串回落 main', async () => {
    await setPublishConfig(
      file(),
      publishPatch({ repoUrl: 'https://github.com/a/b.git', branch: 'dev', publishDir: 'D:/x' })
    )
    const v = await setPublishConfig(file(), publishPatch({ repoUrl: '', publishDir: '' }))
    expect(v.repoUrl).toBe('')
    expect(v.publishDir).toBe('')
    expect(v.branch).toBe('dev') // 省略 → 保留
    expect(v.autoPublish).toBe(false)

    const v2 = await setPublishConfig(file(), publishPatch({ branch: '  ' }))
    expect(v2.branch).toBe('main')
  })

  it('非法分支名 → 抛中文错误,不落盘(配置保持原样)', async () => {
    await setPublishConfig(file(), publishPatch({ branch: 'main' }))
    await expect(setPublishConfig(file(), publishPatch({ branch: 'bad branch' }))).rejects.toThrow(
      /分支名非法/
    )
    await expect(setPublishConfig(file(), publishPatch({ branch: '-x' }))).rejects.toThrow(/分支名非法/)
    expect((await loadSettings(file())).publish?.branch).toBe('main')
  })

  it('toPublishConfigView / normalizePublish:坏配置逐字段回落,分支非法回落 main', () => {
    const plain: PublishConfig = {
      repoUrl: '  https://github.com/a/b.git  ',
      branch: 'release/1.0',
      token: 'ghp_abcdefghijklmnop1234',
      autoPublish: true,
      publishDir: '  D:/pub  '
    }
    expect(toPublishConfigView(plain)).toEqual({
      repoUrl: 'https://github.com/a/b.git',
      branch: 'release/1.0',
      hasToken: true,
      tokenMasked: '••••1234',
      autoPublish: true,
      publishDir: 'D:/pub'
    })

    expect(normalizePublish(undefined)).toEqual(defaultPublishConfig())
    expect(normalizePublish('oops')).toEqual(defaultPublishConfig())
    expect(normalizePublish({ branch: 'bad branch', autoPublish: 'yes', repoUrl: 7 })).toEqual(
      defaultPublishConfig()
    )
    expect(normalizePublish({ branch: '  ' })).toMatchObject({ branch: 'main' })
    expect(normalizePublish({ autoPublish: true })).toMatchObject({ autoPublish: true })
  })

  it('磁盘上手改坏的发布域 → 读回来逐字段回落,不影响 provider 域', async () => {
    await saveSettings(file(), { providers: [deepseekLike()] })
    const raw = JSON.parse(await readFile(file(), 'utf8')) as Record<string, unknown>
    raw.publish = { repoUrl: 42, branch: 'bad branch', token: '  ', autoPublish: 'yes' }
    await writeFile(file(), JSON.stringify(raw, null, 2), 'utf8')
    expect(await readPublishConfig(file())).toEqual(defaultPublishConfig())
    expect((await loadSettings(file())).providers).toHaveLength(1)
  })
})

describe('发布配置与 provider 域互不丢数据(同一 settings.json)', () => {
  it('provider 增删改后发布配置原样保留', async () => {
    await setPublishConfig(
      file(),
      { repoUrl: 'https://github.com/a/b.git', token: 'ghp_keep_me_1234', autoPublish: true }
    )
    await upsertProvider(file(), deepseekLike({ id: 'a', name: 'A', apiKey: 'sk-a-1111' }))
    await upsertProviderSafe(file(), {
      id: '',
      name: '第二家',
      baseUrl: 'https://b.example.com',
      model: 'm',
      key: 'sk-b-2222'
    })
    await setDefault(file(), 'a')
    await removeProvider(file(), 'a')

    const s = await loadSettings(file())
    expect(s.providers.map((p) => p.name)).toEqual(['第二家'])
    expect(s.publish).toEqual({
      repoUrl: 'https://github.com/a/b.git',
      branch: 'main',
      token: 'ghp_keep_me_1234',
      autoPublish: true,
      publishDir: ''
    })
  })

  it('发布配置写入不丢 provider;settings:get 的脱敏视图里不出现发布域(仍是 SettingsView)', async () => {
    await upsertProvider(file(), deepseekLike({ id: 'a', apiKey: 'sk-a-1111' }))
    await setPublishConfig(file(), { repoUrl: 'https://github.com/a/b.git', token: 'ghp_x_1234' })
    expect((await loadSettings(file())).providers.map((p) => p.id)).toEqual(['a'])
    const view = toSettingsView(await loadSettings(file()))
    expect(Object.keys(view)).toEqual(['providers'])
    expect(JSON.stringify(view)).not.toContain('ghp_x_1234')
  })

  it('老 settings.json(只有 providers)读回来仍是 { providers },不凭空多出发布域', async () => {
    const legacy = { providers: [deepseekLike()] }
    await saveSettings(file(), legacy)
    const s = await loadSettings(file())
    expect(s).toEqual(legacy)
    expect('publish' in s).toBe(false)
    // 但按需读取时给全缺省值
    expect(await readPublishConfig(file())).toEqual(defaultPublishConfig())
  })

  it('loadOrSeedDefault:首次落盘也不写发布域(空配置按缺省读取)', async () => {
    const f = file('fresh.json')
    await loadOrSeedDefault(f)
    expect(await readPublishConfig(f)).toEqual(defaultPublishConfig())
    const raw = JSON.parse(await readFile(f, 'utf8')) as Record<string, unknown>
    expect(raw.publish).toBeUndefined()
  })

  it('Token 掩码口径与 maskKey 完全一致(含 sk- 前缀与短 Token)', () => {
    expect(maskKey('ghp_abcdefghijklmnop1234')).toBe('••••1234')
    expect(maskKey('sk-abcdefghij')).toBe('sk-••••ghij')
    expect(maskKey('short')).toBe('••••')
    expect(maskKey('')).toBe('未设置')
  })
})
