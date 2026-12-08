import { contextBridge, ipcRenderer } from 'electron'
import type { IpcRendererEvent } from 'electron'
import type {
  AuditEntry,
  BackupResult,
  BackupStatus,
  BookMeta,
  ChapterInfo,
  ChapterOutcome,
  ChapterPlan,
  ChapterSummary,
  ConsistencyResult,
  DataMigrationResult,
  DeaiResult,
  DirectorStatus,
  MenuCard,
  PlanDoc,
  ProviderUpsertInput,
  PublishConfigPatch,
  PublishConfigView,
  PublishEpubResult,
  PublishPreview,
  PublishRunResult,
  PublishUndoResult,
  ReviewInput,
  SaveResult,
  SearchQueryOptions,
  SearchResult,
  SettingInfo,
  SettingKind,
  SettingPatch,
  SettingsView,
  SnapshotInfo,
  StyleAdoptResult,
  StyleDistillResult,
  UpdateCheckView,
  UpdateDownloadView,
  UpdateStatusView,
  UserDataDirInfo,
  写作档位
} from '../shared/types'

// AI 执行(与计划 Task 6 IPC 契约一一对应):
// invoke('ai:run', p) => { runId };主进程推 'ai:chunk' {runId,text} / 'ai:done' {runId,ok,error?,fullText?}。
// 动作字面量同 main/ai/prompts 的 AiAction;此处为 preload 边界自持一份,避免跨 main 类型引用。
type AiAction = 'continue' | 'expand' | 'polish' | 'rewrite'
interface AiRunRequest {
  action: AiAction
  bookId: string
  chapterId: string
  selection?: string
  instruction?: string
}
interface AiChunkEvent {
  runId: string
  text: string
}
interface AiDoneEvent {
  runId: string
  ok: boolean
  error?: string
  fullText?: string
}
/** 测试连接结果:成功 { ok:true };失败 { ok:false, error(中文文案) }。 */
type AiTestOutcome = { ok: true } | { ok: false; error: string }

// AI 服务商设置与 AI 导演(M1.5 Task 6 / M2a Task 6):结构类型单一来源为 src/shared/types.ts
// (SettingsView/ProviderInfo/ProviderUpsertInput 与 PlanDoc/ChapterPlan/写作档位/MenuCard/
// DirectorStatus/ChapterOutcome/ReviewInput),此处不再手写镜像;编译期经 api.director /
// api.settings 方法签名推导进 RendererApi(window.api 类型,无需显式 d.ts 文件)。
// IPC 是 JSON 序列化边界,类型仅编译期契约;契约变更改 shared 一处即可同步两端。
// M2a Task 6:settings 域只流通脱敏视图(ProviderInfo 无 apiKey),ai:test 只收 providerId ——
// 明文 apiKey 自本边界绝迹(明文域 ProviderConfig/Settings 私有于 main/settings.ts)。

const api = {
  library: {
    list: (): Promise<BookMeta[]> => ipcRenderer.invoke('library:list'),
    create: (input: { title: string; genre?: string; synopsis?: string }): Promise<BookMeta> =>
      ipcRenderer.invoke('library:create', input),
    update: (id: string, patch: Partial<BookMeta>): Promise<BookMeta> =>
      ipcRenderer.invoke('library:update', id, patch),
    delete: (id: string): Promise<void> => ipcRenderer.invoke('library:delete', id)
  },
  book: {
    // 封面:pickCover 弹选择图复制为 cover.png 并返回 dataURL;cover 读已有封面(无则 null)
    pickCover: (bookId: string): Promise<{ cover: string | null }> =>
      ipcRenderer.invoke('book:pickCover', bookId),
    cover: (bookId: string): Promise<{ cover: string | null }> =>
      ipcRenderer.invoke('book:cover', bookId)
  },
  chapters: {
    list: (bookId: string): Promise<ChapterInfo[]> => ipcRenderer.invoke('chapter:list', bookId),
    create: (bookId: string, title: string): Promise<ChapterInfo> =>
      ipcRenderer.invoke('chapter:create', bookId, title),
    read: (bookId: string, chapterId: string): Promise<string> =>
      ipcRenderer.invoke('chapter:read', bookId, chapterId),
    save: (bookId: string, chapterId: string, content: string): Promise<SaveResult> =>
      ipcRenderer.invoke('chapter:save', bookId, chapterId, content),
    rename: (bookId: string, chapterId: string, newTitle: string): Promise<ChapterInfo> =>
      ipcRenderer.invoke('chapter:rename', bookId, chapterId, newTitle),
    remove: (bookId: string, chapterId: string): Promise<void> =>
      ipcRenderer.invoke('chapter:remove', bookId, chapterId)
  },
  snapshots: {
    list: (bookId: string, chapterId: string): Promise<SnapshotInfo[]> =>
      ipcRenderer.invoke('snapshot:list', bookId, chapterId),
    restore: (bookId: string, chapterId: string, name: string): Promise<string> =>
      ipcRenderer.invoke('snapshot:restore', bookId, chapterId, name),
    force: (bookId: string, chapterId: string): Promise<SnapshotInfo | null> =>
      ipcRenderer.invoke('snapshot:force', bookId, chapterId)
  },
  ai: {
    run: (p: AiRunRequest): Promise<{ runId: string }> => ipcRenderer.invoke('ai:run', p),
    cancel: (runId: string): Promise<void> => ipcRenderer.invoke('ai:cancel', runId),
    // M2a Task 6:byId 直测 —— 只传 providerId,主进程读明文设置文件组装;渲染层不再接触 key
    test: (providerId: string): Promise<AiTestOutcome> => ipcRenderer.invoke('ai:test', providerId),
    // on* 订阅主进程推送,返回退订函数(渲染层 useEffect 清理用)
    onChunk: (cb: (e: AiChunkEvent) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, e: AiChunkEvent): void => cb(e)
      ipcRenderer.on('ai:chunk', listener)
      return () => {
        ipcRenderer.removeListener('ai:chunk', listener)
      }
    },
    onDone: (cb: (e: AiDoneEvent) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, e: AiDoneEvent): void => cb(e)
      ipcRenderer.on('ai:done', listener)
      return () => {
        ipcRenderer.removeListener('ai:done', listener)
      }
    }
  },
  settings: {
    // settings:get —— 读取全部服务商脱敏视图(ProviderInfo,无 apiKey);首次启动(设置文件
    // 不存在)主进程自动落 DeepSeek 默认模板(空 Key)。
    get: (): Promise<SettingsView> => ipcRenderer.invoke('settings:get'),
    // upsert —— id 已存在则原位更新、否则追加(空 id 由主进程分配 UUID);key 省略/空串 =
    // 保留原 Key,填了 = 替换;isDefault 更新保留、新增按「列表空或尚无默认」自动设默认
    upsert: (p: ProviderUpsertInput): Promise<SettingsView> =>
      ipcRenderer.invoke('settings:upsert', p),
    // setDefault —— 把指定 id 设为默认并清掉其余默认(返回脱敏视图)
    setDefault: (id: string): Promise<SettingsView> =>
      ipcRenderer.invoke('settings:setDefault', id),
    // remove —— 删除指定服务商(允许删光;删除默认后不在此自动补,由渲染层负责;返回脱敏视图)
    remove: (id: string): Promise<SettingsView> => ipcRenderer.invoke('settings:remove', id)
  },
  director: {
    // 方向提案:AI 返回方向卡列表(每张含 题材/卖点/一句话);输入可空,读偏好兜底
    propose: (bookId: string, 输入?: string): Promise<{ 卡: MenuCard[] }> =>
      ipcRenderer.invoke('director:propose', bookId, 输入),
    // 圈定方向卡(落盘 _plan/menu.json,state.step=menu;generatePlan 的锚点)
    choose: (bookId: string, 卡: MenuCard): Promise<void> =>
      ipcRenderer.invoke('director:choose', bookId, 卡),
    // 取消当前书进行中的导演台 AI 请求
    cancel: (bookId: string): Promise<void> => ipcRenderer.invoke('director:cancel', bookId),
    // 读取已选方向卡(无则 null)
    getMenu: (bookId: string): Promise<MenuCard | null> =>
      ipcRenderer.invoke('director:getMenu', bookId),
    // 读取/保存已落盘章纲(断点恢复与作者手改)
    getOutline: (bookId: string, sortKey: string): Promise<ChapterPlan | null> =>
      ipcRenderer.invoke('director:getOutline', bookId, sortKey),
    saveOutline: (bookId: string, sortKey: string, cp: ChapterPlan): Promise<ChapterPlan> =>
      ipcRenderer.invoke('director:saveOutline', bookId, sortKey, cp),
    // 全书规划(支持 includeAlt 控制是否附带备选;成功后 state.step=plan-review)
    plan: (bookId: string, opts?: { includeAlt?: boolean }): Promise<{ plan: PlanDoc; 候选: PlanDoc[] }> =>
      ipcRenderer.invoke('director:plan', bookId, opts),
    // 批准规划(写 plan.json + step=approved;方向性人工裁决才落批准态)
    approve: (bookId: string, doc: PlanDoc): Promise<void> =>
      ipcRenderer.invoke('director:approve', bookId, doc),
    // 滚动规划下一章:返回章纲(含 3 个标题候选),落盘 _plan/章纲/<sortKey>.json
    next: (bookId: string, sortKey: string): Promise<ChapterPlan> =>
      ipcRenderer.invoke('director:next', bookId, sortKey),
    // 按章纲写正文(生成+自审+旧稿快照落盘,一次性返回无流式;每章停在 awaiting-review)
    // 按章纲写正文(生成+自审+旧稿快照落盘,一次性返回无流式;每章停在 awaiting-review)。
    // repairNote 非空 = 带外部返修意见(质检一致性问题)在旧稿上修订首稿,而非全新写。
    write: (bookId: string, sortKey: string, repairNote?: string): Promise<ChapterOutcome> =>
      ipcRenderer.invoke('director:write', bookId, sortKey, repairNote),
    // 总编审阅:裁决/意见追加进偏好.md(后续章纲/正文自动注入),并把该章键记入已审
    review: (bookId: string, sortKey: string, input: ReviewInput): Promise<void> =>
      ipcRenderer.invoke('director:review', bookId, sortKey, input),
    // 设置自动续写档位(每章/每卷/全自动;随 状态.json 持久化,重启续用)
    setGear: (bookId: string, 档位: 写作档位): Promise<void> =>
      ipcRenderer.invoke('director:gear', bookId, 档位),
    // 导演状态快照(UI 冷启动/断点续跑判断用;含 reviewedKeys/档位)
    status: (bookId: string): Promise<DirectorStatus> =>
      ipcRenderer.invoke('director:status', bookId),
    // 偏好记录全文(导演台【偏好记录】查看;无记录/文件缺失返回空串)
    preferences: (bookId: string): Promise<{ text: string }> =>
      ipcRenderer.invoke('director:preferences', bookId),
    // 清空偏好记录(写回空串、保留 偏好.md 文件;UI 带确认 Modal 后调用)
    clearPreferences: (bookId: string): Promise<void> =>
      ipcRenderer.invoke('director:preferencesClear', bookId)
  },
  audit: {
    // AI 调用账本:最近 N 条(M2a Task 4;倒序最新在前,缺省 100;账本不存在 → [];UI 展示在 T7)
    list: (opts?: { limit?: number }): Promise<AuditEntry[]> =>
      ipcRenderer.invoke('audit:list', opts)
  },
  quality: {
    // M2a Task 7 质检面板三操作 + 摘要读取;形状单一来源 shared/types(DeaiResult/ChapterSummary/
    // ConsistencyResult —— CIssue/Deai* 已自 main/quality 上提),不引入 main 类型。
    // - deai:去 AI 味确定性评分(收编辑器最新正文;主进程纯规则直算,不经 AI)
    deai: (text: string): Promise<DeaiResult> => ipcRenderer.invoke('quality:deai', text),
    // - summaryRead:读已落盘摘要(尚未生成 → null)
    summaryRead: (bookId: string, sortKey: string): Promise<ChapterSummary | null> =>
      ipcRenderer.invoke('quality:summaryRead', bookId, sortKey),
    // - summary:生成并落盘摘要(该 sortKey 无正文 → null;失败 invoke 拒绝,错误为中文文案)
    summary: (bookId: string, sortKey: string): Promise<ChapterSummary | null> =>
      ipcRenderer.invoke('quality:summary', bookId, sortKey),
    // - consistency:一致性检查分级报告(ok:false 时 error 为中文文案)
    consistency: (bookId: string, sortKey: string): Promise<ConsistencyResult> =>
      ipcRenderer.invoke('quality:consistency', bookId, sortKey)
  },
  assistant: {
    // 墨小助自由对话:messages 含 system(项目上下文)+ user/assistant 历史,一次性返回 AI 回复。
    chat: (bookId: string, messages: { role: string; content: string }[]): Promise<{ text: string }> =>
      ipcRenderer.invoke('assistant:chat', bookId, messages)
  },
  search: {
    // 书库全文检索(M2b Task 2):跨书检索当前书库,返回扁平命中(书/章字段随行;片段为纯文本)。
    // 查询前主进程自动保证索引新鲜(首查/书章变更后重建,见主进程 ipc.ts 注释),渲染层无需关心。
    query: (q: string, opts?: SearchQueryOptions): Promise<SearchResult[]> =>
      ipcRenderer.invoke('search:query', q, opts)
  },
  setting: {
    // 角色/世界观设定文档(M2b Task 3;单一来源 shared/types 的 SettingInfo/SettingKind/SettingPatch):
    // 存于书库 `书/角色|世界观/<消毒名>.md`,纯文件 CRUD(消毒/重名/书不存在 中文错误主进程给出)。
    // - list:某类全部设定(含正文与 mtime;目录缺失 → [])
    list: (bookId: string, kind: SettingKind): Promise<SettingInfo[]> =>
      ipcRenderer.invoke('setting:list', bookId, kind),
    // - create:新建(名称消毒后即文件名;重名 reject,错误为中文文案)
    create: (bookId: string, kind: SettingKind, name: string, body: string): Promise<SettingInfo> =>
      ipcRenderer.invoke('setting:create', bookId, kind, name, body),
    // - update:改名/改正文(可只改其一;name 省略=不改名,body 省略=正文不变;改后返回新状态)
    update: (
      bookId: string,
      kind: SettingKind,
      name: string,
      patch: SettingPatch
    ): Promise<SettingInfo> => ipcRenderer.invoke('setting:update', bookId, kind, name, patch),
    // - remove:删除(幂等;文件不存在也成功)
    remove: (bookId: string, kind: SettingKind, name: string): Promise<void> =>
      ipcRenderer.invoke('setting:remove', bookId, kind, name)
  },
  style: {
    // 风格蒸馏与风格档案(M2b Task 4;单一来源 shared/types 的 StyleStats/DistillNote/
    // StyleDistillResult/StyleAdoptResult)。生成只落草稿 style.draft.md;人工【采纳】才覆盖
    // 正式 style.md(主进程自动把旧档案备份为 style.md.bak-时间戳)。
    // - distill:粘贴作家样本 → 统计 + AI 提炼 → 草稿全文(已落盘 style.draft.md)
    distill: (bookId: string, 样本: string): Promise<StyleDistillResult> =>
      ipcRenderer.invoke('style:distill', bookId, 样本),
    // - saveDraft:保存草稿的人工编辑(采纳复制的是文件内容,编辑后须先保存)
    saveDraft: (bookId: string, text: string): Promise<void> =>
      ipcRenderer.invoke('style:saveDraft', bookId, text),
    // - getDraft:读回草稿全文(无草稿/文件缺失 → null;UI 重开时恢复上次编辑)
    getDraft: (bookId: string): Promise<string | null> =>
      ipcRenderer.invoke('style:getDraft', bookId),
    // - adoptDraft:备份旧 style.md 后以草稿覆盖(成功 { ok:true };失败为中文错误 reject)
    adoptDraft: (bookId: string): Promise<StyleAdoptResult> =>
      ipcRenderer.invoke('style:adoptDraft', bookId)
  },
  backup: {
    // 整书备份(M2b Task 5;单一来源 shared/types 的 BackupResult/BackupStatus):
    // 导出 `_backup/{书名}-备份-{YYYYMMDD-HHmmss}.txt|.json`(txt = 分章标题+正文,
    // json = meta/style/设定/章节[+摘要]/plan);自动备份在章节保存与导演写章后按 5 分钟节流触发。
    // - run:手动立即备份(不受节流限制),返回 { 目录, 文件:[txt,json], 章节数, 字数 }
    run: (bookId: string): Promise<BackupResult> => ipcRenderer.invoke('backup:run', bookId),
    // - status:上次备份时间/路径 + 本次将写入的目录 + 节流分钟(从未备份 → 三个「上次」字段为 null)
    status: (bookId: string): Promise<BackupStatus> => ipcRenderer.invoke('backup:status', bookId)
  },
  app: {
    // 数据目录(M4 Task 1 ②③;单一来源 shared/types 的 UserDataDirInfo/DataMigrationResult):
    // - dataDirInfo:当前生效目录 + 旧目录(`AI写作助手`)/新目录(`墨河`)路径 + 决策原因
    //   (legacy-exists 沿用 / migrated 已迁移 / new-exists / fresh-install)+ 是否可迁移;
    // - migrateData:一次性迁移到新目录(复制 → 校验 → 旧目录改名为 `.bak-{ts}` 备份);
    //   成功 { ok:true, newDir, backupDir, books, settingsBytes },需重启应用完全切换;
    //   失败 { ok:false, error(中文) } —— 旧目录原样保留、部分复制的新目录已回滚删除。
    dataDirInfo: (): Promise<UserDataDirInfo> => ipcRenderer.invoke('app:dataDirInfo'),
    migrateData: (): Promise<DataMigrationResult> => ipcRenderer.invoke('app:migrateData'),
    // 应用维护(更新/卸载):维护信息 + 打开目录 + 拉起卸载器后退出。
    maintenanceInfo: (): Promise<{
      installed: boolean
      portable: boolean
      uninstallerPath: string | null
      installDir: string
      dataDir: string
    }> => ipcRenderer.invoke('app:maintenanceInfo'),
    openInstallDir: (): Promise<string | void> => ipcRenderer.invoke('app:openInstallDir'),
    openDataDir: (): Promise<string> => ipcRenderer.invoke('app:openDataDir'),
    uninstall: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('app:uninstall')
  },
  update: {
    // 自动更新(M4 Task 4;类型单一来源 shared/types 的 UpdateStatusView/UpdateCheckView/
    // UpdateDownloadView,不引 main 类型):
    // - status:**只读**状态(当前版本 / 是否启用 + 原因中文说明 / feed / 阶段 / 上次与下次自动检查时刻)。
    //   `enabled:false` 时 reasonText 就是"为什么不启用"(未打包 / MOHE_DISABLE_UPDATER / 未配置仓库),
    //   主进程不会因此发起任何网络请求;
    // - check:用户点「检查更新」→ 不受每日节流限制;未启用时 performed:false(一个请求都不发);
    // - download:下载已发现的新版本(应用**从不**自动下载;下载完成后状态变 downloaded,
    //   提示「重启应用即可安装」,退出时由 electron-updater 完成安装)。
    // 注:绿色版(portable)不支持自动更新,只对 NSIS 安装版有效。
    status: (): Promise<UpdateStatusView> => ipcRenderer.invoke('update:status'),
    check: (): Promise<UpdateCheckView> => ipcRenderer.invoke('update:check'),
    download: (): Promise<UpdateDownloadView> => ipcRenderer.invoke('update:download'),
    /** 下载完成后立刻退出并安装(成功即退出进程,重启后是新版)。 */
    install: (): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('update:install')
  },
  publish: {
    // 一键发布(M3 Task 4;类型单一来源 shared/types 的 PublishConfigView/PublishPreview/
    // PublishRunResult/PublishUndoResult,不引 main 类型):
    // - getConfig:发布配置**脱敏视图**(repoUrl/branch/hasToken/tokenMasked/autoPublish/publishDir)
    //   —— Token 明文永不过这道边界;
    getConfig: (): Promise<PublishConfigView> => ipcRenderer.invoke('publish:config:get'),
    // - setConfig:保存发布配置;token 省略/空串 = **保留**旧 Token(UI 只显示掩码,留空即不改)
    setConfig: (patch: PublishConfigPatch): Promise<PublishConfigView> =>
      ipcRenderer.invoke('publish:config:set', patch),
    // - preview:发布前的内容清单(章节与字数 / 产物文件名 / 目标目录 / 远端(已剥凭据)/ 档位);
    //   excludeSortKeys = 本次**不发布**的章节编号(仅本次生效,不落盘)
    preview: (bookId: string, opts?: { excludeSortKeys?: string[] }): Promise<PublishPreview> =>
      ipcRenderer.invoke('publish:preview', bookId, opts),
    // - run:执行发布(off → ok:false 中文拒绝;public → 提交(+推送);private → 本地内容包)
    run: (bookId: string, opts?: { excludeSortKeys?: string[] }): Promise<PublishRunResult> =>
      ipcRenderer.invoke('publish:run', bookId, opts),
    // - undo:撤销上次发布(生成还原提交再推送;无远端/无历史 → ok:false 中文提示)
    undo: (bookId: string): Promise<PublishUndoResult> =>
      ipcRenderer.invoke('publish:undo', bookId),
    // - exportEpub:导出 EPUB3(M3 Task 5)**本地产物** —— 不进 git、不推送、不看发布档位;
    //   excludeSortKeys = 本次不导出的章节(与预览清单同一套勾选,仅本次生效)
    exportEpub: (
      bookId: string,
      opts?: { excludeSortKeys?: string[] }
    ): Promise<PublishEpubResult> => ipcRenderer.invoke('publish:exportEpub', bookId, opts),
    // - exportTxt:全书拼成单个 .txt,写到「文档/墨河导出/」,返回 { path, chapters }
    exportTxt: (bookId: string): Promise<{ path: string; chapters: number }> =>
      ipcRenderer.invoke('publish:exportTxt', bookId)
  }
}

contextBridge.exposeInMainWorld('api', api)
export type RendererApi = typeof api
