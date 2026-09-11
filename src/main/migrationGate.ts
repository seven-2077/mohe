// 迁移静默期闸门(M4 Task 1 ⑤;评审 P1「迁移期写丢失风险」修复)。
//
// **问题**(评审发现):一次性迁移 = 复制 → 校验 → 把旧目录改名为 `.bak-{ts}`。这三步之间主进程
// 仍然以**旧目录**为 userData(直到成功后才 app.setPath 切到新目录),而旧目录在最后一步会被改名。
// 若这段时间里发生一次保存(chapter:save / director:write),新稿只落进「旧目录(= 随后的 .bak)」,
// 下次启动用新目录 → 用户看不到刚写的内容。
//
// **对策**(简单可靠,纯状态机、零 Electron 依赖 → 可单测):
//   1) 迁移编排(migrateUserDataToNewDir)在**任何复制动作之前**进入静默期(begin),无论成功、
//      失败还是抛错都在 finally 里退出静默期(release)—— 静默期覆盖「复制 → 校验 → 写标记 → 改名」;
//   2) 写类 IPC handler 一律经 runWrite 包一层:静默期内**直接抛中文**「正在迁移数据,请稍候」,
//      业务逻辑一行都不执行。选择"拒绝 + 明确提示"而不是"排队重放":排队要引入参数快照/顺序/失败重试
//      一整套语义,而迁移通常只持续数秒,让用户稍后重试更可预期,也绝不会静默丢内容;
//   3) begin() 在置位后**等待在途写操作结束**(有上限,默认 2s)再放行迁移:关掉"用户刚点保存、
//      保存尚未落盘时点了迁移"这个窗口 —— 否则那一笔保存会在复制之后写进即将被改名的旧目录。
//      超时仍继续迁移(不因一个挂住的写操作把迁移卡死),此时风险由 ②(拒绝)+ 校验加强兜底。
//
// 覆盖边界(如实说明,见 Task 1 报告「担忧」):静默期只约束经 IPC 的写操作;已经进入执行、且耗时
// 超过 drain 上限的长操作(如一次推送中的发布)可能在迁移期间仍在写自己的产物目录 —— 那些产物
// (发布工作目录 / 内容包)都是可重建的派生数据,正文与设置由本闸门 + 校验加强双保险。
//
// M4 Task 2 C① 补强(**旁路写操作的登记**):
// `chapter:save` / `director:write` 成功后会**不 await** 地触发自动备份与自动发布(这是 M2b/M3 刻意
// 保留的语义:旁路动作绝不阻塞写作路径)。旧实现里这两个动作完全在闸门之外 —— 迁移的 drain 只看得到
// 「章节落盘」那一笔,看不到随后仍在跑的备份/发布,于是它们可能在迁移的「复制 → 改名」窗口里继续写
// 旧目录(写出来的东西随目录改名一起进了 `.bak`)。
// 现在它们经 `trackDetached` 登记:调用方**照旧不 await**(写入路径的时延与语义一字未改),
// 但闸门把它们计入在途,`begin()` 的 drain 会等它们收尾(上限仍是 drainTimeoutMs,超时照旧放行);
// 静默期内也不再有新的旁路动作被启动(返回 null,调用方只记一条中文日志)。
// 取舍:**不**改成 await —— 一次 git push 可能几秒到几十秒,await 会把"保存"按钮卡住,
// 而这两类产物都是可重建的派生数据;真正的用户数据(正文/设置)本来就被 runWrite 精确覆盖。

/** 静默期内发起写操作时的中文拒绝文案(主进程 IPC 与单测共用同一常量,避免两份文案漂移)。 */
export const MIGRATION_BUSY_ERROR = '正在迁移数据,请稍候'

/** 并发迁移时的中文拒绝文案(begin() 返回 null 时由调用方使用)。 */
export const MIGRATION_ALREADY_RUNNING_ERROR = '已有一项数据迁移正在进行,请稍候再试'

/** 进入静默期时等待在途写操作结束的上限(毫秒;超时仍放行迁移,避免被挂住的写操作卡死)。 */
export const DEFAULT_DRAIN_TIMEOUT_MS = 2000

/**
 * 迁移静默期闸门:
 * - `isMigrating()`:当前是否处于静默期(写操作应被拒绝);
 * - `inFlightWrites()`:在途写操作数(begin 会等它归零);
 * - `begin()`:进入静默期;已在静默期 → null(调用方据此中文拒绝并发迁移);否则返回 release(幂等);
 * - `assertIdle()`:写操作入口守卫,静默期抛 MIGRATION_BUSY_ERROR;
 * - `runWrite(op)`:包住一次写操作(登记在途 + 静默期拒绝 + 结束必然注销);
 * - `trackDetached(op)`:包住一次**调用方不 await** 的旁路写操作(登记在途、静默期不启动,见文件头 C①;
 *   返回 null = 静默期内被跳过;返回 promise **必须**由调用方挂上 catch —— 它是 fire-and-forget)。
 */
export interface MigrationGate {
  isMigrating(): boolean
  inFlightWrites(): number
  begin(opts?: { drainTimeoutMs?: number }): Promise<(() => void) | null>
  assertIdle(): void
  runWrite<T>(op: () => Promise<T> | T): Promise<T>
  trackDetached<T>(op: () => Promise<T> | T): Promise<T> | null
}

/** 建一个新闸门(单测各例独立建;进程内共用一个,见 dataMigrationGate)。 */
export function createMigrationGate(): MigrationGate {
  let migrating = false
  let inFlight = 0
  /** 等待"在途写清零"的 resolve 回调(begin 的 drain)。 */
  let drainWaiters: (() => void)[] = []

  /** 一次写在途结束时唤醒 drain 等待者(仅在归零时)。 */
  const notifyIfDrained = (): void => {
    if (inFlight > 0) return
    const pending = drainWaiters
    drainWaiters = []
    for (const resolve of pending) resolve()
  }

  return {
    isMigrating: () => migrating,
    inFlightWrites: () => inFlight,

    begin: async ({ drainTimeoutMs = DEFAULT_DRAIN_TIMEOUT_MS } = {}) => {
      if (migrating) return null
      // 先置位再等待:此后**新**写操作一律被拒,不会再有新的在途写产生,等待必然可终止
      migrating = true
      if (inFlight > 0) {
        await new Promise<void>((resolve) => {
          let settled = false
          const finish = (): void => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolve()
          }
          const timer = setTimeout(finish, drainTimeoutMs)
          drainWaiters.push(finish)
        })
      }
      let released = false
      return () => {
        if (released) return // release 幂等:成功/失败路径可能都调到
        released = true
        migrating = false
      }
    },

    assertIdle: () => {
      if (migrating) throw new Error(MIGRATION_BUSY_ERROR)
    },

    runWrite: async <T>(op: () => Promise<T> | T): Promise<T> => {
      // 守卫在**同步**段完成:静默期内被拒的写操作连 op 都不会被调用(零副作用)
      if (migrating) throw new Error(MIGRATION_BUSY_ERROR)
      inFlight += 1
      try {
        return await op()
      } finally {
        inFlight -= 1
        notifyIfDrained()
      }
    },

    trackDetached: <T>(op: () => Promise<T> | T): Promise<T> | null => {
      // 静默期内**不启动**新的旁路动作(返回 null;调用方据此外加一条中文日志)
      if (migrating) return null
      // 同步登记在途:即便调用方不 await,drain 也看得见这一笔(见文件头 C①)
      inFlight += 1
      const done = (): void => {
        inFlight -= 1
        notifyIfDrained()
      }
      let started: Promise<T>
      try {
        started = Promise.resolve(op())
      } catch (err) {
        // 同步抛错也要把在途注销,否则 inFlight 会被"泄漏"的计数永久占住
        done()
        return Promise.reject(err)
      }
      return started.then(
        (value) => {
          done()
          return value
        },
        (err: unknown) => {
          done()
          throw err
        }
      )
    }
  }
}

/**
 * 进程级单例:迁移编排(src/main/userdata.ts)负责 begin/release,写类 IPC(src/main/ipc.ts)
 * 负责 runWrite —— 两者共用同一个闸门实例,否则守卫形同虚设。
 */
export const dataMigrationGate: MigrationGate = createMigrationGate()
