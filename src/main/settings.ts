// 本地设置存储(provider 管理):纯 Node 实现,禁止 import Electron。
//
// 设计说明:
// - apiKey 明文存储(设计决策,M1 只存本机 userData/settings.json,不做加密)。
// - M2a Task 6(Key 掩码化):明文域类型 ProviderConfig/Settings 自 shared/types 移入本文件,
//   仅供 main 进程内使用(磁盘读写/runner/engine/单测);IPC 边界只流通脱敏视图
//   ProviderInfo/SettingsView(无 apiKey 字段)—— 结构类型上保证渲染层拿不到明文 Key。
// - 同一实例内的并发写通过模块级 promise 队列串行化,避免写文件竞态;
//   upsertProvider / upsertProviderSafe / setDefault 这类"读-改-写"整体入队执行,天然不会互相覆盖丢数据。
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import type {
  ProviderInfo,
  ProviderUpsertInput,
  PublishConfigPatch,
  PublishConfigView,
  SettingsView
} from '../shared/types'
import { assertBranchName } from './publish/gitpublisher' // M3 Task 4:分支名即时校验(与 git 层同一口径)

// ---- 明文域类型(M2a Task 6 起私有于此):settings.json 的完整磁盘形状,含 apiKey ----
/** 单个服务商完整配置(明文;仅存本机文件与 main 进程内流通,不进任何 IPC 返回)。 */
export interface ProviderConfig {
  id: string
  name: string
  baseUrl: string
  model: string
  apiKey: string
  isDefault?: boolean
}

/**
 * 发布配置**明文**域(M3 Task 4;与 ProviderConfig 同法私有于此文件):
 * 只存本机 settings.json 与 main 进程内流通,IPC 边界只流通脱敏视图 PublishConfigView。
 */
export interface PublishConfig {
  /** 发布仓库 URL(origin;写进 `.git/config` 前一律剥凭据) */
  repoUrl: string
  /** 发布分支(缺省 main) */
  branch: string
  /** GitHub PAT(明文存本机;**只在推送时作为一次性 URL 使用,不落盘、不进日志**) */
  token: string
  /** 章节落盘后自动发布(节流 5 分钟;仅 meta.publish==='public' 生效) */
  autoPublish: boolean
  /** 发布工作目录根覆盖(空串 = 默认 userData/publish-work;每本书在其下建同名子目录) */
  publishDir: string
}

/** 发布分支缺省值(与 gitpublisher 的 WorkDirOptions.branch 口径一致)。 */
export const DEFAULT_PUBLISH_BRANCH = 'main'

/**
 * 自动更新配置(M4 Task 4):更新源仓库。**不是秘密**(就是公开的 owner/repo),
 * 故不像 provider 的 apiKey / 发布 token 那样需要脱敏视图 —— 但同样只在 main 进程读。
 */
export interface UpdateConfig {
  /** 更新源仓库:`owner/repo` 或 GitHub URL(空串 = 未配置 → 自动更新不启用) */
  repo: string
}

/**
 * settings.json 完整明文形状(loadSettings/saveSettings 的对象)。
 * `publish` / `update` 均为**可选**:老版本 settings.json(只有 providers)读回来仍是 `{ providers }`,
 * 不凭空多出别的域 —— 保证「读写往返逐字段相等」这一既有不变式不被破坏;
 * 真正需要它们的调用方用 `readPublishConfig` / `readUpdateRepo`(缺省补全)取。
 */
export interface Settings {
  providers: ProviderConfig[]
  publish?: PublishConfig
  /** 自动更新域(M4 Task 4;缺省不存在 —— 老文件不会被改写) */
  update?: UpdateConfig
}

/** 写入串行队列:保证同一进程内的写操作按调用顺序逐个执行(见文件头注释)。 */
let writeChain: Promise<unknown> = Promise.resolve()

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = writeChain.then(task)
  // 队列吞掉上一次失败,避免一条失败卡死后续所有写;调用方仍能拿到各自的结果。
  writeChain = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null
}

/** 一条发布配置的缺省值(未配置过时的对外视图口径;每次新对象)。 */
export function defaultPublishConfig(): PublishConfig {
  return {
    repoUrl: '',
    branch: DEFAULT_PUBLISH_BRANCH,
    token: '',
    autoPublish: false,
    publishDir: ''
  }
}

/**
 * 磁盘上任意 JSON → 发布配置(逐字段容错):缺字段/类型错一律回落缺省值,未知键丢弃。
 * `branch` 为空串回落 `main`;非法分支名(含空白/`-` 开头等)回落 `main` ——
 * 读到手工改坏的配置不该让整个设置读取失败(真正提交给 git 前还有 assertBranchName 兜底)。
 */
export function normalizePublish(raw: unknown): PublishConfig {
  const out = defaultPublishConfig()
  if (!isRecord(raw)) return out
  const { repoUrl, branch, token, autoPublish, publishDir } = raw
  if (typeof repoUrl === 'string') out.repoUrl = repoUrl.trim()
  if (typeof branch === 'string' && branch.trim() !== '') {
    try {
      out.branch = assertBranchName(branch)
    } catch {
      out.branch = DEFAULT_PUBLISH_BRANCH
    }
  }
  if (typeof token === 'string') out.token = token.trim()
  if (typeof autoPublish === 'boolean') out.autoPublish = autoPublish
  if (typeof publishDir === 'string') out.publishDir = publishDir.trim()
  return out
}

/** 把磁盘上任意 JSON 规整为合法 Settings:非对象/无 providers 数组 → 空;丢弃形状非法的条目。 */
function normalize(raw: unknown): Settings {
  // 三个域各自独立读取:任一个坏掉都不牵连另外两个(坏 providers 不该连累发布/更新配置)
  const publish = isRecord(raw) && raw.publish !== undefined ? normalizePublish(raw.publish) : null
  const update = isRecord(raw) && raw.update !== undefined ? normalizeUpdate(raw.update) : null
  const out: Settings = { providers: [] }
  if (isRecord(raw) && Array.isArray(raw.providers)) {
    for (const item of raw.providers) {
      if (!isRecord(item)) continue
      const { id, name, baseUrl, model, apiKey, isDefault } = item
      if (
        typeof id !== 'string' ||
        typeof name !== 'string' ||
        typeof baseUrl !== 'string' ||
        typeof model !== 'string' ||
        typeof apiKey !== 'string'
      ) {
        continue
      }
      const p: ProviderConfig = { id, name, baseUrl, model, apiKey }
      if (typeof isDefault === 'boolean') p.isDefault = isDefault
      out.providers.push(p)
    }
  }
  if (publish !== null) out.publish = publish
  if (update !== null) out.update = update
  return out
}

/** 读文件并容错:文件不存在 / 坏 JSON / 形状不对 → { providers: [] };其他 IO 错误原样抛出。 */
export async function loadSettings(file: string): Promise<Settings> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { providers: [] }
    throw err
  }
  try {
    return normalize(JSON.parse(text) as unknown)
  } catch {
    return { providers: [] }
  }
}

async function writeFileDirect(file: string, s: Settings): Promise<void> {
  await mkdir(dirname(file), { recursive: true }) // 保证目录存在
  await writeFile(file, JSON.stringify(s, null, 2), 'utf8')
}

/** 保存设置;写入入队串行,目录不存在会自动创建。 */
export async function saveSettings(file: string, s: Settings): Promise<void> {
  await enqueue(() => writeFileDirect(file, s))
}

/** 返回一条 DeepSeek 模板(每次新对象,调用方可安全修改)。 */
export function defaultProviders(): ProviderConfig[] {
  return [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      apiKey: '',
      isDefault: true
    }
  ]
}

/**
 * 覆盖或追加一个 provider 并落盘,返回最新 Settings(明文域内部函数;IPC 入口见
 * upsertProviderSafe —— 本函数保留给 main 进程内调用与单测播种,不做脱敏)。
 * - 传入的 id 已存在 → 原位覆盖;不存在 → 追加(空 id 自动分配 randomUUID)。
 * - 传入 isDefault: true → 其余 provider 的 isDefault 清掉,保证默认唯一。
 */
export async function upsertProvider(file: string, p: ProviderConfig): Promise<Settings> {
  return enqueue(async () => {
    const s = await loadSettings(file) // loadSettings 不入队,在队内读取即可保证读到最新
    const providers = s.providers.slice()
    const idx = p.id !== '' ? providers.findIndex((x) => x.id === p.id) : -1
    let next: ProviderConfig
    if (idx >= 0) {
      next = { ...p }
      providers[idx] = next
    } else {
      next = { ...p, id: p.id === '' ? randomUUID() : p.id }
      providers.push(next)
    }
    if (next.isDefault === true) {
      for (let i = 0; i < providers.length; i++) {
        if (providers[i] !== next && providers[i].isDefault === true) {
          providers[i] = { ...providers[i], isDefault: false }
        }
      }
    }
    const out: Settings = withProviders(s, providers)
    await writeFileDirect(file, out)
    return out
  })
}

/** 把指定 id 设为默认并清掉其余默认;未知 id 时原样返回不落盘。 */
export async function setDefault(file: string, id: string): Promise<Settings> {
  return enqueue(async () => {
    const s = await loadSettings(file)
    const idx = s.providers.findIndex((x) => x.id === id)
    if (idx < 0) return s
    const providers = s.providers.map((p, i) =>
      i === idx ? { ...p, isDefault: true } : p.isDefault === true ? { ...p, isDefault: false } : p
    )
    const out: Settings = withProviders(s, providers)
    await writeFileDirect(file, out)
    return out
  })
}

/**
 * 删除指定 id 的 provider 并落盘,返回最新 Settings。
 * - 未知 id:原样返回(不落盘)。
 * - 删除的是默认 provider 时,其余 provider 的 isDefault 原样保留(允许「无默认」,
 *   runner 无默认时退而取 providers[0];渲染层删除默认后通常会补设剩余第一条)。
 * - 允许删光(providers 可为空数组):此时 runner 会提示「请先在设置中配置 AI 服务商」。
 */
export async function removeProvider(file: string, id: string): Promise<Settings> {
  return enqueue(async () => {
    const s = await loadSettings(file)
    const idx = s.providers.findIndex((x) => x.id === id)
    if (idx < 0) return s
    const providers = s.providers.filter((_, i) => i !== idx)
    const out: Settings = withProviders(s, providers)
    await writeFileDirect(file, out)
    return out
  })
}

/**
 * settings:get 的首次启动引导(承接 Task 7 空态决策):
 * 设置文件不存在(= 从未落盘,首次运行)时写入 defaultProviders(DeepSeek 模板,空 Key)并返回;
 * 文件已存在时原样返回 —— 即使 providers 被用户清空(空数组)或文件损坏(容错为空),
 * 也不自动回填,尊重用户的「删除最后一个」操作(由渲染层空态引导重新添加)。
 */
export async function loadOrSeedDefault(file: string): Promise<Settings> {
  return enqueue(async () => {
    let text: string | null = null
    try {
      text = await readFile(file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') text = null
      else throw err
    }
    if (text !== null) {
      try {
        return normalize(JSON.parse(text) as unknown)
      } catch {
        return { providers: [] }
      }
    }
    const seeded: Settings = { providers: defaultProviders() }
    await writeFileDirect(file, seeded)
    return seeded
  })
}

// ---- M2a Task 6:Key 掩码 + 脱敏视图(settings:* IPC 的统一出口) --------------------
/**
 * Key 掩码纯函数(导出可单测):
 * - 空 key → '未设置';
 * - 长度 ≤8 的短 key → 全掩码 '••••'(不露出任何原始字符);
 * - 长度 >8 → 前缀按 scheme 提示:以 'sk-' 开头的 key 保留 'sk-',中段掩码 '••••',末 4 位可见;
 *   其余 key 无前缀,形如 '••••1234'。
 *   例:'sk-abc123456789' → 'sk-••••6789';'0123456789abcd' → '••••abcd'。
 */
export function maskKey(key: string): string {
  if (key === '') return '未设置'
  if (key.length <= 8) return '••••'
  const prefix = key.startsWith('sk-') ? 'sk-' : ''
  return `${prefix}••••${key.slice(-4)}`
}

/** 单条明文 provider → 脱敏 ProviderInfo(纯函数导出可单测;返回对象无 apiKey 字段)。 */
export function toProviderInfo(p: ProviderConfig): ProviderInfo {
  const info: ProviderInfo = {
    id: p.id,
    name: p.name,
    baseUrl: p.baseUrl,
    model: p.model,
    hasKey: p.apiKey !== '',
    keyMasked: maskKey(p.apiKey)
  }
  if (p.isDefault === true) info.isDefault = true
  return info
}

/** 明文 Settings → 脱敏 SettingsView:settings:* IPC 返回的统一包装(结构上不含 apiKey)。 */
export function toSettingsView(s: Settings): SettingsView {
  return { providers: s.providers.map(toProviderInfo) }
}

/**
 * IPC settings:upsert 的落盘入口(M2a Task 6:key 语义化 —— 输入为不含明文回传的补丁):
 * - 命中既有 id → 原位更新 name/baseUrl/model;key 省略或空串 → 按 id 保留磁盘旧明文 Key;
 *   key 非空 → 替换。isDefault 原样保留(不随补丁改动)。
 * - id 为空/未命中 → 新增:key 缺省落空串;列表为空或尚无默认时自动设为默认(维持
 *   「有服务商就有默认」的可见状态,等价旧渲染层新增时显式传 isDefault 的判定)。
 * 返回脱敏 SettingsView(渲染层直接以返回值刷新列表,拿不到明文)。
 */
export async function upsertProviderSafe(
  file: string,
  patch: ProviderUpsertInput
): Promise<SettingsView> {
  return enqueue(async () => {
    const s = await loadSettings(file)
    const providers = s.providers.slice()
    const idx = patch.id !== '' ? providers.findIndex((x) => x.id === patch.id) : -1
    if (idx >= 0) {
      const old = providers[idx]
      providers[idx] = {
        id: old.id,
        name: patch.name,
        baseUrl: patch.baseUrl,
        model: patch.model,
        apiKey: patch.key !== undefined && patch.key !== '' ? patch.key : old.apiKey,
        ...(old.isDefault === true ? { isDefault: true } : {})
      }
    } else {
      const hasDefault = providers.some((x) => x.isDefault === true)
      providers.push({
        id: patch.id === '' ? randomUUID() : patch.id,
        name: patch.name,
        baseUrl: patch.baseUrl,
        model: patch.model,
        apiKey: patch.key ?? '',
        ...(providers.length === 0 || !hasDefault ? { isDefault: true } : {})
      })
    }
    const out: Settings = withProviders(s, providers)
    await writeFileDirect(file, out)
    return toSettingsView(out)
  })
}

/**
 * 「读-改-写」的公共收尾:换掉 providers 但**原样保留发布配置与更新配置**。
 * 缺了这一步,任何一次 provider 编辑都会把 settings.json 里的其它域整个抹掉 ——
 * 三个域共用一个文件,必须彼此不丢数据。`s` 无对应键时不凭空添加(往返相等语义)。
 */
function withProviders(s: Settings, providers: ProviderConfig[]): Settings {
  const out: Settings = { providers }
  if (s.publish !== undefined) out.publish = s.publish
  if (s.update !== undefined) out.update = s.update
  return out
}

// ---- M3 Task 4:发布配置(明文入盘 / 脱敏出 IPC) ------------------------------------

/**
 * 读发布配置**明文**(main 进程内使用:发布编排要拿 Token 拼一次性推送 URL)。
 * 文件缺失 / 尚无发布域 / 手工改坏 → 逐字段回落缺省值(见 normalizePublish)。
 */
export async function readPublishConfig(file: string): Promise<PublishConfig> {
  return (await loadSettings(file)).publish ?? defaultPublishConfig()
}

/** 明文发布配置 → 脱敏视图(纯函数,可单测;返回对象无 token 字段,只有 hasToken/tokenMasked)。 */
export function toPublishConfigView(c: PublishConfig): PublishConfigView {
  return {
    // 字符串一律 trim:磁盘上的值本已归一,这里再兜一次手改过的 settings.json
    repoUrl: c.repoUrl.trim(),
    branch: c.branch.trim(),
    hasToken: c.token !== '',
    tokenMasked: maskKey(c.token),
    autoPublish: c.autoPublish === true,
    publishDir: c.publishDir.trim()
  }
}

/** publish:config:get:读取发布配置的脱敏视图(空 token → hasToken:false / '未设置')。 */
export async function readPublishConfigView(file: string): Promise<PublishConfigView> {
  return toPublishConfigView(await readPublishConfig(file))
}

/**
 * publish:config:set 的落盘入口(Token 语义化,与 settings:upsert 的 key 完全一致):
 * - token 省略或**空串 = 保留**磁盘旧明文 Token(UI 只显示掩码,留空即「不改」);
 *   显式非空 = 替换(想清空 Token 的调用方传空串 = 保留,故本版不提供「清空 Token」语义);
 * - repoUrl / publishDir 省略 → 保留旧值(按 trim 归一,空串合法 = 未配置);
 * - branch 省略 → 保留旧值;显式空串 → 回落 main;非法分支名 → 抛**中文**错误(assertBranchName);
 * - autoPublish 省略 → 保留旧值,必须显式传布尔才改。
 * 返回脱敏视图(渲染层直接以返回值刷新表单,拿不到明文 Token)。
 * 写入经模块级队列串行(与 provider 写同一队列),不会与 provider 编辑互相覆盖丢数据。
 */
export async function setPublishConfig(
  file: string,
  patch: PublishConfigPatch
): Promise<PublishConfigView> {
  return enqueue(async () => {
    const s = await loadSettings(file)
    const old = s.publish ?? defaultPublishConfig()
    const branchRaw = patch.branch !== undefined ? patch.branch.trim() : old.branch
    const next: PublishConfig = {
      repoUrl: patch.repoUrl !== undefined ? patch.repoUrl.trim() : old.repoUrl,
      branch: branchRaw === '' ? DEFAULT_PUBLISH_BRANCH : assertBranchName(branchRaw),
      token:
        patch.token !== undefined && patch.token.trim() !== '' ? patch.token.trim() : old.token,
      autoPublish: patch.autoPublish !== undefined ? patch.autoPublish === true : old.autoPublish,
      publishDir: patch.publishDir !== undefined ? patch.publishDir.trim() : old.publishDir
    }
    const out: Settings = { ...s, publish: next }
    await writeFileDirect(file, out)
    return toPublishConfigView(next)
  })
}

// ---- M4 Task 4:自动更新配置(更新源仓库;非密信息,无需脱敏视图) -----------------------

/** 更新配置缺省值(未配置 → 空串 = 自动更新不启用)。每次返回新对象。 */
export function defaultUpdateConfig(): UpdateConfig {
  return { repo: '' }
}

/**
 * 磁盘上的任意 JSON → 更新配置(逐字段容错):非对象 → 缺省值;repo 非字符串 → 空串;
 * 字符串 trim(避免手改出前后空格导致解析失败)。**不做格式校验** ——
 * 格式判定只有一处(`updater.parseRepoSpec`),这里越俎代庖会造成两套口径。
 */
export function normalizeUpdate(raw: unknown): UpdateConfig {
  const out = defaultUpdateConfig()
  if (!isRecord(raw)) return out
  if (typeof raw.repo === 'string') out.repo = raw.repo.trim()
  return out
}

/**
 * 读更新源仓库(`settings.json` 的 `update.repo`):文件缺失 / 无该域 / 手工改坏 → 空串。
 * 供 main/updaterRuntime 在启动时取用(环境变量 `MOHE_UPDATE_REPO` 优先级更高)。
 */
export async function readUpdateRepo(file: string): Promise<string> {
  return (await loadSettings(file)).update?.repo ?? ''
}
