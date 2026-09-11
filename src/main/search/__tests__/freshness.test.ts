// search/freshness.ts 单测(M3 Task 1 ③):索引脏标记的**单调版本号**状态机。
//
// 覆盖(全部用注入的 fake ops,零 sqlite / 零 Electron):
// - 初始状态 = 从未建库 → 首查全量;其后无标记 → 不再重建(幂等);
// - 书级脏 → 只 indexBook 该书,且只做一次;多书按标记顺序各做一次;
// - 竞态①(本任务修的核心):**rebuild 进行期间** markFullDirty → 本轮结束后
//   「下一次 ensureFresh 仍触发全量重建」(旧布尔实现里该标记会被 full=false 覆盖 → 必红);
// - 竞态②:某书**在自己的 indexBook 期间**再次被写入 → 下一次 ensureFresh 仍会增量该书
//   (旧实现 dirty.delete(bookId) 会把新标记一起删掉);
// - 全量重建覆盖书级待办:先标脏书、后标整库 → 只做一次全量,不再单独 indexBook;
// - 串行化:并发调用不交叠执行;单次失败不阻断后续(尾链吞异常,错误仍抛给本次调用方)。
import { describe, expect, it } from 'vitest'
import { createSearchFreshness } from '../freshness'

/** 可手动放行的 promise(模拟「重建/增量进行中」这一窗口)。 */
function deferred(): { promise: Promise<void>; resolve: () => void; reject: (e: unknown) => void } {
  let resolve!: () => void
  let reject!: (e: unknown) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** 记录调用的 fake ops;可让某个动作挂起(制造「进行中」窗口),并可等待它真正开始。 */
function fakeOps(): {
  ops: { rebuild: () => Promise<void>; indexBook: (id: string) => Promise<void> }
  rebuildCalls: () => number
  indexed: () => string[]
  /** 让下一次 rebuild 进入后挂起,返回放行句柄 */
  gateNextRebuild: () => ReturnType<typeof deferred>
  /** 让下一次 indexBook 进入后挂起,返回放行句柄 */
  gateNextIndex: () => ReturnType<typeof deferred>
  /** 等到下一次 rebuild 真正开始(此时「本次全量覆盖版本」已拍下) */
  rebuiltEntered: () => Promise<void>
  /** 等到下一次 indexBook 真正开始 */
  indexEntered: () => Promise<void>
} {
  let rebuildCalls = 0
  const indexed: string[] = []
  let rebuildGate: ReturnType<typeof deferred> | null = null
  let indexGate: ReturnType<typeof deferred> | null = null
  let rebuildEnter: (() => void) | null = null
  let indexEnter: (() => void) | null = null
  return {
    ops: {
      rebuild: async () => {
        rebuildCalls += 1
        if (rebuildEnter !== null) {
          const notify = rebuildEnter
          rebuildEnter = null
          notify()
        }
        if (rebuildGate !== null) {
          const g = rebuildGate
          rebuildGate = null
          await g.promise
        }
      },
      indexBook: async (id: string) => {
        indexed.push(id)
        if (indexEnter !== null) {
          const notify = indexEnter
          indexEnter = null
          notify()
        }
        if (indexGate !== null) {
          const g = indexGate
          indexGate = null
          await g.promise
        }
      }
    },
    rebuildCalls: () => rebuildCalls,
    indexed: () => [...indexed],
    gateNextRebuild: () => {
      const g = deferred()
      rebuildGate = g
      return g
    },
    gateNextIndex: () => {
      const g = deferred()
      indexGate = g
      return g
    },
    rebuiltEntered: () =>
      new Promise<void>((res) => {
        rebuildEnter = res
      }),
    indexEntered: () =>
      new Promise<void>((res) => {
        indexEnter = res
      })
  }
}

describe('createSearchFreshness:基本收敛', () => {
  it('初始 = 从未建库 → 首查全量一次;无新标记时再查不再重建(幂等)', async () => {
    const f = fakeOps()
    const fresh = createSearchFreshness(f.ops)
    await fresh.ensureFresh()
    expect(f.rebuildCalls()).toBe(1)
    await fresh.ensureFresh()
    await fresh.ensureFresh()
    expect(f.rebuildCalls()).toBe(1)
    expect(f.indexed()).toEqual([])
  })

  it('书级脏 → 只增量该书一次;两本书各自一次', async () => {
    const f = fakeOps()
    const fresh = createSearchFreshness(f.ops)
    await fresh.ensureFresh() // 首查全量
    fresh.markBookDirty('书A')
    fresh.markBookDirty('书B')
    await fresh.ensureFresh()
    expect(f.indexed()).toEqual(['书A', '书B'])
    expect(f.rebuildCalls()).toBe(1) // 不做全量
    await fresh.ensureFresh()
    expect(f.indexed()).toEqual(['书A', '书B']) // 无新标记 → 不重复
  })

  it('整库级标记覆盖已登记的书级待办(只做一次全量,不再单独增量)', async () => {
    const f = fakeOps()
    const fresh = createSearchFreshness(f.ops)
    await fresh.ensureFresh()
    fresh.markBookDirty('书A')
    fresh.markFullDirty()
    await fresh.ensureFresh()
    expect(f.rebuildCalls()).toBe(2)
    expect(f.indexed()).toEqual([])
  })
})

describe('createSearchFreshness:脏标记窗口(M3 Task 1 ③ 修复的竞态)', () => {
  it('rebuild 进行期间 markFullDirty(删书)→ 下一次 ensureFresh 仍触发全量重建', async () => {
    const f = fakeOps()
    const fresh = createSearchFreshness(f.ops)
    const gate = f.gateNextRebuild()
    const entered = f.rebuiltEntered()

    const first = fresh.ensureFresh() // 开始全量重建(进入后挂起)
    await entered // 等到 rebuild 真正开始:此刻「本次覆盖版本」已拍下
    fresh.markFullDirty() // 重建未完成时删了另一本书 → 本次全量未覆盖该变更
    gate.resolve()
    await first

    expect(f.rebuildCalls()).toBe(1)
    // 旧布尔实现:完成后无条件 full=false → 这里只剩 1 次,被删书的索引行残留(本用例必红)
    await fresh.ensureFresh()
    expect(f.rebuildCalls()).toBe(2)
    await fresh.ensureFresh()
    expect(f.rebuildCalls()).toBe(2) // 收敛:没有新标记就不再重建
  })

  it('rebuild 进行期间连续两次 markFullDirty → 只需再来一轮全量(版本号覆盖,不重复欠账)', async () => {
    const f = fakeOps()
    const fresh = createSearchFreshness(f.ops)
    const gate = f.gateNextRebuild()
    const entered = f.rebuiltEntered()
    const first = fresh.ensureFresh()
    await entered
    fresh.markFullDirty()
    fresh.markFullDirty()
    gate.resolve()
    await first
    await fresh.ensureFresh()
    expect(f.rebuildCalls()).toBe(2)
    await fresh.ensureFresh()
    expect(f.rebuildCalls()).toBe(2)
  })

  it('rebuild 进行期间 markBookDirty → 该书的增量不会被本次全量吞掉(版本 > 覆盖版本)', async () => {
    const f = fakeOps()
    const fresh = createSearchFreshness(f.ops)
    const gate = f.gateNextRebuild()
    const entered = f.rebuiltEntered()
    const first = fresh.ensureFresh()
    await entered
    fresh.markBookDirty('书A') // 重建扫描期间该书又写了新章
    gate.resolve()
    await first
    expect(f.rebuildCalls()).toBe(1)
    await fresh.ensureFresh()
    expect(f.indexed()).toEqual(['书A']) // 下一轮补增量
  })

  it('indexBook 进行期间该书再次被写入 → 下一次 ensureFresh 仍增量该书(旧实现会丢标记)', async () => {
    const f = fakeOps()
    const fresh = createSearchFreshness(f.ops)
    await fresh.ensureFresh() // 建库
    fresh.markBookDirty('书A')
    const gate = f.gateNextIndex()
    const entered = f.indexEntered()
    const first = fresh.ensureFresh() // indexBook('书A') 进入后挂起
    await entered
    fresh.markBookDirty('书A') // 处理期间又保存了一次章节
    gate.resolve()
    await first
    expect(f.indexed()).toEqual(['书A'])

    await fresh.ensureFresh()
    expect(f.indexed()).toEqual(['书A', '书A']) // 新标记没被删掉 → 再增量一次
    await fresh.ensureFresh()
    expect(f.indexed()).toEqual(['书A', '书A']) // 收敛
  })
})

describe('createSearchFreshness:串行化与错误', () => {
  it('并发 ensureFresh 不交叠:重建/增量顺序执行,同时最多一个在跑', async () => {
    let active = 0
    let maxActive = 0
    const wrap = async (): Promise<void> => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((r) => setTimeout(r, 1))
      active -= 1
    }
    const fresh = createSearchFreshness({ rebuild: wrap, indexBook: wrap })
    fresh.markBookDirty('书A')
    await Promise.all([fresh.ensureFresh(), fresh.ensureFresh(), fresh.ensureFresh()])
    expect(maxActive).toBe(1)
  })

  it('一次 ensureFresh 抛错 → 错误抛给该次调用方,后续调用仍能正常收敛', async () => {
    let failNext = true
    const fresh = createSearchFreshness({
      rebuild: async () => {
        if (failNext) {
          failNext = false
          throw new Error('索引库被占用')
        }
      },
      indexBook: async () => undefined
    })
    await expect(fresh.ensureFresh()).rejects.toThrow('索引库被占用')
    // 失败未推进「已覆盖版本」→ 下次仍会重建(不会假装已建库)
    await expect(fresh.ensureFresh()).resolves.toBeUndefined()
  })
})
