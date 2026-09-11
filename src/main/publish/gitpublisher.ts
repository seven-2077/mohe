// 本地 git 发布器(M3 Task 3):把「发布工作目录」里的生成物提交并推送到远端仓库。
//
// 约束(见内部计划文档 Global Constraints / Task 3):
// - 纯 Node(`node:child_process` / `fs` / `path`)+ 纯逻辑,**禁 Electron**;git 一律通过注入的
//   `runGit(args, cwd)` 执行 —— 默认实现 spawn 本机 `git`,单测可注入 fake,或直接拿本机 git +
//   **本地临时 bare 仓库**当远端(全程离线)验证 push / 增量 / 撤销全链路;
// - **PAT 不落盘**:推送时把一次性 URL(`https://x-access-token:<pat>@<host>/<path>`)当作仓库参数
//   交给 `git push <url> HEAD:<branch>`,**不写 remote 配置**;并且每条 git 命令都带
//   `-c credential.helper=` + `GIT_TERMINAL_PROMPT=0`,既禁掉系统凭据管理器把 token 缓存下来
//   (Windows 凭据管理器会存),也避免无人值守时卡在交互式认证提示上;
// - **PAT 不回显**:所有对外错误消息都过 `redact(text, pat)` —— 字面量 / URL 编码 / base64 三种形态
//   各自替换,再叠一层「URL userinfo」「`x-access-token:` 前缀」「GitHub token 形态」兜底清洗;
// - `ensureWorkDir` 只**复用**已有仓库(不 clone、不强制切分支、不动工作区内容);写进 remote 配置的
//   永远是**剥掉凭据**的 URL(即使调用方把 `https://user:pass@host/x.git` 传进来也不会被持久化);
// - 撤销:实现取「最小可靠」= 对上次发布提交做 `git revert --no-edit`(生成一条**还原提交**)后再
//   push;首次发布(根提交,没有可还原的父提交)退化为「清空索引并提交」——限制见
//   `undoLastPublish` 的文档注释。
import { spawn } from 'node:child_process'
import { mkdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

/** 一次 git 调用的结果。**约定:进程能跑起来就不 reject**(非零退出码通过 `code` 表达), */
/** 只有「git 根本执行不了」(未安装/无权限)才 reject —— 便于调用方区分「命令失败」与「环境缺失」。 */
export interface GitResult {
  code: number
  stdout: string
  stderr: string
}

export interface GitRunOptions {
  /** 追加/覆盖的环境变量(默认实现在 `process.env` 之上合并) */
  env?: Record<string, string>
}

/** 注入点:`runGit(args, cwd, opts?)`。测试可用 fake;默认实现见 `spawnRunGit`。 */
export type RunGit = (
  args: readonly string[],
  cwd: string,
  opts?: GitRunOptions
) => Promise<GitResult>

/** 默认 `runGit`:spawn 本机 `git`,收集 stdout/stderr(UTF-8)。 */
export function spawnRunGit(command = 'git'): RunGit {
  return (args, cwd, opts) =>
    new Promise<GitResult>((resolve, reject) => {
      const child = spawn(command, [...args], {
        cwd,
        env: { ...process.env, ...(opts?.env ?? {}) },
        windowsHide: true
      })
      let stdout = ''
      let stderr = ''
      child.stdout?.setEncoding('utf8')
      child.stderr?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => {
        stdout += chunk
      })
      child.stderr?.on('data', (chunk: string) => {
        stderr += chunk
      })
      child.on('error', (err: Error) => {
        reject(new Error(`无法执行 git 命令(${command}):${err.message}`))
      })
      child.on('close', (code: number | null) => {
        resolve({ code: code ?? -1, stdout, stderr })
      })
    })
}

/** 直接调用默认 `runGit` 的便捷对象(模块级单例,避免每次新建闭包)。 */
const defaultRunGit: RunGit = spawnRunGit()

/** 提交者身份缺省值(`-c user.name/user.email` 逐次传入,不写进 `.git/config` —— 发布工作目录不养配置)。 */
export const DEFAULT_AUTHOR_NAME = 'AI写作助手'
export const DEFAULT_AUTHOR_EMAIL = 'publish@ai-writing-assistant.local'

/** 撤销时的缺省提交信息。 */
export const DEFAULT_UNDO_MESSAGE = '撤销发布:还原到上一次发布前的内容'

// ---- PAT 清洗 ---------------------------------------------------------------

/**
 * 把文本里的 PAT 与一切「像凭据的东西」替换成 `***`。**所有对外错误消息/日志都必须过这里。**
 * 覆盖形态:
 * ① 字面量 `pat`;② `encodeURIComponent(pat)`(URL 里被转义过的形态,如 `%2F`/`+`);
 * ③ base64(`x-access-token:<pat>` 与 `<pat>:` —— git 的 basic 认证头两种常见拼法);
 * ④ 兜底:URL userinfo(`//user:pass@`)、`x-access-token:` 前缀、GitHub token 形态(`ghp_` 等)。
 * `pat` 为空/未传时只做 ④(兜底清洗永远生效)。
 */
export function redact(text: string, pat?: string | null): string {
  let out = text
  const forms = patForms(pat)
  for (const form of forms) {
    if (form === '') continue
    out = out.split(form).join('***')
  }
  out = out.replace(/(\/\/)[^/\s@]+@/g, '$1***@')
  out = out.replace(
    /(?:x-access-token:|oauth2:|git:)[^\s@'"]+/gi,
    (m) => `${m.slice(0, m.indexOf(':') + 1)}***`
  )
  out = out.replace(/\bgh[pousr]_[A-Za-z0-9]{10,}\b/g, '***')
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, '***')
  out = out.replace(/(Authorization:\s*Basic\s+)[A-Za-z0-9+/=]+/gi, '$1***')
  return out
}

/** `pat` 的所有「会在文本里出现的形态」:字面量、URL 编码、两种 base64 拼法。 */
function patForms(pat?: string | null): string[] {
  const raw = (pat ?? '').trim()
  if (raw === '') return []
  const forms = [raw, encodeURIComponent(raw)]
  forms.push(Buffer.from(`x-access-token:${raw}`, 'utf8').toString('base64'))
  forms.push(Buffer.from(`${raw}:`, 'utf8').toString('base64'))
  // 长形态优先替换,避免短的先被替换后长的残留(同一 token 的不同编码长度不一致)
  return [...new Set(forms)].filter((f) => f !== '').sort((a, b) => b.length - a.length)
}

/** 取 git 输出的首行有效内容作为错误原因(限制长度,避免把整段 diff 塞进错误消息)。 */
function firstLine(text: string, max = 400): string {
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l !== '')
  if (line === undefined) return ''
  return line.length > max ? `${line.slice(0, max)}…` : line
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// ---- git 调用内部封装 -------------------------------------------------------

interface Ctx {
  runGit: RunGit
  pat?: string | null
}

/** 跑一条 git 命令;**抛出的错误消息已过 redact**。 */
async function git(
  ctx: Ctx,
  cwd: string,
  args: readonly string[],
  opts?: GitRunOptions
): Promise<GitResult> {
  try {
    return await ctx.runGit(args, cwd, opts)
  } catch (err) {
    throw new Error(redact(`执行 git ${args[0] ?? ''} 失败:${errorText(err)}`, ctx.pat))
  }
}

/** 跑一条必须成功的 git 命令;非零退出码 → 抛中文错误(已 redact,只带首行输出)。 */
async function gitOk(
  ctx: Ctx,
  cwd: string,
  args: readonly string[],
  what: string,
  opts?: GitRunOptions
): Promise<GitResult> {
  const res = await git(ctx, cwd, args, opts)
  if (res.code !== 0) {
    const reason = firstLine(res.stderr) || firstLine(res.stdout) || `git 退出码 ${res.code}`
    throw new Error(redact(`${what}失败:${reason}`, ctx.pat))
  }
  return res
}

/** 关掉一切交互式认证与凭据缓存的公共参数(见文件头「PAT 不落盘」)。 */
const NO_CREDENTIAL_ARGS: readonly string[] = ['-c', 'credential.helper=']
const NO_PROMPT_ENV: Record<string, string> = {
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never'
}

// ---- URL / 分支名校验 -------------------------------------------------------

/** 合法分支名(保守白名单:字母数字开头,允许 `.`/`_`/`/`/`-`)。 */
const BRANCH_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/

/** 校验分支名(同时挡住参数注入:`-` 开头、空白、`..`、`@{` 等 git 会当参数/引用语法的东西)。 */
export function assertBranchName(branch: string): string {
  const name = (branch ?? '').trim()
  const bad =
    name === '' ||
    !BRANCH_NAME_PATTERN.test(name) ||
    name.includes('..') ||
    name.includes('@{') ||
    name.includes('//') ||
    name.endsWith('/') ||
    name.endsWith('.') ||
    name.endsWith('.lock')
  if (bad) throw new Error(`分支名非法:${branch}`)
  return name
}

/**
 * 剥掉 URL 里的 userinfo(`https://user:pass@host/x` → `https://host/x`)。
 * 本地路径(`C:\repo.git`、`\\server\share`)没有 scheme,原样返回。
 */
export function stripCredentials(url: string): string {
  return url.trim().replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/@]*@/, '$1')
}

/**
 * 构造**一次性**推送 URL:套上 `x-access-token:<pat>`(GitHub fine-grained/classic PAT 的约定写法)。
 * - 没有 `pat` → 返回剥掉凭据的原 URL(本地路径远端也走这条:token 无从注入,离线测试即此路径);
 * - 远端不是 http(s)(如 `git@github.com:x/y.git` 或本地路径)→ 同样原样返回(不猜测改写);
 * - 有 `pat` + http(s) → 用 WHATWG `URL` 拼装(密码位会自动做 userinfo 百分号编码)。
 */
export function buildAuthUrl(remoteUrl: string, pat?: string | null): string {
  const clean = stripCredentials(remoteUrl)
  const token = (pat ?? '').trim()
  if (token === '') return clean
  let url: URL
  try {
    url = new URL(clean)
  } catch {
    return clean
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return clean
  url.username = 'x-access-token'
  url.password = token
  return url.toString()
}

// ---- 工作目录 ---------------------------------------------------------------

export interface WorkDirOptions {
  /** 远端仓库 URL(`origin`)。传了就写进 remote 配置(**已剥凭据**);不传则保持现状。 */
  remoteUrl?: string
  /** 发布分支(缺省 `main`);仅用于 `git init -b <branch>`,不强制切换已有仓库的分支。 */
  branch: string
  pat?: string | null
  runGit?: RunGit
}

export interface WorkDirResult {
  workDir: string
  /** 目录此前不存在、由本次创建 */
  created: boolean
  /** 本次执行了 `git init`(目录里原本没有 `.git`) */
  initialized: boolean
  /** 当前 origin 的 URL(已剥凭据);没有 remote 时为 null */
  remoteUrl: string | null
  branch: string
}

/** 目录里是否已有 git 仓库(`.git` 文件或目录都算 —— worktree 的 `.git` 是文件)。 */
async function hasGitDir(dir: string): Promise<boolean> {
  try {
    await stat(join(dir, '.git'))
    return true
  } catch {
    return false
  }
}

/**
 * 准备发布工作目录:**不存在就建**,没有仓库就 `git init -b <branch>`(+ 可选 `git remote add origin`),
 * 已有仓库则**复用**(不 clone、不清空、不切分支;提供了 `remoteUrl` 时 `set-url` 覆盖 origin)。
 * 写进配置的 URL 一律剥掉 userinfo(PAT 永不进 `.git/config`)。
 */
export async function ensureWorkDir(workDir: string, opts: WorkDirOptions): Promise<WorkDirResult> {
  const ctx: Ctx = { runGit: opts.runGit ?? defaultRunGit, pat: opts.pat }
  const branch = assertBranchName(opts.branch)

  const existed = await stat(workDir).then(
    (s) => s.isDirectory(),
    () => false
  )
  if (!existed) await mkdir(workDir, { recursive: true })

  const repoExisted = await hasGitDir(workDir)
  if (!repoExisted) {
    await gitOk(ctx, workDir, ['init', '-b', branch], '初始化 git 仓库')
  }

  const remoteUrl = opts.remoteUrl === undefined ? undefined : stripCredentials(opts.remoteUrl)
  if (remoteUrl !== undefined && remoteUrl !== '') {
    const current = await git(ctx, workDir, ['remote', 'get-url', 'origin'])
    if (current.code === 0) {
      if (current.stdout.trim() !== remoteUrl) {
        await gitOk(ctx, workDir, ['remote', 'set-url', 'origin', remoteUrl], '设置远端仓库')
      }
    } else {
      await gitOk(ctx, workDir, ['remote', 'add', 'origin', remoteUrl], '添加远端仓库')
    }
  }

  const effective = await git(ctx, workDir, ['remote', 'get-url', 'origin'])
  return {
    workDir,
    created: !existed,
    initialized: !repoExisted,
    remoteUrl: effective.code === 0 ? effective.stdout.trim() || null : null,
    branch
  }
}

// ---- 提交 -------------------------------------------------------------------

export interface CommitOptions {
  authorName?: string
  authorEmail?: string
  runGit?: RunGit
}

export interface CommitResult {
  /** 本次是否真的产生了一个提交(false = 没有变更,未提交也**不报错**) */
  committed: boolean
  /** 提交后的 HEAD(没有变更时为当前 HEAD;空仓库且无变更时为 null) */
  hash: string | null
}

/** 逐次传入身份(`-c`),不写 `.git/config`;缺省身份见 DEFAULT_AUTHOR_*。 */
function identityArgs(opts: { authorName?: string; authorEmail?: string }): string[] {
  return [
    '-c',
    `user.name=${opts.authorName?.trim() || DEFAULT_AUTHOR_NAME}`,
    '-c',
    `user.email=${opts.authorEmail?.trim() || DEFAULT_AUTHOR_EMAIL}`
  ]
}

/**
 * 把工作目录里的**全部**改动加入暂存并提交(`add -A` → `commit -m`)。
 * 无变更 → 返回 `{ committed: false, hash: 当前 HEAD }`,**不报错**(自动发布/重试链路要求幂等)。
 */
export async function commitAll(
  workDir: string,
  message: string,
  opts: CommitOptions = {}
): Promise<CommitResult> {
  const ctx: Ctx = { runGit: opts.runGit ?? defaultRunGit }
  const msg = (message ?? '').trim()
  if (msg === '') throw new Error('提交信息不能为空')

  await gitOk(ctx, workDir, ['add', '-A'], '暂存变更')
  const status = await gitOk(ctx, workDir, ['status', '--porcelain'], '读取工作区状态')
  if (status.stdout.trim() === '') {
    return { committed: false, hash: await currentHead(workDir, { runGit: ctx.runGit }) }
  }
  await gitOk(ctx, workDir, [...identityArgs(opts), 'commit', '-m', msg], '提交')
  return { committed: true, hash: await currentHead(workDir, { runGit: ctx.runGit }) }
}

/** 当前 HEAD 提交哈希;空仓库(还没有任何提交)返回 null。 */
export async function currentHead(
  workDir: string,
  opts: { runGit?: RunGit; pat?: string | null } = {}
): Promise<string | null> {
  const ctx: Ctx = { runGit: opts.runGit ?? defaultRunGit, pat: opts.pat }
  const res = await git(ctx, workDir, ['rev-parse', '--verify', '--quiet', 'HEAD'])
  if (res.code !== 0) return null
  const hash = res.stdout.trim()
  return hash === '' ? null : hash
}

// ---- 推送 -------------------------------------------------------------------

export interface PushOptions {
  pat?: string | null
  branch: string
  /** 远端名(缺省 `origin`);URL 从该 remote 的配置里读。 */
  remote?: string
  runGit?: RunGit
}

export interface PushResult {
  branch: string
  remote: string
  /** 实际用于推送的 URL(**已 redact**,可安全记日志) */
  url: string
  /** 推送出发点的提交哈希 */
  head: string | null
  /** 实际注入了一次性 token(远端为 http(s) 且传了 pat 时才为 true;本地路径远端恒为 false) */
  withToken: boolean
}

/**
 * 把当前 HEAD 推到远端分支 `branch`。
 * 用 `git push <urlWithToken> HEAD:<branch>` —— token 只活在这一次进程的 argv 里,
 * **不写 remote 配置、不写凭据管理器**(见文件头)。本地路径远端不注入 token,原样推送。
 */
export async function push(workDir: string, opts: PushOptions): Promise<PushResult> {
  const ctx: Ctx = { runGit: opts.runGit ?? defaultRunGit, pat: opts.pat }
  const branch = assertBranchName(opts.branch)
  const remote = opts.remote?.trim() || 'origin'

  const remoteRes = await git(ctx, workDir, ['remote', 'get-url', remote])
  if (remoteRes.code !== 0 || remoteRes.stdout.trim() === '') {
    throw new Error(`发布工作目录没有配置远端仓库(${remote}),请先填写发布仓库 URL 后再发布`)
  }
  const remoteUrl = remoteRes.stdout.trim()
  const head = await currentHead(workDir, { runGit: ctx.runGit })
  if (head === null) {
    throw new Error('发布工作目录还没有任何提交,请先提交生成物后再推送')
  }

  const url = buildAuthUrl(remoteUrl, opts.pat)
  await gitOk(ctx, workDir, [...NO_CREDENTIAL_ARGS, 'push', url, `HEAD:${branch}`], '推送', {
    env: NO_PROMPT_ENV
  })
  return {
    branch,
    remote,
    url: redact(url, opts.pat),
    head,
    // 只有「真的把 token 拼进了推送 URL」才算注入(本地路径/ssh 远端即使传了 pat 也不注入)
    withToken: url !== stripCredentials(remoteUrl)
  }
}

// ---- 撤销 -------------------------------------------------------------------

export interface UndoOptions {
  pat?: string | null
  remote?: string
  runGit?: RunGit
  /** 要撤销的发布提交(缺省 = 当前 HEAD);仅用于「上次发布不是 HEAD」的特殊情形。 */
  commit?: string
  authorName?: string
  authorEmail?: string
  message?: string
}

export interface UndoResult {
  /** 被还原的发布提交 */
  target: string
  /** 本次生成的「还原提交」 */
  undoCommit: string
  /** 还原方式:`revert` = `git revert --no-edit`;`clear` = 首次发布(根提交)无父可还原,清空索引后提交 */
  kind: 'revert' | 'clear'
  pushed: boolean
  head: string | null
}

/**
 * 撤销上一次发布:生成一条**还原提交**(把工作区内容退回发布前那一版)后再 push。
 * 实现取「最小可靠」:
 * - 上次发布是普通提交(有父提交)→ `git revert --no-edit <target>`:git 自己算反向补丁并提交,
 *   历史只增不减(远端能被快进覆盖,不依赖 force push);
 * - 上次发布是**根提交**(仓库里就这一次发布推送)→ revert 无父提交可用,退化为
 *   `git rm -r --cached .` + 提交空树:远端分支内容被清空,**磁盘上的生成物保留**(下次发布 `add -A` 会重新加回来)。
 * 限制(报告如实记录):`revert` 假定「上次发布 = 一个普通单父提交、且之后没有再叠加别人的改动」;
 * 若远端分支此后被手工改动、或工作区有未提交改动(本函数直接拒绝),还原可能冲突 → 抛中文错误,不静默半途而废。
 */
export async function undoLastPublish(
  workDir: string,
  branch: string,
  opts: UndoOptions = {}
): Promise<UndoResult> {
  const ctx: Ctx = { runGit: opts.runGit ?? defaultRunGit, pat: opts.pat }
  const branchName = assertBranchName(branch)
  const target = opts.commit?.trim() || (await currentHead(workDir, { runGit: ctx.runGit }))
  if (target === null) {
    throw new Error('发布工作目录还没有任何提交,没有可撤销的发布')
  }

  const status = await gitOk(ctx, workDir, ['status', '--porcelain'], '读取工作区状态')
  if (status.stdout.trim() !== '') {
    throw new Error('发布工作目录有未提交的改动,请先提交或还原这些改动后再执行「撤销上次发布」')
  }

  const parent = await git(ctx, workDir, ['rev-parse', '--verify', '--quiet', `${target}^`])
  let kind: 'revert' | 'clear'
  if (parent.code === 0 && parent.stdout.trim() !== '') {
    kind = 'revert'
    await gitOk(
      ctx,
      workDir,
      [...identityArgs(opts), 'revert', '--no-edit', target],
      '撤销发布(还原提交)'
    )
  } else {
    kind = 'clear'
    await gitOk(ctx, workDir, ['rm', '-r', '--cached', '--ignore-unmatch', '--', '.'], '清空索引')
    await gitOk(
      ctx,
      workDir,
      [...identityArgs(opts), 'commit', '-m', opts.message?.trim() || DEFAULT_UNDO_MESSAGE],
      '撤销发布(清空已发布内容)'
    )
  }

  const undoCommit = await currentHead(workDir, { runGit: ctx.runGit })
  const pushed = await push(workDir, {
    pat: opts.pat,
    branch: branchName,
    remote: opts.remote,
    runGit: ctx.runGit
  })
  return {
    target,
    undoCommit: undoCommit ?? pushed.head ?? '',
    kind,
    pushed: true,
    head: pushed.head
  }
}
