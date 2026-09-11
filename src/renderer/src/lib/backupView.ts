// 整书备份的展示格式化纯函数(M2b Task 5):备份弹窗(BackupDialog)的文案与数字格式统一在此,
// 便于单测(与 lib/styleDraft 同法:渲染层可测的判定/格式化逻辑不留在组件里)。

/** 本地时间格式化:ISO → 'YYYY-MM-DD HH:mm:ss'(本机时区);null → '从未备份';非法值原样返回。 */
export function formatBackupTime(iso: string | null): string {
  if (iso === null) return '从未备份'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const p = (n: number): string => String(n).padStart(2, '0')
  return (
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  )
}

/** 自动备份节流说明:0 = 每次保存后都备份;其余为「N 分钟节流」。 */
export function autoBackupHint(节流分钟: number): string {
  const m = Math.floor(节流分钟)
  if (!Number.isFinite(m) || m <= 0) return '章节保存 / 导演写章后自动备份(不节流)'
  return `章节保存 / 导演写章后自动备份(${m} 分钟节流)`
}

/** 备份结果统计一行:「共 12 章 · 34567 字」。 */
export function backupStatsText(章节数: number, 字数: number): string {
  return `共 ${章节数} 章 · ${字数} 字`
}

/** 从返回的文件列表里取指定扩展名的文件路径(找不到 → null;[txt, json] 顺序由主进程固定)。 */
export function backupFileOf(文件: readonly string[], ext: 'txt' | 'json'): string | null {
  return 文件.find((f) => f.toLowerCase().endsWith(`.${ext}`)) ?? null
}
