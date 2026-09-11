// publish/gitpublisher.ts 单测(M3 Task 3):本地 git 发布器(提交 / 推送 / 增量 / 撤销 / PAT 清洗)。
//
// 全部**离线**:远端用 `git init --bare` 在本机临时目录里造一个 bare 仓库当 origin,
// 走真实 `git` 进程(默认 `spawnRunGit`,不注入任何 fake)—— 除了「PAT 清洗」那一组用 fake
// `runGit` 精确构造失败输出(要断言的是「我们清洗了 git 的报错」,而不依赖 git 的报错文案)。
//
// 覆盖:
// - `ensureWorkDir`:新建(mkdir + init -b)+ 复用(不重复 init、不重建 remote)+ `remoteUrl` 传入时
//   `set-url` 覆盖 + **凭据剥离**(`https://user:pass@host/x` 里的 userinfo 不会进 `.git/config`);
// - `commitAll`:有变更 → 提交(作者来自注入的 `-c user.name/email`);无变更 → `committed:false` 不报错;
//   空提交信息 → 中文错误;
// - `push`:HEAD → 远端分支,`git log` / `git show` 证明内容真的到了 bare 仓库(第二次为增量);
//   本地路径远端不注入 token;没有 remote → 中文错误;
// - **PAT**:`redact` 三种形态(字面量 / URL 编码 / base64)+ 兜底(userinfo、`x-access-token:`、`ghp_`);
//   注入 fake git 的失败输出 → 抛出的错误里没有 token 明文;推送失败(真实 git,连 127.0.0.1:1)
//   之后**扫全目录**(含 `.git/`)确认 token 没有被写进任何文件;
// - `undoLastPublish`:push 后撤销 → 远端 HEAD 内容回到上一版(用 `git show <branch>:<file>` 断言),
//   且工作目录里新增一条「还原提交」;首次发布(根提交)撤销 → 远端分支内容清空、磁盘生成物保留;
//   脏工作区 / 空仓库 → 中文错误。
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_AUTHOR_EMAIL,
  DEFAULT_AUTHOR_NAME,
  assertBranchName,
  buildAuthUrl,
  commitAll,
  currentHead,
  ensureWorkDir,
  push,
  redact,
  spawnRunGit,
  stripCredentials,
  undoLastPublish,
  type GitResult,
  type RunGit
} from '../gitpublisher'

/**
 * **本文件统一把 testTimeout 放宽到 30s**(M3 Task 6 顺手修复 1;默认 5000ms 不够)。
 *
 * 为什么是环境性的、而不是功能坏了:本文件里 `describeGit(...)` 各组的每一行都真的 spawn 本机
 * `git` 子进程(远端是临时目录里的 bare 仓库),单条用例要串起 init / remote / add / commit /
 * push / revert / rev-parse 十几条命令 —— Windows 上每次进程创建 + 杀软扫描单条 git 就要
 * 100–400ms,`undoLastPublish` 那两条(两轮发布 + 推送 + revert + 推送,近 20 条命令)实测落在
 * 5–8s,**功能断言全部成立、只是被判超时**;超时后 git 进程仍持有临时目录句柄,还会让 afterEach
 * 的 `rm` 连带报 EBUSY(Task 6 报告里有实测记录)。这些用例在 BASE `76fe9e1` 上同样失败,
 * 属预存环境问题,与 M3 任何一次改动无关。
 *
 * 之所以放在**文件级**(而不是只给那两条加 `{ timeout }`):同组相邻用例实测已在 3.5–3.8s,
 * 距 5s 上限只差一点,只改两条等于把下一次「机器稍慢就红」留给下游;这里整组统一放宽,
 * 断言一条不改(超时放宽 ≠ 放松校验,失败仍会失败)。
 */
vi.setConfig({ testTimeout: 30_000 })

/** 本机是否有 git(缺失则整组 skip 并显式报告,而不是伪装成通过)。 */
const GIT_AVAILABLE = (() => {
  try {
    return spawnSync('git', ['--version'], { stdio: 'ignore' }).status === 0
  } catch {
    return false
  }
})()

const describeGit = describe.skipIf(!GIT_AVAILABLE)
const runGit = spawnRunGit()

let base: string

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'gitpub-'))
})

afterEach(async () => {
  await rm(base, { recursive: true, force: true })
})

// ---- 辅助 -------------------------------------------------------------------

/** 跑一条 git 命令并断言成功。 */
async function gitOk(cwd: string, args: string[]): Promise<string> {
  const res = await runGit(args, cwd)
  expect(res.code, `git ${args.join(' ')} 失败:${res.stderr}`).toBe(0)
  return res.stdout
}

/** 造一个本地 bare 仓库当远端(离线)。 */
async function makeBare(name = 'remote.git'): Promise<string> {
  const remote = join(base, name)
  await gitOk(base, ['init', '--bare', '-b', 'main', remote])
  return remote
}

/** 写文件(目录按需创建)。 */
async function write(dir: string, name: string, text: string): Promise<void> {
  const file = join(dir, name)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, text, 'utf8')
}

/** 递归读出目录下所有文件路径(含 `.git/`,用于「token 没落盘」的全量扫描)。 */
async function allFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  const walk = async (d: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) await walk(p)
      else if (e.isFile()) out.push(p)
    }
  }
  await walk(dir)
  return out
}

/** 扫出「文件内容里含 needle」的文件(二进制也按 utf8 读,ASCII 明文照样能命中)。 */
async function filesContaining(dir: string, needle: string): Promise<string[]> {
  const hits: string[] = []
  for (const f of await allFiles(dir)) {
    const text = await readFile(f, 'utf8').catch(() => '')
    if (text.includes(needle)) hits.push(f)
  }
  return hits
}

describe('纯函数:PAT 清洗 / URL / 分支名', () => {
  const PAT = 'ghp_AbCd1234EfGh5678IjKl'

  it('redact:清掉字面量、URL 编码、base64 三种形态', () => {
    const b64 = Buffer.from(`x-access-token:${PAT}`, 'utf8').toString('base64')
    const b64b = Buffer.from(`${PAT}:`, 'utf8').toString('base64')
    const text =
      `明文 ${PAT} / URL https://x-access-token:${encodeURIComponent(PAT)}@github.com/o/r.git ` +
      `/ b64 ${b64} / b64b ${b64b} / 头部 Basic ${b64}`
    const out = redact(text, PAT)
    expect(out).not.toContain(PAT)
    expect(out).not.toContain(b64)
    expect(out).not.toContain(b64b)
    expect(out).toContain('https://***@github.com')
    expect(out).toContain('b64 ***')
  })

  it('redact:URL 编码形态单独替换(pat 本身含需转义字符)', () => {
    const pat = 'a/b+c=d'
    const text = `url=https://x-access-token:${encodeURIComponent(pat)}@github.com/o/r.git`
    const out = redact(text, pat)
    expect(out).not.toContain(encodeURIComponent(pat))
    expect(out).not.toContain(pat)
    expect(out).toContain('https://***@github.com')
  })

  it('redact:兜底清洗(未传 pat 也能挡住凭据与 GitHub token 形态)', () => {
    expect(redact('https://user:secret@github.com/o/r.git')).toBe('https://***@github.com/o/r.git')
    expect(redact('fatal: x-access-token:ghp_secretvalue123@github.com')).not.toContain(
      'ghp_secretvalue123'
    )
    expect(redact('token=ghp_AbCd1234EfGh5678IjKl')).not.toContain('ghp_AbCd1234EfGh5678IjKl')
    expect(redact('Authorization: Basic Z2h1c2VyOnNlY3JldA==')).toContain('Basic ***')
    // 无凭据的普通文本原样返回
    expect(redact('推送失败:fatal: repository not found')).toBe(
      '推送失败:fatal: repository not found'
    )
  })

  it('stripCredentials:剥掉 userinfo,本地路径/ssh 原样返回', () => {
    expect(stripCredentials('https://user:pass@github.com/o/r.git')).toBe(
      'https://github.com/o/r.git'
    )
    expect(stripCredentials('https://github.com/o/r.git')).toBe('https://github.com/o/r.git')
    expect(stripCredentials('git@github.com:o/r.git')).toBe('git@github.com:o/r.git')
    expect(stripCredentials('C:\\tmp\\remote.git')).toBe('C:\\tmp\\remote.git')
  })

  it('buildAuthUrl:http(s) 注入 x-access-token;本地路径/ssh/无 pat 原样', () => {
    expect(buildAuthUrl('https://github.com/o/r.git', 'ghp_x')).toBe(
      'https://x-access-token:ghp_x@github.com/o/r.git'
    )
    // 远端自带凭据 → 先剥掉再注入本次 token
    expect(buildAuthUrl('https://old:cred@github.com/o/r.git', 'ghp_x')).toBe(
      'https://x-access-token:ghp_x@github.com/o/r.git'
    )
    expect(buildAuthUrl('https://github.com/o/r.git')).toBe('https://github.com/o/r.git')
    expect(buildAuthUrl('C:\\tmp\\remote.git', 'ghp_x')).toBe('C:\\tmp\\remote.git')
    expect(buildAuthUrl('git@github.com:o/r.git', 'ghp_x')).toBe('git@github.com:o/r.git')
  })

  it('assertBranchName:合法名通过,注入/引用语法风险名拒绝', () => {
    expect(assertBranchName('main')).toBe('main')
    expect(assertBranchName(' release/2026-09 ')).toBe('release/2026-09')
    for (const bad of ['', '  ', '-x', 'a b', 'a..b', 'a@{1}', 'a//b', 'a/', 'a.', 'x.lock']) {
      expect(() => assertBranchName(bad)).toThrow(/分支名非法/)
    }
  })
})

describeGit('ensureWorkDir', () => {
  it('新建:mkdir + git init -b <branch>;无 remoteUrl 时不建 remote', async () => {
    const work = join(base, 'work')
    const res = await ensureWorkDir(work, { branch: 'main' })
    expect(res).toMatchObject({ created: true, initialized: true, remoteUrl: null, branch: 'main' })
    expect(existsSync(join(work, '.git'))).toBe(true)
    // 空仓库(还没有提交)用 branch --show-current 取当前分支名(rev-parse HEAD 此时会失败)
    expect(await gitOk(work, ['branch', '--show-current'])).toBe('main\n')
    expect(await currentHead(work)).toBeNull()
  })

  it('新建 + remoteUrl:remote add origin(凭据被剥掉,不进 .git/config)', async () => {
    const work = join(base, 'work')
    const res = await ensureWorkDir(work, {
      branch: 'main',
      remoteUrl: 'https://user:secretpw@github.com/o/r.git'
    })
    expect(res.remoteUrl).toBe('https://github.com/o/r.git')
    expect(await gitOk(work, ['remote', 'get-url', 'origin'])).toBe('https://github.com/o/r.git\n')
    const config = await readFile(join(work, '.git', 'config'), 'utf8')
    expect(config).not.toContain('secretpw')
  })

  it('复用:第二次调用不重新 init、不丢已有提交;换 remoteUrl → set-url 覆盖', async () => {
    const work = join(base, 'work')
    await ensureWorkDir(work, { branch: 'main' })
    await write(work, 'index.html', '<html>v1</html>')
    const { hash } = await commitAll(work, '首次发布')
    expect(hash).not.toBeNull()

    const again = await ensureWorkDir(work, { branch: 'main' })
    expect(again).toMatchObject({ created: false, initialized: false })
    expect(await currentHead(work)).toBe(hash)

    const withRemote = await ensureWorkDir(work, {
      branch: 'main',
      remoteUrl: 'https://github.com/o/other.git'
    })
    expect(withRemote.remoteUrl).toBe('https://github.com/o/other.git')
    // 已有 remote → set-url(不重复 add),且只留一个 origin
    expect((await gitOk(work, ['remote'])).trim()).toBe('origin')
    expect(await gitOk(work, ['remote', 'get-url', 'origin'])).toBe(
      'https://github.com/o/other.git\n'
    )
    // 复用不改变 HEAD 分支,也不删工作区文件
    expect(existsSync(join(work, 'index.html'))).toBe(true)
  })

  it('目录已存在但不是仓库 → 在既有内容上 init(不动已有文件)', async () => {
    const work = join(base, 'existing')
    await write(work, 'notes.txt', '既有文件')
    const res = await ensureWorkDir(work, { branch: 'main' })
    expect(res).toMatchObject({ created: false, initialized: true })
    expect(existsSync(join(work, 'notes.txt'))).toBe(true)
  })

  it('分支名非法 → 中文错误(且不落任何目录)', async () => {
    const work = join(base, 'bad')
    await expect(ensureWorkDir(work, { branch: '-oops' })).rejects.toThrow(/分支名非法/)
    expect(existsSync(work)).toBe(false)
  })
})

describeGit('commitAll / currentHead', () => {
  it('空仓库:currentHead 为 null;提交后为 40 位哈希,作者取自注入参数', async () => {
    const work = join(base, 'work')
    await ensureWorkDir(work, { branch: 'main' })
    expect(await currentHead(work)).toBeNull()

    await write(work, 'index.html', '<html>v1</html>')
    await write(work, 'chapters/001.html', '<html>c1</html>')
    const res = await commitAll(work, 'feat: 发布 v1', {
      authorName: '测试作者',
      authorEmail: 'test@example.com'
    })
    expect(res.committed).toBe(true)
    expect(res.hash).toMatch(/^[0-9a-f]{40}$/)
    expect(await currentHead(work)).toBe(res.hash)

    const log = await gitOk(work, ['log', '-1', '--pretty=%an <%ae>|%s'])
    expect(log.trim()).toBe('测试作者 <test@example.com>|feat: 发布 v1')
    expect((await gitOk(work, ['status', '--porcelain'])).trim()).toBe('')
    // 两个文件都进了这次提交
    expect(
      (await gitOk(work, ['show', '--name-only', '--pretty=format:', 'HEAD']))
        .trim()
        .split(/\r?\n/)
        .sort()
    ).toEqual(['chapters/001.html', 'index.html'])
  })

  it('缺省作者身份(没传 authorName/authorEmail)', async () => {
    const work = join(base, 'work')
    await ensureWorkDir(work, { branch: 'main' })
    await write(work, 'a.txt', 'x')
    await commitAll(work, '发布')
    const log = await gitOk(work, ['log', '-1', '--pretty=%an <%ae>'])
    expect(log.trim()).toBe(`${DEFAULT_AUTHOR_NAME} <${DEFAULT_AUTHOR_EMAIL}>`)
  })

  it('无变更:committed=false 且不报错,HEAD 不变', async () => {
    const work = join(base, 'work')
    await ensureWorkDir(work, { branch: 'main' })
    await write(work, 'index.html', 'v1')
    const first = await commitAll(work, '发布 v1')
    const second = await commitAll(work, '发布 v1(重试)')
    expect(second).toEqual({ committed: false, hash: first.hash })
    expect((await gitOk(work, ['rev-list', '--count', 'HEAD'])).trim()).toBe('1')
  })

  it('改动已提交文件 → 产生第二个提交(增量)', async () => {
    const work = join(base, 'work')
    await ensureWorkDir(work, { branch: 'main' })
    await write(work, 'index.html', 'v1')
    await commitAll(work, '发布 v1')
    await write(work, 'index.html', 'v2')
    const res = await commitAll(work, '发布 v2')
    expect(res.committed).toBe(true)
    expect((await gitOk(work, ['rev-list', '--count', 'HEAD'])).trim()).toBe('2')
  })

  it('空提交信息 → 中文错误,且不产生提交', async () => {
    const work = join(base, 'work')
    await ensureWorkDir(work, { branch: 'main' })
    await write(work, 'a.txt', 'x')
    await expect(commitAll(work, '   ')).rejects.toThrow(/提交信息不能为空/)
    expect(await currentHead(work)).toBeNull()
  })

  it('非仓库目录 → 中文错误(说明是 git 的哪一步失败)', async () => {
    const notRepo = join(base, 'plain')
    await mkdir(notRepo, { recursive: true })
    await expect(commitAll(notRepo, '发布')).rejects.toThrow(/暂存变更失败/)
  })
})

describeGit('push:本地 bare 仓库(离线全链路)', () => {
  it('推送成功:bare 仓库有 commit,内容一致;返回 head 与清洗后的 URL', async () => {
    const remote = await makeBare()
    const work = join(base, 'work')
    await ensureWorkDir(work, { branch: 'main', remoteUrl: remote })
    await write(work, 'index.html', '<html>v1</html>')
    const { hash } = await commitAll(work, '发布 v1')

    const res = await push(work, { pat: 'ghp_shouldNotAppear', branch: 'main' })
    expect(res.head).toBe(hash)
    expect(res.branch).toBe('main')
    expect(res.remote).toBe('origin')
    // 本地路径远端不注入 token(离线可跑)
    expect(res.withToken).toBe(false)
    expect(res.url).toBe(remote)

    expect((await gitOk(remote, ['log', '--oneline'])).trim()).not.toBe('')
    expect(await gitOk(remote, ['show', 'main:index.html'])).toBe('<html>v1</html>')
    expect((await gitOk(remote, ['rev-parse', 'main'])).trim()).toBe(hash)
    // token 没有被写进工作目录里的任何文件(含 .git/)
    expect(await filesContaining(work, 'ghp_shouldNotAppear')).toEqual([])
  })

  it('第二次推送是增量:远端历史两条、内容更新为 v2', async () => {
    const remote = await makeBare()
    const work = join(base, 'work')
    await ensureWorkDir(work, { branch: 'main', remoteUrl: remote })
    await write(work, 'index.html', 'v1')
    await write(work, 'chapters/001.html', 'c1')
    await commitAll(work, '发布 v1')
    await push(work, { branch: 'main' })

    await write(work, 'index.html', 'v2')
    await write(work, 'chapters/002.html', 'c2')
    const second = await commitAll(work, '发布 v2')
    const pushed = await push(work, { branch: 'main' })

    expect(pushed.head).toBe(second.hash)
    expect((await gitOk(remote, ['rev-list', '--count', 'main'])).trim()).toBe('2')
    expect(await gitOk(remote, ['show', 'main:index.html'])).toBe('v2')
    expect(await gitOk(remote, ['show', 'main:chapters/002.html'])).toBe('c2')
    expect((await gitOk(remote, ['log', '--pretty=%s', 'main'])).trim().split(/\r?\n/)).toEqual([
      '发布 v2',
      '发布 v1'
    ])
  })

  it('没有配置 remote → 中文错误;空仓库(没有提交)→ 中文错误', async () => {
    const work = join(base, 'work')
    await ensureWorkDir(work, { branch: 'main' })
    await write(work, 'a.txt', 'x')
    await commitAll(work, '发布')
    await expect(push(work, { branch: 'main' })).rejects.toThrow(/没有配置远端仓库/)

    const work2 = join(base, 'work2')
    const remote = await makeBare()
    await ensureWorkDir(work2, { branch: 'main', remoteUrl: remote })
    await expect(push(work2, { branch: 'main' })).rejects.toThrow(/还没有任何提交/)
  })

  it('远路径不存在 → 推送失败并抛中文错误(带 git 首行原因)', async () => {
    const work = join(base, 'work')
    await ensureWorkDir(work, { branch: 'main', remoteUrl: join(base, 'nope.git') })
    await write(work, 'a.txt', 'x')
    await commitAll(work, '发布')
    await expect(push(work, { branch: 'main' })).rejects.toThrow(/推送失败/)
  })
})

describeGit('PAT:注入真实 git 的失败场景', () => {
  const PAT = 'ghp_ReAlToKeN0123456789abcdef'

  it('推送失败(远端连不上)→ 错误消息不含 token,且 token 不落任何文件', async () => {
    const work = join(base, 'work')
    // 127.0.0.1:1 必然 ECONNREFUSED:真实 git 报错里带着拼了 token 的 URL —— 正是要清洗的场景
    await ensureWorkDir(work, {
      branch: 'main',
      remoteUrl: 'http://127.0.0.1:1/owner/repo.git'
    })
    await write(work, 'index.html', '<html>v1</html>')
    await commitAll(work, '发布 v1')

    let message = ''
    try {
      await push(work, { pat: PAT, branch: 'main' })
      throw new Error('预期推送失败,但成功了')
    } catch (err) {
      message = err instanceof Error ? err.message : String(err)
    }
    expect(message).toMatch(/推送失败/)
    expect(message).not.toContain(PAT)
    expect(message).not.toContain(encodeURIComponent(PAT))
    // 全目录扫描(含 .git/config、logs、objects):token 一个字节都没落盘
    expect(await filesContaining(work, PAT)).toEqual([])
  }, 30_000)
})

describe('PAT:注入 fake runGit 的失败场景', () => {
  const PAT = 'ghp_FaKeToKeN0123456789abcdef'

  it('git 把 token 原样回显在 stderr 时,抛出的错误已被 redact', async () => {
    const calls: string[][] = []
    const fake: RunGit = async (args) => {
      calls.push([...args])
      if (args[0] === 'remote') {
        return { code: 0, stdout: 'https://github.com/o/r.git\n', stderr: '' }
      }
      if (args[0] === 'rev-parse') {
        return { code: 0, stdout: `${'a'.repeat(40)}\n`, stderr: '' }
      }
      if (args.includes('push')) {
        return {
          code: 128,
          stdout: '',
          stderr:
            `fatal: Authentication failed for ` +
            `'https://x-access-token:${PAT}@github.com/o/r.git/' (token=${encodeURIComponent(PAT)})\n`
        }
      }
      return { code: 0, stdout: '', stderr: '' }
    }

    let message = ''
    try {
      await push(join(base, 'work'), { pat: PAT, branch: 'main', runGit: fake })
      throw new Error('预期推送失败')
    } catch (err) {
      message = err instanceof Error ? err.message : String(err)
    }
    expect(message).toMatch(/推送失败/)
    expect(message).not.toContain(PAT)
    expect(message).toContain('***')

    // 推送 URL 确实带上了 x-access-token(PAT 只活在这一次 argv 里),
    // 并且连着 `-c credential.helper=`(不写凭据、不落配置)
    const pushArgs = calls.find((a) => a.includes('push'))!
    expect(pushArgs).toContain('-c')
    expect(pushArgs).toContain('credential.helper=')
    expect(pushArgs.some((a) => a.startsWith('https://x-access-token:'))).toBe(true)
    expect(pushArgs).toContain(`HEAD:main`)
  })

  it('fake runGit 直接抛异常(如 git 未安装)→ 错误消息也过 redact', async () => {
    const fake: RunGit = async (): Promise<GitResult> => {
      throw new Error(`spawn git ENOENT(token=${PAT})`)
    }
    await expect(
      push(join(base, 'work'), { pat: PAT, branch: 'main', runGit: fake })
    ).rejects.toThrow(/无法执行|执行 git/)
    const fake2: RunGit = async () => {
      throw new Error(`boom ${PAT}`)
    }
    const 错误 = await push(join(base, 'work'), { pat: PAT, branch: 'main', runGit: fake2 }).catch(
      (e: unknown) => (e as Error).message
    )
    expect(错误).not.toContain(PAT)
  })
})

describeGit('undoLastPublish', () => {
  it('push 后撤销 → 远端内容回到上一版,工作目录多一条还原提交', async () => {
    const remote = await makeBare()
    const work = join(base, 'work')
    await ensureWorkDir(work, { branch: 'main', remoteUrl: remote })

    await write(work, 'index.html', 'v1')
    await write(work, 'chapters/001.html', 'c1')
    await commitAll(work, '发布 v1')
    await push(work, { branch: 'main' })
    expect(await gitOk(remote, ['show', 'main:index.html'])).toBe('v1')

    await write(work, 'index.html', 'v2')
    await write(work, 'chapters/001.html', 'c1-改')
    await write(work, 'chapters/002.html', 'c2')
    const v2 = await commitAll(work, '发布 v2')
    await push(work, { branch: 'main' })
    expect(await gitOk(remote, ['show', 'main:index.html'])).toBe('v2')
    expect(
      (await gitOk(remote, ['ls-tree', '-r', '--name-only', 'main'])).trim().split(/\r?\n/)
    ).toEqual(['chapters/001.html', 'chapters/002.html', 'index.html'])

    const undone = await undoLastPublish(work, 'main')
    expect(undone.kind).toBe('revert')
    expect(undone.target).toBe(v2.hash)
    expect(undone.undoCommit).not.toBe(v2.hash)
    expect(undone.pushed).toBe(true)

    // 远端内容回到 v1:文件内容、章节文件集合、HEAD 都还原
    expect(await gitOk(remote, ['show', 'main:index.html'])).toBe('v1')
    expect(await gitOk(remote, ['show', 'main:chapters/001.html'])).toBe('c1')
    expect(
      (await gitOk(remote, ['ls-tree', '-r', '--name-only', 'main'])).trim().split(/\r?\n/)
    ).toEqual(['chapters/001.html', 'index.html'])
    expect((await gitOk(remote, ['rev-parse', 'main'])).trim()).toBe(undone.head)
    // 历史只增不减(可快进推送,不需要 force)
    expect((await gitOk(remote, ['rev-list', '--count', 'main'])).trim()).toBe('3')
    expect((await gitOk(remote, ['log', '-1', '--pretty=%s', 'main'])).trim()).toMatch(
      /Revert|还原/
    )
    // 工作目录内容同样回到 v1(撤销是「还原提交」,不是本地乱改)
    expect(await readFile(join(work, 'index.html'), 'utf8')).toBe('v1')
    expect(existsSync(join(work, 'chapters', '002.html'))).toBe(false)
  })

  it('首次发布(根提交)撤销 → 远端分支内容清空,磁盘生成物保留', async () => {
    const remote = await makeBare()
    const work = join(base, 'work')
    await ensureWorkDir(work, { branch: 'main', remoteUrl: remote })
    await write(work, 'index.html', 'v1')
    await commitAll(work, '发布 v1')
    await push(work, { branch: 'main' })
    expect((await gitOk(remote, ['ls-tree', '-r', '--name-only', 'main'])).trim()).toBe(
      'index.html'
    )

    const undone = await undoLastPublish(work, 'main')
    expect(undone.kind).toBe('clear')
    expect((await gitOk(remote, ['ls-tree', '-r', '--name-only', 'main'])).trim()).toBe('')
    expect((await gitOk(remote, ['rev-list', '--count', 'main'])).trim()).toBe('2')
    // 生成物仍在磁盘上(下次发布 add -A 会重新加回来)
    expect(existsSync(join(work, 'index.html'))).toBe(true)
    expect((await gitOk(work, ['status', '--porcelain'])).trim()).toBe('?? index.html')
  })

  it('空仓库 → 中文错误;有未提交改动 → 中文错误(不静默半还原)', async () => {
    const work = join(base, 'work')
    const remote = await makeBare()
    await ensureWorkDir(work, { branch: 'main', remoteUrl: remote })
    await expect(undoLastPublish(work, 'main')).rejects.toThrow(/没有可撤销的发布/)

    await write(work, 'index.html', 'v1')
    await commitAll(work, '发布 v1')
    await push(work, { branch: 'main' })
    await write(work, 'style.css', 'body{}')
    await expect(undoLastPublish(work, 'main')).rejects.toThrow(/未提交的改动/)
    // 拒绝后远端不动
    expect((await gitOk(remote, ['ls-tree', '-r', '--name-only', 'main'])).trim()).toBe(
      'index.html'
    )
  })

  it('撤销后可以再次发布(工作区回到干净状态并推上去)', async () => {
    const remote = await makeBare()
    const work = join(base, 'work')
    await ensureWorkDir(work, { branch: 'main', remoteUrl: remote })
    await write(work, 'index.html', 'v1')
    await commitAll(work, '发布 v1')
    await push(work, { branch: 'main' })
    await write(work, 'index.html', 'v2')
    await commitAll(work, '发布 v2')
    await push(work, { branch: 'main' })
    await undoLastPublish(work, 'main')
    expect(await gitOk(remote, ['show', 'main:index.html'])).toBe('v1')

    await write(work, 'index.html', 'v3')
    const again = await commitAll(work, '再次发布')
    expect(again.committed).toBe(true)
    await push(work, { branch: 'main' })
    expect(await gitOk(remote, ['show', 'main:index.html'])).toBe('v3')
    expect((await gitOk(work, ['status', '--porcelain'])).trim()).toBe('')
  })
})

describe('git 不可用时的兜底', () => {
  it('环境事实:本机 git', async () => {
    if (!GIT_AVAILABLE) {
      // 任务要求:git 不可用时跳过真文件系统用例并显式报告(而不是静默通过)
      console.warn('[Task3] 本机 git 不可用:ensureWorkDir/commitAll/push/undo 用例已 skip')
      expect(GIT_AVAILABLE).toBe(false)
      return
    }
    const res = await runGit(['--version'], base)
    expect(res.code).toBe(0)
    expect(res.stdout).toMatch(/^git version /)
  })

  it('工作目录不存在时,git 命令失败会得到中文错误(而不是 ENOENT 裸抛)', async () => {
    const missing = join(base, 'missing-dir')
    // spawn 的 cwd 不存在 → Node 层面报 ENOENT → 我们包成中文错误
    await expect(commitAll(missing, '发布')).rejects.toThrow(/执行 git add 失败/)
  })

  it('目录状态查询:stat 不存在的路径返回 false(ensureWorkDir 的 created 判定依据)', async () => {
    await expect(
      stat(join(base, 'nope')).then(
        () => true,
        () => false
      )
    ).resolves.toBe(false)
  })
})
