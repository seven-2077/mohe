/**
 * 开屏生命周期判定(纯逻辑,可单测)。
 *
 * 为什么单独抽出来:开屏与主窗口是**两个窗口的竞态** —— 谁先 `ready-to-show` 并不确定。
 * v0.1.1 的实现只覆盖了"开屏先显示"这一条路径,另一条(主窗口先就绪)会走进一个
 * `splashShownAt === 0` 的提前 return,于是:
 *   · 开屏稍后自己 `ready-to-show` → 迟到地显示在主窗口之上,**再没有任何代码会关它**;
 *   · 它占着一个未销毁的窗口 → 用户关掉主窗口时 `window-all-closed` 不触发,**应用也不退出**。
 * 结果就是用户看到的"异常打开":屏幕上多一个关不掉的小窗口 / 关不掉的应用。
 *
 * 现在的口径:开屏在两个方向上都必须有明确所有者 ——
 *   ① 主窗口就绪时:开屏**从没显示过** → 立刻销毁(不留隐形窗口);
 *      显示过 → 补足最短展示时长后销毁;
 *   ② 开屏自己就绪时:主窗口**已经就绪** → 干脆不显示,直接销毁;
 *   ③ 建窗即挂硬上限定时器,任何异常路径都不会超过它。
 */

/** 开屏最短展示时长:短于它会被看成"一闪而过",观感廉价。 */
export const SPLASH_MIN_MS = 2200

/** 开屏硬上限:多路兜底之外的最后一根保险丝(超时必须销毁)。 */
export const SPLASH_MAX_MS = 6000

/** 是否创建开屏窗口:无窗口模式(用户硬约束)与显式关闭都不创建。 */
export function shouldCreateSplash(state: { headless: boolean; disabled: boolean }): boolean {
  return !state.headless && !state.disabled
}

/** 开屏自己的 `ready-to-show` 触发时:主窗口已就绪或自身已销毁,就不要显示了。 */
export function shouldShowSplash(state: { mainReady: boolean; destroyed: boolean }): boolean {
  return !state.mainReady && !state.destroyed
}

export interface SplashCloseInput {
  /** 开屏窗口当前是否存在(未销毁)。 */
  created: boolean
  /** 开屏真正 `show()` 的时刻;`0` = 从没显示过。 */
  shownAt: number
  /** 当前时刻(注入以便单测)。 */
  now: number
  /** 最短展示时长,缺省 {@link SPLASH_MIN_MS}。 */
  minMs?: number
}

export interface SplashClosePlan {
  /** 是否需要销毁开屏。 */
  close: boolean
  /** 销毁前还要等多久(0 = 立刻)。 */
  waitMs: number
}

/**
 * 主窗口就绪时:该怎么处理开屏。
 *
 * - 开屏不存在 → 不动(`close:false`,走普通"就绪即显示"路径);
 * - 开屏存在但**从没显示过** → 立刻销毁(`waitMs:0`)——关键修复点:否则它会变成一个
 *   迟到显示、且永远关不掉的孤儿窗口;
 * - 开屏已显示 → 补足最短展示时长(`shownAt + min - now`,不小于 0)。
 */
export function planSplashClose(input: SplashCloseInput): SplashClosePlan {
  if (!input.created) return { close: false, waitMs: 0 }
  if (input.shownAt <= 0) return { close: true, waitMs: 0 }
  const min = input.minMs ?? SPLASH_MIN_MS
  return { close: true, waitMs: Math.max(0, input.shownAt + min - input.now) }
}
