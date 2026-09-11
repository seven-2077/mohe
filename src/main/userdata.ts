// M4 Task 1 ②③:改名「墨河」后的数据目录**零丢失**策略 + 一次性迁移工具。
//
// 背景:改名(package.json `productName: AI写作助手` → `墨河`)会让 `app.getPath('userData')`
// 从 `%APPDATA%\AI写作助手` 变成 `%APPDATA%\墨河` —— 而用户既有的书库(`书库/`)、`settings.json`
// (含 API Key)、`ai-audit.jsonl`、`.search/index.sqlite` **全在旧目录里**。若不做处理,应用改名后
// 会"看不到"自己的数据(M4 硬约束:改名不得导致既有书库/设置消失)。
//
// 策略:
//   1) **启动最早处**决策(appDataDir 下的存在性判定,纯函数),然后 `app.setPath`:
//      旧目录存在 → **沿用旧目录**(零风险,永不搬动用户数据;日志标注「沿用既有数据目录」);
//      旧目录不存在 → 用新目录(上次迁移完成 / 首次安装);
//   2) 迁移是**用户显式动作**(设置里点按钮,带确认):复制(不删旧)→ 校验关键文件 → 旧目录
//      改名为 `<旧>.bak-{YYYYMMDD-HHmmss}`(备份保留);任一步失败 → 回滚(删掉复制出来的新目录),
//      旧目录原样保留,返回中文错误。旧目录**永不删除**。
//
// 三个防"数据消失"的细节(见对应注释与单测):
//   a) **「已采纳」标记**:迁移成功后在**新目录**写 `.mohe-adopted.json`。下次启动即使用户目录里
//      又冒出一个 `<appData>/AI写作助手`(改名后仍在运行的 Chromium 会把缓存写回旧路径),
//      也仍然选新目录 —— 否则会"沿用"那个残留空目录 = 用户看到空书库;
//   b) **迁移后立刻把本进程的 userData/sessionData 指到新目录**(调用方 app:migrateData 做):
//      迁移与重启之间的写作/保存都落新目录,不会写进旧路径而丢失;
//   c) **迁移静默期**(评审 P1 修复,见 ./migrationGate):迁移全程持有闸门,写类 IPC 一律被中文
//      拒绝,并在进入静默期时等待在途写结束 —— 否则"复制"与"旧目录改名"之间的一次保存只会落进
//      随后的 `.bak`,用户下次启动看不到。
//
// 本文件零 Electron 依赖(路径与 io 全部注入),故决策矩阵、校验与失败回滚都能在临时目录上单测。

import { existsSync } from 'node:fs'
import { cp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { UserDataDirReason } from '../shared/types'
import { CHAPTER_DIR_NAME, listBooks } from './domain/library'
import {
  PLAN_DIR,
  PREF_NAME as PREFERENCES_FILE_NAME,
  STATE_NAME as STATE_FILE_NAME
} from './director/planfiles'
import type { MigrationGate } from './migrationGate'
import { MIGRATION_ALREADY_RUNNING_ERROR, dataMigrationGate } from './migrationGate'
import { timestampOf } from './publish/privatePack' // 复用既有时间戳口径 YYYYMMDD-HHmmss(不新造第三份)

/** 改名前的数据目录名(M0–M3 一直沿用):`%APPDATA%\AI写作助手` */
export const LEGACY_USER_DATA_DIR_NAME = 'AI写作助手'
/** 改名后的数据目录名(= package.json productName):`%APPDATA%\墨河` */
export const NEW_USER_DATA_DIR_NAME = '墨河'
/** 迁移后写进**新目录**的「已采纳」标记(存在即表示新目录已被正式采用,不再回退旧目录) */
export const MIGRATION_MARKER_FILE = '.mohe-adopted.json'
/** 校验口径涉及的固定文件名/目录名(全部取自各自的**唯一来源**模块,不再本地重抄字面量) */
export const SETTINGS_FILE_NAME = 'settings.json'
export const LIBRARY_DIR_NAME = '书库'
/** 章节目录名(来源 domain/library)与导演侧车(`_plan/状态.json` / `_plan/偏好.md`,来源 director/planfiles) */
export { CHAPTER_DIR_NAME, PLAN_DIR, PREFERENCES_FILE_NAME, STATE_FILE_NAME }

/** 章节正文内容抽样数量上限(章节是唯一的大文件,故抽样;见 verifyUserDataCopy 注释)。 */
export const CHAPTER_CONTENT_SAMPLE_LIMIT = 3

/** 数据目录决策(纯数据;由调用方 app.setPath('userData', dir))。 */
export interface UserDataDecision {
  /** 选用的数据目录绝对路径 */
  dir: string
  /** 决策原因(migrated = 新目录已被采纳;UI/日志据此措辞) */
  reason: UserDataDirReason
  /** 改名前的旧目录路径 */
  legacyDir: string
  /** 改名后的新目录路径 */
  newDir: string
  /** 是否提供「迁移到新目录」动作(旧目录存在 且 新目录尚未被占用) */
  canMigrate: boolean
  /** 旧目录当前是否存在(如实报告,供日志/UI 提示"旧目录残留") */
  legacyExists: boolean
  /** 新目录当前是否存在 */
  newExists: boolean
}

/**
 * 数据目录决策(纯函数):输入 appData 根 + 存在性判定,输出选用目录与原因。
 * 判定顺序(前一条命中即返回):
 *   ① 新目录存在且带「已采纳」标记(迁移完成过)→ 用新目录(reason 'migrated');
 *   ② 旧目录存在 → **沿用旧目录**(零风险),新目录未被占用时提供迁移(reason 'legacy-exists');
 *   ③ 新目录存在 → 用新目录('new-exists');
 *   ④ 都不存在 → 用新目录(首次安装,'fresh-install')。
 * 存在性判定注入(exists),决策矩阵 4 种组合 + 标记覆盖均可脱离文件系统单测。
 */
export function resolveUserDataDir(input: {
  /** `app.getPath('appData')`(Windows:%APPDATA%;macOS:~/Library/Application Support) */
  appDataDir: string
  /** 目录存在性判定(默认真实文件系统 existsSync) */
  exists?: (path: string) => boolean
  /** 旧目录名(默认 LEGACY_USER_DATA_DIR_NAME;仅测试/特殊场景覆盖) */
  legacyName?: string
  /** 新目录名(默认 NEW_USER_DATA_DIR_NAME) */
  newName?: string
}): UserDataDecision {
  const exists = input.exists ?? existsSync
  const legacyName = input.legacyName ?? LEGACY_USER_DATA_DIR_NAME
  const newName = input.newName ?? NEW_USER_DATA_DIR_NAME
  const legacyDir = join(input.appDataDir, legacyName)
  const newDir = join(input.appDataDir, newName)

  const legacyExists = exists(legacyDir)
  const newExists = exists(newDir)
  // ① 已采纳标记:新目录是被正式迁移采用过的 → 旧路径再出现(残留)也不回退,见文件头 (a)
  const adopted = newExists && exists(join(newDir, MIGRATION_MARKER_FILE))

  const base = { legacyDir, newDir, legacyExists, newExists }
  if (adopted) {
    return { ...base, dir: newDir, reason: 'migrated', canMigrate: false }
  }
  // ② 旧目录存在 → 沿用(改名后第一次启动的常态;书库/设置/账本原地不动)
  if (legacyExists) {
    return { ...base, dir: legacyDir, reason: 'legacy-exists', canMigrate: !newExists }
  }
  if (newExists) {
    return { ...base, dir: newDir, reason: 'new-exists', canMigrate: false }
  }
  // ④ 首次安装
  return { ...base, dir: newDir, reason: 'fresh-install', canMigrate: false }
}

// ---------------------------------------------------------------------------
// 迁移
// ---------------------------------------------------------------------------

/** 校验用得到的最小书籍形状(domain/library 的 BookMeta 结构兼容;只用到 id)。 */
export interface VerifiableBook {
  id: string
}

/** 迁移用到的 io(全部注入:单测可在临时目录上模拟"复制中途失败/校验失败/重命名失败")。 */
export interface MigrationIo {
  exists: (path: string) => boolean
  /** 递归复制目录(不删源;保留 mtime) */
  copyDir: (src: string, dest: string) => Promise<void>
  /** 递归删除目录(回滚用;不存在也成功) */
  removeDir: (dir: string) => Promise<void>
  renameDir: (from: string, to: string) => Promise<void>
  readFile: (file: string) => Promise<Buffer>
  writeFile: (file: string, text: string) => Promise<void>
  /** 列出书库根下的书(校验用;默认 domain/library.listBooks) */
  listBooks: (libraryRoot: string) => Promise<readonly VerifiableBook[]>
  /** 列出某书 `章节/` 下的章节文件名(校验用;目录不存在/读失败 → 空数组) */
  listChapterFiles: (libraryRoot: string, bookId: string) => Promise<readonly string[]>
}

/** 默认真实文件系统实现。 */
export const nodeMigrationIo: MigrationIo = {
  exists: (path) => existsSync(path),
  copyDir: async (src, dest) => {
    // preserveTimestamps:书库章节按 mtime 展示/排序,复制后不该"看起来全被改过"
    await cp(src, dest, { recursive: true, preserveTimestamps: true })
  },
  removeDir: async (dir) => {
    await rm(dir, { recursive: true, force: true })
  },
  renameDir: async (from, to) => {
    await rename(from, to)
  },
  readFile: (file) => readFile(file),
  writeFile: (file, text) => writeFile(file, text, 'utf8'),
  listBooks: (libraryRoot) => listBooks(libraryRoot),
  listChapterFiles: async (libraryRoot, bookId) => {
    try {
      const names = await readdir(join(libraryRoot, bookId, CHAPTER_DIR_NAME))
      return names.filter((n) => n.endsWith('.md')).sort()
    } catch {
      return [] // 目录不存在/不可读:按"没有章节"处理,由另一侧的存在性判定报错
    }
  }
}

/**
 * 校验抽样:从有序清单里取 ≤max 个**均匀分布**的样本(首 / 中 / 尾;数量 ≤max 时全取)。
 * 纯函数,单独导出便于单测。为什么抽样而不是全量:章节正文是唯一的大文件(单章数十 KB),
 * 全量逐字节比对会把迁移耗时放大成"读两遍全部正文";首/中/尾三个样本已能抓住"整段复制缺失/
 * 内容错位"这类系统性问题,真正的兜底是**迁移静默期**(迁移期间根本不接受新的写入)。
 */
export function pickSamples<T>(
  items: readonly T[],
  max: number = CHAPTER_CONTENT_SAMPLE_LIMIT
): T[] {
  if (max <= 0 || items.length === 0) return []
  if (max === 1) return [items[0]]
  if (items.length <= max) return [...items]
  const out: T[] = []
  for (let i = 0; i < max; i++) {
    const picked = items[Math.round((i * (items.length - 1)) / (max - 1))]
    if (!out.includes(picked)) out.push(picked)
  }
  return out
}

/**
 * 备份目录名:`.bak-{YYYYMMDD-HHmmss}`,若已被占用则追加序号 `-2` / `-3`…
 *
 * 为什么要序号(评审顺手项):同一秒内重复迁移、或上一次迁移留下的备份恰好在同一秒时,
 * 直接 rename 到**已存在**的目录在 Windows 上会失败(触发回滚),在部分平台甚至会覆盖空目录 ——
 * 序号保证"备份永不覆盖备份"。纯函数(存在性判定注入),可在临时目录上单测。
 */
export function uniqueBackupDir(
  legacyDir: string,
  stamp: string,
  exists: (path: string) => boolean,
  maxSeq = 999
): string {
  const base = `${legacyDir}.bak-${stamp}`
  if (!exists(base)) return base
  for (let seq = 2; seq <= maxSeq; seq++) {
    const candidate = `${base}-${seq}`
    if (!exists(candidate)) return candidate
  }
  // 理论不可达(同一秒内 999 份同名备份):退化为毫秒时间戳 + 递增序号,同样不会覆盖既有目录
  for (let i = 0; i < 1000; i++) {
    const candidate = `${base}-${Date.now()}-${i}`
    if (!exists(candidate)) return candidate
  }
  return `${base}-${Date.now()}`
}

/**
 * 迁移校验结果:成功携带证据(书库本数 / settings.json 字节数),失败为中文错误。
 */
export type VerifyResult =
  { ok: true; books: number; settingsBytes: number } | { ok: false; error: string }

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * 逐字节比对两个文件(label 用于中文错误定位)。
 * 返回中文错误(任一读失败 / 内容不等)或 null(相等)。
 */
async function compareFile(
  legacyFile: string,
  newFile: string,
  io: MigrationIo,
  label: string
): Promise<string | null> {
  let expected: Buffer
  let actual: Buffer
  try {
    expected = await io.readFile(legacyFile)
  } catch (err) {
    return `${label} 校验失败:读取原文件出错(${errorText(err)})`
  }
  try {
    actual = await io.readFile(newFile)
  } catch (err) {
    return `${label} 校验失败:新目录中读取失败或文件缺失(${errorText(err)})`
  }
  if (!expected.equals(actual)) {
    return `${label} 校验失败:新旧内容不一致(逐字节比较未通过)`
  }
  return null
}

/** 旧侧存在才比对(不存在 = 本来就没有,跳过该项);新侧缺失/内容不同 → 中文错误。 */
async function compareFileIfExists(
  legacyFile: string,
  newFile: string,
  io: MigrationIo,
  label: string
): Promise<string | null> {
  if (!io.exists(legacyFile)) return null
  if (!io.exists(newFile)) return `${label} 校验失败:新目录缺少该文件`
  return compareFile(legacyFile, newFile, io, label)
}

/**
 * 书库**内容**校验(M4 Task 1 ⑤ 评审 P1:校验加强)。
 *
 * 口径(全部只读,不改动任何目录):
 *   ① 书籍 id 集合两侧一致(本数相同只说明"数量",不说明是同一批书);
 *   ② 每本书的**章节文件名清单**两侧一致(成本是一次 readdir;能抓住"迁移期间新建的章只落在旧目录"
 *      这类问题 —— 也是静默期之外的第二道保险);
 *   ③ **抽样比对章节正文**:全部章节文件按相对路径排序后均匀取 ≤3 个(首/中/尾),逐字节相等;
 *   ④ 导演侧车 `_plan/状态.json` 与 `_plan/偏好.md`:**凡旧目录有的一律全比**(体积小,且是导演
 *      进度/总编偏好这类"一旦落后就再也对不上"的真值)。**没有**该文件则跳过(不因"本来就没有"失败)。
 *
 * 不参与强校验的(报告如实说明):`.search/index.sqlite` 是**派生数据**(删掉后查询前自动重建)、
 * `ai-audit.jsonl` 是**可丢的账本**,两者都不进校验口径(复制仍会一并搬过去)。
 * 返回 null = 通过;否则中文错误。
 */
async function verifyLibraryContent(
  legacyLibrary: string,
  newLibrary: string,
  io: MigrationIo,
  before: readonly VerifiableBook[],
  after: readonly VerifiableBook[]
): Promise<string | null> {
  const legacyIds = before.map((b) => b.id).sort()
  const newIds = after.map((b) => b.id).sort()
  if (legacyIds.join('\n') !== newIds.join('\n')) {
    return (
      `书库校验失败:新旧书库的书籍不一致(原:${legacyIds.join('、') === '' ? '无' : legacyIds.join('、')};` +
      `新:${newIds.join('、') === '' ? '无' : newIds.join('、')})`
    )
  }

  // ② 章节文件名清单 + ③ 抽样样本(相对路径,排序后取首/中/尾)
  const chapterRels: string[] = []
  for (const book of after) {
    const legacyFiles = [...(await io.listChapterFiles(legacyLibrary, book.id))]
    const newFiles = [...(await io.listChapterFiles(newLibrary, book.id))]
    if (legacyFiles.join('\n') !== newFiles.join('\n')) {
      return (
        `书库校验失败:《${book.id}》的章节清单不一致(原 ${legacyFiles.length} 个:${legacyFiles.join('、')};` +
        `新 ${newFiles.length} 个:${newFiles.join('、')})`
      )
    }
    for (const name of newFiles) {
      chapterRels.push(join(book.id, CHAPTER_DIR_NAME, name))
    }
  }
  chapterRels.sort()
  for (const rel of pickSamples(chapterRels)) {
    const mismatch = await compareFile(
      join(legacyLibrary, rel),
      join(newLibrary, rel),
      io,
      `章节文件 ${rel}`
    )
    if (mismatch !== null) return mismatch
  }

  // ④ 导演侧车:状态.json / 偏好.md(旧侧存在则全比)
  for (const book of after) {
    for (const name of [STATE_FILE_NAME, PREFERENCES_FILE_NAME]) {
      const rel = join(book.id, PLAN_DIR, name)
      const mismatch = await compareFileIfExists(
        join(legacyLibrary, rel),
        join(newLibrary, rel),
        io,
        `${PLAN_DIR}/${name}(${book.id})`
      )
      if (mismatch !== null) return mismatch
    }
  }
  return null
}

/**
 * 校验复制结果(关键文件口径,M4 Task 1 ③;内容口径见 Task 1 ⑤ 评审 P1 加强):
 * - `settings.json`:旧目录若存在 → 新目录必须有且**逐字节相等**(含 API Key,不许有一点差异);
 * - `书库`:旧目录若存在 → 新目录必须有;`listBooks` 本数一致 + 书籍 id 一致 + 每本书章节清单一致
 *   + 抽样 3 个章节正文逐字节相等 + 每本书 `_plan/状态.json`、`_plan/偏好.md`(存在则)逐字节相等;
 * - 旧目录本身缺该文件/目录 → 跳过该项(不因"本来就没有"而失败),books/settingsBytes 记 0。
 * 只读,不改动任何目录。
 */
export async function verifyUserDataCopy(
  legacyDir: string,
  newDir: string,
  io: MigrationIo = nodeMigrationIo
): Promise<VerifyResult> {
  let settingsBytes = 0
  let books = 0

  const legacySettings = join(legacyDir, SETTINGS_FILE_NAME)
  if (io.exists(legacySettings)) {
    let expected: Buffer
    try {
      expected = await io.readFile(legacySettings)
    } catch (err) {
      return { ok: false, error: `设置文件校验失败:读取原文件出错(${errorText(err)})` }
    }
    const target = join(newDir, SETTINGS_FILE_NAME)
    if (!io.exists(target)) {
      return {
        ok: false,
        error: `设置文件校验失败:新目录缺少 ${SETTINGS_FILE_NAME}(API Key 等配置会丢失)`
      }
    }
    let actual: Buffer
    try {
      actual = await io.readFile(target)
    } catch (err) {
      return { ok: false, error: `设置文件校验失败:读取新文件出错(${errorText(err)})` }
    }
    if (!expected.equals(actual)) {
      return {
        ok: false,
        error: `设置文件校验失败:新旧 ${SETTINGS_FILE_NAME} 内容不一致(逐字节比较未通过)`
      }
    }
    settingsBytes = expected.byteLength
  }

  const legacyLibrary = join(legacyDir, LIBRARY_DIR_NAME)
  if (io.exists(legacyLibrary)) {
    const targetLibrary = join(newDir, LIBRARY_DIR_NAME)
    if (!io.exists(targetLibrary)) {
      return {
        ok: false,
        error: `书库校验失败:新目录缺少「${LIBRARY_DIR_NAME}」目录`
      }
    }
    let before: readonly VerifiableBook[]
    let after: readonly VerifiableBook[]
    try {
      before = await io.listBooks(legacyLibrary)
    } catch (err) {
      return { ok: false, error: `书库校验失败:读取原书库出错(${errorText(err)})` }
    }
    try {
      after = await io.listBooks(targetLibrary)
    } catch (err) {
      return { ok: false, error: `书库校验失败:读取新书库出错(${errorText(err)})` }
    }
    if (before.length !== after.length) {
      return {
        ok: false,
        error: `书库校验失败:原书库 ${before.length} 本,新目录 ${after.length} 本,数量不一致`
      }
    }
    books = after.length
    // 内容加强:书籍 id / 章节清单 / 章节正文抽样 / 导演侧车(任一不一致 → 中文错误 → 调用方回滚)
    const contentError = await verifyLibraryContent(legacyLibrary, targetLibrary, io, before, after)
    if (contentError !== null) {
      return { ok: false, error: contentError }
    }
  }

  return { ok: true, books, settingsBytes }
}

/** 迁移结果:成功携带新目录、旧目录的备份路径与校验证据;失败为中文错误(旧目录原样保留)。 */
export type MigrationResult =
  | {
      ok: true
      /** 已迁入的新目录(下次启动即用它) */
      newDir: string
      /** 旧目录改名后的备份路径(`<旧目录>.bak-{YYYYMMDD-HHmmss}`,原数据原样保留) */
      backupDir: string
      /** 校验通过的书库本数 */
      books: number
      /** 校验通过的 settings.json 字节数(旧目录没有该文件 → 0) */
      settingsBytes: number
    }
  | { ok: false; error: string }

/** 失败文案:回滚成功/失败两种收尾,都强调"原数据未改动"。 */
function failureText(cause: string, rollbackError: string | null, newDir: string): string {
  if (rollbackError === null) {
    return `迁移失败(已回滚,原数据未改动):${cause}`
  }
  return `迁移失败且回滚未完成:${cause};原数据目录未改动,请手工删除新目录 ${newDir}(回滚失败原因:${rollbackError})`
}

/**
 * 一次性迁移:旧目录 → 新目录(零丢失,失败可回滚)。
 *
 * 步骤与不变式:
 *   0) **进入迁移静默期**(`gate.begin()`):此后一切写类 IPC 都被中文拒绝,且 begin 会等待在途写
 *      结束(见 main/migrationGate.ts)—— 否则"复制 → 改名"之间的一次保存只会落进随后的 `.bak`;
 *   1) 守卫:旧目录必须存在(否则中文拒绝);新目录**必须不存在**(不允许覆盖/合并已占用目录,
 *      回滚才可能是可判定的"删掉我们刚建的东西");
 *   2) 递归复制(`io.copyDir`,不删旧);
 *   3) 校验关键文件与内容(`verifyUserDataCopy`)——settings.json 逐字节 + 书库本数/书籍 id/章节
 *      清单一致 + 抽样 3 个章节正文 + `_plan/状态.json`、`_plan/偏好.md`(存在则逐字节);
 *   4) 在**新目录**写「已采纳」标记(先写标记再改名:即使此刻进程被杀,下次启动也不会回退到残留旧目录);
 *   5) 旧目录改名为 `<旧>.bak-{YYYYMMDD-HHmmss}`(同名已存在则追加 `-2`/`-3`…,备份永不覆盖备份)。
 *   任一步失败(2/3/4/5)→ 回滚:删除新目录(含标记与部分复制内容),旧目录原样保留,返回中文错误。
 *   回滚自身失败 → 仍返回中文错误并给出新目录路径要求手工清理(旧目录依旧不动)。
 *   **无论成功、失败还是意外抛错,静默期都在 finally 中退出**(否则写操作会被永久拒死)。
 *
 * 调用方(app:migrateData)成功后应把本进程的 userData/sessionData 指到新目录并提示用户重启,
 * 见文件头 (b)。
 */
export async function migrateUserDataToNewDir(opts: {
  legacyDir: string
  newDir: string
  /** io 注入(默认真实文件系统) */
  io?: MigrationIo
  /** 备份目录名里的时间戳(毫秒;默认当前时间;测试注入固定值) */
  nowMs?: number
  /** 静默期闸门(默认进程级单例 dataMigrationGate;测试可注入独立实例) */
  gate?: MigrationGate
  /** 进入静默期时等待在途写结束的上限(毫秒;见 migrationGate.DEFAULT_DRAIN_TIMEOUT_MS) */
  drainTimeoutMs?: number
}): Promise<MigrationResult> {
  const io = opts.io ?? nodeMigrationIo
  const gate = opts.gate ?? dataMigrationGate
  const { legacyDir, newDir } = opts

  if (!io.exists(legacyDir)) {
    return { ok: false, error: `既有数据目录不存在,无法迁移:${legacyDir}` }
  }
  if (io.exists(newDir)) {
    return {
      ok: false,
      error: `目标目录已存在,迁移中止(不覆盖、不合并):${newDir}`
    }
  }

  // 0) 静默期:先置位(新写操作从此被拒)并等在途写结束,再开始复制
  const release = await gate.begin({ drainTimeoutMs: opts.drainTimeoutMs })
  if (release === null) {
    return { ok: false, error: MIGRATION_ALREADY_RUNNING_ERROR }
  }
  try {
    return await runMigration(io, legacyDir, newDir, opts.nowMs ?? Date.now())
  } finally {
    release()
  }
}

/** 迁移主体(静默期内执行;所有出口都由调用方 finally 统一释放静默期)。 */
async function runMigration(
  io: MigrationIo,
  legacyDir: string,
  newDir: string,
  nowMs: number
): Promise<MigrationResult> {
  // 备份目录名防碰撞:同名已存在则追加序号(见 uniqueBackupDir)
  const backupDir = uniqueBackupDir(legacyDir, timestampOf(nowMs), (p) => io.exists(p))

  /** 回滚:删除本次复制出来的新目录;返回失败原因(成功回滚返回 null)。 */
  const rollback = async (): Promise<string | null> => {
    try {
      await io.removeDir(newDir)
      return null
    } catch (err) {
      return errorText(err)
    }
  }

  // ② 复制
  try {
    await io.copyDir(legacyDir, newDir)
  } catch (err) {
    return { ok: false, error: failureText(`复制失败:${errorText(err)}`, await rollback(), newDir) }
  }

  // ③ 校验关键文件与内容
  const verified = await verifyUserDataCopy(legacyDir, newDir, io)
  if (!verified.ok) {
    return { ok: false, error: failureText(verified.error, await rollback(), newDir) }
  }

  // ④ 「已采纳」标记(先写标记、后改名,保证任何时刻被杀都不回退到残留旧目录)
  const marker = {
    adoptedAt: new Date().toISOString(),
    from: legacyDir,
    backupDir,
    books: verified.books,
    settingsBytes: verified.settingsBytes
  }
  try {
    await io.writeFile(join(newDir, MIGRATION_MARKER_FILE), JSON.stringify(marker, null, 2))
  } catch (err) {
    return {
      ok: false,
      error: failureText(`写迁移标记失败:${errorText(err)}`, await rollback(), newDir)
    }
  }

  // ⑤ 旧目录改名备份(不删除)
  try {
    await io.renameDir(legacyDir, backupDir)
  } catch (err) {
    return {
      ok: false,
      error: failureText(
        `旧目录备份失败(未能改名为 ${backupDir}):${errorText(err)}`,
        await rollback(),
        newDir
      )
    }
  }

  return {
    ok: true,
    newDir,
    backupDir,
    books: verified.books,
    settingsBytes: verified.settingsBytes
  }
}
