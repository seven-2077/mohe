/**
 * 自动续写收尾文案决策(M2c Task 5)。
 *
 * 背景:runAuto 的 while 循环以「单次 120 章」护栏收口(防一次性耗尽预算),旧实现把
 * 护栏触顶也归到「全书计划已写完」分支,导致还有剩余章节时误报完成。本模块把
 * 「为什么停」→「收尾文案」的决策收敛成纯函数,ReviewPoint.runAuto 只负责在循环里
 * 如实记录 paused/targetDone 两个终止原因,文案分支由这里产出 —— node 环境可直接单测
 * (仓库 vitest 无 jsdom,组件行为以此纯映射 + 既有 CDP 冒烟作等价覆盖,同 confirm 的
 * mapConfirmKey 模式)。
 *
 * 终止原因语义:
 * - paused:用户点了【停止】(当前章完成后停) → 「已停止…可再点继续」;
 * - targetDone:循环内检测到下一未写章已越过停点(卷末/全书计划末) → 本轮目标真正写完,
 *   按档位给「卷末/全书计划完成」完成文案;
 * - 两者皆否:guard 护栏触顶但目标内仍有剩余章节 → 「已达单次自动续写上限,可再次点击继续」
 *   (不得误报「全书计划已写完」)。
 */

/** 单次【自动续写】会话的章数护栏(预算防失控);文案中引用,改这里文案同步。 */
export const AUTO_MAX_CHAPTERS = 120

export interface AutoStopInput {
  /** 用户点了【停止】(暂停旗)导致循环结束。 */
  paused: boolean
  /** 已写到停点(下一未写章越过卷末/全书计划末)= 本轮目标已写完。 */
  targetDone: boolean
  /** 每卷档位(true → 卷末完成文案;false → 全书计划完成文案)。 */
  volumeMode: boolean
  /** 本轮停点章序号(完成文案引用,如「第 N 章」)。 */
  endNum: number
  /** 当前卷计划章数(>0 时附在卷末完成文案;仅 volumeMode 用)。 */
  volumePlanSize: number
}

/**
 * 由终止原因与档位产出 runAuto 的收尾 notice 文案。
 * 调用约定:循环结束后 paused/targetDone 如实传入;false/false 即护栏触顶仍有剩余。
 */
export function autoStopMessage(input: AutoStopInput): string {
  const { paused, targetDone, volumeMode, endNum, volumePlanSize } = input
  if (paused) {
    return '已停止(已写章节均自动记审);可再点「自动续写」继续本档位剩余章节'
  }
  if (targetDone) {
    if (volumeMode) {
      const planSuffix = volumePlanSize > 0 ? `(本卷计划 ${volumePlanSize} 章)` : ''
      return `已写完本轮目标:自动续写已到本卷末(第 ${endNum} 章)${planSuffix}`
    }
    return `已写完本轮目标:全书计划章数已写完(第 ${endNum} 章),自动续写停(完成)`
  }
  return `已达单次自动续写上限(${AUTO_MAX_CHAPTERS} 章),可再次点击继续`
}
