import { describe, expect, it } from 'vitest'
import {
  SPLASH_MAX_MS,
  SPLASH_MIN_MS,
  planSplashClose,
  shouldCreateSplash,
  shouldShowSplash
} from '../splash'

/**
 * 这一组用例锁的是 v0.1.1 那个真 bug:开屏与主窗口的竞态里,
 * "主窗口先就绪、开屏还没显示"这条路径会让开屏变成**迟到显示且永远关不掉**的孤儿窗口
 * (屏幕上多一个关不掉的窗口;主窗口关掉后应用也不退出)。
 */
describe('开屏生命周期判定', () => {
  it('常量:最短展示时长 < 硬上限(硬上限必须是真正的兜底)', () => {
    expect(SPLASH_MIN_MS).toBeGreaterThan(0)
    expect(SPLASH_MAX_MS).toBeGreaterThan(SPLASH_MIN_MS)
  })

  describe('shouldCreateSplash', () => {
    it('正常启动 → 创建', () => {
      expect(shouldCreateSplash({ headless: false, disabled: false })).toBe(true)
    })

    it('无窗口模式 → 不创建(开屏也是可见窗口,同受硬约束)', () => {
      expect(shouldCreateSplash({ headless: true, disabled: false })).toBe(false)
    })

    it('MOHE_DISABLE_SPLASH=1 → 不创建', () => {
      expect(shouldCreateSplash({ headless: false, disabled: true })).toBe(false)
    })
  })

  describe('shouldShowSplash(开屏自己就绪时)', () => {
    it('主窗口还没就绪 → 显示', () => {
      expect(shouldShowSplash({ mainReady: false, destroyed: false })).toBe(true)
    })

    it('主窗口已经就绪 → 不显示(否则它会迟到地压在主窗口上)', () => {
      expect(shouldShowSplash({ mainReady: true, destroyed: false })).toBe(false)
    })

    it('自身已被销毁 → 不显示', () => {
      expect(shouldShowSplash({ mainReady: false, destroyed: true })).toBe(false)
    })
  })

  describe('planSplashClose(主窗口就绪时)', () => {
    it('没有开屏 → 不动它(保持"就绪即显示")', () => {
      expect(planSplashClose({ created: false, shownAt: 0, now: 1000 })).toEqual({
        close: false,
        waitMs: 0
      })
    })

    it('★ 开屏存在但从没显示过 → 立刻销毁,waitMs=0(修复孤儿窗口 / 应用不退出)', () => {
      expect(planSplashClose({ created: true, shownAt: 0, now: 1000 })).toEqual({
        close: true,
        waitMs: 0
      })
    })

    it('开屏显示了 1s(最短 2.2s)→ 还要再等 1.2s', () => {
      expect(planSplashClose({ created: true, shownAt: 1000, now: 2000 })).toEqual({
        close: true,
        waitMs: 1200
      })
    })

    it('开屏已经显示满最短时长 → 立刻销毁', () => {
      expect(planSplashClose({ created: true, shownAt: 1000, now: 3200 })).toEqual({
        close: true,
        waitMs: 0
      })
      // 恰好等于最短时长的边界(now - shownAt === min)也不该多等
      expect(planSplashClose({ created: true, shownAt: 1000, now: 1000 + SPLASH_MIN_MS }).waitMs).toBe(0)
    })

    it('时间倒流(now < shownAt)不会算出负数等待', () => {
      expect(planSplashClose({ created: true, shownAt: 5000, now: 1000 }).waitMs).toBe(SPLASH_MIN_MS + 4000)
    })

    it('可注入最短时长(便于将来调参 / 测试)', () => {
      expect(planSplashClose({ created: true, shownAt: 0, now: 0, minMs: 100 }).waitMs).toBe(0)
      expect(planSplashClose({ created: true, shownAt: 10, now: 20, minMs: 100 }).waitMs).toBe(90)
    })
  })
})
