// 无窗口模式(M4 Task 2):`--headless` 命令行开关 / `MOHE_HEADLESS=1` 环境变量。
//
// 为什么需要它:M4 Global Constraints 的用户硬约束是「**禁止打开应用窗口**」——
// 但窗口是 Electron 渲染层唯一的宿主,完全不建 BrowserWindow 就没法端到端验证渲染层 / preload /
// IPC / 发布链路。无窗口模式折中如下:**照常创建 BrowserWindow**(渲染进程、CDP、IPC 全都在),
// 但**永不 `show()`** —— 操作系统层面不存在可见窗体,`document.visibilityState` 也不是 'visible',
// 于是既能用 CDP 完整驱动应用,又不违反「不开窗」。
//
// 纯逻辑、零 Electron 依赖(可脱离 Electron 单测):调用方(主进程 index.ts)把 `process.argv`
// 与 `process.env` 传进来,本模块只回答「这次启动是不是无窗口模式」。
//
// 判定口径(与 CLI 惯例一致,避免"看起来传了其实没生效"):
// - `--headless`:裸开关 → 开;
// - `--headless=true|1|yes|on`:显式开;`--headless=false|0|no|off`:显式**关**(便于脚本复用命令行);
// - `--headless=其他`:按「不识别 = 开」处理吗?**不** —— 只认上面这张表,其余按关处理并在调用方
//   打一条警告(见 windowOptionsFor? 不需要;index.ts 日志里体现):宁可退回有窗口(用户看得见),
//   也不要"以为开了无窗口其实开了窗"。
// - `MOHE_HEADLESS`:同真值表(大小写不敏感、忽略首尾空白);未被设置/空串 → 关。

/** 无窗口模式的命令行开关名。 */
export const HEADLESS_FLAG = '--headless'
/** 无窗口模式的环境变量名(CLI 之外的第二入口,便于 npm script / CI 注入)。 */
export const HEADLESS_ENV = 'MOHE_HEADLESS'

/** 认作「真」的取值(大小写不敏感;用于 `--headless=<v>` 与 `MOHE_HEADLESS`)。 */
const TRUTHY = ['1', 'true', 'yes', 'on'] as const
/** 认作「假」的取值(大小写不敏感)。 */
const FALSY = ['0', 'false', 'no', 'off'] as const

/** 开关取值 → 三态:true / false / null(不认识)。 */
function triStateOf(raw: string): boolean | null {
  const v = raw.trim().toLowerCase()
  if ((TRUTHY as readonly string[]).includes(v)) return true
  if ((FALSY as readonly string[]).includes(v)) return false
  return null
}

/**
 * 命令行里是否请求无窗口模式。
 * `--headless`(裸)/ `--headless=true`(真值表) → true;`--headless=false`(假值表)→ false;
 * 取值不认识(`--headless=maybe`)→ 忽略该参数(返回 false,不猜)。
 * 末尾的参数扫描顺序:以**最后一个**识别得出的 `--headless*` 参数为准(与命令行"后者覆盖前者"一致)。
 */
export function headlessFromArgv(argv: readonly string[]): boolean {
  let decided = false
  for (const arg of argv) {
    if (arg === HEADLESS_FLAG) {
      decided = true
      continue
    }
    if (arg.startsWith(`${HEADLESS_FLAG}=`)) {
      const state = triStateOf(arg.slice(HEADLESS_FLAG.length + 1))
      if (state !== null) decided = state
    }
  }
  return decided
}

/** 环境变量是否请求无窗口模式(`MOHE_HEADLESS`;空串/未设置/取值不认识 → false)。 */
export function headlessFromEnv(env: Readonly<Record<string, string | undefined>>): boolean {
  const raw = env[HEADLESS_ENV]
  if (raw === undefined || raw.trim() === '') return false
  return triStateOf(raw) === true
}

/**
 * 本次启动是否走无窗口模式:命令行 `--headless` 或环境变量 `MOHE_HEADLESS=1` 任一命中即可。
 * 命令行显式 `--headless=false` 时**只关掉命令行这一票**,环境变量仍可把它打开(两个入口各管各的);
 * 两者冲突时按「更安全的一侧」——即**开**——处理:宁可不开窗,也不要用户以为关了其实开了。
 */
export function isHeadlessRun(input: {
  argv: readonly string[]
  env: Readonly<Record<string, string | undefined>>
}): boolean {
  return headlessFromArgv(input.argv) || headlessFromEnv(input.env)
}
