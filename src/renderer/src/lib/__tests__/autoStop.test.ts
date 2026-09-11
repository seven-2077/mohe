import { describe, expect, it } from 'vitest'
import { AUTO_MAX_CHAPTERS, autoStopMessage } from '../autoStop'

/**
 * runAuto 收尾文案分支(M2c Task 5):
 * 旧实现在 guard(单次 120 章)触顶时误报「全书计划已写完」—— 护栏触顶 ≠ 任务完成,
 * 只要目标内仍有剩余章节就应提示「已达单次自动续写上限,可再次点击继续」。
 * 循环的终止原因(paused/targetDone)在 ReviewPoint.runAuto 内如实记录,文案决策收敛到
 * 纯函数 autoStopMessage(仓库 vitest 仅 .test.ts、node 无 jsdom,组件循环行为以本纯映射
 * + CDP 冒烟等价覆盖,同 confirm 的 mapConfirmKey 模式)。
 */
describe('lib/autoStop:自动续写收尾文案分支(M2c Task 5)', () => {
  it('guard 触顶且仍有剩余(非暂停、非完成)→ 「已达单次自动续写上限(120 章),可再次点击继续」,不再误报全书完成', () => {
    const msg = autoStopMessage({
      paused: false,
      targetDone: false,
      volumeMode: false,
      endNum: 150,
      volumePlanSize: 0
    })
    expect(msg).toBe(`已达单次自动续写上限(${AUTO_MAX_CHAPTERS} 章),可再次点击继续`)
    expect(msg).toContain('120 章')
    expect(msg).not.toContain('已写完')
    expect(msg).not.toContain('全书')
  })

  it('目标真正完成(全自动档位):targetDone=true → 全书计划完成文案(旧「全书计划已写完」仅出现在真完成时)', () => {
    const msg = autoStopMessage({
      paused: false,
      targetDone: true,
      volumeMode: false,
      endNum: 120,
      volumePlanSize: 0
    })
    expect(msg).toContain('已写完本轮目标')
    expect(msg).toContain('全书计划章数已写完')
    expect(msg).toContain('第 120 章')
  })

  it('目标真正完成(每卷档位):targetDone=true → 卷末完成文案,附当前卷计划章数', () => {
    const msg = autoStopMessage({
      paused: false,
      targetDone: true,
      volumeMode: true,
      endNum: 8,
      volumePlanSize: 4
    })
    expect(msg).toContain('已写完本轮目标')
    expect(msg).toContain('本卷末')
    expect(msg).toContain('第 8 章')
    expect(msg).toContain('本卷计划 4 章')
    expect(msg).not.toContain('全书')
  })

  it('卷末完成但无卷计划数(占位卷)→ 不附计划数括号', () => {
    const msg = autoStopMessage({
      paused: false,
      targetDone: true,
      volumeMode: true,
      endNum: 3,
      volumePlanSize: 0
    })
    expect(msg).toBe('已写完本轮目标:自动续写已到本卷末(第 3 章)')
  })

  it('用户停止(paused=true,优先于其余分支)→ 「已停止」文案', () => {
    const msg = autoStopMessage({
      paused: true,
      targetDone: false,
      volumeMode: false,
      endNum: 60,
      volumePlanSize: 0
    })
    expect(msg).toBe('已停止(已写章节均自动记审);可再点「自动续写」继续本档位剩余章节')
  })
})
