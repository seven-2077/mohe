import type {
  BookMeta,
  ChapterInfo,
  SaveResult,
  SettingInfo,
  SettingKind,
  SettingPatch,
  SnapshotInfo
} from '../../../shared/types'

// 渲染层唯一的数据访问入口:组件一律经由这里调用,不直接触碰 window.api。
// 类型契约来自 src/shared/types(单一来源)与 window.api 的方法签名,此处仅做类型化再导出。

export const api = window.api

export type {
  BookMeta,
  ChapterInfo,
  SaveResult,
  SettingInfo,
  SettingKind,
  SettingPatch,
  SnapshotInfo
}

export interface CreateBookInput {
  title: string
  genre?: string
  synopsis?: string
}

// ---- AI 服务商设置类型:M2a Task 6 起为「脱敏视图」(SettingsView/ProviderInfo —— 不含明文
// Key 字段,以 hasKey/keyMasked 呈现;upsert 输入为 ProviderUpsertInput,key 省略/空串 = 保留旧值)。
// 形状经 window.api.settings 方法签名(Awaited<ReturnType<...>>/Parameters<...>)推导,
// 单一来源仍是 shared/types,渲染层不重复声明 ----
export type SettingsData = Awaited<ReturnType<typeof api.settings.get>>
export type ProviderSettings = SettingsData['providers'][number]
/** settings:upsert 输入补丁(id 已存在→原位更新;key 省略/空串=保留原 Key;空 id=新增)。 */
export type ProviderUpsert = Parameters<typeof api.settings.upsert>[0]

// ---- AI 导演台(M1.5 Task 7):命名类型经 window.api.director 方法签名推导;
// 形状单一来源 shared/types(PlanDoc/ChapterPlan/MenuCard/DirectorStatus/ChapterOutcome/ReviewInput);
// IPC 为 JSON 边界,渲染层不 import main/director ----
/** 方向卡(题材+卖点+一句话;同 shared/types MenuCard)。 */
export type DirectorMenuCard = Awaited<ReturnType<typeof api.director.propose>>['卡'][number]
/** 全书规划(同 shared/types PlanDoc;题材/卖点/世界观/人物/卷)。 */
export type DirectorPlanDoc = Awaited<ReturnType<typeof api.director.plan>>['plan']
/** 导演状态快照(同 shared/types DirectorStatus;plan/awaitingKey 可空)。 */
export type DirectorStatusResult = Awaited<ReturnType<typeof api.director.status>>
/** 章纲(同 shared/types ChapterPlan;sortKey 已由主进程回填,含标题候选 3)。 */
export type DirectorChapterPlan = Awaited<ReturnType<typeof api.director.next>>
/** 正文写作结果(同 shared/types ChapterOutcome)。 */
export type DirectorWriteResult = Awaited<ReturnType<typeof api.director.write>>
/** 审阅裁决输入(同 shared/types ReviewInput;verdict 为 继续/整章重写/自定义)。 */
export type DirectorReviewInput = Parameters<typeof api.director.review>[2]

// ---- 质检面板(M2a Task 7):命名类型经 window.api.quality 方法签名推导;
// 形状单一来源 shared/types(DeaiResult/ChapterSummary/ConsistencyResult/CIssue) ----
/** 去 AI 味评分结果(同 shared DeaiResult;score 0-100 疑似指数 + 命中清单)。 */
export type QualityDeaiResult = Awaited<ReturnType<typeof api.quality.deai>>
/** 章节摘要(同 shared ChapterSummary;生成前/读取缺失为 null)。 */
export type QualitySummary = NonNullable<Awaited<ReturnType<typeof api.quality.summaryRead>>>
/** 一致性检查结果(同 shared ConsistencyResult;ok:false 携带中文 error)。 */
export type QualityConsistencyResult = Awaited<ReturnType<typeof api.quality.consistency>>
/** 一致性问题的单条(同 shared CIssue;级别/类型/章节依据/设定依据/说明)。 */
export type QualityIssue = Extract<QualityConsistencyResult, { ok: true }>['问题'][number]

// ---- 书库搜索(M2b Task 2):命名类型经 window.api.search 方法签名推导;
// 形状单一来源 shared/types(SearchResult/SearchQueryOptions);渲染层不重复声明 ----
/** 单个检索命中(书/章字段随行;snippet 纯文本,展示时经 lib/highlight 加亮关键词)。 */
export type SearchHit = Awaited<ReturnType<typeof api.search.query>>[number]
/** search:query 输入(limit 可选;主进程负责归一/转义与索引新鲜度)。 */
export type SearchQueryOpts = Parameters<typeof api.search.query>[1]

// ---- 风格蒸馏(M2b Task 4):命名类型经 window.api.style 方法签名推导;
// 形状单一来源 shared/types(StyleStats/DistillNote/StyleDistillResult/StyleAdoptResult) ----
/** style:distill 返回(统计 + 已落盘 style.draft.md 全文)。 */
export type StyleDistillResult = Awaited<ReturnType<typeof api.style.distill>>
/** 风格蒸馏的确定性量化统计(StyleStats;字段为固定小数位数值,展示按口径格式化)。 */
export type StyleStats = StyleDistillResult['stats']

// ---- 整书备份(M2b Task 5):命名类型经 window.api.backup 方法签名推导;
// 形状单一来源 shared/types(BackupResult/BackupStatus/BackupDocument) ----
/** backup:run 返回(目录 + [txt,json] 文件路径 + 章节数/字数)。 */
export type BackupRunResult = Awaited<ReturnType<typeof api.backup.run>>
/** backup:status 返回(上次备份时间/路径 + 目标目录 + 节流分钟;从未备份 → null)。 */
export type BackupStatusView = Awaited<ReturnType<typeof api.backup.status>>

// ---- 一键发布(M3 Task 4):命名类型经 window.api.publish 方法签名推导;
// 形状单一来源 shared/types(PublishConfigView/PublishPreview/PublishRunResult/PublishUndoResult
// —— 全部无明文 Token 字段;配置域与 settings 的脱敏视图同法) ----
/** publish:config:get/set 返回(脱敏发布配置:hasToken/tokenMasked,无明文 Token)。 */
export type PublishConfigData = Awaited<ReturnType<typeof api.publish.getConfig>>
/** publish:config:set 输入补丁(token 省略/空串 = 保留旧 Token)。 */
export type PublishConfigPatchInput = Parameters<typeof api.publish.setConfig>[0]
/** publish:preview 返回(将公开的内容清单:章节/字数/产物文件名/目录/远端/档位)。 */
export type PublishPreviewData = Awaited<ReturnType<typeof api.publish.preview>>
/** 清单里的单章条目(sortKey/title/wordCount/排除)。 */
export type PublishPreviewChapter = PublishPreviewData['章节'][number]
/** publish:run 返回(ok:true 分公开/私密两形;ok:false 携带中文 error)。 */
export type PublishRunOutcome = Awaited<ReturnType<typeof api.publish.run>>
/** publish:undo 返回(ok:true 携带目标/还原提交与方式;ok:false 携带中文 error)。 */
export type PublishUndoOutcome = Awaited<ReturnType<typeof api.publish.undo>>
/** publish:exportEpub 返回(M3 Task 5:EPUB3 本地产物 —— 路径/规模/包内条目;ok:false 携带中文 error)。 */
export type PublishEpubOutcome = Awaited<ReturnType<typeof api.publish.exportEpub>>

// ---- 数据目录(M4 Task 1):命名类型经 window.api.app 方法签名推导;
// 形状单一来源 shared/types(UserDataDirInfo/DataMigrationResult);渲染层不重复声明 ----
/** 数据目录现状(当前生效目录 / 旧目录 / 新目录 / 决策原因 / 是否可迁移)。 */
export type DataDirInfo = Awaited<ReturnType<typeof api.app.dataDirInfo>>
/** 迁移结果(ok:true 携带新目录与旧目录备份路径;ok:false 携带中文错误)。 */
export type DataDirMigrationOutcome = Awaited<ReturnType<typeof api.app.migrateData>>
