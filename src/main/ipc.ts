import { BrowserWindow, app, ipcMain, shell, dialog } from 'electron'
import type { WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { dirname } from 'node:path'
import {
  createBook,
  createChapter,
  deleteBook,
  deleteChapter,
  forceSnapshot,
  listBooks,
  listChapters,
  listSnapshots,
  readBook,
  readChapter,
  renameChapter,
  restoreSnapshot,
  saveChapter,
  updateBookMeta
} from './domain/library'
import { streamChat } from './ai/provider'
import { runAi, testConnectionById } from './ai/runner'
import type { AiRunRequest } from './ai/runner'
import {
  loadOrSeedDefault,
  readPublishConfig,
  readPublishConfigView,
  removeProvider,
  setDefault,
  setPublishConfig,
  toSettingsView,
  upsertProviderSafe
} from './settings'
import { createSetting, listSettings, removeSetting, updateSetting } from './domain/settingstore' // M2b Task 3:角色/世界观设定文档 CRUD(setting:* 四通道)
import type {
  ProviderUpsertInput,
  PublishConfigPatch,
  SearchQueryOptions,
  SettingPatch
} from '../shared/types'
import { Director } from './director/engine'
import type { ReviewInput } from './director/engine'
import type { MenuCard } from './director/parse'
import type { ChapterPlan, PlanDoc } from './director/planfiles'
import { readPlan, readPreferences, readSummary } from './director/planfiles'
import { collectSettingInjection } from './director/settingSection'
import type { 写作档位 } from './director/planfiles'
import { readAudit, recordAudit } from './quality/audit' // M2a Task 4:账本读取(audit:list)
import { qualityChatFromSettings } from './quality/chat' // M2a Task 7:质检 summary/consistency 的 chat 组装(mock:// 分流可单测)
import { analyze } from './quality/deai' // M2a Task 7:去 AI 味确定性评分(纯函数)
import { summarizeChapter } from './quality/summary' // M2a Task 7:章节摘要(生成并落盘)
import { checkConsistency } from './quality/consistency' // M2a Task 7:一致性检查(只出报告)
import { distill, toStyleDraft } from './quality/distill' // M2b Task 4:风格蒸馏(统计 + AI 要点)
import { adoptStyleDraft, readStyleDraft, writeStyleDraft } from './domain/stylefile' // M2b Task 4:风格草稿读写 + 采纳(备份 + 覆盖 style.md)
import { readBackupStatus, runAutoBackupIfDue, runBackup } from './quality/backup' // M2b Task 5:整书备份(txt+json,手动 + 节流自动)
import { rebuildIndex, indexBook, searchIndex } from './search/indexer' // M2b Task 2:全文检索(旁路索引与查询)
import { createSearchFreshness } from './search/freshness' // M3 Task 1 ③:索引脏标记版本号状态机
import {
  autoPublishIfDue,
  createPublishThrottle,
  exportEpubFile,
  previewPublish,
  publishBook,
  undoPublish
} from './publish/publishSite' // M3 Task 4:一键发布编排(导出→清单→白名单→提交→推送);Task 5 追加 EPUB 导出
import type { PublishDeps } from './publish/publishSite'
import {
  DEFAULT_AUDIT_FILE,
  DEFAULT_LIBRARY_DIR,
  DEFAULT_PUBLISH_PACK_DIR,
  DEFAULT_PUBLISH_WORK_DIR,
  DEFAULT_SEARCH_DB,
  DEFAULT_SETTINGS_FILE
} from './index'
// M4 Task 1 ②③:数据目录现状与一次性迁移(启动期落点决策在 ./userdataRuntime,纯逻辑在 ./userdata)
import { currentDataDirInfo, migrateDataToNewDir } from './userdataRuntime'
// M4 Task 1 ⑤(评审 P1):迁移静默期闸门 —— 迁移进行中一切写类 IPC 直接中文拒绝(见 write())
import { dataMigrationGate } from './migrationGate'
// M4 Task 4:自动更新 —— 只有本层转发;判定/状态机在 ./updater(纯逻辑,可离线单测)
import { checkForUpdatesNow, downloadUpdateNow, installUpdateNow, updaterStatus } from './updaterRuntime'

/**
 * 注册渲染层唯一入口(window.api)对应的 IPC handler,
 * 与 preload 暴露的 library / chapters / snapshots / ai / settings / director 全部 channel 一一对应。
 */

/**
 * 写类 IPC 的**迁移静默期**守卫(M4 Task 1 ⑤;评审 P1「迁移期写丢失风险」):
 * 迁移 = 复制 → 校验 → 旧目录改名为 `.bak`;这三步之间主进程仍以**旧目录**为 userData,
 * 打包期若发生一次保存,新稿只落进随后的 `.bak` → 用户下次启动看不到。故:
 * - 迁移编排在复制前置位闸门、成功/失败都复位;期间本函数直接抛中文「正在迁移数据,请稍候」,
 *   业务逻辑一行都不执行(不排队、不落盘、零副作用);
 * - 有**写副作用**的 handler 一律经它包一层(含 settings:get —— 首次启动会落默认模板文件);
 * - 纯读 handler(list/read/status/deai/dataDirInfo…)不加守卫,迁移期间照常可读。
 */
function write<T>(op: () => Promise<T> | T): Promise<T> {
  return dataMigrationGate.runWrite(op)
}

/** 进行中的 ai:run → AbortController 表:ai:cancel 按 runId abort;run 结束(ai:done)后清理。 */
const activeAiRuns = new Map<string, AbortController>()
/** 进行中的导演台 AI 请求(按 bookId 索引):director:cancel 可立刻中止并释放写锁。 */
const activeDirectorRuns = new Map<string, AbortController>()

// ---------------------------------------------------------------------------
// M2b Task 2:书库全文检索 —— 新鲜度策略(M3 Task 1 ③ 状态机抽到 search/freshness.ts)
// 索引是派生数据(落 userData/.search/index.sqlite)。让「查询前索引不陈旧」的简单可靠做法:
//   1) 进程内任何 书/章 写入成功的 IPC handler 之后 markSearchBookDirty(bookId);
//      书删除等整库级变更 → markSearchFullDirty();导演台引擎写章亦经 director:write 记脏
//      (引擎正文落盘只在 writeChapter 内发生,渲染层采纳写回经 chapter:save —— 两路都被覆盖);
//   2) search:query 前串行 ensureSearchFresh:有未覆盖的整库级标记 → 全量 rebuildIndex;其余脏书
//      → 逐个 indexBook(该书删行重建,以文件遍历为准);重建/增量成功才推进「已覆盖版本」——
//      故**重建进行期间**发生的整库级标记不会被覆盖丢失,下一次 ensureFresh 仍会全量重建
//      (旧实现用布尔 full 会在 rebuild 完成后把它清成 false,导致删书残留到下一次全量,见 ③ 修复)。
// 串行化:重建/查询共用一条 promise 尾链,避免两个 DatabaseSync 连接并发写同一库文件。
// 状态机实现与版本号语义见 src/main/search/freshness.ts(纯记账,可脱离 Electron 单测)。
// ---------------------------------------------------------------------------
const searchFreshness = createSearchFreshness({
  // 路径在每次调用时取(与旧实现一致):DEFAULT_* 依赖 app.getPath,不在模块加载期求值
  rebuild: () => rebuildIndex(DEFAULT_SEARCH_DB(), DEFAULT_LIBRARY_DIR()),
  indexBook: (bookId: string) => indexBook(DEFAULT_SEARCH_DB(), DEFAULT_LIBRARY_DIR(), bookId)
})

/** 书/章级变更后标记该书待重建(任何时候都直接记版本;重建流程按版本号判断是否需要再做一轮)。 */
function markSearchBookDirty(bookId: string): void {
  searchFreshness.markBookDirty(bookId)
}

/** 整库级变更(删书等,无法归到单个书 id)→ 下一次查询前全量重建。 */
function markSearchFullDirty(): void {
  searchFreshness.markFullDirty()
}

/** 让索引追上当前书库(幂等;返回的 promise 在「本轮重建 + 脏书清完」后 resolve)。 */
function ensureSearchFresh(): Promise<void> {
  return searchFreshness.ensureFresh()
}

/** search handler 错误兜底:indexer 错误已统一中文,原样透传;意外空消息加「搜索失败」。 */
async function runSearch<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    if (err instanceof Error && err.message.trim() !== '') throw err
    throw new Error('搜索失败')
  }
}

/** 取主窗口 webContents(单窗口应用取第一个);无窗口/已销毁返回 null。 */
function getMainWebContents(): WebContents | null {
  const win = BrowserWindow.getAllWindows()[0]
  return win !== undefined && !win.isDestroyed() ? win.webContents : null
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * 导演 handler 错误兜底:引擎(Director)抛错已统一中文,原样透传;
 * 仅对非 Error / 空消息等意外抛出加「导演操作失败:」前缀转中文,保证渲染层永远拿到中文文案。
 */
async function runDirector<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    if (err instanceof Error && err.message.trim() !== '') throw err
    throw new Error(`导演操作失败:${errorText(err)}`)
  }
}

/**
 * 质检 handler 错误兜底:与 runDirector 同语义 —— quality 服务(summarizeChapter/checkConsistency)
 * 抛错已统一中文(如「请先在设置中配置 AI 服务商」「非法章节键…」),原样透传;
 * 仅对非 Error / 空消息等意外抛出加「质检操作失败:」前缀转中文。
 */
async function runQuality<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    if (err instanceof Error && err.message.trim() !== '') throw err
    throw new Error(`质检操作失败:${errorText(err)}`)
  }
}

/**
 * 风格档案 handler 错误兜底:与 runQuality 同语义 —— stylefile/distill 抛错已统一中文
 * (如「请先在设置中配置 AI 服务商」「风格草稿不存在…」),原样透传;
 * 仅对非 Error / 空消息等意外抛出加「风格档案操作失败:」前缀转中文。
 */
async function runStyle<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    if (err instanceof Error && err.message.trim() !== '') throw err
    throw new Error(`风格档案操作失败:${errorText(err)}`)
  }
}

// ---------------------------------------------------------------------------
// M2b Task 5:整书自动备份 —— 非阻塞钩子
// 触发点(都是「章节正文已落盘」的时刻):chapter:save 成功、director:write 成功。
// 语义:
//   1) 不 await、不阻塞写作路径(备份是旁路产物,慢/失败都不该影响一次正常保存);
//   2) 失败只写日志(console.warn + 中文原因),绝不上抛给渲染层 —— 用户保存成功就是成功;
//   3) 节流 5 分钟由 quality/backup.runAutoBackupIfDue 内部判定(窗口内零写盘);
//   4) 与检索脏标记路径(markSearchBookDirty)互不影响:备份只读章节/设定/风格文件,
//      只写书库根 `_backup/`(不在任何书目录内、不产生 meta.json),故既不改索引源文件,
//      也不会把 `_backup/` 变成一本书(见 quality/backup.ts 文件头不变式与 backup.test.ts);
//   5) **迁移闸门登记**(M4 Task 2 C①):经 dataMigrationGate.trackDetached 启动 —— 调用方仍不 await
//      (时延与语义不变),但迁移的 drain 会把这一笔算作在途;静默期内直接跳过(只记日志)。
// ---------------------------------------------------------------------------
function autoBackup(bookId: string): void {
  const task = dataMigrationGate.trackDetached(() =>
    runAutoBackupIfDue(DEFAULT_LIBRARY_DIR(), bookId)
  )
  if (task === null) {
    console.warn('[backup] 数据迁移进行中,本次自动备份已跳过(迁移结束后下次保存会照常备份)')
    return
  }
  task.catch((err: unknown) => {
    console.warn(`[backup] 自动备份失败(已忽略,不打断写作):${errorText(err)}`)
  })
}

/**
 * 备份 handler 错误兜底:与 runStyle 同语义 —— quality/backup 抛错已统一中文
 * (如「书不存在」),原样透传;仅对非 Error / 空消息等意外抛出加「备份操作失败:」前缀转中文。
 */
async function runBackupOp<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    if (err instanceof Error && err.message.trim() !== '') throw err
    throw new Error(`备份操作失败:${errorText(err)}`)
  }
}

// ---------------------------------------------------------------------------
// M3 Task 4:发布(一键发布 UI 的主进程侧)
// ---------------------------------------------------------------------------
/**
 * 组装一次发布编排所需的依赖:书库根 / 发布配置(明文,含 Token,仅供 main 进程内拼推送 URL)/
 * 工作目录根 / 内容包目录 / 账本路径。
 * 配置**每次现读**:用户在发布弹窗里刚保存的仓库 URL、分支、Token 与自动发布开关立即生效,
 * 不需要重启应用(deps 只是传参,编排层自身零全局状态)。
 */
async function publishDeps(): Promise<PublishDeps> {
  return {
    root: DEFAULT_LIBRARY_DIR(),
    config: await readPublishConfig(DEFAULT_SETTINGS_FILE()),
    workRoot: DEFAULT_PUBLISH_WORK_DIR(),
    packRoot: DEFAULT_PUBLISH_PACK_DIR(),
    auditFile: DEFAULT_AUDIT_FILE()
  }
}

/** 发布 handler 错误兜底:与 runBackupOp 同语义(publishSite 的中文错误原样透传)。 */
async function runPublishOp<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    if (err instanceof Error && err.message.trim() !== '') throw err
    throw new Error(`发布操作失败:${errorText(err)}`)
  }
}

/**
 * 渲染层传来的「本次不发布的章节」清单(可选)归一:
 * 未传 / 非数组 / 空数组 → null(表示不排除任何章节,编排层走全量);有值时只留字符串项
 * (非字符串项静默丢弃 —— 编排层还会按 3 位章节编号再筛一遍)。
 */
function normalizeExcludes(raw: unknown): { excludeSortKeys: string[] } | null {
  if (!Array.isArray(raw)) return null
  const keys = raw.filter((k): k is string => typeof k === 'string' && k.trim() !== '')
  return keys.length === 0 ? null : { excludeSortKeys: keys }
}

/**
 * 自动发布节流记账(单例):键 = bookId,窗口 5 分钟(见 publishSite.AUTO_PUBLISH_THROTTLE_MS)。
 * 放主进程内存即可 —— 进程重启后重新计一次窗口,最坏情况是多发布一次(幂等:无变更不产生新提交)。
 */
const publishThrottle = createPublishThrottle()

/**
 * M3 Task 4:章节落盘后的**自动发布**钩子(触发点与 autoBackup 完全一致:chapter:save / director:write)。
 * 语义(与自动备份同法,是「旁路动作不打断写作」的复用):
 *   1) 不 await、不阻塞写作路径;
 *   2) 三个前置条件全满足才真发布:配置 autoPublish 已开、节流窗口已过、该书档位是 public
 *      (判定与执行都在 publishSite.autoPublishIfDue 内);
 *   3) 失败只 console.warn(中文原因;错误已过 redact,PAT 不会进日志),绝不上抛渲染层;
 *   4) 与检索脏标记 / 自动备份互不影响:发布只读章节与 meta,只写发布工作目录与内容包目录;
 *   5) **迁移闸门登记**(M4 Task 2 C①):与 autoBackup 同法 —— 不 await 但登记在途,静默期内跳过。
 *      为什么**不**改成 await:一次 autoPublish 可能包含真实的 git push(秒级~数十秒),
 *      await 会把「保存章节」的返回一起拖住 = 直接违反「不打断写作」的产品口径;
 *      而它的产物(发布工作目录 / 内容包)都是可重建的派生数据,正文与设置另有 runWrite 精确覆盖。
 */
function autoPublish(bookId: string): void {
  const task = dataMigrationGate.trackDetached(async () => {
    const outcome = await autoPublishIfDue(await publishDeps(), {
      bookId,
      throttle: publishThrottle
    })
    if (outcome.skipped) return
    if (outcome.结果.ok) {
      console.log(`[publish] 自动发布完成:${outcome.结果.链接提示}`)
    } else {
      console.warn(`[publish] 自动发布失败(已忽略,不打断写作):${outcome.结果.error}`)
    }
  })
  if (task === null) {
    console.warn('[publish] 数据迁移进行中,本次自动发布已跳过(迁移结束后下次保存/写章会照常触发)')
    return
  }
  task.catch((err: unknown) => {
    console.warn(`[publish] 自动发布异常(已忽略,不打断写作):${errorText(err)}`)
  })
}

/**
 * 组装一次调用所需的新 Director 实例:状态机无内存态(进度全在 _plan 侧车),
 * 故每次 new Director(真实书库根/设置文件/streamChat)即可断点续跑;
 * mock:// provider 分流在 engine.chatText 内部完成(读 settings 默认 provider 后自路由),此处无需再包。
 */
function directorOf(): Director {
  return new Director({
    libraryRoot: DEFAULT_LIBRARY_DIR(),
    settingsFile: DEFAULT_SETTINGS_FILE(),
    streamChat,
    auditFile: DEFAULT_AUDIT_FILE() // M2a Task 4:导演 AI 调用记账(主进程定账本路径)
  })
}

export function registerIpc(): void {
  ipcMain.handle('library:list', async () => listBooks(DEFAULT_LIBRARY_DIR()))
  ipcMain.handle(
    'library:create',
    async (_e, input: { title: string; genre?: string; synopsis?: string }) =>
      write(async () => {
        const created = await createBook(DEFAULT_LIBRARY_DIR(), input)
        markSearchBookDirty(created.id) // M2b Task 2:新书目录可能已含章节文件 → 脏
        return created
      })
  )
  ipcMain.handle(
    'library:update',
    async (_e, id: string, patch: Parameters<typeof updateBookMeta>[2]) =>
      write(async () => {
        const updated = await updateBookMeta(DEFAULT_LIBRARY_DIR(), id, patch)
        markSearchBookDirty(updated.id) // M2b Task 2:书名(books.title)变更 → 该书脏
        return updated
      })
  )
  ipcMain.handle('library:delete', async (_e, id: string) =>
    write(async () => {
      await deleteBook(DEFAULT_LIBRARY_DIR(), id)
      markSearchFullDirty() // M2b Task 2:整本书消失,无法按单书收敛 → 下次查询前全量重建(版本号,见 ③)
    })
  )

  ipcMain.handle('chapter:list', async (_e, bookId: string) =>
    listChapters(DEFAULT_LIBRARY_DIR(), bookId)
  )
  ipcMain.handle('chapter:create', async (_e, bookId: string, title: string) =>
    write(async () => {
      const created = await createChapter(DEFAULT_LIBRARY_DIR(), bookId, title)
      markSearchBookDirty(bookId) // M2b Task 2
      return created
    })
  )
  ipcMain.handle('chapter:read', async (_e, bookId: string, chapterId: string) =>
    readChapter(DEFAULT_LIBRARY_DIR(), bookId, chapterId)
  )
  ipcMain.handle('chapter:save', async (_e, bookId: string, chapterId: string, content: string) =>
    write(async () => {
      const res = await saveChapter(DEFAULT_LIBRARY_DIR(), bookId, chapterId, content)
      markSearchBookDirty(bookId) // M2b Task 2:正文变更 → 该书脏
      autoBackup(bookId) // M2b Task 5:章节落盘后的节流自动备份(非阻塞;失败只记日志)
      autoPublish(bookId) // M3 Task 4:章节落盘后的节流自动发布(仅 autoPublish+public;失败只记日志)
      return res
    })
  )
  ipcMain.handle(
    'chapter:rename',
    async (_e, bookId: string, chapterId: string, newTitle: string) =>
      write(async () => {
        const renamed = await renameChapter(DEFAULT_LIBRARY_DIR(), bookId, chapterId, newTitle)
        markSearchBookDirty(bookId) // M2b Task 2:章节标题/文件名变更 → 脏
        return renamed
      })
  )
  ipcMain.handle('chapter:remove', async (_e, bookId: string, chapterId: string) =>
    write(async () => {
      await deleteChapter(DEFAULT_LIBRARY_DIR(), bookId, chapterId)
      markSearchBookDirty(bookId) // M2b Task 2:章节删除 → 脏(该书删行重建即剔除)
    })
  )

  ipcMain.handle('snapshot:list', async (_e, bookId: string, chapterId: string) =>
    listSnapshots(DEFAULT_LIBRARY_DIR(), bookId, chapterId)
  )
  ipcMain.handle('snapshot:restore', async (_e, bookId: string, chapterId: string, name: string) =>
    write(async () => {
      // IPC 层兜底守卫:快照名必须自含 "{chapterId}-" 前缀(领域层按名归属,此处拦截越界读取)
      if (!name.startsWith(`${chapterId}-`)) {
        throw new Error('快照名称与章节不匹配')
      }
      return restoreSnapshot(DEFAULT_LIBRARY_DIR(), bookId, chapterId, name)
    })
  )
  ipcMain.handle('snapshot:force', async (_e, bookId: string, chapterId: string) =>
    // 采纳 AI 稿前强制快照;章节不存在时领域层抛"章节不存在"
    write(() => forceSnapshot(DEFAULT_LIBRARY_DIR(), bookId, chapterId))
  )

  // ai:run —— 启动一次 AI 写作(编排全部在 runner.runAi 内完成,不阻塞 handler):
  // 立即返回 { runId };流式分块经 'ai:chunk'、收尾经 'ai:done' 推送给渲染层。
  ipcMain.handle('ai:run', async (_e, req: AiRunRequest) =>
    write(async () => {
      const runId = randomUUID()
      const controller = new AbortController()
      activeAiRuns.set(runId, controller)
      const wc = getMainWebContents()
      if (wc === null) {
        activeAiRuns.delete(runId)
        throw new Error('主窗口尚未就绪')
      }
      const send = (channel: string, payload: unknown): void => {
        if (!wc.isDestroyed()) wc.send(channel, payload)
      }
      void runAi(req, {
        settingsFile: DEFAULT_SETTINGS_FILE(),
        libraryRoot: DEFAULT_LIBRARY_DIR(),
        streamChat,
        auditFile: DEFAULT_AUDIT_FILE(), // M2a Task 4:m1-run 与 ai:test 记账(主进程定账本路径)
        onChunk: (text) => send('ai:chunk', { runId, text }),
        onDone: (r) => {
          activeAiRuns.delete(runId) // 结束即清理,ai:cancel 对已结束 run 幂等
          send('ai:done', { runId, ...r })
        },
        signal: controller.signal
      }).catch((err: unknown) => {
        // runAi 设计上以 onDone 收尾而不抛出;此处仅作意外兜底,避免 runId 与表项残留
        if (!activeAiRuns.has(runId)) return
        activeAiRuns.delete(runId)
        send('ai:done', { runId, ok: false, error: errorText(err) })
      })
      return { runId }
    })
  )

  // ai:cancel —— 按 runId 中止进行中的 run;未知/已结束 runId 幂等成功(表项由 ai:done 清理)。
  ipcMain.handle('ai:cancel', (_e, runId: string) => {
    activeAiRuns.get(runId)?.abort()
  })

  // ai:test —— 测试连接(byId,M2a Task 6):渲染层只传 providerId,主进程读 settings 明文文件
  // 组装完整 ProviderConfig 直测(mock:// 无 key 也短路成功);返回 { ok:true } 或 { ok:false, error }(中文文案)。
  // M2a Task 4:每次测试尝试(mock:// 直测也记)写一行账本(场景='test')。
  ipcMain.handle('ai:test', async (_e, providerId: string) =>
    write(() =>
      testConnectionById(DEFAULT_SETTINGS_FILE(), providerId, { auditFile: DEFAULT_AUDIT_FILE() })
    )
  )

  // director —— AI 导演 / 总编(M1.5):8 个一次性 invoke 同步等待返回(长操作 plan/write 不做
  // 流式事件,M1.5 不要求);每个 handler 组装新 Director(io = 真实书库根/设置文件/streamChat,
  // mock:// 分流在引擎内部)。错误统一中文:引擎已中文 → 透传,兜底见 runDirector。
  // 其中 proposeMenu 只读(提案不落盘),其余步骤都会写 _plan 侧车或章节正文 → 经 write() 静默期守卫。
  const withDirectorSignal = async <T>(
    bookId: string,
    op: (signal: AbortSignal) => Promise<T>
  ): Promise<T> => {
    const prev = activeDirectorRuns.get(bookId)
    if (prev !== undefined) prev.abort()
    const ctrl = new AbortController()
    activeDirectorRuns.set(bookId, ctrl)
    try {
      return await op(ctrl.signal)
    } finally {
      if (activeDirectorRuns.get(bookId) === ctrl) activeDirectorRuns.delete(bookId)
    }
  }

  ipcMain.handle('director:cancel', (_e, bookId: string) => {
    activeDirectorRuns.get(bookId)?.abort()
  })
  ipcMain.handle('director:getMenu', (_e, bookId: string) =>
    runDirector(() => directorOf().getMenu(bookId))
  )
  ipcMain.handle('director:getOutline', (_e, bookId: string, sortKey: string) =>
    runDirector(() => directorOf().getChapterPlan(bookId, sortKey))
  )
  ipcMain.handle('director:saveOutline', (_e, bookId: string, sortKey: string, cp: ChapterPlan) =>
    write(() => runDirector(() => directorOf().updateChapterPlan(bookId, sortKey, cp)))
  )
  ipcMain.handle('director:propose', (_e, bookId: string, 输入?: string) =>
    withDirectorSignal(bookId, (signal) =>
      runDirector(() => directorOf().proposeMenu(bookId, 输入, signal))
    )
  )
  ipcMain.handle('director:choose', (_e, bookId: string, 卡: MenuCard) =>
    write(() => runDirector(() => directorOf().chooseMenu(bookId, 卡)))
  )
  ipcMain.handle('director:plan', (_e, bookId: string, opts?: { includeAlt?: boolean }) =>
    write(() =>
      withDirectorSignal(bookId, (signal) =>
        runDirector(() => directorOf().generatePlan(bookId, { includeAlt: opts?.includeAlt, signal }))
      )
    )
  )
  ipcMain.handle('director:approve', (_e, bookId: string, doc: PlanDoc) =>
    write(() => runDirector(() => directorOf().approvePlan(bookId, doc)))
  )
  ipcMain.handle('director:next', (_e, bookId: string, sortKey: string) =>
    write(() =>
      withDirectorSignal(bookId, (signal) =>
        runDirector(() => directorOf().planNextChapter(bookId, sortKey, signal))
      )
    )
  )
  ipcMain.handle(
    'director:write',
    async (_e, bookId: string, sortKey: string, repairNote?: string) =>
      write(async () => {
        const outcome = await withDirectorSignal(bookId, (signal) =>
          runDirector(() => directorOf().writeChapter(bookId, sortKey, repairNote, signal))
        )
        markSearchBookDirty(bookId)
        autoBackup(bookId)
        autoPublish(bookId)
        return outcome
      })
  )
  ipcMain.handle('director:review', (_e, bookId: string, sortKey: string, input: ReviewInput) =>
    write(() => runDirector(() => directorOf().review(bookId, sortKey, input)))
  )
  ipcMain.handle('director:gear', (_e, bookId: string, 档位: 写作档位) =>
    write(() => runDirector(() => directorOf().setGear(bookId, 档位)))
  )
  ipcMain.handle('director:status', (_e, bookId: string) =>
    runDirector(() => directorOf().status(bookId))
  )
  // 偏好记录查看/清空(M2c Task 5):UI 展示与「清空偏好」(清空带确认 Modal)。
  // preferences 返回 { text };clearPreferences 写回空串保留文件(引擎/planfiles 语义见 engine.ts)。
  ipcMain.handle('director:preferences', (_e, bookId: string) =>
    runDirector(() => directorOf().preferences(bookId))
  )
  ipcMain.handle('director:preferencesClear', (_e, bookId: string) =>
    write(() => runDirector(() => directorOf().clearPreferences(bookId)))
  )

  // audit:list —— AI 调用账本最近 N 条(M2a Task 4;倒序最新在前,缺省 100,N 钳制 [1,1000];
  // 账本文件不存在/为空 → [];UI 展示在 T7)。
  ipcMain.handle('audit:list', async (_e, opts?: { limit?: number }) => {
    const requested = opts?.limit ?? 100
    const limit = Number.isInteger(requested) && requested > 0 ? Math.min(requested, 1000) : 100
    return readAudit(DEFAULT_AUDIT_FILE(), { limit })
  })

  // quality —— M2a Task 7 质检面板 IPC(编辑模式 ContextPanel 质检卡;preload 见 api.quality):
  // - quality:deai(text):去 AI 味确定性评分(纯规则、零 AI、零成本)。text 由渲染层传编辑器
  //   「最新正文」(未保存的 textarea 内容也在内);空串/空白由 analyze 容错返 score 0。
  // - quality:summaryRead(bookId, sortKey):读已落盘摘要(尚未生成 → null,不调模型)。
  // - quality:summary(bookId, sortKey):生成并落盘摘要 —— qualityChat 组装真实/mock chat,
  //   summarizeChapter 内部记账(场景='summary');该 sortKey 无章节/正文空 → null(不调模型)。
  // - quality:consistency(bookId, sortKey):一致性检查分级报告(只出报告;mock:// 下回 canned 一
  //   例 🟠);内部记账(场景='consistency')。错误统一中文(服务已中文 → 透传,兜底见 runQuality)。
  ipcMain.handle('quality:deai', (_e, text: string) =>
    runQuality(async () => analyze(typeof text === 'string' ? text : ''))
  )
  ipcMain.handle('quality:summaryRead', (_e, bookId: string, sortKey: string) =>
    runQuality(() => readSummary(DEFAULT_LIBRARY_DIR(), bookId, sortKey))
  )
  ipcMain.handle('quality:summary', async (_e, bookId: string, sortKey: string) =>
    write(async () => {
      const { chat, provider } = await qualityChatFromSettings(DEFAULT_SETTINGS_FILE())
      return summarizeChapter({
        root: DEFAULT_LIBRARY_DIR(),
        bookId,
        sortKey,
        chat,
        audit: { file: DEFAULT_AUDIT_FILE(), provider }
      })
    })
  )
  ipcMain.handle('quality:consistency', async (_e, bookId: string, sortKey: string) =>
    write(async () => {
      const { chat, provider } = await qualityChatFromSettings(DEFAULT_SETTINGS_FILE())
      return checkConsistency({
        root: DEFAULT_LIBRARY_DIR(),
        bookId,
        sortKey,
        chat,
        audit: { file: DEFAULT_AUDIT_FILE(), provider }
      })
    })
  )

  // assistant:chat(bookId, messages):墨小助自由对话 —— 主进程自动注入真实作品知识包
  // (全书规划 + 角色/世界观档案 + 最近前章摘要 + 总编偏好),并记入 ai-audit.jsonl 账本。
  ipcMain.handle('assistant:chat', async (_e, bookId: string, messages: unknown) =>
    runQuality(async () => {
      const { chat, provider } = await qualityChatFromSettings(DEFAULT_SETTINGS_FILE())
      const msgs = Array.isArray(messages) ? (messages as { role: string; content: string }[]) : []
      const valid = msgs
        .filter((m) => m && typeof m.role === 'string' && typeof m.content === 'string')
        .map((m) => ({
          role: m.role === 'system' ? 'system' : m.role === 'assistant' ? 'assistant' : 'user',
          content: m.content
        })) as { role: 'system' | 'user' | 'assistant'; content: string }[]
      if (valid.length === 0) throw new Error('消息为空')

      // 服务端自动补全真实作品档案上下文(不再只依赖渲染层的数字统计)
      if (typeof bookId === 'string' && bookId.trim() !== '') {
        try {
          const libDir = DEFAULT_LIBRARY_DIR()
          const [plan, settingInj, pref, chapters] = await Promise.all([
            readPlan(libDir, bookId).catch(() => null),
            collectSettingInjection(libDir, bookId).catch(() => ({ text: '', charNames: [] })),
            readPreferences(libDir, bookId).catch(() => ''),
            listChapters(libDir, bookId).catch(() => [])
          ])
          const packet: string[] = []
          if (plan !== null) {
            const vols = plan.卷.map((v, i) => `${i + 1}.《${v.标题}》:${v.走向}`).join('\n')
            packet.push(
              `【全书规划】题材:${plan.题材} | 卖点:${plan.卖点.join('；')}\n世界观:${plan.世界观}` +
                (vols ? `\n卷走向:\n${vols}` : '')
            )
          }
          if (settingInj.text.trim() !== '') {
            packet.push(`【角色与世界观档案】\n${settingInj.text.trim()}`)
          }
          const recentKeys = chapters.slice(-3).map((c) => c.sortKey)
          const sumLines: string[] = []
          for (const k of recentKeys) {
            const s = await readSummary(libDir, bookId, k).catch(() => null)
            if (s !== null && s.摘要.trim() !== '') {
              sumLines.push(`第 ${k} 章:${s.摘要.trim()}`)
            }
          }
          if (sumLines.length > 0) {
            packet.push(`【近期章节摘要】\n${sumLines.join('\n')}`)
          }
          if (pref.trim() !== '') {
            packet.push(`【总编近期偏好】\n${pref.trim().slice(-600)}`)
          }
          if (packet.length > 0) {
            const extra =
              '\n\n以下是系统从本书磁盘档案读取的权威资料,回答请严格以此为准:\n' +
              packet.join('\n\n')
            if (valid[0]?.role === 'system') {
              valid[0] = { role: 'system', content: valid[0].content + extra }
            } else {
              valid.unshift({ role: 'system', content: extra.trim() })
            }
          }
        } catch {
          /* 档案读取失败不阻断正常对话 */
        }
      }

      const res = await recordAudit(
        DEFAULT_AUDIT_FILE(),
        { 场景: 'assistant', 动作: '自由对话', provider },
        async () => ({ text: await chat(valid) })
      )
      return { text: res.text }
    })
  )

  // style —— 风格蒸馏与风格档案(M2b Task 4;preload 见 api.style):
  // 纯逻辑(quality/distill)禁 Electron、零 IO;文件读写走 domain/stylefile(Node fs)。
  // 蒸馏草稿只落 style.draft.md,采纳(人工确认)才备份旧 style.md 并覆盖(style:adoptDraft)。
  // - style:distill(bookId, 样本):样本截断(≤12000 字)后 统计 + AI 提炼(经 qualityChatFromSettings
  //   组装 chat,mock:// 分流同 summary/consistency;每尝试记一笔账本 场景='distill'),
  //   生成草稿 Markdown 并落盘 style.draft.md;返回 { stats, draft }。
  // - style:saveDraft(bookId, text):保存草稿的人工编辑(采纳前必须落盘,采纳复制的是文件内容);
  //   参数守卫(评审修复):text 非字符串一律抛中文「草稿内容无效」——旧实现回落 '' 会把草稿
  //   静默清空(渲染层参数错传即数据丢失),空草稿只能由用户显式清空编辑框后保存。
  //   domain/stylefile.writeStyleDraft 内还有同语义的第二道守卫(可单测,见 stylefile.test)。
  // - style:getDraft(bookId):读回草稿全文(无草稿/文件缺失 → null,UI 冷启动恢复编辑用)。
  // - style:adoptDraft(bookId):备份旧 style.md(style.md.bak-{ts})后以草稿覆盖,返回 { ok: true }。
  ipcMain.handle('style:distill', async (_e, bookId: string, sample: unknown) =>
    write(() =>
      runStyle(async () => {
        const { chat, provider } = await qualityChatFromSettings(DEFAULT_SETTINGS_FILE())
        const { stats, 提炼 } = await distill({
          样本: typeof sample === 'string' ? sample : '',
          chat,
          audit: { file: DEFAULT_AUDIT_FILE(), provider }
        })
        const draft = toStyleDraft(stats, 提炼)
        await writeStyleDraft(DEFAULT_LIBRARY_DIR(), bookId, draft)
        return { stats, draft }
      })
    )
  )
  ipcMain.handle('style:saveDraft', (_e, bookId: string, text: unknown) =>
    write(() =>
      runStyle(async () => {
        // 参数类型守卫:非字符串拒绝(不得回落 '' 静默清空草稿)。空串是**合法**输入
        // (UI 清空编辑框后保存 = 落盘空草稿),故只拦类型不拦空值。
        if (typeof text !== 'string') {
          throw new Error('草稿内容无效:草稿内容必须是文本')
        }
        await writeStyleDraft(DEFAULT_LIBRARY_DIR(), bookId, text)
      })
    )
  )
  ipcMain.handle('style:getDraft', (_e, bookId: string) =>
    readStyleDraft(DEFAULT_LIBRARY_DIR(), bookId)
  )
  ipcMain.handle('style:adoptDraft', (_e, bookId: string) =>
    write(() =>
      runStyle(async () => {
        await adoptStyleDraft(DEFAULT_LIBRARY_DIR(), bookId)
        return { ok: true as const }
      })
    )
  )

  // settings —— AI 服务商设置读写(设置文件 = DEFAULT_SETTINGS_FILE,见 index.ts):
  // M2a Task 6:四个 channel 统一返回「脱敏视图」SettingsView(providers 均为 ProviderInfo,
  // 无 apiKey 字段 —— toSettingsView 结构上剔除明文;upsert 输入 key 省略/空串 = 保留旧 Key)。
  // settings:get 带首次启动引导(文件不存在 → 自动落 DeepSeek 默认模板,空 Key 由用户补填)——
  // 它是「读 + 可能落盘」的混合 handler,**故同样经 write() 静默期守卫**:迁移窗口里若它给旧目录
  // 补出一个新的 settings.json,校验阶段会看到"旧有新无"而以中文错误中止(不丢数据,但白跑一轮)。
  // setDefault/remove 均为「读-改-写」单步,渲染层直接以返回值刷新列表。
  ipcMain.handle('settings:get', async () =>
    write(async () => toSettingsView(await loadOrSeedDefault(DEFAULT_SETTINGS_FILE())))
  )
  ipcMain.handle('settings:upsert', async (_e, patch: ProviderUpsertInput) =>
    write(() => upsertProviderSafe(DEFAULT_SETTINGS_FILE(), patch))
  )
  ipcMain.handle('settings:setDefault', async (_e, id: string) =>
    write(async () => toSettingsView(await setDefault(DEFAULT_SETTINGS_FILE(), id)))
  )
  ipcMain.handle('settings:remove', async (_e, id: string) =>
    write(async () => toSettingsView(await removeProvider(DEFAULT_SETTINGS_FILE(), id)))
  )

  // setting —— 角色/世界观设定文档(M2b Task 3;preload 见 api.setting):
  // 书库 `书/角色|世界观/<消毒名>.md` 纯文件 CRUD。kind 守卫/消毒/重名/书不存在 等中文错误
  // 均由 domain/settingstore 抛出(渲染层透传展示);list 容错(目录缺失 → [])。
  // 设定文档不进全文检索(索引只覆盖章节正文与标题,见 Task 2),写操作无需 markDirty。
  ipcMain.handle('setting:list', async (_e, bookId: string, kind: unknown) =>
    listSettings(DEFAULT_LIBRARY_DIR(), bookId, kind)
  )
  ipcMain.handle(
    'setting:create',
    async (_e, bookId: string, kind: unknown, name: string, body: string) =>
      write(() => createSetting(DEFAULT_LIBRARY_DIR(), bookId, kind, name, body))
  )
  ipcMain.handle(
    'setting:update',
    async (_e, bookId: string, kind: unknown, name: string, patch: SettingPatch) =>
      write(() => updateSetting(DEFAULT_LIBRARY_DIR(), bookId, kind, name, patch))
  )
  ipcMain.handle('setting:remove', async (_e, bookId: string, kind: unknown, name: string) =>
    write(async () => {
      await removeSetting(DEFAULT_LIBRARY_DIR(), bookId, kind, name)
    })
  )

  // search —— 书库全文检索(M2b Task 2;preload 见 api.search):
  // search:query(q, opts) —— 跨书检索当前书库。q 非字符串按空串处理;limit 可选命中数上限。
  // 查询前 ensureSearchFresh:有未覆盖的整库级标记(首查/删书等)→ 全量 rebuildIndex,书级脏 →
  // indexBook(索引与书库一致后才检索,见文件头「新鲜度策略」注释)。返回扁平 SearchResult[]。
  // **经 write() 静默期守卫**(M4 Task 2 C②):查询本身是读,但新鲜度维护**会写**派生索引
  // (`.search/index.sqlite`),而且那一刻它读的正是**正在被复制的书库树**。迁移期间放它进来有两个
  // 问题:①索引写在即将被改名的旧目录里,随目录一起变成 `.bak` 里的陈旧数据;②半复制状态的书库会让
  // 索引短暂地"少几本书"。故迁移窗口内一律中文拒绝(「正在迁移数据,请稍候」),迁移只有数秒。
  ipcMain.handle('search:query', (_e, q: unknown, opts?: SearchQueryOptions) =>
    write(() =>
      runSearch(async () => {
        await ensureSearchFresh()
        return searchIndex(DEFAULT_SEARCH_DB(), typeof q === 'string' ? q : '', opts)
      })
    )
  )

  // backup —— 整书备份(M2b Task 5;preload 见 api.backup):
  // - backup:run(bookId):手动整书备份(立即执行,不受节流限制)—— 导出
  //   `_backup/{书名}-备份-{YYYYMMDD-HHmmss}.txt|.json` 并记录「上次备份时间/路径」;
  // - backup:status(bookId):上次备份时间/路径 + 本次将写入的目录 + 节流分钟(UI 展示)。
  // 纯逻辑走 quality/backup(禁 Electron,root 由主进程注入);错误统一中文
  // (「书不存在」等已中文 → 透传,兜底见 runBackupOp)。自动备份钩子见 autoBackup。
  ipcMain.handle('backup:run', (_e, bookId: string) =>
    write(() => runBackupOp(() => runBackup(DEFAULT_LIBRARY_DIR(), bookId)))
  )
  ipcMain.handle('backup:status', (_e, bookId: string) =>
    runBackupOp(() => readBackupStatus(DEFAULT_LIBRARY_DIR(), bookId))
  )

  // publish —— 一键发布(M3 Task 4;preload 见 api.publish):
  // - publish:config:get/set:发布配置(仓库 URL / 分支 / Token / 自动发布 / 发布目录)。
  //   **get 只回脱敏视图**(repoUrl/branch/hasToken/tokenMasked/autoPublish/publishDir,结构上无 Token);
  //   set 输入的 token 省略或空串 = **保留**磁盘旧明文(与 settings:upsert 的 key 同语义)。
  // - publish:preview(bookId, opts?):发布前的**内容清单**(书名/类型/简介/章节与字数/产物文件名/
  //   目标目录/远端(已剥凭据)/档位);档位为 off 时也可预览(先看清单再决定切哪个档位)。
  // - publish:run(bookId, opts?):按 meta.publish 走三档 —— off → 拒绝(中文);
  //   public → 导出 → 清单 → 提交前白名单校验 → 提交 → 有远端则推送(无远端仅本地提交);
  //   private → 导出本地内容包 zip(不进 git)。失败以 { ok:false, error } 中文返回,可重试。
  // - publish:undo(bookId):撤销上次发布(生成还原提交再推送;无远端/无历史 → 中文提示)。
  // - publish:exportEpub(bookId, opts?):导出 **EPUB3**(M3 Task 5)—— 本地产物,不进 git、不推送,
  //   也**不看档位**(off 也能导;作者自己发给朋友或导进阅读器是本分需求)。落 `<书库根>/_publish/`。
  // 编排全部在 publish/publishSite(纯逻辑、io 注入);主进程只负责取路径与配置。
  ipcMain.handle('publish:config:get', async () => readPublishConfigView(DEFAULT_SETTINGS_FILE()))
  ipcMain.handle('publish:config:set', async (_e, patch: PublishConfigPatch) =>
    write(() => setPublishConfig(DEFAULT_SETTINGS_FILE(), patch))
  )
  ipcMain.handle(
    'publish:preview',
    async (_e, bookId: string, opts?: { excludeSortKeys?: string[] }) =>
      runPublishOp(async () => {
        const exclude = normalizeExcludes(opts?.excludeSortKeys)
        return previewPublish(
          await publishDeps(),
          exclude === null ? { bookId } : { bookId, ...exclude }
        )
      })
  )
  ipcMain.handle('publish:run', async (_e, bookId: string, opts?: { excludeSortKeys?: string[] }) =>
    write(async () => {
      const exclude = normalizeExcludes(opts?.excludeSortKeys)
      return publishBook(
        await publishDeps(),
        exclude === null ? { bookId } : { bookId, ...exclude }
      )
    })
  )
  ipcMain.handle('publish:undo', async (_e, bookId: string) =>
    write(async () => undoPublish(await publishDeps(), { bookId }))
  )
  ipcMain.handle(
    'publish:exportEpub',
    async (_e, bookId: string, opts?: { excludeSortKeys?: string[] }) =>
      write(async () => {
        const exclude = normalizeExcludes(opts?.excludeSortKeys)
        return exportEpubFile(
          await publishDeps(),
          exclude === null ? { bookId } : { bookId, ...exclude }
        )
      })
  )

  // book:pickCover(bookId):弹文件选择器选一张图 → 复制为书目录 cover.png → 返回 dataURL。
  // book:cover(bookId):读 cover.png → dataURL(无封面 → null)。
  ipcMain.handle('book:pickCover', async (_e, bookId: string) =>
    write(async () => {
      const { canceled, filePaths } = await dialog.showOpenDialog({
        title: '选择封面图片',
        filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }]
      })
      if (canceled || filePaths.length === 0) return { cover: null }
      const bookDir = require('node:path').join(DEFAULT_LIBRARY_DIR(), bookId)
      require('node:fs').mkdirSync(bookDir, { recursive: true })
      const dest = require('node:path').join(bookDir, 'cover.png')
      require('node:fs').copyFileSync(filePaths[0], dest)
      const buf = require('node:fs').readFileSync(dest)
      return { cover: 'data:image/png;base64,' + buf.toString('base64') }
    })
  )
  ipcMain.handle('book:cover', async (_e, bookId: string) => {
    const p = require('node:path').join(DEFAULT_LIBRARY_DIR(), bookId, 'cover.png')
    try {
      const buf = require('node:fs').readFileSync(p)
      return { cover: 'data:image/png;base64,' + buf.toString('base64') as string | null }
    } catch {
      return { cover: null as string | null }
    }
  })

  // publish:exportTxt(bookId):把全书按章节顺序拼成一个 .txt,写到「文档/墨河导出/」。
  // 纯文本拼接,零 AI;返回 { path }。
  ipcMain.handle('publish:exportTxt', async (_e, bookId: string) =>
    write(async () => {
      const root = DEFAULT_LIBRARY_DIR()
      const chs = await listChapters(root, bookId)
      const book = await readBook(root, bookId).catch(() => null)
      const title = book && book.title ? book.title : '未命名'
      const parts: string[] = [title, '']
      for (const c of chs) {
        const md = await readChapter(root, bookId, c.id).catch(() => '')
        parts.push(c.title || c.sortKey, '', md.trim(), '', '')
      }
      const dir = require('node:path').join(app.getPath('documents'), '墨河导出')
      require('node:fs').mkdirSync(dir, { recursive: true })
      const out = require('node:path').join(dir, `${title}.txt`)
      require('node:fs').writeFileSync(out, parts.join('\n'), 'utf8')
      try { shell.showItemInFolder(out) } catch { /* 不影响导出结果 */ }
      return { path: out, chapters: chs.length }
    })
  )

  // app —— 数据目录(M4 Task 1 ②③;preload 见 api.app):
  // - app:dataDirInfo:当前生效目录 + 旧目录(`AI写作助手`)/新目录(`墨河`)路径 + 决策原因
  //   + 是否可迁移。设置弹窗展示用;每次现取,迁移/手工改动后刷新即得事实。
  // - app:migrateData:一次性迁移(进入静默期 → 复制 → 校验 settings.json 逐字节 + 书库本数/书籍 id/
  //   章节清单/章节正文抽样 + `_plan/状态.json`、`偏好.md` → 旧目录改名为 `.bak-{ts}` 备份)→
  //   成功立即把本进程写入目标切到新目录,UI 提示重启;失败一律中文错误且旧目录原样保留、
  //   部分复制的新目录已回滚(见 main/userdata.ts)。
  //   **本 handler 是唯一不经 write() 的「会写盘」入口** —— 它正是静默期的持有者(内部 begin/release)。
  ipcMain.handle('app:dataDirInfo', () => currentDataDirInfo())
  ipcMain.handle('app:migrateData', () => migrateDataToNewDir())

  // ---- 应用维护(更新/卸载)信息与动作 ---------------------------------------
  // maintenanceInfo:安装形态判定。安装版 = isPackaged 且非 portable(portable 无卸载器,不提供卸载入口);
  // uninstallerPath:electron-builder NSIS 在安装版上把卸载器路径写进进程环境变量 UNINSTALL_PATH。
  ipcMain.handle('app:maintenanceInfo', () => {
    const portable = process.env.PORTABLE_EXECUTABLE_FILE !== undefined && process.env.PORTABLE_EXECUTABLE_FILE !== ''
    return {
      installed: app.isPackaged && !portable,
      portable,
      uninstallerPath: process.env.UNINSTALL_PATH ?? null,
      installDir: dirname(process.execPath),
      dataDir: app.getPath('userData')
    }
  })
  // 打开安装目录(选中卸载器;没有卸载器就打开安装目录本身)。
  ipcMain.handle('app:openInstallDir', () => {
    const un = process.env.UNINSTALL_PATH
    if (un && un.trim() !== '') return shell.showItemInFolder(un)
    return shell.openPath(dirname(process.execPath))
  })
  // 在资源管理器里打开数据目录(书库/设置/账本都在这)。
  ipcMain.handle('app:openDataDir', () => shell.openPath(app.getPath('userData')))
  // 卸载:拉起 NSIS 卸载器(不加 /S,保留它自己的确认页;deleteAppDataOnUninstall=false 不删数据),
  // 然后退出本进程 —— 否则卸载器删不掉正在占用的 exe/dll。卸载器自己弹界面,数据目录保留。
  ipcMain.handle('app:uninstall', () => {
    const un = process.env.UNINSTALL_PATH
    if (!un || un.trim() === '') throw new Error('未找到卸载程序(绿色版/开发版不支持应用内卸载)')
    spawn(un, [], { detached: true, stdio: 'ignore' }).unref()
    app.quit()
    return { ok: true }
  })

  // update —— 自动更新(M4 Task 4;preload 见 api.update):
  // - update:status:只读状态(当前版本 / 是否启用及原因 / feed / 阶段 / 上次与下次自动检查时刻)。
  //   `enabled:false` 时它回答的是"为什么不启用"(未打包 / 被 MOHE_DISABLE_UPDATER 关闭 / 未配置仓库),
  //   渲染层把 reasonText 原样展示即可。**本 handler 纯读、永不联网**,故不经 write() 静默期守卫。
  // - update:check:手动检查(用户点按钮)—— 不受每日节流限制、也不消耗自动检查额度。
  //   未启用时返回 performed:false 且**一个请求都不发**;失败静默(只会体现在 status.message 里)。
  // - update:download:手动下载已发现的新版本(autoDownload=false 的配套动作;未发现新版本 → 中文 error)。
  //   check/download 都可能落盘(electron-updater 的缓存/下载) → 与其它写类 IPC 一样过 write()
  //   静默期守卫(迁移数据期间中文拒绝,迁移只有数秒)。
  // 全部逻辑在 main/updater.ts(纯,可单测)+ main/updaterRuntime.ts(接线);此处只做转发。
  ipcMain.handle('update:status', () => updaterStatus())
  ipcMain.handle('update:check', () => write(() => checkForUpdatesNow()))
  ipcMain.handle('update:download', () => write(() => downloadUpdateNow()))
  // update:install:下载完成后立刻退出并安装;成功即退出进程(应用重启后是新版)。
  ipcMain.handle('update:install', () => write(() => installUpdateNow()))

  console.log('[ipc] registered 58 handlers')
}
