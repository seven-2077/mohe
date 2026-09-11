// backupView.ts 单测(M2b Task 5):整书备份弹窗的展示格式化纯函数。
//
// 覆盖:formatBackupTime(本地时区格式化 / null → 从未备份 / 非法值原样返回)、
// autoBackupHint(0 与正数节流文案)、backupStatsText、backupFileOf(扩展名挑选与缺失回落)。
import { describe, expect, it } from 'vitest'
import { autoBackupHint, backupFileOf, backupStatsText, formatBackupTime } from '../backupView'

describe('formatBackupTime:ISO → 本地时间', () => {
  it('按本机时区格式化为 YYYY-MM-DD HH:mm:ss', () => {
    const iso = new Date(2026, 8, 5, 12, 34, 56).toISOString()
    expect(formatBackupTime(iso)).toBe('2026-09-05 12:34:56')
  })

  it('从未备份 → 「从未备份」;非法 ISO → 原样返回(不抛)', () => {
    expect(formatBackupTime(null)).toBe('从未备份')
    expect(formatBackupTime('不是时间')).toBe('不是时间')
  })
})

describe('autoBackupHint:节流口径文案', () => {
  it('正数节流给出分钟数;0/非法值 → 不节流', () => {
    expect(autoBackupHint(5)).toBe('章节保存 / 导演写章后自动备份(5 分钟节流)')
    expect(autoBackupHint(5.7)).toBe('章节保存 / 导演写章后自动备份(5 分钟节流)')
    expect(autoBackupHint(0)).toBe('章节保存 / 导演写章后自动备份(不节流)')
    expect(autoBackupHint(-1)).toBe('章节保存 / 导演写章后自动备份(不节流)')
  })
})

describe('backupStatsText / backupFileOf', () => {
  it('统计文案含章节数与字数', () => {
    expect(backupStatsText(12, 34567)).toBe('共 12 章 · 34567 字')
    expect(backupStatsText(0, 0)).toBe('共 0 章 · 0 字')
  })

  it('按扩展名挑文件;缺失 → null;扩展名大小写不敏感', () => {
    const files = ['/b/测试书-备份-1.txt', '/b/测试书-备份-1.json']
    expect(backupFileOf(files, 'txt')).toBe(files[0])
    expect(backupFileOf(files, 'json')).toBe(files[1])
    expect(backupFileOf(['/b/x.TXT'], 'txt')).toBe('/b/x.TXT')
    expect(backupFileOf([], 'json')).toBeNull()
  })
})
