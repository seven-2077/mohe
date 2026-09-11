// 书库全文检索的「索引新鲜度」状态机(M2b Task 2 引入;M3 Task 1 ③ 从 main/ipc.ts 抽出,改为
// 单调版本号,并修正原有竞态与注释不符)。
//
// 定位:索引是派生数据(落 userData/.search/index.sqlite),任何一次查询前都要让索引追上书库。
// 本模块只做「待办记账 + 串行化」,不碰 sqlite(重建/增量由调用方以 ops 注入),故可脱离 Electron
// 单测,也可整体替换重建策略。
//
// 修复的竞态(评审遗留 P2):
//   - 原实现:`full: boolean` 标记。ensureSearchFresh 在 rebuild 完成后**无条件** full = false,
//     若 rebuild 期间发生整库级变更(library:delete → markSearchFullDirty),该标记被覆盖丢失
//     → 被删书的索引行残留,直到「下一次全量重建」——而下一次全量只可能由另一次整库级变更触发,
//     可能永远不来;
//   - 同源问题:某书在自己的 indexBook 处理期间再次被写入时,处理完成后的 dirty.delete(bookId)
//     会把这次新脏标记一起删掉(原注释称「处理期间新写入的脏标记保留待下轮」,与实现不符)。
//
// 修复口径(单调版本号):
//   - version 进程内单调递增,每次 mark* 自增一次并记录「标记版本」;
//   - 整库级:fullMarkedAt = 标记版本;全量重建开始时记录 startedAt = fullMarkedAt,完成后只把
//     fullRebuiltAt 推进到 startedAt —— 期间新增的整库级标记版本必然 > startedAt,于是
//     「下一次 ensureFresh 仍会触发全量」;
//   - 书级:bookDirtyAt: Map<bookId, 标记版本>;版本 ≤ fullRebuiltAt 的待办已被该次全量覆盖,
//     直接清掉;其余逐个 indexBook,且只有处理前后版本未变才删除(处理期间又被写 → 留待下一轮)。
// 串行化:所有重建/增量都在同一条 promise 尾链上执行(避免两个 DatabaseSync 连接并发写同一库文件);
// 一次 ensureFresh 抛错不影响后续(尾链把异常吞成 undefined,错误原样抛给本次调用方)。
// 本模块不依赖 fs/path/Electron(纯记账),故可脱离主进程单测。

/** 注入的重建动作(全量 = 扫书库重写索引库;增量 = 单书删行重建)。返回 Promise<unknown>:
 *  状态机只关心「成功/失败」,不关心各实现的统计返回值(rebuildIndex/indexBook 回 RebuildStats)。 */
export interface SearchFreshnessOps {
  /** 全量重建(rebuildIndex(dbPath, root)) */
  rebuild: () => Promise<unknown>
  /** 单书增量重建(indexBook(dbPath, root, bookId)) */
  indexBook: (bookId: string) => Promise<unknown>
}

export interface SearchFreshness {
  /** 书/章级变更后标记该书待重建(书删除等整库级变更请用 markFullDirty)。 */
  markBookDirty(bookId: string): void
  /** 整库级变更(删书等,无法归到单个书 id)→ 下一次 ensureFresh 必然全量重建。 */
  markFullDirty(): void
  /**
   * 让索引追上当前书库(幂等、串行)。返回的 promise 在「本轮重建/增量做完」后 resolve;
   * 若本轮进行期间又出现了新的标记,则「下一次 ensureFresh」会继续处理(可反复调用直到稳定)。
   */
  ensureFresh(): Promise<void>
}

/**
 * 建立新鲜度状态机(初始状态 = 从未建库:首次 ensureFresh 必然全量重建)。
 */
export function createSearchFreshness(ops: SearchFreshnessOps): SearchFreshness {
  /** 单调版本号:每次标记 +1(进程内,不落盘)。 */
  let version = 1
  /** 最近的整库级脏标记版本;初始 1 = 「从未建库」,故首次必然全量。 */
  let fullMarkedAt = 1
  /** 已成功完成的全量重建所覆盖的版本;0 = 尚未建库。 */
  let fullRebuiltAt = 0
  /** 待处理脏书 → 其最近的标记版本。 */
  const bookDirtyAt = new Map<string, number>()
  /** 串行化尾链。 */
  let tail: Promise<void> = Promise.resolve()

  const flush = async (): Promise<void> => {
    if (fullRebuiltAt < fullMarkedAt) {
      const startedAt = fullMarkedAt // 本次全量「开始时的待办版本」
      await ops.rebuild()
      // 只声明覆盖到 startedAt:重建期间新增的整库级标记(版本 > startedAt)仍待下一轮
      if (fullRebuiltAt < startedAt) fullRebuiltAt = startedAt
    }
    for (const [bookId, markedAt] of [...bookDirtyAt]) {
      if (markedAt <= fullRebuiltAt) {
        bookDirtyAt.delete(bookId) // 已被某次全量重建覆盖,无需单独重建
        continue
      }
      await ops.indexBook(bookId)
      // 只删「处理前后版本未变」的那条:处理期间该书又被写入 → 保留,下一轮再增量
      if (bookDirtyAt.get(bookId) === markedAt) bookDirtyAt.delete(bookId)
    }
  }

  return {
    markBookDirty(bookId: string): void {
      version += 1
      bookDirtyAt.set(bookId, version)
    },
    markFullDirty(): void {
      version += 1
      fullMarkedAt = version
      bookDirtyAt.clear() // 全量重建覆盖所有书级待办(含此前未处理的)
    },
    ensureFresh(): Promise<void> {
      const next = tail.then(flush)
      tail = next.catch(() => undefined) // 单次失败不阻断后续(错误仍抛给本次调用方)
      return next
    }
  }
}
