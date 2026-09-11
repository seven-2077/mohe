// 一键发布的展示格式化纯函数(M3 Task 4):发布弹窗(PublishDialog)的档位文案 / 清单摘要 /
// 二次确认正文 / 结果行统一在此,便于单测(与 lib/backupView 同法:渲染层可测的判定与
// 格式化逻辑不留在组件里;类型取自 shared/types,运行期零依赖)。
import type {
  PublishEpubResult,
  PublishMode,
  PublishPreview,
  PublishRunResult,
  PublishUndoResult
} from '../../../shared/types'

/** 发布档位的固定展示清单(顺序 = UI 里的排列顺序;首项为 meta 默认档)。 */
export const PUBLISH_MODE_OPTIONS: readonly {
  value: PublishMode
  label: string
  hint: string
}[] = [
  {
    value: 'off',
    label: '不发布',
    hint: '不出任何发布物;此时点「立即发布」会被拒绝(需先切到公开或私密)'
  },
  {
    value: 'public',
    label: '公开',
    hint: '生成只读站点(index.html + chapters/ + style.css + manifest.json),提交到发布工作目录并推送到仓库'
  },
  {
    value: 'private',
    label: '私密',
    hint: '同内容打成一个本地 zip 内容包,不上传、不推送,适合私密传阅'
  }
]

/** 档位短标签(不发布 / 公开 / 私密)。 */
export function publishModeLabel(mode: PublishMode): string {
  return PUBLISH_MODE_OPTIONS.find((o) => o.value === mode)?.label ?? '不发布'
}

/** 档位说明一句(切换档位时展示在选项下方)。 */
export function publishModeHint(mode: PublishMode): string {
  return PUBLISH_MODE_OPTIONS.find((o) => o.value === mode)?.hint ?? ''
}

/**
 * 自动发布开关的状态说明(节流口径由主进程固定为 5 分钟,这里只做文案)。
 * M3 Task 6 评审(P2-1)起**必须**写明「自动发布始终全量发布」:勾选排除只活在弹窗会话里,
 * 而 `autoPublishIfDue` 不传 `excludeSortKeys`(见 publish/publishSite.ts)—— 若不写明,
 * 用户会以为「刚才勾掉的章节自动发布时也不会被推出去」,实际会被重新推到公开站点且**没有二次确认**。
 * M4 Task 2 ④ 起还必须写明**节流窗口不持久化**:记账住在主进程内存里(ipc.ts 的 publishThrottle),
 * 重启应用后重新计窗口 —— 否则用户会以为"刚才发布过,重启后不会再发"(实际会再发一次;幂等,
 * 无变更时不产生新提交),或者反过来以为"重启后还会记住"。
 */
export function autoPublishHint(autoPublish: boolean): string {
  return autoPublish
    ? '已开启:章节保存 / 导演写章成功后自动发布(5 分钟节流;仅公开档生效);' +
        '自动发布「始终全量发布」,不含清单里手动勾选的排除;' +
        '节流窗口只记在本次运行的内存里(重启应用后重新计时,最坏情况是多发布一次);' +
        '失败只记日志,不打断写作'
    : '已关闭:只有点「立即发布」时才发布'
}

/** 内容清单摘要一行:「将公开 3 / 5 章 · 12345 字(已排除 2 章)」。 */
export function previewSummaryText(
  p: Pick<PublishPreview, '章节数' | '总章节数' | '字数'>
): string {
  const 排除数 = Math.max(0, p.总章节数 - p.章节数)
  const base = `将公开 ${p.章节数} / ${p.总章节数} 章 · ${p.字数} 字`
  return 排除数 > 0 ? `${base}(已排除 ${排除数} 章)` : base
}

/** 产品文件名列表的一行文本(空列表 → 「(无)」);用于确认弹窗里明示「产物只有这些」。 */
export function fileListText(产物: readonly string[], max = 12): string {
  if (产物.length === 0) return '(无)'
  if (产物.length <= max) return 产物.join('、')
  return `${产物.slice(0, max).join('、')} 等 ${产物.length} 个文件`
}

/**
 * 二次确认弹窗正文(点「立即发布」后弹出的 Modal 内容):必须让用户在动手前看到
 * ① 会提交并推送到哪个仓库的哪个分支(没配仓库就明说仅本地提交);
 * ② 产物**只含站点文件**,原稿 / 设定 / 快照不会上传;
 * ③ 被排除的章节数(勾选过才显示)。
 */
export function confirmMessageOf(
  p: Pick<
    PublishPreview,
    '档位' | '书名' | '远端' | '分支' | '产物目录' | '章节数' | '总章节数' | '产物'
  >
): string {
  const 排除数 = Math.max(0, p.总章节数 - p.章节数)
  const 排除说明 = 排除数 > 0 ? `;本次已排除 ${排除数} 章,它们不会出现在发布物里` : ''
  const 书名 = p.书名.trim() === '' ? '未命名' : p.书名.trim()
  const 公共 = `将公开《${书名}》的 ${p.章节数} 章(共 ${p.总章节数} 章)${排除说明}。`

  if (p.档位 === 'private') {
    return (
      `${公共}产物只含站点文件(${fileListText(p.产物)}),打成一个 zip 放到本机 ${p.产物目录};` +
      '不会提交、不会推送到任何仓库。'
    )
  }
  const 目标 =
    p.远端.trim() === ''
      ? '当前未配置发布仓库 URL,本次只在本机发布工作目录里提交(不会推送)'
      : `本次会 git 提交并推送到 ${p.远端} 的 ${p.分支} 分支`
  return (
    `${公共}${目标}。产物工作目录:${p.产物目录}。` +
    '上传内容只含站点文件(index.html / chapters / style.css / manifest.json),' +
    '不含原稿、设定、快照或本机设置。'
  )
}

/**
 * 撤销二次确认弹窗正文(点「撤销上次发布」后弹出的 Modal 内容)。
 * 必须和发布确认一样让用户在动手前看到**会往哪个仓库的哪个分支**推这条还原提交
 * (未配远端时撤销本来就不可用,这里如实说明而不是给一个空的目标)。
 */
export function undoConfirmMessageOf(
  p: Pick<PublishPreview, '书名' | '远端' | '分支' | '产物目录'>
): string {
  const 书名 = p.书名.trim() === '' ? '未命名' : p.书名.trim()
  const 远端 = p.远端.trim()
  const 目标 =
    远端 === ''
      ? '当前未配置发布仓库 URL(没有远端地址时没有可撤销的发布)'
      : `并把远端 ${远端} 的 ${p.分支} 分支退回上一次发布前的内容`
  return (
    `将在《${书名}》的发布工作目录(${p.产物目录})里生成一条「还原提交」,` +
    `${目标};本机书稿、设定与快照都不受影响。确定撤销?`
  )
}

/** 章节列表里被排除的 sortKey(勾选「不发布本章」的结果;直接作为 excludeSortKeys 传给发布)。 */
export function excludedKeysOf(
  chapters: readonly Pick<PublishPreview['章节'][number], 'sortKey' | '排除'>[]
): string[] {
  return chapters.filter((c) => c.排除).map((c) => c.sortKey)
}

/**
 * 发布动作**结束后**的排除集合(M3 Task 6 评审 P2-1;纯函数,便于单测)。
 *
 * 为什么必须有这一步:勾选排除是「本次发布」的口径,但状态住在弹窗会话里 —— 旧实现发布成功后
 * **不清空**,于是同一次弹窗会话里的下一次【立即发布】(乃至「发布成功后用户继续改稿」的任意一次)
 * 都会**静默沿用**上一次的排除,而界面文案当时写的是「不会记住到下次发布」= 行为与文案不一致。
 * 现在按**安全口径**统一为「本次生效、之后复位」:
 * - 成功(`r.ok`)→ 返回空集合(界面回到全勾,与文案一致;下次发布默认全量);
 * - 失败 → **原样保留**(用户勾掉的那几章还在清单里标着,可直接重试同一次发布,不丢他的操作)。
 */
export function exclusionsAfterPublish(
  prev: readonly string[],
  r: Pick<PublishRunResult, 'ok'>
): string[] {
  return r.ok ? [] : [...prev]
}

/** 结果行:标签 + 值(渲染层按行展示;空值统一显示「——」)。 */
export interface ResultLine {
  label: string
  value: string
}

function valueOrDash(v: string | null | undefined): string {
  const s = (v ?? '').trim()
  return s === '' ? '——' : s
}

/** 公开档发布结果行(链接提示 / manifest 版本 / commit / 产物目录 / 远端 / 产物文件)。 */
export function publicResultLines(
  r: Extract<PublishRunResult, { ok: true; 档位: 'public' }>
): ResultLine[] {
  return [
    { label: '结果', value: valueOrDash(r.链接提示) },
    { label: 'manifest 版本', value: String(r.manifestVersion) },
    { label: '提交', value: r.commitHash === null ? '——' : r.commitHash.slice(0, 12) },
    { label: '远端', value: valueOrDash(r.已推送 ? r.远端 : '未推送(仅本地提交)') },
    { label: '分支', value: valueOrDash(r.分支) },
    { label: '产物目录', value: valueOrDash(r.产物目录) },
    { label: '产物文件', value: fileListText(r.产物, 8) },
    { label: '规模', value: `共 ${r.章节数} 章 · ${r.字数} 字` }
  ]
}

/** 私密档发布结果行(内容包路径 / 字节数 / 条目数 / 规模)。 */
export function privateResultLines(
  r: Extract<PublishRunResult, { ok: true; 档位: 'private' }>
): ResultLine[] {
  return [
    { label: '结果', value: valueOrDash(r.链接提示) },
    { label: '内容包', value: valueOrDash(r.内容包路径) },
    { label: '产物目录', value: valueOrDash(r.产物目录) },
    { label: '包内条目', value: fileListText(r.内容包条目, 8) },
    { label: '大小', value: `${r.字节数} 字节` },
    { label: '规模', value: `共 ${r.章节数} 章 · ${r.字数} 字` }
  ]
}

/** 发布结果统一取行(按档位分流;失败结果不在此处理,由调用方直接展示 error)。 */
export function resultLinesOf(r: PublishRunResult): ResultLine[] {
  if (!r.ok) return []
  return r.档位 === 'public' ? publicResultLines(r) : privateResultLines(r)
}

/** 撤销结果行(提示 + 目标提交 + 还原提交 + 方式)。 */
export function undoResultLines(r: Extract<PublishUndoResult, { ok: true }>): ResultLine[] {
  return [
    { label: '结果', value: valueOrDash(r.提示) },
    { label: '还原的提交', value: valueOrDash(r.目标提交.slice(0, 12)) },
    { label: '还原提交', value: valueOrDash(r.还原提交.slice(0, 12)) },
    {
      label: '方式',
      value: r.方式 === 'revert' ? '反向补丁(revert)' : '清空已发布内容(首次发布无更早版本)'
    }
  ]
}

/**
 * EPUB 导出结果行(M3 Task 5):EPUB 是本地产物,展示路径与规模即可 ——
 * 不给「远端/提交」字段,避免与发布结果混淆(它不进 git、不推送)。
 */
export function epubResultLines(r: Extract<PublishEpubResult, { ok: true }>): ResultLine[] {
  return [
    { label: '结果', value: valueOrDash(r.提示) },
    { label: 'EPUB 文件', value: valueOrDash(r.路径) },
    { label: '产物目录', value: valueOrDash(r.产物目录) },
    { label: '大小', value: `${r.字节数} 字节` },
    { label: '包内条目', value: fileListText(r.条目, 8) },
    { label: '规模', value: `共 ${r.章节数} 章 · ${r.字数} 字` },
    { label: '书籍标识', value: valueOrDash(r.标识) }
  ]
}

/** 内容清单里的产物文件名是否属于「站点文件」(展示时给章节页做省略,避免长列表刷屏)。 */
export function isChapterFile(name: string): boolean {
  return /^chapters\/\d{3}\.html$/.test(name)
}

/** 章节页文件名 → 章节编号(`chapters/001.html` → `001`);不是章节页 → null。 */
export function chapterKeyOfFile(name: string): string | null {
  const m = /^chapters\/(\d{3})\.html$/.exec(name)
  return m === null ? null : m[1]
}

/**
 * 按当前勾选(排除集合)重算清单的展示面 —— 纯函数,与主进程 `previewPublish` 同口径:
 * 章节数 / 字数只统计**未排除**的章节;产物列表按排除的章节页名过滤(其余文件原样保留)。
 * 勾选是**本地即时**的(不每次往返主进程),故这里必须能把数字算准,否则用户看到的是
 * 「勾掉了章节但字数没变」的假象。
 */
export function applyExclusions(
  p: PublishPreview,
  excluded: Iterable<string>
): {
  章节: PublishPreview['章节']
  章节数: number
  总章节数: number
  字数: number
  产物: string[]
  排除数: number
} {
  const set = new Set(excluded)
  const 章节 = p.章节.map((c) => ({ ...c, 排除: set.has(c.sortKey) }))
  const kept = 章节.filter((c) => !c.排除)
  const 产物 = p.产物.filter((name) => {
    const key = chapterKeyOfFile(name)
    return key === null || !set.has(key)
  })
  return {
    章节,
    章节数: kept.length,
    总章节数: 章节.length,
    字数: kept.reduce((sum, c) => sum + c.wordCount, 0),
    产物,
    排除数: 章节.length - kept.length
  }
}
