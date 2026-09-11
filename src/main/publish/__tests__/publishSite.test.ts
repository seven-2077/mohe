// publish/publishSite.ts 单测(M3 Task 4):发布编排(三档 / 顺序 / 白名单前置 / 撤销 / 节流 / 清洗)。
//
// 策略:
// - 书库用**真实临时书库**(domain/library 建书 + 落章节正文),导出/清单/白名单校验走**真实实现**
//   (这样能同时验证「产物真的写进了工作目录、产物列表与磁盘一致」);
// - git 全部走**注入的 fake `runGit`**:它记录命令序列(init/add/commit/push/revert…),
//   既断言「提交与推送确实发生」,又断言**顺序**(导出 → 清单 → 白名单 → 提交 → 推送),
//   且完全离线、不依赖本机 git;
// - 编排钩子(hooks)用记录型包装:顺序断言把钩子事件与 git 事件记进**同一个数组**,一眼看清全过程;
// - 目录里混入外来文件(README/.gitignore)时必须在**提交前**以中文错误中止(commitAll 是裸 add -A),
//   这一条既用真实文件系统验证,也顺带断言「一个 git 写命令都没发出去」;
// - **顶层 epub 的登记口径**(M4 Task 2 评审 P2):工作目录里手放的 epub(未登记)在**建仓之前**
//   就被中文拒绝且一个 git 命令都不发;已登记的 epub 不会被"导出删掉旧清单"误判,照常提交。
import { existsSync, symlinkSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PublishMode } from '../../../shared/types'
import { createBook, listChapters, readBook, updateBookMeta } from '../../domain/library'
import {
  EPUB_UNREGISTERED_REASON,
  EXPORT_MANIFEST_FILE,
  assertExportClean,
  exportBook
} from '../exporter'
import { buildManifest } from '../manifest'
import { exportPrivatePack } from '../privatePack'
import { redact, type GitResult, type RunGit } from '../gitpublisher'
import type { PublishConfig } from '../../settings'
import {
  AUTO_PUBLISH_THROTTLE_MS,
  LOCAL_ONLY_HINT,
  PRIVATE_PACK_DIR_NAME,
  PUBLISH_DIR_INSIDE_LIBRARY_ERROR,
  PUBLISH_OFF_ERROR,
  assertPublishDirOutsideLibrary,
  autoPublishIfDue,
  createPublishThrottle,
  exportEpubFile,
  foldsCase,
  isSameOrInsidePath,
  packFileNameOf,
  pagesUrlOf,
  previewPublish,
  publishBook,
  publishDirWarningOf,
  publishModeOf,
  publishPackDirOf,
  publishWorkDirOf,
  realpathDeep,
  undoPublish,
  type PublishDeps
} from '../publishSite'
import { readZipEntries, readZipEntryData } from '../zip'

let base: string
let root: string
let workRoot: string
let packRoot: string

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'pubsite-'))
  root = join(base, '书库')
  workRoot = join(base, 'publish-work')
  packRoot = join(base, 'packs')
  await mkdir(root, { recursive: true })
})

afterEach(async () => {
  await rm(base, { recursive: true, force: true })
})

// ---- 脚手架 ----------------------------------------------------------------

const ok = (stdout = ''): GitResult => ({ code: 0, stdout, stderr: '' })
const bad = (code: number, stderr = ''): GitResult => ({ code, stdout: '', stderr })

/** 取「动作名」:跳过 `-c key=value` 形式的 git 配置参数,拿第一个真实子命令。 */
function actionOf(args: readonly string[]): string {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-c') {
      i += 1
      continue
    }
    return args[i]
  }
  return ''
}

const hashOf = (n: number): string => `a${String(n).padStart(39, '0')}`

/**
 * fake git:记录命令动作序列,并维持一份最小的仓库状态(HEAD / origin / 是否有变更)。
 * 不执行任何真实进程 → 离线、跨平台稳定。
 */
class FakeRepo {
  /** 全部 git 动作(按调用顺序;供顺序断言) */
  readonly calls: string[] = []
  head: string | null
  remote: string | null
  dirty = true
  /** 最近一次 push 的目标 URL(断言 token 注入与否) */
  lastPushUrl: string | null = null
  /** 最近一次 commit 的信息 */
  lastCommitMessage: string | null = null
  private seq = 0

  constructor(opts: { remote?: string | null; head?: string | null } = {}) {
    this.remote = opts.remote ?? null
    this.head = opts.head ?? null
  }

  readonly runGit: RunGit = async (args) => {
    const action = actionOf(args)
    this.calls.push(action)
    switch (action) {
      case 'init':
        return ok()
      case 'remote': {
        const at = args.indexOf('remote')
        const sub = args[at + 1]
        if (sub === 'get-url') {
          return this.remote === null
            ? bad(2, "error: No such remote 'origin'")
            : ok(`${this.remote}\n`)
        }
        if (sub === 'add' || sub === 'set-url') {
          this.remote = args[at + 3] ?? ''
          return ok()
        }
        return bad(1, 'error: unknown remote 子命令')
      }
      case 'add':
        return ok()
      case 'status':
        return ok(this.dirty ? 'A  index.html\n' : '')
      case 'commit':
        this.seq += 1
        this.head = hashOf(this.seq)
        this.dirty = false
        this.lastCommitMessage = args[args.indexOf('-m') + 1] ?? null
        return ok()
      case 'rev-parse': {
        const target = args[args.length - 1]
        if (this.head === null) return bad(1)
        return ok(target.endsWith('^') ? `${hashOf(0)}\n` : `${this.head}\n`)
      }
      case 'push':
        this.lastPushUrl = args[args.length - 2] ?? null
        return ok()
      case 'revert':
        this.seq += 1
        this.head = hashOf(this.seq)
        return ok()
      case 'rm':
        return ok()
      default:
        return ok()
    }
  }
}

const config = (over: Partial<PublishConfig> = {}): PublishConfig => ({
  repoUrl: '',
  branch: 'main',
  token: '',
  autoPublish: false,
  publishDir: '',
  ...over
})

function deps(cfg: PublishConfig, repo?: FakeRepo, extra: Partial<PublishDeps> = {}): PublishDeps {
  return {
    root,
    config: cfg,
    workRoot,
    packRoot,
    runGit: repo?.runGit,
    ...extra
  }
}

/** 建一本带章节的测试书(真实书库;返回 bookId)。 */
async function makeBook(
  opts: {
    title?: string
    genre?: string
    synopsis?: string
    publish?: PublishMode
    chapters?: number
  } = {}
): Promise<string> {
  const meta = await createBook(root, {
    title: opts.title ?? '测试书',
    genre: opts.genre ?? '玄幻',
    synopsis: opts.synopsis ?? '一句话简介'
  })
  const n = opts.chapters ?? 2
  for (let i = 1; i <= n; i++) {
    const key = String(i).padStart(3, '0')
    await writeFile(
      join(root, meta.id, '章节', `${key}-第${i}章.md`),
      `第 ${i} 章的正文。\n\n第二段内容。`,
      'utf8'
    )
  }
  if (opts.publish !== undefined) await updateBookMeta(root, meta.id, { publish: opts.publish })
  return meta.id
}

/** 记录型钩子:把编排事件记进同一个 calls 数组,便于与 git 事件一起做顺序断言。 */
function hooksOf(calls: string[]): PublishDeps['hooks'] {
  return {
    exportBook: async (...args) => {
      calls.push('exportBook')
      return exportBook(...args)
    },
    buildManifest: async (...args) => {
      calls.push('buildManifest')
      return buildManifest(...args)
    },
    assertExportClean: async (dir) => {
      calls.push('assertExportClean')
      return assertExportClean(dir)
    },
    exportPrivatePack: async (...args) => {
      calls.push('exportPrivatePack')
      return exportPrivatePack(...args)
    }
  }
}

// ---- 纯函数 ----------------------------------------------------------------

describe('纯函数:工作目录 / 内容包名 / Pages 地址', () => {
  it('publishWorkDirOf:默认在 workRoot 下按 bookId 建子目录;publishDir 覆盖的是根目录', () => {
    expect(publishWorkDirOf({ workRoot, config: config() }, '我的书')).toBe(
      join(workRoot, '我的书')
    )
    expect(publishWorkDirOf({ workRoot, config: config({ publishDir: 'D:/pub' }) }, '我的书')).toBe(
      join('D:/pub', '我的书')
    )
    expect(publishWorkDirOf({ workRoot, config: config({ publishDir: '  ' }) }, '我的书')).toBe(
      join(workRoot, '我的书')
    )
    // 恶意/异常 bookId 不参与路径拼接
    expect(() => publishWorkDirOf({ workRoot, config: config() }, '../逃逸')).toThrow(/书 id 非法/)
    expect(() => publishWorkDirOf({ workRoot, config: config() }, '')).toThrow(/书 id 非法/)
  })

  it('packFileNameOf:与内容包实际命名口径一致(书名消毒 + 内容包 + 时间戳)', () => {
    const ms = new Date(2026, 8, 5, 10, 20, 30).getTime()
    expect(packFileNameOf('测试/书', ms)).toBe('测试_书-内容包-20260905-102030.zip')
  })

  it('publishPackDirOf:缺省落在书库根下的 _publish(跨任务补保留名的唯一理由)', () => {
    // 私密内容包默认就落在 `<书库根>/_publish/`,所以 Task 1 的 RESERVED_BOOK_NAMES 才要补 `_publish`
    // ——否则一本名叫 `_publish` 的书会和内容包产物互相污染(与 `_backup` 是同一个不变式)。
    expect(PRIVATE_PACK_DIR_NAME).toBe('_publish')
    expect(publishPackDirOf({ root })).toBe(join(root, '_publish'))
    // 显式 packRoot(主进程注入 userData 路径)优先,不再落书库
    expect(publishPackDirOf({ root, packRoot: 'D:/packs' })).toBe('D:/packs')
  })

  it('pagesUrlOf:GitHub 仓库 → Pages 站点;用户站点仓库与其它托管商各自回落', () => {
    expect(pagesUrlOf('https://github.com/alice/novel.git')).toBe('https://alice.github.io/novel/')
    expect(pagesUrlOf('https://github.com/alice/novel')).toBe('https://alice.github.io/novel/')
    expect(pagesUrlOf('https://user:pass@github.com/alice/novel.git')).toBe(
      'https://alice.github.io/novel/'
    )
    expect(pagesUrlOf('https://github.com/alice/alice.github.io')).toBe('https://alice.github.io/')
    expect(pagesUrlOf('https://gitlab.com/alice/novel.git')).toBeNull()
    expect(pagesUrlOf('git@github.com:alice/novel.git')).toBeNull()
    expect(pagesUrlOf('C:/repos/novel.git')).toBeNull()
    expect(pagesUrlOf('')).toBeNull()
  })
})

// ---- 发布目录合法性(不得位于书库根内;M3 Task 6 评审 P2-2) -------------------

describe('发布目录不得位于书库根内(路径前缀校验)', () => {
  it('isSameOrInsidePath:书库根本身与子目录算「内」;兄弟目录/父目录不算', () => {
    expect(isSameOrInsidePath(root, root)).toBe(true) // 书库根本身
    expect(isSameOrInsidePath(root, join(root, '我的书'))).toBe(true)
    expect(isSameOrInsidePath(root, join(root, '发布工作区', '我的书'))).toBe(true)
    // 前缀相同但不是同一层目录 → 不算内(裸 startsWith 会误判成内,这里必须由分隔符边界挡住)
    expect(isSameOrInsidePath(root, `${root}-旧`)).toBe(false)
    expect(isSameOrInsidePath(root, join(base, 'publish-work'))).toBe(false)
    expect(isSameOrInsidePath(root, base)).toBe(false) // 父目录(书库之外)
  })

  it('归一:尾分隔符 / `..` 折回写法都按解析后的绝对路径判定', () => {
    const 尾斜杠 = process.platform === 'win32' ? `${root}\\` : `${root}/`
    expect(isSameOrInsidePath(root, 尾斜杠)).toBe(true)
    // `书库/../书库/我的书` 解析后仍在书库内(不做 resolve 就能被绕过)
    expect(isSameOrInsidePath(root, join(root, '..', '书库', '我的书'))).toBe(true)
    // 相对路径按 resolve 后的结果判定:书库根下的相对写法同样是「内」
    expect(isSameOrInsidePath(root, join(root, '.', '我的书'))).toBe(true)
  })

  it.skipIf(process.platform !== 'win32')(
    '归一:Windows 大小写不敏感 —— 大小写不同的同一目录(含正斜杠写法)同样判「内」',
    () => {
      expect(isSameOrInsidePath(root, root.toUpperCase())).toBe(true)
      expect(isSameOrInsidePath(root, join(root.toLowerCase(), '我的书'))).toBe(true)
      // 正斜杠与反斜杠混用(两个分隔符指向同一个目录)
      expect(isSameOrInsidePath(root, join(root, 'a', 'b').replace(/\\/g, '/'))).toBe(true)
    }
  )

  it('assertPublishDirOutsideLibrary:未配置(空串/空白)放行;书库内抛中文;书库外放行', () => {
    expect(() => assertPublishDirOutsideLibrary(root, '')).not.toThrow()
    expect(() => assertPublishDirOutsideLibrary(root, '   ')).not.toThrow()
    expect(() => assertPublishDirOutsideLibrary(root, join(base, 'publish-work'))).not.toThrow()
    expect(() => assertPublishDirOutsideLibrary(root, root)).toThrow(
      PUBLISH_DIR_INSIDE_LIBRARY_ERROR
    )
    expect(() => assertPublishDirOutsideLibrary(root, join(root, '子目录'))).toThrow(
      /发布目录不能位于书库目录内/
    )
    // 报错里带上解析后的路径,便于用户直接对照改配置
    expect(() => assertPublishDirOutsideLibrary(root, crossSep(root))).toThrow(/当前发布目录:/)
  })

  // ---- M4 Task 2 ③:realpath(链接/junction)与 darwin 大小写折叠 --------------

  describe('M4 Task 2 ③:路径校验的 realpath 与大小写折叠', () => {
    const sepDir = process.platform === 'win32' ? '\\' : '/'
    /** 假 realpath:把 `链接` 前缀映射到目标目录(模拟符号链接/junction 指向它),其余原样。 */
    const fakeLink = (linkDir: string, target: string) => (p: string) =>
      p === linkDir || p.startsWith(`${linkDir}${sepDir}`) ? target + p.slice(linkDir.length) : p

    it('realpathDeep:容忍「目录还不存在」(从最深的已存在祖先解析,尾部原样接回)', () => {
      // 书库根存在,`书库/还没建的子目录` 不存在 → 仍解析到书库真实路径之下
      const deep = realpathDeep(join(root, '还没建的子目录', '更深一层'), (p) => p)
      expect(deep).toBe(join(root, '还没建的子目录', '更深一层'))
      // 全部祖先都不存在(虚构盘符)→ 退回 resolve 结果,不抛错
      const ghost = process.platform === 'win32' ? 'Z:\\不存在\\a\\b' : '/不存在/a/b'
      expect(() => realpathDeep(ghost, (p) => p)).not.toThrow()
      expect(realpathDeep(ghost, (p) => p)).toBe(ghost)
      // `..` 折回:不存在的父级也能正确回落
      expect(realpathDeep(join(root, 'x', '..', 'y'), (p) => p)).toBe(join(root, 'y'))
    })

    it('链接绕行(注入 fake realpath):`D:\\链接` → 书库内被识破,报错含「实际指向」', () => {
      const link = join(base, '链接')
      const opts = { realpath: fakeLink(link, root) }
      // 纯字符串前缀看不出问题(链接在书库之外) —— 旧实现正是这样漏掉的
      expect(isSameOrInsidePath(root, link, { realpath: (p) => p })).toBe(false)
      expect(isSameOrInsidePath(root, link, opts)).toBe(true)
      expect(isSameOrInsidePath(root, join(link, '书', '站点'), opts)).toBe(true)
      expect(() => assertPublishDirOutsideLibrary(root, link, opts)).toThrow(new RegExp(`实际指向`))
      expect(() => assertPublishDirOutsideLibrary(root, link, opts)).toThrow(
        PUBLISH_DIR_INSIDE_LIBRARY_ERROR
      )
      // 链接指向书库之外(如 workRoot)→ 照常放行(realpath 不是"一律拒绝")
      const outerLink = join(base, '外部链接')
      expect(() =>
        assertPublishDirOutsideLibrary(root, outerLink, { realpath: fakeLink(outerLink, workRoot) })
      ).not.toThrow()
    })

    it('真实 junction(Windows):junction 指向书库 → 被拒;junction 指向书库之外 → 放行', async () => {
      if (process.platform !== 'win32') return // 非 Windows 平台由上面的注入用例覆盖
      await mkdir(workRoot, { recursive: true }) // junction 目标必须真实存在(否则是悬空链接)
      const link = join(base, 'junction-到书库')
      const outer = join(base, 'junction-到外部')
      let 建链失败 = ''
      try {
        symlinkSync(root, link, 'junction')
        symlinkSync(workRoot, outer, 'junction')
      } catch (err) {
        建链失败 = err instanceof Error ? err.message : String(err)
      }
      if (建链失败 !== '') {
        // 权限受限的账户下建不了 junction(不影响结论:上面的注入用例覆盖同一分支)
        console.warn(`[skip] 本机无法创建 junction,跳过真机部分:${建链失败}`)
        return
      }
      // 先证明"junction 真的建起来了",否则下面的断言会变成空转
      expect(existsSync(link)).toBe(true)
      expect(existsSync(outer)).toBe(true)
      // 不注入任何 fake:走真实 fs.realpathSync.native
      expect(() => assertPublishDirOutsideLibrary(root, link)).toThrow(
        PUBLISH_DIR_INSIDE_LIBRARY_ERROR
      )
      expect(() => assertPublishDirOutsideLibrary(root, join(link, '我的书'))).toThrow(
        /发布目录不能位于书库目录内/
      )
      expect(() => assertPublishDirOutsideLibrary(root, outer)).not.toThrow()
      // 书库自己就是 junction/链接时,也能与「指向它的路径」对上(两侧都真实化)
      const linkToRoot = join(base, '书的另一条路')
      symlinkSync(root, linkToRoot, 'junction')
      expect(() => assertPublishDirOutsideLibrary(linkToRoot, join(root, '书'))).toThrow(
        PUBLISH_DIR_INSIDE_LIBRARY_ERROR
      )
    })

    it('大小写折叠:win32 与 darwin 折叠;其余 POSIX 不折叠(平台可注入,fake realpath 恒定)', () => {
      const identity = { realpath: (p: string) => p }
      const upper = root.toUpperCase()
      expect(isSameOrInsidePath(root, upper, { ...identity, platform: 'darwin' })).toBe(true)
      expect(
        isSameOrInsidePath(root, join(upper, '我的书'), { ...identity, platform: 'darwin' })
      ).toBe(true)
      expect(isSameOrInsidePath(root, upper, { ...identity, platform: 'win32' })).toBe(true)
      // 大小写敏感的 POSIX(如 linux)下这是两个不同目录 → 不折叠,不误判为「内」
      expect(isSameOrInsidePath(root, upper, { ...identity, platform: 'linux' })).toBe(false)
      expect(foldsCase('darwin')).toBe(true)
      expect(foldsCase('win32')).toBe(true)
      expect(foldsCase('linux')).toBe(false)
    })
  })

  it('发布动作层面:书库内的空子目录被拒(白名单本会放行的那一类),书库外正常发布', async () => {
    const id = await makeBook({ publish: 'public', chapters: 2 })
    // 书库内的**空**子目录:白名单校验会通过(目录里没有任何外来文件),旧实现会把站点产物
    // 写进书库 —— 这正是 P2-2 的残余面;现在必须在建仓/写盘之前被路径校验拒绝。
    const inside = join(root, '发布工作区')
    await mkdir(inside, { recursive: true })
    const repo = new FakeRepo()
    const calls: string[] = []
    const gitSpy: RunGit = async (args, cwd, opts) => {
      calls.push(`git:${actionOf(args)}`)
      return repo.runGit(args, cwd, opts)
    }
    const badRun = await publishBook(
      {
        ...deps(config({ publishDir: inside }), repo),
        runGit: gitSpy,
        hooks: hooksOf(calls)
      },
      { bookId: id }
    )
    expect(badRun.ok).toBe(false)
    if (badRun.ok) throw new Error('应被发布目录校验拦下')
    expect(badRun.error).toContain(PUBLISH_DIR_INSIDE_LIBRARY_ERROR)
    // 一个字节都没写、一条 git 命令都没发(连 `git init` 都没有)
    expect(calls).toEqual([])
    expect(repo.calls).toEqual([])
    expect(existsSync(join(inside, id))).toBe(false)
    expect(await readdir(inside)).toEqual([])

    // 书库之外的空目录 → 照常发布(校验不误伤正常配置)
    const outside = join(base, '书库外的发布目录')
    const goodRun = await publishBook(deps(config({ publishDir: outside }), new FakeRepo()), {
      bookId: id
    })
    expect(goodRun.ok).toBe(true)
    if (!goodRun.ok || goodRun.档位 !== 'public') throw new Error('应走公开档')
    expect(goodRun.产物目录).toBe(join(outside, id))
    expect(await readdir(join(outside, id, 'chapters'))).toEqual(['001.html', '002.html'].sort())
  })

  it('私密档不受影响(内容包目录本来就是书库内的旁路目录 `_publish`,不走发布目录)', async () => {
    const id = await makeBook({ publish: 'private', chapters: 1 })
    const r = await publishBook(deps(config({ publishDir: join(root, '发布工作区') })), {
      bookId: id
    })
    expect(r.ok).toBe(true)
    if (!r.ok || r.档位 !== 'private') throw new Error('应走私密档')
    expect(r.产物目录).toBe(packRoot)
  })
})

/** 把路径里的反斜杠换成正斜杠(Windows 上的等价写法;POSIX 下原样返回)。 */
function crossSep(p: string): string {
  return process.platform === 'win32' ? p.replace(/\\/g, '/') : p
}

// ---- 档位:off 拒绝 ---------------------------------------------------------

describe('发布档位', () => {
  it('off:发布动作直接拒绝(中文原文),不落任何产物、不发任何 git 命令', async () => {
    const id = await makeBook({ publish: 'off' })
    const repo = new FakeRepo()
    const r = await publishBook(deps(config(), repo), { bookId: id })
    expect(r).toEqual({ ok: false, error: PUBLISH_OFF_ERROR })
    expect(repo.calls).toEqual([])
    expect(await readdir(workRoot).catch(() => [])).toEqual([])
  })

  it('meta.publish 缺失(老书 meta.json)按 off 处理 → 同样拒绝', async () => {
    const id = await makeBook()
    const meta = await readBook(root, id)
    const raw = JSON.parse(await readFile(join(root, id, 'meta.json'), 'utf8')) as Record<
      string,
      unknown
    >
    delete raw.publish
    await writeFile(join(root, id, 'meta.json'), JSON.stringify(raw, null, 2), 'utf8')
    expect(meta?.publish).toBe('off') // updateBookMeta 已写过一次 off
    const r = await publishBook(deps(config(), new FakeRepo()), { bookId: id })
    expect(r.ok).toBe(false)
  })

  it('书不存在 → 中文错误', async () => {
    const r = await publishBook(deps(config(), new FakeRepo()), { bookId: '不存在的书' })
    expect(r).toEqual({ ok: false, error: '书不存在' })
  })

  it('publishModeOf:只认三档,缺失/手改坏的值一律按 off(绝不把内容当公开推出去)', async () => {
    expect(publishModeOf({ publish: 'public' })).toBe('public')
    expect(publishModeOf({ publish: 'private' })).toBe('private')
    expect(publishModeOf({ publish: 'off' })).toBe('off')
    expect(publishModeOf({})).toBe('off')
    expect(publishModeOf({ publish: 'wat' })).toBe('off')
    expect(publishModeOf({ publish: 1 })).toBe('off')

    // 手改坏的档位值 → 发布被拒绝(与 off 同语义),不发任何 git 命令
    const id = await makeBook({ publish: 'public' })
    const raw = JSON.parse(await readFile(join(root, id, 'meta.json'), 'utf8')) as Record<
      string,
      unknown
    >
    raw.publish = 'wat'
    await writeFile(join(root, id, 'meta.json'), JSON.stringify(raw, null, 2), 'utf8')
    const repo = new FakeRepo()
    const r = await publishBook(deps(config(), repo), { bookId: id })
    expect(r).toEqual({ ok: false, error: PUBLISH_OFF_ERROR })
    expect(repo.calls).toEqual([])
  })
})

// ---- 公开档:顺序 / 产物 / 推送 --------------------------------------------

describe('公开档:编排顺序与产物(硬约束)', () => {
  it('顺序断言:白名单校验(建仓前)→ ensureWorkDir → exportBook → buildManifest → assertExportClean → commit → push', async () => {
    const id = await makeBook({ publish: 'public', chapters: 2 })
    const repo = new FakeRepo({ remote: 'https://github.com/alice/novel.git' })
    const calls: string[] = []
    const spyGit: RunGit = async (args, cwd, opts) => {
      calls.push(`git:${actionOf(args)}`)
      return repo.runGit(args, cwd, opts)
    }
    const r = await publishBook(
      {
        ...deps(config({ repoUrl: 'https://github.com/alice/novel.git' }), repo),
        runGit: spyGit,
        hooks: hooksOf(calls)
      },
      { bookId: id }
    )

    expect(r.ok).toBe(true)
    // 关键相对顺序:白名单校验(建仓前)**再次**在导出前 → 导出 → 清单 → 提交前白名单 → 提交 → 推送
    // (首个 assertExportClean 是 Task 6 前移的那一道:保证不合法目录里连 `git init` 都不会跑)
    const order = calls.filter((c) =>
      ['exportBook', 'buildManifest', 'assertExportClean', 'git:commit', 'git:push'].includes(c)
    )
    expect(order).toEqual([
      'assertExportClean',
      'exportBook',
      'buildManifest',
      'assertExportClean',
      'git:commit',
      'git:push'
    ])
    // 白名单校验必须早于任何暂存/提交动作(commitAll 是裸 add -A),也早于建仓
    expect(calls.indexOf('assertExportClean')).toBeLessThan(calls.indexOf('git:add'))
    expect(calls.indexOf('git:add')).toBeLessThan(calls.indexOf('git:commit'))
    // 工作目录先建仓、先写 origin
    expect(calls.indexOf('git:init')).toBeLessThan(calls.indexOf('exportBook'))
  })

  it('产物:站点文件真的落到工作目录,产物列表与磁盘一致且不含任何原稿', async () => {
    const id = await makeBook({ publish: 'public', chapters: 2 })
    const repo = new FakeRepo({ remote: 'https://github.com/alice/novel.git' })
    const cfg = config({
      repoUrl: 'https://github.com/alice/novel.git',
      token: 'ghp_TESTTOKEN12345'
    })
    const r = await publishBook(deps(cfg, repo), { bookId: id })
    expect(r.ok).toBe(true)
    if (!r.ok || r.档位 !== 'public') throw new Error('应走公开档')

    expect(r.产物).toEqual([
      'chapters/001.html',
      'chapters/002.html',
      'index.html',
      'manifest.json',
      'style.css'
    ])
    expect(r.产物.some((f) => f.endsWith('.md'))).toBe(false)
    expect(r.章节数).toBe(2)
    expect(r.已推送).toBe(true)
    expect(r.链接提示).toContain('https://alice.github.io/novel/')

    const workDir = publishWorkDirOf({ workRoot, config: cfg }, id)
    expect(r.产物目录).toBe(workDir)
    const onDisk = (await readdir(workDir, { recursive: true })).map((f) =>
      String(f).replace(/\\/g, '/')
    )
    expect(onDisk).not.toContain('.md')
    expect(onDisk.some((f) => f.endsWith('.md'))).toBe(false)
    // manifest 版本与落盘清单一致
    const manifest = JSON.parse(await readFile(join(workDir, 'manifest.json'), 'utf8')) as {
      version: number
      chapters: { sha256: string }[]
    }
    expect(manifest.version).toBe(r.manifestVersion)
    expect(manifest.chapters).toHaveLength(2)
    // 提交信息含书名与版本
    expect(repo.lastCommitMessage).toContain('测试书')
  })

  it('推送用一次性 token URL(PAT 不写 remote 配置),推到配置的分支', async () => {
    const id = await makeBook({ publish: 'public' })
    const repo = new FakeRepo({ remote: 'https://github.com/alice/novel.git' })
    const cfg = config({
      repoUrl: 'https://github.com/alice/novel.git',
      token: 'ghp_SECRET123456789',
      branch: 'gh-pages'
    })
    const r = await publishBook(deps(cfg, repo), { bookId: id })
    expect(r.ok).toBe(true)
    expect(repo.lastPushUrl).toContain('x-access-token')
    expect(repo.lastPushUrl).toContain('ghp_SECRET123456789')
    // remote 配置里写的是剥掉凭据的 URL
    expect(repo.remote).toBe('https://github.com/alice/novel.git')
    // 对外结果里不含 token
    expect(JSON.stringify(r)).not.toContain('ghp_SECRET123456789')
  })

  it('未配置远端仓库 → 仅本地提交,提示为约定中文原句', async () => {
    const id = await makeBook({ publish: 'public' })
    const repo = new FakeRepo()
    const calls: string[] = []
    const r = await publishBook(
      {
        ...deps(config(), repo),
        runGit: async (args, cwd, opts) => {
          calls.push(actionOf(args))
          return repo.runGit(args, cwd, opts)
        }
      },
      { bookId: id }
    )
    expect(r.ok).toBe(true)
    if (!r.ok || r.档位 !== 'public') throw new Error('应走公开档')
    expect(r.已推送).toBe(false)
    expect(r.远端).toBeNull()
    expect(r.链接提示).toBe(LOCAL_ONLY_HINT)
    expect(calls).not.toContain('push')
    expect(calls).toContain('commit')
  })

  it('显式配置了仓库 URL 但工作目录里已留有旧 origin:按显式配置推送;URL 清空则不推(安全方向)', async () => {
    const id = await makeBook({ publish: 'public' })
    const stale = new FakeRepo({ remote: 'https://github.com/old/stale.git' })
    const r = await publishBook(deps(config(), stale), { bookId: id })
    expect(r.ok).toBe(true)
    if (!r.ok || r.档位 !== 'public') throw new Error('应走公开档')
    expect(r.已推送).toBe(false)
    expect(r.链接提示).toContain(LOCAL_ONLY_HINT)
    expect(r.链接提示).toContain('仍留有上次配置的远端 origin')
    expect(stale.calls).not.toContain('push')
  })

  it('排除章节:被排除的章节页不落盘、产物列表不含它、计数与字数同步减少', async () => {
    const id = await makeBook({ publish: 'public', chapters: 3 })
    const repo = new FakeRepo()
    const r = await publishBook(deps(config(), repo), { bookId: id, excludeSortKeys: ['002'] })
    expect(r.ok).toBe(true)
    if (!r.ok || r.档位 !== 'public') throw new Error('应走公开档')
    expect(r.产物).toEqual([
      'chapters/001.html',
      'chapters/003.html',
      'index.html',
      'manifest.json',
      'style.css'
    ])
    expect(r.章节数).toBe(2)
  })

  it('重复发布(镜像语义):上次遗留的章节页被清理,不残留', async () => {
    const id = await makeBook({ publish: 'public', chapters: 2 })
    const repo = new FakeRepo()
    const first = await publishBook(deps(config(), repo), { bookId: id })
    expect(first.ok).toBe(true)
    const workDir = publishWorkDirOf({ workRoot, config: config() }, id)
    expect(await readdir(join(workDir, 'chapters'))).toEqual(['001.html', '002.html'])

    // 第二次:排除 001 → 001.html 作为陈旧产物被删
    const second = await publishBook(deps(config(), repo), { bookId: id, excludeSortKeys: ['001'] })
    expect(second.ok).toBe(true)
    expect(await readdir(join(workDir, 'chapters'))).toEqual(['002.html'])
  })

  it('提交前白名单:工作目录里有外来文件(README.md)→ 中文错误 + 一个 git 写命令都不发', async () => {
    const id = await makeBook({ publish: 'public' })
    const workDir = publishWorkDirOf({ workRoot, config: config() }, id)
    await mkdir(workDir, { recursive: true })
    await writeFile(join(workDir, 'README.md'), '# 我的说明\n', 'utf8')

    const repo = new FakeRepo()
    const r = await publishBook(deps(config(), repo), { bookId: id })
    expect(r.ok).toBe(false)
    if (r.ok) throw new Error('应失败')
    expect(r.error).toContain('非本工具生成的文件')
    expect(r.error).toContain('更换目录或清空后重试')
    expect(r.error).toContain('README.md')
    expect(repo.calls).not.toContain('add')
    expect(repo.calls).not.toContain('commit')
    expect(repo.calls).not.toContain('push')
    // 外来文件未被删除(导出器只管自己的产物)
    expect(await readFile(join(workDir, 'README.md'), 'utf8')).toContain('我的说明')
  })

  it('M4 Task 2 评审 P2:工作目录里手放的 epub → 建仓/提交之前中文拒绝(不进公开仓库)', async () => {
    const id = await makeBook({ publish: 'public' })
    const workDir = publishWorkDirOf({ workRoot, config: config() }, id)
    await mkdir(workDir, { recursive: true })
    // 用户把别处拿来的 epub 丢进发布目录。它**不在**「先看清单」的产物列表里
    // (那份列表由 siteFileNamesOf(chapters) 算出),旧口径下会被裸 `add -A` 一起推上公开仓库。
    await writeFile(join(workDir, '别人的书.epub'), 'PK\u0003\u0004别人写的', 'utf8')

    const repo = new FakeRepo()
    const r = await publishBook(deps(config(), repo), { bookId: id })
    expect(r.ok).toBe(false)
    if (r.ok) throw new Error('应被白名单拦下')
    expect(r.error).toContain(EPUB_UNREGISTERED_REASON)
    expect(r.error).toContain('别人的书.epub')
    // 拦在**建仓之前**(发布链路 ⓪ 那道前移校验)→ 一个 git 命令都没发出去,目录里也不会有 `.git`
    expect(repo.calls).toEqual([])
    expect(existsSync(join(workDir, '.git'))).toBe(false)
    // 也没有站点产物被写进这个目录;用户手放的文件逐字节保留(不静默删除别人的东西)
    expect(existsSync(join(workDir, 'index.html'))).toBe(false)
    expect(await readFile(join(workDir, '别人的书.epub'), 'utf8')).toBe('PK\u0003\u0004别人写的')
  })

  it('M4 Task 2 评审 P2:已登记的 epub 仍可发布(收尾自查不误拒),并继续记在新清单里', async () => {
    const id = await makeBook({ publish: 'public' })
    const workDir = publishWorkDirOf({ workRoot, config: config() }, id)
    // ① 先正常发布一次 → 目录里留下本工具写的 manifest.json(登记册由此建立)
    expect((await publishBook(deps(config(), new FakeRepo()), { bookId: id })).ok).toBe(true)
    expect(existsSync(join(workDir, EXPORT_MANIFEST_FILE))).toBe(true)

    // ② 用户要把本工具的 EPUB 产物随站点分发:把文件放进发布目录,并让它**登记在清单里**
    //    (产品里这一步等价于用户的显式声明:手放文件 + 清单里有它。
    //     注意本工具从不自己往发布目录写 epub —— EPUB 落 `<packRoot>/`,见 exportEpubFile)。
    await writeFile(join(workDir, '测试书.epub'), 'PK\u0003\u0004本工具产物', 'utf8')
    await buildManifest(workDir, {
      bookId: id,
      title: '测试书',
      genre: '玄幻',
      synopsis: '一句话简介'
    })

    // ③ 再次发布:导出流程会删掉旧清单,已登记状态必须跨过这一步(登记名单传回自查),
    //    最终提交确实发生(而不是被误判成"未登记"卡死一个合法目录)
    const repo = new FakeRepo()
    const r = await publishBook(deps(config(), repo), { bookId: id })
    expect(r.ok).toBe(true)
    if (!r.ok) throw new Error(r.error)
    expect(repo.calls).toContain('add')
    expect(repo.calls).toContain('commit')
    // 新清单里仍有它(清单是磁盘的事实描述)且文件仍在
    const manifest = JSON.parse(await readFile(join(workDir, EXPORT_MANIFEST_FILE), 'utf8'))
    expect(manifest.files.map((f: { file: string }) => f.file)).toContain('测试书.epub')
    expect(existsSync(join(workDir, '测试书.epub'))).toBe(true)
  })

  it('publishDir 误填书库根 → 工作目录落到「书目录本身」,发布目录校验在建仓/写盘之前中文拒绝', async () => {
    const id = await makeBook({ publish: 'public', chapters: 2 })
    const bookDir = join(root, id)
    const 列目录 = async (dir: string): Promise<string[]> =>
      (await readdir(dir, { recursive: true })).map((f) => String(f).replace(/\\/g, '/')).sort()
    const before = await 列目录(bookDir)
    const beforeMeta = await readFile(join(bookDir, 'meta.json'), 'utf8')
    expect(before).toContain('meta.json')

    // `publishDir` 是**根目录覆盖**,故工作目录 = `<publishDir>/<bookId>` = 书目录本身(最典型的误填)。
    // Task 6 评审 P2-2 起这一类误填由**发布目录路径校验**直接拒绝(比白名单的「非本工具生成的文件」
    // 更早、更直白:白名单是间接拦下的,而书库内的空子目录本来能干净通过)。
    const repo = new FakeRepo()
    const r = await publishBook(deps(config({ publishDir: root }), repo), { bookId: id })
    expect(r.ok).toBe(false)
    if (r.ok) throw new Error('应被发布目录校验拦下')
    expect(r.error).toContain(PUBLISH_DIR_INSIDE_LIBRARY_ERROR)
    expect(r.error).toContain('发布目录不能位于书库目录内')
    // 站点文件一个都没喷进书库,也没有静默删掉任何原稿(原稿与 meta.json 逐字节不变)
    expect(await 列目录(bookDir)).toEqual(before)
    expect(await readFile(join(bookDir, 'meta.json'), 'utf8')).toBe(beforeMeta)
    // 也没有发出任何 git 写命令 —— 连 `git init` 都没有(校验在建仓之前)
    expect(repo.calls).toEqual([])
  })

  it('白名单校验前移到 ensureWorkDir 之前:误填目录里连 `git init` 都不会跑(不留空 .git)', async () => {
    const id = await makeBook({ publish: 'public', chapters: 2 })
    // 目标目录**在书库之外**(路径校验会放行)+ 里面已有手放文件 → 只剩白名单这一道能拦,
    // 正是「校验必须早于建仓」的用例面(否则真实 git 会先在这个目录里凭空 init 出一个空 `.git`)
    const dirtyRoot = join(base, '手放文件的目录')
    const workDir = join(dirtyRoot, id)
    await mkdir(workDir, { recursive: true })
    await writeFile(join(workDir, 'README.md'), '# 手放的说明\n', 'utf8')
    const repo = new FakeRepo()
    const calls: string[] = []
    /**
     * **模拟真实 git 的副作用**:只要走到 `git init`,就在目标目录里造出 `.git`。
     * 这正是「白名单校验前移」的动因 —— 旧实现先 `ensureWorkDir` 再校验,真实 git 下会在
     * 误填的目录里凭空留下一个空 `.git`;本用例把那个副作用做进 fake 里,
     * 于是「`.git` 有没有出现」成了这条修复的**可回归证据**(旧实现必红)。
     */
    const gitWithSideEffect: RunGit = async (args, cwd, opts) => {
      calls.push(`git:${actionOf(args)}`)
      if (actionOf(args) === 'init') await mkdir(join(cwd, '.git'), { recursive: true })
      return repo.runGit(args, cwd, opts)
    }
    const r = await publishBook(
      {
        ...deps(config({ publishDir: dirtyRoot }), repo),
        runGit: gitWithSideEffect,
        hooks: hooksOf(calls)
      },
      { bookId: id }
    )

    expect(r.ok).toBe(false)
    if (r.ok) throw new Error('应被前移的白名单校验拦下')
    expect(r.error).toContain('非本工具生成的文件')
    expect(r.error).toContain('README.md')
    // 证据①:全程**唯一**的事件就是那次前移的白名单校验 —— 一条 git 命令都没发出
    expect(calls).toEqual(['assertExportClean'])
    expect(repo.calls).toEqual([])
    // 证据②:误填目录里没有凭空多出 `.git`(旧实现在这一步就会 init 出空仓库)
    expect(existsSync(join(workDir, '.git'))).toBe(false)
    // 证据③:手放文件逐字节未动(拒绝发生在任何写盘/建仓之前)
    expect(await readFile(join(workDir, 'README.md'), 'utf8')).toContain('手放的说明')
    // 证据④:书稿目录完全没被碰到(整个流程连书库都没写)
    expect(await readdir(join(root, id))).toContain('章节')
    expect(JSON.parse(await readFile(join(root, id, 'meta.json'), 'utf8'))).toMatchObject({ id })
  })

  it('导出器的中文错误原样透出(章节编号重复)', async () => {
    const id = await makeBook({ publish: 'public' })
    const chapterDir = join(root, id, '章节')
    await writeFile(join(chapterDir, '001-重复篇.md'), '重复编号。', 'utf8') // 与 001-第1章.md 撞号
    const r = await publishBook(deps(config(), new FakeRepo()), { bookId: id })
    expect(r.ok).toBe(false)
    if (r.ok) throw new Error('应失败')
    expect(r.error).toContain('章节编号重复(001)')
  })

  it('错误消息经 redact:PAT 不会出现在返回文案里', async () => {
    const id = await makeBook({ publish: 'public' })
    const PAT = 'ghp_LEAKME1234567890'
    const r = await publishBook(
      {
        ...deps(
          config({ repoUrl: 'https://github.com/alice/novel.git', token: PAT }),
          new FakeRepo()
        ),
        hooks: {
          exportBook: async () => {
            throw new Error(`推送失败:https://x-access-token:${PAT}@github.com/alice/novel.git`)
          }
        }
      },
      { bookId: id }
    )
    expect(r.ok).toBe(false)
    if (r.ok) throw new Error('应失败')
    expect(r.error).not.toContain(PAT)
    expect(r.error).toContain('***')
  })
})

// ---- 私密档 ----------------------------------------------------------------

describe('私密档:本地内容包(不进 git、不推送)', () => {
  it('走内容包导出,返回 zip 路径与条目;不发任何 git 命令', async () => {
    const id = await makeBook({ publish: 'private', chapters: 2 })
    const repo = new FakeRepo()
    const calls: string[] = []
    const r = await publishBook({ ...deps(config(), repo), hooks: hooksOf(calls) }, { bookId: id })
    expect(r.ok).toBe(true)
    if (!r.ok) throw new Error('应成功')
    expect(r.档位).toBe('private')
    if (r.档位 !== 'private') throw new Error('应走私密档')
    expect(r.内容包路径.endsWith('.zip')).toBe(true)
    expect(r.产物目录).toBe(packRoot)
    expect(r.内容包条目).toContain('index.html')
    expect(r.内容包条目).toContain('manifest.json')
    expect(r.内容包条目).not.toContain('001-第1章.md')
    expect(r.字节数).toBeGreaterThan(0)
    expect(calls).toEqual(['exportPrivatePack'])
    expect(repo.calls).toEqual([])
    expect(await readFile(r.内容包路径)).toBeInstanceOf(Buffer)
  })

  it('公密档不受发布仓库配置影响(配置了远端也不推送)', async () => {
    const id = await makeBook({ publish: 'private' })
    const repo = new FakeRepo({ remote: 'https://github.com/alice/novel.git' })
    const r = await publishBook(
      deps(
        config({ repoUrl: 'https://github.com/alice/novel.git', token: 'ghp_X1234567890' }),
        repo
      ),
      { bookId: id }
    )
    expect(r.ok).toBe(true)
    expect(repo.calls).toEqual([])
  })
})

// ---- EPUB 导出(M3 Task 5) --------------------------------------------------

describe('EPUB 导出(publish:exportEpub 的编排)', () => {
  it('「不发布」档也能导出:本地产物落 packRoot,mimetype 在包内第一个且 STORED', async () => {
    const id = await makeBook({ publish: 'off', chapters: 2 })
    const repo = new FakeRepo()
    const r = await exportEpubFile(deps(config(), repo), { bookId: id })
    expect(r.ok).toBe(true)
    if (!r.ok) throw new Error('应成功')
    expect(r.文件名).toBe('测试书.epub')
    expect(r.路径).toBe(join(packRoot, '测试书.epub'))
    expect(r.产物目录).toBe(packRoot)
    expect(r.章节数).toBe(2)
    expect(r.提示).toContain('不会进入任何公开仓库')
    expect(r.标识.startsWith('urn:uuid:')).toBe(true)
    // 不碰 git(EPUB 是本地产物:不进仓库、不推送)
    expect(repo.calls).toEqual([])

    const buf = await readFile(r.路径)
    const entries = readZipEntries(buf)
    expect(entries[0].name).toBe('mimetype')
    expect(entries[0].method).toBe(0)
    expect(readZipEntryData(buf, entries[0]).toString('utf8')).toBe('application/epub+zip')
    expect(r.条目).toContain('OEBPS/content.opf')
    expect(r.条目).toContain('OEBPS/nav.xhtml')
    expect(r.条目).toContain('OEBPS/chapters/002.xhtml')
  })

  it('排除章节与发布清单同口径(仅本次生效)', async () => {
    const id = await makeBook({ publish: 'off', chapters: 3 })
    const r = await exportEpubFile(deps(config()), { bookId: id, excludeSortKeys: ['002'] })
    expect(r.ok).toBe(true)
    if (!r.ok) throw new Error('应成功')
    expect(r.章节数).toBe(2)
    expect(r.条目).not.toContain('OEBPS/chapters/002.xhtml')
  })

  it('书不存在 → ok:false 中文错误;错误文案里不出现 Token', async () => {
    const r = await exportEpubFile(deps(config({ token: 'ghp_SECRETTOKEN123' })), {
      bookId: '没有这本书'
    })
    expect(r.ok).toBe(false)
    if (r.ok) throw new Error('应失败')
    expect(r.error).toBe('书不存在')
    expect(r.error).not.toContain('ghp_SECRETTOKEN123')
  })

  it('流程记账:动作写「导出 EPUB」', async () => {
    const id = await makeBook({ publish: 'off', chapters: 1 })
    const auditFile = join(base, 'audit-epub.jsonl')
    await exportEpubFile(deps(config(), undefined, { auditFile }), { bookId: id })
    const lines = (await readFile(auditFile, 'utf8')).trim().split('\n')
    expect(lines.length).toBe(1)
    const entry = JSON.parse(lines[0]) as { 场景: string; 动作: string; ok: boolean }
    expect(entry.场景).toBe('publish')
    expect(entry.动作).toBe('导出 EPUB')
    expect(entry.ok).toBe(true)
  })
})

// ---- 撤销 ------------------------------------------------------------------

describe('撤销上次发布', () => {
  it('没有发布工作目录 → 中文提示「没有可撤销的发布」', async () => {
    const id = await makeBook({ publish: 'public' })
    const r = await undoPublish(deps(config(), new FakeRepo()), { bookId: id })
    expect(r.ok).toBe(false)
    if (r.ok) throw new Error('应失败')
    expect(r.error).toContain('没有可撤销的发布')
  })

  it('有仓库但没有远端 → 提示「没有配置远端仓库」,且不生成还原提交', async () => {
    const id = await makeBook({ publish: 'public' })
    const workDir = publishWorkDirOf({ workRoot, config: config() }, id)
    await mkdir(join(workDir, '.git'), { recursive: true })
    const repo = new FakeRepo()
    const r = await undoPublish(deps(config(), repo), { bookId: id })
    expect(r.ok).toBe(false)
    if (r.ok) throw new Error('应失败')
    expect(r.error).toContain('没有配置远端仓库')
    expect(repo.calls).not.toContain('revert')
    expect(repo.calls).not.toContain('commit')
  })

  it('有远端 → 调 undoLastPublish(revert + push),返回目标/还原提交与方式', async () => {
    const id = await makeBook({ publish: 'public' })
    const workDir = publishWorkDirOf({ workRoot, config: config() }, id)
    await mkdir(join(workDir, '.git'), { recursive: true })
    const repo = new FakeRepo({ remote: 'https://github.com/alice/novel.git', head: hashOf(7) })
    repo.dirty = false // 还原要求干净工作区
    const r = await undoPublish(
      deps(config({ repoUrl: 'https://github.com/alice/novel.git' }), repo),
      {
        bookId: id
      }
    )
    expect(r.ok).toBe(true)
    if (!r.ok) throw new Error('应成功')
    expect(r.目标提交).toBe(hashOf(7))
    expect(r.方式).toBe('revert')
    expect(r.还原提交).not.toBe(hashOf(7))
    expect(r.提示).toContain('已撤销上次发布')
    expect(repo.calls).toContain('revert')
    expect(repo.calls).toContain('push')
  })

  it('首次发布(根提交)撤销 → 退化为「清空已发布内容」并如实提示', async () => {
    const id = await makeBook({ publish: 'public' })
    const workDir = publishWorkDirOf({ workRoot, config: config() }, id)
    await mkdir(join(workDir, '.git'), { recursive: true })
    const repo = new FakeRepo({ remote: 'https://github.com/alice/novel.git', head: null })
    repo.dirty = false
    // 根提交:head 为空 → rev-parse 失败;但 undoLastPublish 需要 target,故先造一个 head 再让父提交不存在
    repo.head = hashOf(3)
    const fakeNoParent: RunGit = async (args, cwd, opts) => {
      if (actionOf(args) === 'rev-parse' && args[args.length - 1].endsWith('^')) return bad(1)
      return repo.runGit(args, cwd, opts)
    }
    const r = await undoPublish(
      {
        ...deps(config({ repoUrl: 'https://github.com/alice/novel.git' }), repo),
        runGit: fakeNoParent
      },
      { bookId: id }
    )
    expect(r.ok).toBe(true)
    if (!r.ok) throw new Error('应成功')
    expect(r.方式).toBe('clear')
    expect(r.提示).toContain('首次发布')
  })

  it('git 报错(含 PAT)被 redact 后透出', async () => {
    const id = await makeBook({ publish: 'public' })
    const workDir = publishWorkDirOf({ workRoot, config: config() }, id)
    await mkdir(join(workDir, '.git'), { recursive: true })
    const PAT = 'ghp_UNDOLEAK123456789'
    const repo = new FakeRepo({ remote: 'https://github.com/alice/novel.git', head: hashOf(5) })
    repo.dirty = false
    const failing: RunGit = async (args, cwd, opts) => {
      if (actionOf(args) === 'push')
        return bad(
          128,
          `fatal: Authentication failed for 'https://x-access-token:${PAT}@github.com/alice/novel.git'`
        )
      return repo.runGit(args, cwd, opts)
    }
    const r = await undoPublish(
      {
        ...deps(config({ repoUrl: 'https://github.com/alice/novel.git', token: PAT }), repo),
        runGit: failing
      },
      { bookId: id }
    )
    expect(r.ok).toBe(false)
    if (r.ok) throw new Error('应失败')
    expect(r.error).not.toContain(PAT)
    expect(r.error).toContain('***')
  })
})

// ---- 内容清单预览 ----------------------------------------------------------

describe('内容清单预览(发布前确认)', () => {
  it('M4 Task 2 ②:发布目录误配(书库内)→ 预览即给出「路径告警」,但清单照常返回', async () => {
    const id = await makeBook({ publish: 'public', chapters: 2 })
    const inside = join(root, '发布工作区')
    await mkdir(inside, { recursive: true })
    const p = await previewPublish(deps(config({ publishDir: inside })), { bookId: id })
    // 告警文案 = 发布时同一句中文拒绝理由(复用 assertPublishDirOutsideLibrary,不另立口径)
    expect(p.路径告警).toContain(PUBLISH_DIR_INSIDE_LIBRARY_ERROR)
    expect(p.路径告警).toContain('当前发布目录:')
    // 「先看清单」的交互不变:清单字段照常齐全(告警不打断预览)
    expect(p.档位).toBe('public')
    expect(p.章节数).toBe(2)
    expect(p.产物).toContain('index.html')
    expect(p.产物目录).toBe(join(inside, id))
  })

  it('M4 Task 2 ②:发布目录正常(书库之外/未配置)→ 无告警;off 档也照样预检', async () => {
    const id = await makeBook({ publish: 'public', chapters: 1 })
    expect((await previewPublish(deps(config()), { bookId: id })).路径告警).toBe('')
    const outsideCfg = config({ publishDir: join(base, '外部发布目录') })
    expect((await previewPublish(deps(outsideCfg), { bookId: id })).路径告警).toBe('')
    // off 档切换成公开档后就会用到 publishDir → 预览同样要提前告知
    const offId = await makeBook({ publish: 'off', chapters: 1, title: '别的书' })
    const offBad = await previewPublish(deps(config({ publishDir: join(root, '发布工作区') })), {
      bookId: offId
    })
    expect(offBad.档位).toBe('off')
    expect(offBad.路径告警).toContain(PUBLISH_DIR_INSIDE_LIBRARY_ERROR)
  })

  it('M4 Task 2 ②:私密档不预检发布目录(内容包落在书库内 `_publish`,与发布目录无关)', async () => {
    const id = await makeBook({ publish: 'private', chapters: 1 })
    const p = await previewPublish(deps(config({ publishDir: join(root, '发布工作区') })), {
      bookId: id
    })
    expect(p.档位).toBe('private')
    expect(p.路径告警).toBe('')
    expect(p.产物目录).toBe(packRoot)
  })

  it('M4 Task 2 ②:publishDirWarningOf 与发布校验同源(fake realpath 的链接绕行也报警)', () => {
    const link = join(base, '链接')
    const sepDir = process.platform === 'win32' ? '\\' : '/'
    const realpath = (p: string): string =>
      p === link || p.startsWith(`${link}${sepDir}`) ? root + p.slice(link.length) : p
    expect(publishDirWarningOf(root, '')).toBe('')
    expect(publishDirWarningOf(root, link, { realpath })).toContain(
      PUBLISH_DIR_INSIDE_LIBRARY_ERROR
    )
    expect(publishDirWarningOf(root, link, { realpath })).toContain('实际指向:')
  })

  it('章节/字数/产物/目录/远端(已剥凭据)/档位 一次给全', async () => {
    const id = await makeBook({ publish: 'public', chapters: 3 })
    const cfg = config({
      repoUrl: 'https://user:secret@github.com/alice/novel.git',
      branch: 'gh-pages'
    })
    const p = await previewPublish(deps(cfg), { bookId: id })
    expect(p.档位).toBe('public')
    expect(p.书名).toBe('测试书')
    expect(p.类型).toBe('玄幻')
    expect(p.简介).toBe('一句话简介')
    expect(p.总章节数).toBe(3)
    expect(p.章节数).toBe(3)
    expect(p.章节.map((c) => c.sortKey)).toEqual(['001', '002', '003'])
    expect(p.章节.every((c) => c.wordCount > 0 && !c.排除)).toBe(true)
    expect(p.产物).toEqual([
      'index.html',
      'chapters/001.html',
      'chapters/002.html',
      'chapters/003.html',
      'style.css',
      'manifest.json'
    ])
    expect(p.产物目录).toBe(join(workRoot, id))
    expect(p.远端).toBe('https://github.com/alice/novel.git') // 凭据已剥
    expect(p.分支).toBe('gh-pages')
    expect(JSON.stringify(p)).not.toContain('secret')
    // 字数与章节列表同口径
    const chapters = await listChapters(root, id)
    expect(p.字数).toBe(chapters.reduce((s, c) => s + c.wordCount, 0))
  })

  it('排除章节后清单同步(排除标记 + 计数/字数/产物)', async () => {
    const id = await makeBook({ publish: 'public', chapters: 3 })
    const p = await previewPublish(deps(config()), { bookId: id, excludeSortKeys: ['002', '999'] })
    expect(p.章节数).toBe(2)
    expect(p.章节.find((c) => c.sortKey === '002')?.排除).toBe(true)
    expect(p.产物).not.toContain('chapters/002.html')
    const chapters = await listChapters(root, id)
    expect(p.字数).toBe(
      chapters.filter((c) => c.sortKey !== '002').reduce((s, c) => s + c.wordCount, 0)
    )
  })

  it('off 档位也能预览(产物按公开档站点文件展示,便于先看清单再切档)', async () => {
    const id = await makeBook({ publish: 'off', chapters: 1 })
    const p = await previewPublish(deps(config()), { bookId: id })
    expect(p.档位).toBe('off')
    expect(p.产物).toContain('index.html')
    expect(p.产物目录).toBe(join(workRoot, id))
  })

  it('私密档:产物是内容包文件名,目录是内容包目录', async () => {
    const id = await makeBook({ publish: 'private', chapters: 1 })
    const p = await previewPublish(deps(config()), { bookId: id })
    expect(p.档位).toBe('private')
    expect(p.产物).toHaveLength(1)
    expect(p.产物[0]).toMatch(/^测试书-内容包-\d{8}-\d{6}\.zip$/)
    expect(p.产物目录).toBe(packRoot)
  })

  it('书不存在 → 抛中文', async () => {
    await expect(previewPublish(deps(config()), { bookId: '无此书' })).rejects.toThrow('书不存在')
  })
})

// ---- 自动发布节流 ----------------------------------------------------------

describe('自动发布与节流', () => {
  it('节流记账:未触发即可发;触发后窗口内跳过;过窗再发;时钟回拨按到期处理', () => {
    let now = 1_000_000
    const t = createPublishThrottle({ now: () => now })
    expect(t.due('a')).toBe(true)
    expect(t.lastAt('a')).toBeNull()
    t.mark('a')
    expect(t.lastAt('a')).toBe(1_000_000)
    expect(t.due('a')).toBe(false)
    now += AUTO_PUBLISH_THROTTLE_MS - 1
    expect(t.due('a')).toBe(false)
    now += 1
    expect(t.due('a')).toBe(true)
    // 时钟回拨:不因负差值把自动发布长期卡死
    now = 1_000
    expect(t.due('a')).toBe(true)
    // 书与书之间互不影响
    expect(t.due('b')).toBe(true)
    t.reset('a')
    expect(t.due('a')).toBe(true)
    t.reset()
    expect(t.lastAt('a')).toBeNull()
  })

  it('autoPublish 未开启 → 跳过(不落任何产物)', async () => {
    const id = await makeBook({ publish: 'public' })
    const repo = new FakeRepo()
    const out = await autoPublishIfDue(deps(config({ autoPublish: false }), repo), {
      bookId: id,
      throttle: createPublishThrottle()
    })
    expect(out).toEqual({ skipped: true, 原因: '自动发布未开启' })
    expect(repo.calls).toEqual([])
  })

  it('档位不是 public(私密/不发布)→ 跳过', async () => {
    const id = await makeBook({ publish: 'private' })
    const out = await autoPublishIfDue(deps(config({ autoPublish: true }), new FakeRepo()), {
      bookId: id,
      throttle: createPublishThrottle()
    })
    expect(out).toEqual({ skipped: true, 原因: '本书档位不是公开' })
  })

  it('公开档 + 自动发布:第一次真发布,窗口内第二次跳过,过窗后再次发布', async () => {
    const id = await makeBook({ publish: 'public' })
    let now = 5_000_000
    const throttle = createPublishThrottle({ now: () => now })
    const repo = new FakeRepo()
    const d = deps(config({ autoPublish: true }), repo)

    const first = await autoPublishIfDue(d, { bookId: id, throttle })
    expect(first.skipped).toBe(false)
    if (first.skipped) throw new Error('应发布')
    expect(first.结果.ok).toBe(true)

    now += 60_000 // 1 分钟
    const second = await autoPublishIfDue(d, { bookId: id, throttle })
    expect(second.skipped).toBe(true)
    if (!second.skipped) throw new Error('应跳过')
    expect(second.原因).toContain('不足 5 分钟')

    now += AUTO_PUBLISH_THROTTLE_MS
    repo.dirty = true
    const third = await autoPublishIfDue(d, { bookId: id, throttle })
    expect(third.skipped).toBe(false)
  })

  it('失败也记账:一次失败后窗口内不再反复重试推送', async () => {
    const id = await makeBook({ publish: 'public' })
    let now = 7_000_000
    const throttle = createPublishThrottle({ now: () => now })
    const repo = new FakeRepo()
    const d = deps(config({ autoPublish: true }), repo, {
      hooks: {
        exportBook: async () => {
          throw new Error('章节编号不是 3 位数字(1):1-x')
        }
      }
    })

    const first = await autoPublishIfDue(d, { bookId: id, throttle })
    expect(first.skipped).toBe(false)
    if (first.skipped) throw new Error('应尝试')
    expect(first.结果.ok).toBe(false)

    now += 1000
    const second = await autoPublishIfDue(d, { bookId: id, throttle })
    expect(second.skipped).toBe(true)
  })

  it('书不存在 → 跳过(不抛)', async () => {
    const out = await autoPublishIfDue(deps(config({ autoPublish: true }), new FakeRepo()), {
      bookId: '无此书',
      throttle: createPublishThrottle()
    })
    expect(out).toEqual({ skipped: true, 原因: '书不存在' })
  })

  it('自动发布**始终全量发布**:即便上一次手动发布排除过章节,自动发布也会把该章推回站点', async () => {
    const id = await makeBook({ publish: 'public', chapters: 3 })
    const repo = new FakeRepo()
    const d = deps(config({ autoPublish: true }), repo)
    // ① 手动发布并排除 002(模拟用户在弹窗清单里勾掉一章 —— 勾选只活在弹窗会话里)
    const manual = await publishBook(d, { bookId: id, excludeSortKeys: ['002'] })
    expect(manual.ok).toBe(true)
    if (!manual.ok || manual.档位 !== 'public') throw new Error('应走公开档')
    expect(manual.产物).not.toContain('chapters/002.html')
    // ② 自动发布(autoPublishIfDue 不传 excludeSortKeys)→ 全量:002 回到站点。
    //    这正是 UI 文案「自动发布始终全量发布,不含清单里手动勾选的排除」的**可回归契约**
    //    (评审 P2-1 的安全口径:与其让排除被静默沿用,不如明说自动发布不看勾选)。
    const auto = await autoPublishIfDue(d, { bookId: id, throttle: createPublishThrottle() })
    expect(auto.skipped).toBe(false)
    if (auto.skipped) throw new Error('应发布')
    expect(auto.结果.ok).toBe(true)
    if (!auto.结果.ok || auto.结果.档位 !== 'public') throw new Error('应走公开档')
    expect(auto.结果.产物).toContain('chapters/002.html')
    expect(auto.结果.章节数).toBe(3)
    expect(await readdir(join(publishWorkDirOf(d, id), 'chapters'))).toEqual([
      '001.html',
      '002.html',
      '003.html'
    ])
  })
})

// ---- 流程记账(场景 publish) ----------------------------------------------

describe('流程日志(可选 audit 记账)', () => {
  it('成功发布写一行「场景 publish / ok:true」;账本写失败不打断发布', async () => {
    const id = await makeBook({ publish: 'public' })
    const auditFile = join(base, 'audit.jsonl')
    const PAT = 'ghp_AUDITLEAK123456'
    const r = await publishBook(
      deps(
        config({ repoUrl: 'https://github.com/alice/novel.git', token: PAT }),
        new FakeRepo({ remote: 'https://github.com/alice/novel.git' }),
        { auditFile }
      ),
      { bookId: id }
    )
    expect(r.ok).toBe(true)
    const lines = (await readFile(auditFile, 'utf8')).trim().split('\n')
    expect(lines).toHaveLength(1)
    const entry = JSON.parse(lines[0]) as Record<string, unknown>
    expect(entry.场景).toBe('publish')
    expect(entry.动作).toBe('发布(公开档)')
    expect(entry.ok).toBe(true)
    // 账本行里不含 PAT、也不含带凭据的 URL
    expect(JSON.stringify(entry)).not.toContain(PAT)
    expect(entry.provider).toBe('github.com')

    // 失败也记一行 ok:false
    const id2 = await makeBook({ title: '会失败的书', publish: 'public' })
    const audit2 = join(base, 'audit2.jsonl')
    const failed = await publishBook(
      deps(config(), new FakeRepo(), {
        auditFile: audit2,
        hooks: {
          exportBook: async () => {
            throw new Error('导出失败示例')
          }
        }
      }),
      { bookId: id2 }
    )
    expect(failed.ok).toBe(false)
    const line = JSON.parse((await readFile(audit2, 'utf8')).trim()) as Record<string, unknown>
    expect(line.ok).toBe(false)
    expect(line.error).toBe('导出失败示例')
  })

  it('账本不可写(路径是一个目录)时仍返回成功结果', async () => {
    const id = await makeBook({ publish: 'public' })
    const bad = join(base, 'audit-dir')
    await mkdir(bad, { recursive: true })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const r = await publishBook(deps(config(), new FakeRepo(), { auditFile: bad }), { bookId: id })
    warn.mockRestore()
    expect(r.ok).toBe(true)
  })
})

// ---- 注入时钟(可复现性) ---------------------------------------------------

describe('时钟注入', () => {
  it('now 决定 manifest 版本与内容包文件名(单测可逐字节复现)', async () => {
    const id = await makeBook({ publish: 'public' })
    const ms = new Date(2026, 8, 5, 10, 20, 30).getTime()
    const r = await publishBook(deps(config(), new FakeRepo(), { now: () => ms }), { bookId: id })
    expect(r.ok).toBe(true)
    if (!r.ok || r.档位 !== 'public') throw new Error('应走公开档')
    expect(r.manifestVersion).toBe(Math.floor(ms / 1000))
  })
})

// ---- redact 兜底(模块级一致性) -------------------------------------------

describe('redact 兜底', () => {
  it('即使没有 token,GitHub token 形态也会被清洗', () => {
    expect(
      redact('fatal: https://x-access-token:ghp_abc1234567890@github.com/a/b.git')
    ).not.toContain('ghp_abc1234567890')
  })
})
