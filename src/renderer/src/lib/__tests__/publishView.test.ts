// lib/publishView.ts 单测(M3 Task 4):发布弹窗的档位文案 / 清单摘要 / 勾选排除重算 /
// 二次确认正文 / 结果行 —— 纯函数,node 环境下直接跑(组件本身不做单测:vitest include 只收 .ts)。
import { describe, expect, it } from 'vitest'
import type {
  PublishEpubResult,
  PublishPreview,
  PublishRunResult,
  PublishUndoResult
} from '../../../../shared/types'
import {
  PUBLISH_MODE_OPTIONS,
  applyExclusions,
  autoPublishHint,
  chapterKeyOfFile,
  confirmMessageOf,
  epubResultLines,
  excludedKeysOf,
  exclusionsAfterPublish,
  fileListText,
  isChapterFile,
  previewSummaryText,
  privateResultLines,
  publicResultLines,
  publishModeHint,
  publishModeLabel,
  resultLinesOf,
  undoConfirmMessageOf,
  undoResultLines
} from '../publishView'

function previewOf(over: Partial<PublishPreview> = {}): PublishPreview {
  const 章节 = over.章节 ?? [
    { sortKey: '001', title: '雪山之下', wordCount: 100, 排除: false },
    { sortKey: '002', title: '雨夜', wordCount: 250, 排除: false },
    { sortKey: '003', title: '归途', wordCount: 30, 排除: false }
  ]
  return {
    bookId: '测试书',
    档位: 'public',
    书名: '测试书',
    类型: '玄幻',
    简介: '一句话',
    章节数: 章节.filter((c) => !c.排除).length,
    总章节数: 章节.length,
    字数: 章节.filter((c) => !c.排除).reduce((s, c) => s + c.wordCount, 0),
    章节,
    产物: [
      'index.html',
      'chapters/001.html',
      'chapters/002.html',
      'chapters/003.html',
      'style.css',
      'manifest.json'
    ],
    产物目录: 'C:/userData/publish-work/测试书',
    远端: 'https://github.com/alice/novel.git',
    分支: 'main',
    自动发布: false,
    路径告警: '',
    ...over
  }
}

describe('档位文案', () => {
  it('三档固定顺序与文案;未知档位回落「不发布」', () => {
    expect(PUBLISH_MODE_OPTIONS.map((o) => o.value)).toEqual(['off', 'public', 'private'])
    expect(PUBLISH_MODE_OPTIONS.map((o) => o.label)).toEqual(['不发布', '公开', '私密'])
    expect(publishModeLabel('public')).toBe('公开')
    expect(publishModeLabel('private')).toBe('私密')
    expect(publishModeLabel('off')).toBe('不发布')
    expect(publishModeHint('off')).toContain('拒绝')
    expect(publishModeHint('private')).toContain('不上传、不推送')
    expect(publishModeLabel('wat' as never)).toBe('不发布')
  })

  it('自动发布提示区分开关,且写明 5 分钟节流与仅公开档生效', () => {
    expect(autoPublishHint(true)).toContain('5 分钟节流')
    expect(autoPublishHint(true)).toContain('仅公开档')
    expect(autoPublishHint(false)).toContain('已关闭')
  })

  it('自动发布提示写明「始终全量发布」(P2-1:勾选排除不会被自动发布沿用)', () => {
    // 自动发布走 publishBook 且**不传 excludeSortKeys**(见 publish/publishSite.autoPublishIfDue),
    // 而勾选只活在弹窗会话里 → 文案必须明说自动发布不看勾选,否则用户会以为被排除的章节不会被推出去
    expect(autoPublishHint(true)).toContain('始终全量发布')
    expect(autoPublishHint(true)).toContain('不含清单里手动勾选的排除')
  })

  it('自动发布提示写明节流窗口**不持久化**(M4 Task 2 ④:仅内存、重启重计)', () => {
    // 记账住在主进程内存(ipc.ts 的 publishThrottle)→ 重启后重新计窗口;文案不写清楚,
    // 用户会误以为"重启也会记住上次发布过",或反过来以为"重启后不会再发"
    expect(autoPublishHint(true)).toContain('节流窗口只记在本次运行的内存里')
    expect(autoPublishHint(true)).toContain('重启应用后重新计时')
    expect(autoPublishHint(false)).not.toContain('节流')
  })
})

describe('内容清单摘要与产物展示', () => {
  it('全量:不显示「已排除」', () => {
    expect(previewSummaryText({ 章节数: 3, 总章节数: 3, 字数: 380 })).toBe(
      '将公开 3 / 3 章 · 380 字'
    )
  })
  it('有排除:附「已排除 N 章」', () => {
    expect(previewSummaryText({ 章节数: 1, 总章节数: 3, 字数: 30 })).toBe(
      '将公开 1 / 3 章 · 30 字(已排除 2 章)'
    )
  })
  it('排除数异常(多于总数)时不出现负数', () => {
    expect(previewSummaryText({ 章节数: 5, 总章节数: 3, 字数: 1 })).toBe('将公开 5 / 3 章 · 1 字')
  })
  it('产物列表文本:空 → (无);超上限 → 省略号 + 总数', () => {
    expect(fileListText([])).toBe('(无)')
    expect(fileListText(['a.html', 'b.html'])).toBe('a.html、b.html')
    expect(fileListText(['1', '2', '3'], 2)).toBe('1、2 等 3 个文件')
  })
  it('章节页识别:只认 chapters/3 位数字.html', () => {
    expect(isChapterFile('chapters/001.html')).toBe(true)
    expect(isChapterFile('chapters/0001.html')).toBe(false)
    expect(isChapterFile('index.html')).toBe(false)
    expect(chapterKeyOfFile('chapters/012.html')).toBe('012')
    expect(chapterKeyOfFile('style.css')).toBeNull()
  })
})

describe('发布成功后的排除复位(exclusionsAfterPublish;P2-1 语义统一)', () => {
  it('成功 → 清空(本次生效、之后复位):界面回到全勾,下次发布默认全量', () => {
    expect(exclusionsAfterPublish(['002'], { ok: true })).toEqual([])
    expect(exclusionsAfterPublish([], { ok: true })).toEqual([])
  })

  it('失败 → 原样保留(用户可原样重试同一次发布,不丢他的勾选)', () => {
    expect(exclusionsAfterPublish(['002', '003'], { ok: false })).toEqual(['002', '003'])
    expect(exclusionsAfterPublish([], { ok: false })).toEqual([])
  })

  it('与 applyExclusions 组合:复位后清单回到全量口径(计数/字数/产物)', () => {
    const p = previewOf()
    const 排除后 = applyExclusions(p, ['002'])
    expect(排除后.章节数).toBe(2)
    expect(排除后.产物).not.toContain('chapters/002.html')

    const 复位后 = applyExclusions(p, exclusionsAfterPublish(['002'], { ok: true }))
    expect(复位后.章节数).toBe(3)
    expect(复位后.排除数).toBe(0)
    expect(复位后.产物).toEqual(p.产物)
    // 返回的是新数组:调用方 setState 不会与旧引用共享(SELECT 语义上「复位」不应原地改动)
    const prev = ['002']
    expect(exclusionsAfterPublish(prev, { ok: false })).not.toBe(prev)
  })
})

describe('applyExclusions(勾选排除的即时重算,与主进程同口径)', () => {
  it('排除单章:计数/字数/产物同步;其余章节标记原样', () => {
    const p = previewOf()
    const a = applyExclusions(p, ['002'])
    expect(a.章节数).toBe(2)
    expect(a.总章节数).toBe(3)
    expect(a.字数).toBe(130)
    expect(a.排除数).toBe(1)
    expect(a.章节.find((c) => c.sortKey === '002')?.排除).toBe(true)
    expect(a.章节.find((c) => c.sortKey === '001')?.排除).toBe(false)
    expect(a.产物).toEqual([
      'index.html',
      'chapters/001.html',
      'chapters/003.html',
      'style.css',
      'manifest.json'
    ])
  })

  it('全排除:章节数 0、字数 0、产物只剩站点骨架(仍可发布空站点)', () => {
    const a = applyExclusions(previewOf(), ['001', '002', '003'])
    expect(a.章节数).toBe(0)
    expect(a.字数).toBe(0)
    expect(a.产物).toEqual(['index.html', 'style.css', 'manifest.json'])
  })

  it('不排除任何章节:与清单原样一致;未知编号被忽略', () => {
    const p = previewOf()
    const a = applyExclusions(p, [])
    expect(a.章节数).toBe(p.章节数)
    expect(a.产物).toEqual(p.产物)
    const b = applyExclusions(p, ['999'])
    expect(b.章节数).toBe(3)
    expect(b.排除数).toBe(0)
  })

  it('私密档:内容包文件名不随排除变化(只有包内容变)', () => {
    const p = previewOf({ 档位: 'private', 产物: ['测试书-内容包-20260905-102030.zip'] })
    const a = applyExclusions(p, ['001'])
    expect(a.产物).toEqual(['测试书-内容包-20260905-102030.zip'])
    expect(a.章节数).toBe(2)
  })

  it('excludedKeysOf:把章节标记折回 excludeSortKeys(发布入参)', () => {
    expect(excludedKeysOf(previewOf().章节)).toEqual([])
    expect(excludedKeysOf(applyExclusions(previewOf(), ['003']).章节)).toEqual(['003'])
  })
})

describe('二次确认正文(明示提交/推送目标与产物边界)', () => {
  it('公开档 + 有远端:写明仓库、分支、只上传站点文件', () => {
    const msg = confirmMessageOf(previewOf())
    expect(msg).toContain('将公开《测试书》的 3 章(共 3 章)')
    expect(msg).toContain('推送到 https://github.com/alice/novel.git 的 main 分支')
    expect(msg).toContain('不含原稿、设定、快照或本机设置')
    expect(msg).toContain('index.html')
  })

  it('公开档 + 未配置远端:明说只做本地提交', () => {
    const msg = confirmMessageOf(previewOf({ 远端: '' }))
    expect(msg).toContain('未配置发布仓库 URL')
    expect(msg).toContain('不会推送')
  })

  it('有排除时写明排除章数', () => {
    const p = previewOf()
    const a = applyExclusions(p, ['002'])
    const msg = confirmMessageOf({ ...p, 章节数: a.章节数, 总章节数: a.总章节数, 产物: a.产物 })
    expect(msg).toContain('已排除 1 章')
    expect(msg).toContain('将公开《测试书》的 2 章(共 3 章)')
  })

  it('私密档:写明打包到本机目录、不提交不推送', () => {
    const msg = confirmMessageOf(
      previewOf({ 档位: 'private', 产物: ['测试书-内容包-20260905-102030.zip'] })
    )
    expect(msg).toContain('打成一个 zip')
    expect(msg).toContain('不会提交、不会推送到任何仓库')
  })

  it('空书名回落「未命名」', () => {
    expect(confirmMessageOf(previewOf({ 书名: '   ' }))).toContain('《未命名》')
  })
})

describe('撤销二次确认正文(明示目标仓库/分支)', () => {
  it('有远端:写明会推回哪个仓库的哪个分支 + 工作目录 + 本机书稿不受影响', () => {
    const msg = undoConfirmMessageOf(previewOf({ 分支: 'gh-pages' }))
    expect(msg).toContain('《测试书》')
    expect(msg).toContain('https://github.com/alice/novel.git 的 gh-pages 分支')
    expect(msg).toContain('C:/userData/publish-work/测试书')
    expect(msg).toContain('本机书稿、设定与快照都不受影响')
  })

  it('未配置远端:如实说明「没有可撤销的发布」的根因,不臆造仓库', () => {
    const msg = undoConfirmMessageOf(previewOf({ 远端: '', 书名: '   ' }))
    expect(msg).toContain('未配置发布仓库 URL')
    expect(msg).toContain('没有可撤销的发布')
    expect(msg).toContain('《未命名》')
  })
})

describe('结果行(发布 / 撤销)', () => {
  const publicResult: Extract<PublishRunResult, { ok: true; 档位: 'public' }> = {
    ok: true,
    档位: 'public',
    链接提示: '已推送到 https://github.com/alice/novel.git(分支 main)',
    manifestVersion: 1757000000,
    commitHash: 'abcdef1234567890abcdef1234567890abcdef12',
    产物目录: 'C:/userData/publish-work/测试书',
    已推送: true,
    远端: 'https://github.com/alice/novel.git',
    分支: 'main',
    章节数: 3,
    字数: 380,
    产物: ['chapters/001.html', 'index.html', 'manifest.json', 'style.css']
  }

  it('公开档:含 manifest 版本 / 短 commit / 远端 / 规模;commit 取前 12 位', () => {
    const lines = publicResultLines(publicResult)
    const map = new Map(lines.map((l) => [l.label, l.value]))
    expect(map.get('manifest 版本')).toBe('1757000000')
    expect(map.get('提交')).toBe('abcdef123456')
    expect(map.get('分支')).toBe('main')
    expect(map.get('规模')).toBe('共 3 章 · 380 字')
    expect(map.get('远端')).toContain('github.com')
  })

  it('未推送时远端行显示「未推送(仅本地提交)」;commit 缺失显示 ——', () => {
    const lines = publicResultLines({
      ...publicResult,
      已推送: false,
      远端: null,
      commitHash: null
    })
    const map = new Map(lines.map((l) => [l.label, l.value]))
    expect(map.get('远端')).toBe('未推送(仅本地提交)')
    expect(map.get('提交')).toBe('——')
  })

  it('私密档:含内容包路径 / 大小 / 条目', () => {
    const r: Extract<PublishRunResult, { ok: true; 档位: 'private' }> = {
      ok: true,
      档位: 'private',
      链接提示: '内容包只是本机文件',
      内容包路径: 'C:/书库/_publish/测试书-内容包-1.zip',
      产物目录: 'C:/书库/_publish',
      内容包条目: ['index.html', 'manifest.json'],
      章节数: 3,
      字数: 380,
      字节数: 4096
    }
    const map = new Map(privateResultLines(r).map((l) => [l.label, l.value]))
    expect(map.get('内容包')).toContain('.zip')
    expect(map.get('大小')).toBe('4096 字节')
    expect(map.get('包内条目')).toBe('index.html、manifest.json')
    expect(resultLinesOf(r)).toHaveLength(privateResultLines(r).length)
  })

  it('失败结果 → 无结果行(由调用方直接展示 error)', () => {
    expect(resultLinesOf({ ok: false, error: '本书的发布档位是「不发布」' })).toEqual([])
  })

  it('撤销结果:区分 revert 与 clear 两种方式的文案', () => {
    const base: Extract<PublishUndoResult, { ok: true }> = {
      ok: true,
      提示: '已撤销上次发布',
      目标提交: 'a111111111111111111111111111111111111111',
      还原提交: 'b222222222222222222222222222222222222222',
      方式: 'revert'
    }
    const revert = new Map(undoResultLines(base).map((l) => [l.label, l.value]))
    expect(revert.get('还原的提交')).toBe('a11111111111')
    expect(revert.get('方式')).toContain('反向补丁')
    const clear = new Map(
      undoResultLines({ ...base, 方式: 'clear' }).map((l) => [l.label, l.value])
    )
    expect(clear.get('方式')).toContain('首次发布')
  })

  it('EPUB 结果行:路径 / 大小 / 规模 / 标识,且不含远端与提交(本地产物)', () => {
    const r: Extract<PublishEpubResult, { ok: true }> = {
      ok: true,
      路径: 'C:/书库/_publish/测试书.epub',
      文件名: '测试书.epub',
      产物目录: 'C:/书库/_publish',
      提示: 'EPUB 是本机文件,不会进入任何公开仓库:C:/书库/_publish/测试书.epub',
      章节数: 3,
      字数: 380,
      字节数: 2048,
      条目: ['mimetype', 'META-INF/container.xml', 'OEBPS/content.opf', 'OEBPS/nav.xhtml'],
      标识: 'urn:uuid:11111111-1111-5111-8111-111111111111'
    }
    const lines = epubResultLines(r)
    const map = new Map(lines.map((l) => [l.label, l.value]))
    expect(map.get('EPUB 文件')).toContain('测试书.epub')
    expect(map.get('产物目录')).toBe('C:/书库/_publish')
    expect(map.get('大小')).toBe('2048 字节')
    expect(map.get('规模')).toBe('共 3 章 · 380 字')
    expect(map.get('包内条目')).toContain('mimetype')
    expect(map.get('书籍标识')).toBe('urn:uuid:11111111-1111-5111-8111-111111111111')
    expect(lines.map((l) => l.label)).not.toContain('远端')
    expect(lines.map((l) => l.label)).not.toContain('提交')
  })
})
