export type PublishMode = 'off' | 'public' | 'private'
export interface BookMeta {
  id: string
  title: string
  genre: string
  synopsis: string
  styleNote: string
  publish: PublishMode
  createdAt: string
  updatedAt: string
}
export interface ChapterInfo {
  id: string
  title: string
  sortKey: string
  wordCount: number
  updatedAt: string
}
export interface SaveResult {
  ok: boolean
  wordCount: number
  updatedAt: string
  snapshotTaken: boolean
}
export interface SnapshotInfo {
  name: string
  at: string
  bytes: number
}

// ---- director 域类型(单一来源:director/planfiles · parse · engine 与 preload 镜像统一于此;
// IPC JSON 边界契约同形;shared 为最底层,不得 import main) ---------------------------
export interface PlanDoc {
  题材: string
  卖点: string[]
  世界观: string
  人物: { 姓名: string; 定位: string; 性格: string }[]
  卷: { 标题: string; 走向: string; 章数建议: number }[]
}

export interface ChapterPlan {
  sortKey: string
  目的: string
  开头钩子: string
  节拍: { 目标: string; 障碍: string; 悬念: string }[]
  情绪: string
  章末钩子: string
  预计字数: number
  标题候选: string[]
}

/** 自动续写档位(仅影响 UI 自动循环的停点,不改变引擎单章语义)。 */
export type 写作档位 = '每章' | '每卷' | '全自动'

export interface DirectorState {
  step: 'idle' | 'menu' | 'plan-review' | 'approved' | 'rolling' | 'writing' | 'awaiting-review'
  currentKey: string | null
  /** 已提交过审阅反馈的章节键(review() 落盘追加;幂等解锁「写下一章」,重启后不强制重审)。 */
  reviewedKeys: string[]
  /** 导演台自动档位(UI 顶部选择器写入;随状态持久化,重启续用)。 */
  档位: 写作档位
  version: number
}

/** 方向卡(parse 归一契约:{ 题材; 卖点: string[]; 一句话 },落盘 _plan/menu.json)。 */
export interface MenuCard {
  题材: string
  卖点: string[]
  一句话: string
}

// ---- quality 域类型(M2a:章节摘要,单一来源 planfiles/quality 镜像统一于此) -----------------
/** 章节摘要(M2a Task 2:落盘 _plan/摘要/{sortKey}.json;sortKey 由调用方回填,摘要 ≤300 字契约)。 */
export interface ChapterSummary {
  sortKey: string
  /** 本章情节的一段话概括(≤300 字) */
  摘要: string
  /** 本章推动剧情的关键变化/事件,每项一句话 */
  关键变化: string[]
  /** 本章正文实际登场的人物姓名(以正文为准,不臆造) */
  出场人物: string[]
  /** 本章整体情绪的一句话标签 */
  情绪: string
}

/** director:status 返回(与引擎 Director.status 实际返回一致:plan/awaitingKey 声明为可选+可空)。 */
export interface DirectorStatus {
  step: DirectorState
  plan?: PlanDoc | null
  planApproved: boolean
  awaitingKey?: string | null
}

/** director:write 返回(原 engine.ChapterOutcome)。 */
export interface ChapterOutcome {
  ok: boolean
  wordCount: number
  selfCheckPass: boolean
  issues: string[]
}

/** director:review 输入(原 engine.ReviewInput)。 */
export type ReviewInput = { verdict: '继续' | '整章重写' | '自定义'; note?: string }

// ---- quality 域类型(M2a Task 4:AI 调用账本,单一来源 quality/audit 镜像统一于此;
// IPC JSON 边界契约同形;UI 展示(T7)与 preload 直接消费本组类型) ----------------
/** AI 调用账本行场景(每次 AI 调用写入一行;各服务/引擎调用点对应一个值)。 */
export const AUDIT_SCENES = [
  'm1-run',
  'director',
  'summary',
  'consistency',
  'distill',
  'test',
  /** M3 Task 4:一键发布/撤销发布的流程记账(不进 AI 调用语义,只记动作与成败) */
  'publish',
  'unknown'
] as const
/** AI 调用场景字面量。 */
export type AuditScene = (typeof AUDIT_SCENES)[number]

/** AI 调用账本单行(追加进 userData/ai-audit.jsonl;每行恰一个 JSON 对象)。 */
export interface AuditEntry {
  /** ISO 时间戳(记录时刻;helper 缺省自动补,测试可注入固定值) */
  ts: string
  场景: AuditScene
  /** 该场景下的动作描述(如 continue / 正文生成 / 章节摘要 / 连接测试) */
  动作: string
  /** AI 返回文本字符数(失败/无产出为 0) */
  chars: number
  /** token 估算 = chars/2(向上取整;纯字符数估算法) */
  tokensEstimate: number
  /** 'mock'(baseUrl 以 mock:// 开头)或 baseUrl 的 host(如 api.deepseek.com / localhost:11434) */
  provider: string
  /** 本次调用是否成功(HTTP/流内错误/取消等 → false) */
  ok: boolean
  /** 失败原因(中文文案;成功时省略) */
  error?: string
}

// ---- quality 域类型(M2a Task 7:质检面板跨 IPC DTO —— CIssue/ConsistencyResult/Deai* 自
// quality 服务模块上提单源于此;consistency.ts/deai.ts type-import 并 re-export 保持既有
// `from '../quality/consistency'` 调用方路径,preload/渲染层 from shared —— 沿用 Task 2
// ChapterSummary / Task 4 AuditEntry 的跨边界单源先例;shared 为最底层,不得 import main) -----
/** 一致性问题的级别白名单(🔴 确认冲突 > 🟠 可能冲突 > 🟡 轻微存疑;报告按此降序展示)。 */
export const ISSUE_LEVELS = ['🔴', '🟠', '🟡'] as const
/** 一致性问题级别字面量(ISSUE_LEVELS 派生)。 */
export type CIssue级别 = (typeof ISSUE_LEVELS)[number]
/** 一致性问题的类型白名单(与提示词「类型只能取下列之一」同源)。 */
export const ISSUE_TYPES = ['设定', '人物', '时间线', '事实', '文风'] as const
/** 一致性问题类型字面量(ISSUE_TYPES 派生)。 */
export type CIssue类型 = (typeof ISSUE_TYPES)[number]

/** 一致性检查的单个分级问题(依据字段必填非空;AI JSON 内杂键一律不收)。 */
export interface CIssue {
  级别: CIssue级别
  类型: CIssue类型
  /** 章节依据:引用本章正文原句或情节 */
  章节依据: string
  /** 设定依据:引用所对照的设定 / 摘要原文 */
  设定依据: string
  /** 说明:一句话讲清冲突点与核对方向 */
  说明: string
}

/** checkConsistency 返回:ok 时携带按级别排序(🔴>🟠>🟡)的问题列表(可空=无问题);失败携带中文错误。 */
export type ConsistencyResult = { ok: true; 问题: CIssue[] } | { ok: false; error: string }

/** 去 AI 味命中严重档:strong=单独出现即高度可疑;weak=人类也会写、需聚集才可疑。 */
export type DeaiSeverity = 'strong' | 'weak'

/** 去 AI 味评分的单条规则命中(rule 为稳定中文规则名;count/sample 语义见 main/quality/deai.ts)。 */
export interface DeaiHit {
  /** 规则中文名,如「禁用词·强档」 */
  rule: string
  severity: DeaiSeverity
  /** 该规则在本文本中的真实统计量(命中次数/同形句数等) */
  count: number
  /** 抽样例:首个命中的上下文,去空白后截 ≤20 字 */
  sample: string
}

/** 去 AI 味确定性评分结果(score ∈ [0,100],越高越像机器批量输出;指数含义见 main/quality/deai.ts)。 */
export interface DeaiResult {
  score: number
  hits: DeaiHit[]
}

// ---- settings 域类型(M2a Task 6:脱敏视图,单一来源:main/settings.ts 与 preload 镜像统一于此;
// IPC JSON 边界只流通本组「无明文 key」类型 —— apiKey 明文域(ProviderConfig/Settings)自本文件
// 移出、归 main/settings.ts 私有,结构类型上保证渲染层绝无 apiKey 字段路径) ----------------
/** 单个服务商的脱敏视图(settings:get/upsert/setDefault/remove 返回;绝不携带 apiKey)。 */
export interface ProviderInfo {
  id: string
  name: string
  baseUrl: string
  model: string
  /** 是否已保存明文 Key(仅布尔,不透出任何 key 内容)。 */
  hasKey: boolean
  /** Key 展示串:有 key → 掩码(如 'sk-••••1234';长度 ≤8 全掩码);无 key → '未设置'。 */
  keyMasked: string
  /** 是否默认服务商(原 ProviderConfig.isDefault,原样透传)。 */
  isDefault?: boolean
}

/** settings:get / upsert / setDefault / remove 的返回值:脱敏视图(providers 均为 ProviderInfo)。 */
export interface SettingsView {
  providers: ProviderInfo[]
}

/**
 * settings:upsert 输入(M2a Task 6:key 语义化 —— 不再整体回传明文 ProviderConfig):
 * - id:'' 表示新增(主进程分配 UUID);命中既有 id → 原位更新。
 * - key 省略或空串 = 保留原 Key(仅主进程按 id 取旧明文合并);填了 = 替换(新增时为空 Key 也可)。
 * - isDefault 不在此透传:更新保留原值;新增时主进程按「列表为空或尚无默认」自动设为默认。
 */
export interface ProviderUpsertInput {
  id: string
  name: string
  baseUrl: string
  model: string
  key?: string
}

// ---- search 域类型(M2b Task 2:书库全文检索 IPC DTO,单一来源 src/main/search/indexer 镜像
// 统一于此;IPC JSON 边界契约同形;shared 为最底层,不得 import main) -------------------
/** 单个章节命中(扁平形:书/章字段随行回填;命中片段为纯文本,UI 端负责关键词加亮)。 */
export interface SearchResult {
  bookId: string
  bookTitle: string
  sortKey: string
  chapterTitle: string
  /** 命中位置附近的正文片段(前后各约 30 字;纯文本,无高亮标记)。 */
  snippet: string
}

/** search:query 输入(主进程负责查询归一 + MATCH/LIKE 参数化;limit = 命中数上限)。 */
export interface SearchQueryOptions {
  /** 返回的命中数上限(默认 30;越界钳制到 [1,100])。 */
  limit?: number
}

// ---- setting 域类型(M2b Task 3:角色/世界观设定文档,单一来源 src/main/domain/settingstore;
// 文件落书库 `书/角色|世界观/<消毒名>.md`;IPC JSON 边界契约同形;shared 为最底层,不得 import main) -----
/** 设定类别:char = 角色目录,world = 世界观目录(目录名与消毒语义见 domain/settingstore)。 */
export type SettingKind = 'char' | 'world'

/** 单个设定文档(list/read/create/update 返回;name 为消毒后文件名(去 .md),body 为全文)。 */
export interface SettingInfo {
  name: string
  /** 设定正文全文(UTF-8;空串 = 空文件) */
  body: string
  /** 文件最后修改时间(ISO;UI 列表排序/展示用) */
  mtime: string
}

/** setting:update 输入(名字不变只改正文 → 仅 body;改名 → name 为新消毒名,需过重名保护)。 */
export interface SettingPatch {
  /** 新名称(省略 = 不改名;改后经 sanitizeName 消毒,冲突抛中文) */
  name?: string
  /** 新正文(省略 = 正文不变) */
  body?: string
}

// ---- style 域类型(M2b Task 4:风格蒸馏,单一来源 src/main/quality/distill 与 domain/stylefile;
// IPC JSON 边界契约同形;shared 为最底层,不得 import main) ----------------
/** 风格蒸馏的确定性量化统计(computeStats 纯函数输出;固定小数位,同一样本恒定复现)。
 *  各项口径的精确文字见 main/quality/distill.ts 的注释与 toStyleDraft 生成的统计表。 */
export interface StyleStats {
  /** 样本字数:参与统计的非空白字符数(样本超上限截尾后,统计以截后文本为准,与 AI 提炼同源) */
  样本字数: number
  /** 段落数:按换行切分的非空段落个数 */
  段落数: number
  /** 句数:完整句(以 。！？!?… 结尾)与无标点段尾残余句合计 */
  句数: number
  /** 句长均值:各句去空白字数平均,保留 1 位小数(字/句) */
  句长均值: number
  /** 句长离散度:句长变异系数 CV = 标准差 / 均值,保留 2 位小数(趋 0 = 句长整齐、节奏机械) */
  句长离散度: number
  /** 对话占比:含引号字符(「」『』“”‘’"' )的句子占全部句子的比例,0-1 保留 2 位小数 */
  对话占比: number
  /** 虚词率:「的地得了着过把被」占非空白字数比例,0-1 保留 4 位小数(与去 AI 味 deai 同词表) */
  虚词率: number
  /** 第一人称比例:以 我/俺/咱/吾 起句的句子占全部句子的比例,0-1 保留 2 位小数 */
  第一人称比例: number
}

/** AI 风格提炼的归一结果(distill 的 chat 输出 JSON 收窄;字段语义见 buildDistillMessages 提示词)。 */
export interface DistillNote {
  /** 文风要点:句式 / 用词 / 氛围 各一段可执行描述;禁忌 = 该风格下应避免的写法清单 */
  文风要点: {
    句式: string
    用词: string
    氛围: string
    禁忌: string[]
  }
  /** 示例改写偏好:把「直陈」改为风格化表达的一句话改写示例(≤80 字) */
  示例改写偏好: string
  /** 不适配点:样张特征中与本书可能冲突、需人工判断取舍的点(无则空数组) */
  不适配点: string[]
}

/** style:distill 返回:统计 + 已生成的 style.draft.md 全文(UI 展示统计并可编辑草稿)。 */
export interface StyleDistillResult {
  stats: StyleStats
  /** style.draft.md 全文(Markdown:统计段 + 文风要点段;采纳时整体覆盖 style.md) */
  draft: string
}

/** style:adoptDraft 返回:采纳成功即 { ok: true }(失败由 IPC 以中文错误 reject)。 */
export type StyleAdoptResult = { ok: true }

// ---- backup 域类型(M2b Task 5:整书备份,单一来源 src/main/quality/backup;
// 备份文件落书库根 `_backup/`(或调用方指定目录);IPC JSON 边界契约同形;shared 为最底层,不得 import main) --
/** 备份内的单章(正文全文 + 该章摘要侧车;尚无摘要 → null)。 */
export interface BackupChapter {
  sortKey: string
  title: string
  /** 章节正文全文(UTF-8;读取失败按空串备份,不中断整份备份) */
  正文: string
  /** 该章摘要(_plan/摘要/{sortKey}.json;缺失/坏 JSON → null) */
  摘要: ChapterSummary | null
}

/** 整书备份的结构化 JSON 内容(与同名 .json 文件逐字段一致)。 */
export interface BackupDocument {
  /** 书籍元信息(meta.json 原文;书不存在时根本不会产出备份) */
  meta: BookMeta
  /** 正式风格档案 style.md 全文(缺失/读失败 → null) */
  style: string | null
  /** 角色/世界观设定文档(目录缺失 → 空数组;每项含 name/body/mtime,与该类面板同形) */
  设定: { 角色: SettingInfo[]; 世界观: SettingInfo[] }
  /** 章节(按 sortKey 升序,与章节列表同序) */
  章节: BackupChapter[]
  /** 全书规划 _plan/plan.json(未规划/坏 JSON → null) */
  plan: PlanDoc | null
  /** 生成时间(ISO;由注入时钟决定,与文件名时间戳同源) */
  生成时间: string
}

/** backup:run 返回(同时用于 runBackup/backupBook 的返回契约)。 */
export interface BackupResult {
  /** 备份落盘目录(绝对路径) */
  目录: string
  /** 产出文件(绝对路径,顺序固定为 [txt, json]) */
  文件: string[]
  /** 本次备份的章节数 */
  章节数: number
  /** 全书字数(各章非空白字符数之和,与章节列表同口径) */
  字数: number
}

// ---- publish 域类型(M3 Task 4:发布配置脱敏视图 + 内容清单预览 + 发布/撤销结果,单一来源
// main/settings(发布配置明文域私有于该文件)与 main/publish/publishSite;IPC JSON 边界只流通
// 本组**无明文 PAT**类型 —— 与 settings 域 apiKey 同法:明文 Token 绝不出现在任何 IPC 返回值里;
// shared 为最底层,不得 import main) ---------------------------------------------------
/**
 * 发布配置的脱敏视图(publish:config:get / publish:config:set 的返回值;结构上不含明文 Token)。
 * 字段与 settings.json 的发布明文域一一对应,只有 token 换成 hasToken + tokenMasked。
 */
export interface PublishConfigView {
  /** 发布仓库 URL(远端 origin;空串 = 未配置 → 公开发布只做本地提交) */
  repoUrl: string
  /** 发布分支(缺省 main) */
  branch: string
  /** 是否已保存明文 Token(仅布尔,不透出任何内容) */
  hasToken: boolean
  /** Token 展示串:有 token → 掩码(如 '••••1234');无 → '未设置'(口径同 maskKey) */
  tokenMasked: string
  /** 章节正文落盘后是否自动发布(节流 5 分钟;仅公开档生效) */
  autoPublish: boolean
  /** 发布工作目录的**根目录**覆盖(空串 = 默认 userData/publish-work;每本书在其下建同名子目录) */
  publishDir: string
}

/**
 * publish:config:set 输入(token 语义化,与 settings:upsert 的 key 完全一致):
 * - token 省略或空串 = **保留**磁盘上的旧 Token(UI 留空不丢);
 * - token 非空 = 替换;
 * - 其余字段省略 = 保留旧值(string 字段按 trim 归一)。
 */
export interface PublishConfigPatch {
  repoUrl?: string
  branch?: string
  token?: string
  autoPublish?: boolean
  publishDir?: string
}

/** 内容清单里的单章条目(预览用;排除的章节本次不会导出)。 */
export interface PublishPreviewChapter {
  sortKey: string
  title: string
  /** 本章字数(非空白字符数,与章节列表同口径) */
  wordCount: number
  /** 是否被本次发布排除(UI 勾选「不发布本章」的结果) */
  排除: boolean
}

/** publish:preview 返回:发布前给用户确认的「将公开的内容清单」。 */
export interface PublishPreview {
  bookId: string
  /** 当前发布档位(meta.json 的 publish;off 时也可预览,便于先看清单再切档位) */
  档位: PublishMode
  书名: string
  类型: string
  简介: string
  /** 本次将公开的章节数(总数 - 被排除数) */
  章节数: number
  /** 书内章节总数(用于展示「N / M 章将公开」) */
  总章节数: number
  /** 本次将公开内容的总字数 */
  字数: number
  章节: PublishPreviewChapter[]
  /** 将生成的产物文件名(相对产物目录;公开档 = 站点文件,私密档 = 内容包文件名) */
  产物: string[]
  /** 产物落盘目录(公开档 = 发布工作目录;私密档 = 内容包输出目录) */
  产物目录: string
  /** 远端仓库 URL(**已剥凭据**;空串 = 未配置) */
  远端: string
  /** 发布分支 */
  分支: string
  /** 自动发布开关当前状态(展示用) */
  自动发布: boolean
  /**
   * 发布目录预检告警(M4 Task 2 ②):非空 = 当前发布目录配置有问题(位于书库内 / 链接指向书库内),
   * 内容是**发布时同一句中文拒绝理由** —— UI 以红字展示,但清单照常可用(「先看清单」的交互不变,
   * 真正的拒绝仍发生在 publish:run)。空串 = 无告警;私密档不校验(内容包与发布目录无关)。
   */
  路径告警: string
}

/**
 * publish:run 返回:
 * - 公开档 → 站点文件提交(+ 配置了远端则推送):链接提示 / manifest 版本 / commit hash / 产物目录;
 * - 私密档 → 本地内容包 zip 路径(**不进 git、不推送**);
 * - 失败 → { ok:false, error }(中文文案,已 redact,原样可展示、可重试)。
 */
export type PublishRunResult =
  | {
      ok: true
      档位: 'public'
      /** 人读提示(未配置远端时为「已生成发布物,未配置远端仓库,仅本地提交」) */
      链接提示: string
      /** 本次落盘 manifest.json 的 version(timestamp 秒级) */
      manifestVersion: number
      /** 本次发布提交的哈希(无变更时为当前 HEAD;空仓库且无变更 → null) */
      commitHash: string | null
      /** 发布工作目录(产物所在) */
      产物目录: string
      /** 是否真的推送到了远端 */
      已推送: boolean
      /** 推送到的远端(已剥凭据)/ 未配置 → null */
      远端: string | null
      分支: string
      章节数: number
      字数: number
      /** 落盘的产物文件名(相对产物目录,已排序) */
      产物: string[]
    }
  | {
      ok: true
      档位: 'private'
      /** 人读提示(内容包为本地产物,不进公开仓库) */
      链接提示: string
      /** 内容包 zip 绝对路径 */
      内容包路径: string
      /** 产物目录(内容包所在目录) */
      产物目录: string
      /** 包内条目名(相对根) */
      内容包条目: string[]
      章节数: number
      字数: number
      字节数: number
    }
  | { ok: false; error: string }

/**
 * publish:exportEpub 返回(M3 Task 5):EPUB3 是**本地产物** —— 不进 git、不推送、与发布档位无关
 * (「不发布」档也能导出),故只有路径与规模信息,没有远端/提交字段。
 * 失败 → { ok:false, error }(中文文案,已 redact,原样可展示、可重试)。
 */
export type PublishEpubResult =
  | {
      ok: true
      /** 生成的 .epub 绝对路径(同名覆盖:同一本书重复导出只留一个文件,内容逐字节一致) */
      路径: string
      文件名: string
      /** 产物落盘目录(缺省 = 书库根下的 `_publish`,与私密内容包同处) */
      产物目录: string
      /** 人读提示(明示这是本机文件,不会进入公开仓库) */
      提示: string
      章节数: number
      字数: number
      字节数: number
      /** 包内条目名(顺序 = 包内顺序,mimetype 一定是第一个) */
      条目: string[]
      /** OPF 里的 dc:identifier(urn:uuid:…,由书 id 确定性派生) */
      标识: string
    }
  | { ok: false; error: string }

/** publish:undo 返回:撤销上次发布(生成还原提交后再推送)。 */
export type PublishUndoResult =
  | {
      ok: true
      /** 人读提示 */
      提示: string
      /** 被还原的发布提交 */
      目标提交: string
      /** 本次生成的还原提交 */
      还原提交: string
      /** 还原方式:revert = 反向补丁;clear = 首次发布(根提交)无父可还原 → 清空已发布内容 */
      方式: 'revert' | 'clear'
    }
  | { ok: false; error: string }

/** backup:status 返回(UI 展示上次备份时间/路径与节流口径;从未备份 → 三个「上次」字段为 null)。 */
export interface BackupStatus {
  /** 上次备份时间(ISO;从未备份 → null) */
  上次备份时间: string | null
  /** 上次备份的 txt 文件路径(人读文件;从未备份 → null) */
  上次备份路径: string | null
  /** 上次备份目录(从未备份 → null) */
  上次备份目录: string | null
  /** 下次备份将写入的目录(默认书库根 `_backup/`,或调用方指定) */
  目录: string
  /** 自动备份节流(分钟;0 = 不节流) */
  节流分钟: number
}

// ---- 数据目录(M4 Task 1:改名「墨河」后的零丢失策略,见 main/userdata.ts)---------------
/**
 * 数据目录决策原因:
 * - `legacy-exists`:沿用改名前的 `AI写作助手` 目录(书库/设置/账本都在里面,零搬动);
 * - `migrated`:新目录 `墨河` 是被正式迁移采纳过的(带「已采纳」标记);
 * - `new-exists`:用新目录(上次迁移成功后的常态);
 * - `fresh-install`:新旧都不存在 → 首次安装,用新目录。
 */
export type UserDataDirReason = 'legacy-exists' | 'migrated' | 'new-exists' | 'fresh-install'

/** 数据目录现状(IPC `app:dataDirInfo`;设置弹窗展示路径与迁移入口)。 */
export interface UserDataDirInfo {
  /** 当前生效的数据目录(= app.getPath('userData')) */
  currentDir: string
  /** 改名前的旧目录:`<appData>/AI写作助手` */
  legacyDir: string
  /** 改名后的新目录:`<appData>/墨河` */
  newDir: string
  reason: UserDataDirReason
  /** 是否提供「迁移到新目录」动作(旧目录存在且新目录尚未被占用) */
  canMigrate: boolean
  /** 旧目录当前是否存在(迁移后可能残留 → UI 提示) */
  legacyExists: boolean
}

/** 迁移结果(IPC `app:migrateData`):成功携带新目录/旧目录备份路径与校验证据;
 *  失败一律中文错误,且失败时旧目录原样保留、部分复制的新目录已回滚删除。 */
export type DataMigrationResult =
  | { ok: true; newDir: string; backupDir: string; books: number; settingsBytes: number }
  | { ok: false; error: string }

// ---- 自动更新(M4 Task 4:electron-updater;逻辑实现见 main/updater.ts)-----------------
/**
 * 更新器阶段(IPC `update:status` / `update:check` 的 status.phase):
 * - `idle` 未做过检查;`checking` 正在检查;`available` 有新版本(**不会自动下载**);
 * - `up-to-date` 已是最新;`downloading` 下载中;`downloaded` 下载完成 → 提示「重启应用即可安装」;
 * - `error` 最近一次操作失败(**静默**:只展示,不打扰)。
 */
export type UpdaterPhase =
  'idle' | 'checking' | 'available' | 'up-to-date' | 'downloading' | 'downloaded' | 'error'

/**
 * 更新器未启用/已启用的原因(IPC status.reason;- 未启用一律**不联网**):
 * - `not-initialized`:IPC 早于初始化(窗口刚创建那一瞬);
 * - `not-packaged`:开发模式/未打包(硬口径:绝不发起更新检查);
 * - `disabled-by-env`:环境变量 `MOHE_DISABLE_UPDATER` 置真;
 * - `feed-unset`:未配置更新源仓库(不启用、**不报错**);
 * - `feed-invalid`:配了但解析不了;
 * - `version-unknown`:拿不到当前版本号;
 * - `init-failed`:setFeedURL / 注册监听失败(降级为"更新不可用",不影响应用)。
 */
export type UpdaterReason =
  | 'enabled'
  | 'not-initialized'
  | 'not-packaged'
  | 'disabled-by-env'
  | 'feed-unset'
  | 'feed-invalid'
  | 'version-unknown'
  | 'init-failed'

/**
 * 更新状态视图(IPC `update:status` / `update:check` / `update:download` 的 status)。
 * **全部非密字段**:仓库标识与 Releases 地址本就可公开,token 一类从不进这个结构。
 */
export interface UpdateStatusView {
  /** 当前应用版本(`app.getVersion()`;未初始化 → 空串) */
  currentVersion: string
  /** 是否启用(未打包 / 被禁用 / 未配置仓库 → false;false 时不会发起任何网络请求) */
  enabled: boolean
  reason: UpdaterReason
  /** 原因的中文说明(UI 直接展示,如「当前未打包(开发模式),不启用自动更新…」) */
  reasonText: string
  /** 更新源仓库 `owner/repo`(未配置 → null) */
  repo: string | null
  /** 更新源地址(人读;未配置 → null) */
  feedUrl: string | null
  phase: UpdaterPhase
  /** 发现的新版本号(无 → null) */
  availableVersion: string | null
  /** 下载进度 [0,100](非下载阶段为 0) */
  percent: number
  /** 中文提示(已 redact;无 → null) */
  message: string | null
  /** 最近一次错误的中文描述(已 redact;无 → null) */
  error: string | null
  /** 上次**自动**检查时刻(epoch ms;从未 → null) */
  lastCheckAt: number | null
  /** 下次允许自动检查的时刻(epoch ms;从未检查 → null = 现在即可) */
  nextCheckAt: number | null
  /** 恒定 false:本应用从不自动下载(明写出来,UI 可直接展示这条策略) */
  autoDownload: false
}

/**
 * `update:check` 返回:`performed:false` = 一个网络请求都没发(未启用 / 当日已检查过 /
 * 端口同步抛错)。三种 `reason` 的区别:
 * - `ok`      → 已发起(异步失败只体现在 status 里,仍算 performed);
 * - `disabled`→ 未启用(未打包 / 被环境变量关闭 / 未配置 / 初始化失败);
 * - `throttled`→ 当日已自动检查过(手动检查不受限);
 * - `error`   → `checkForUpdates()` **同步抛错**,请求根本没发出去(不消耗当日自动额度)。
 */
export interface UpdateCheckView {
  performed: boolean
  reason: 'ok' | 'disabled' | 'throttled' | 'error'
  status: UpdateStatusView
}

/** `update:download` 返回:失败给中文 error(已 redact,可原样展示);成功表示"已开始下载"。 */
export interface UpdateDownloadView {
  ok: boolean
  error?: string
  status: UpdateStatusView
}
