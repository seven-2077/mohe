// migrationGate.ts 单测(M4 Task 1 ⑤;评审 P1「迁移期写丢失风险」修复)。
//
// 覆盖:
// - 初始态:不在静默期、在途写为 0,assertIdle/r runWrite 正常放行;
// - 静默期:begin 后 isMigrating=true、assertIdle 抛**中文** MIGRATION_BUSY_ERROR、runWrite 拒绝且
//   **op 一行都不执行**(零副作用);release 后恢复正常;
// - release 幂等(重复调用无害);
// - 并发 begin:第二次返回 null(调用方据此中文拒绝),且不影响第一次的静默期归属;
// - 在途写 drain:begin 会等到在途写结束才放行迁移(关掉"刚点保存就点迁移"的窗口);
// - drain 上限:写操作挂住时 begin 到点仍放行(不把迁移卡死);
// - 失败路径不残留静默期(迁移抛错 → release → 写操作恢复);
// - **M4 Task 2 C①:`trackDetached` 旁路写操作登记** —— 调用方不 await,但①在途计数照样登记
//   (故 begin 的 drain 会等它收尾);②静默期内返回 null(不启动新动作);③结束/抛错必然注销
//   (含**同步抛错**这条会让计数泄漏的路径)。
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_DRAIN_TIMEOUT_MS,
  MIGRATION_ALREADY_RUNNING_ERROR,
  MIGRATION_BUSY_ERROR,
  createMigrationGate
} from '../migrationGate'

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

describe('迁移静默期闸门(createMigrationGate)', () => {
  it('初始态:不在静默期,写操作正常放行并计数', async () => {
    const gate = createMigrationGate()
    expect(gate.isMigrating()).toBe(false)
    expect(gate.inFlightWrites()).toBe(0)
    expect(() => gate.assertIdle()).not.toThrow()

    const seen: number[] = []
    const result = await gate.runWrite(async () => {
      seen.push(gate.inFlightWrites()) // 执行期间应当被登记为 1 个在途写
      await sleep(1)
      return 'ok'
    })
    expect(result).toBe('ok')
    expect(seen).toEqual([1])
    expect(gate.inFlightWrites()).toBe(0)
  })

  it('静默期:assertIdle 抛中文文案、runWrite 拒绝且业务逻辑零执行', async () => {
    const gate = createMigrationGate()
    const release = await gate.begin()
    expect(release).not.toBeNull()
    expect(gate.isMigrating()).toBe(true)

    expect(() => gate.assertIdle()).toThrow(MIGRATION_BUSY_ERROR)
    expect(MIGRATION_BUSY_ERROR).toBe('正在迁移数据,请稍候')

    let executed = false
    await expect(
      gate.runWrite(async () => {
        executed = true
      })
    ).rejects.toThrow(MIGRATION_BUSY_ERROR)
    expect(executed).toBe(false) // 被拒的写操作连 op 都不会被调用
    expect(gate.inFlightWrites()).toBe(0) // 被拒不登记在途(否则 drain 会被自己堵住)

    // 同步 op 也一样:拒绝体现在 promise 上,不会同步炸调用方(handler 里 op 可能是同步函数)
    const syncRejected = gate.runWrite(() => {
      executed = true
    })
    await expect(syncRejected).rejects.toThrow(MIGRATION_BUSY_ERROR)
    expect(executed).toBe(false)
  })

  it('release 解除静默期,且重复 release 幂等', async () => {
    const gate = createMigrationGate()
    const release = await gate.begin()
    if (release === null) throw new Error('unreachable')
    release()
    release() // 幂等
    expect(gate.isMigrating()).toBe(false)
    expect(() => gate.assertIdle()).not.toThrow()
    await expect(gate.runWrite(() => 'again')).resolves.toBe('again')
  })

  it('并发迁移:第二次 begin 返回 null(中文拒绝文案已就绪),不夺走第一次的静默期', async () => {
    const gate = createMigrationGate()
    const first = await gate.begin()
    const second = await gate.begin()
    expect(second).toBeNull()
    expect(MIGRATION_ALREADY_RUNNING_ERROR).toContain('正在进行')

    if (first === null) throw new Error('unreachable')
    first()
    // 第二次 begin 失败**不能**把闸门留在静默期里(否则写操作被永久拒死)
    expect(gate.isMigrating()).toBe(false)
  })

  it('begin 等待在途写结束:在途写完成后才放行迁移', async () => {
    const gate = createMigrationGate()
    let writeDone = false
    const write = gate.runWrite(async () => {
      await sleep(30)
      writeDone = true
    })

    const beginAt = Date.now()
    const release = await gate.begin()
    expect(writeDone).toBe(true) // begin 返回时在途写一定已结束
    expect(gate.inFlightWrites()).toBe(0)
    expect(Date.now() - beginAt).toBeGreaterThanOrEqual(20)
    await write
    if (release === null) throw new Error('unreachable')
    release()
    expect(gate.isMigrating()).toBe(false)
  })

  it('drain 有上限:写操作挂住时到点仍放行(迁移不被卡死)', async () => {
    const gate = createMigrationGate()
    // 用一个"手动解析的 promise"模拟挂住的写操作(闭包里赋值,故不用可空类型避免多余收窄)
    let releaseHanging: () => void = () => undefined
    const hanging = gate.runWrite(
      () =>
        new Promise<void>((resolve) => {
          releaseHanging = resolve
        })
    )
    const beginAt = Date.now()
    const release = await gate.begin({ drainTimeoutMs: 20 })
    expect(release).not.toBeNull()
    expect(gate.isMigrating()).toBe(true) // 已置位:新的写操作从此被拒
    expect(Date.now() - beginAt).toBeLessThan(1000) // 没被挂住的写操作拖死
    releaseHanging()
    await hanging
    if (release === null) throw new Error('unreachable')
    release()
    expect(gate.isMigrating()).toBe(false)
  })

  it('默认 drain 上限为常量(实现与文档一致)', () => {
    expect(DEFAULT_DRAIN_TIMEOUT_MS).toBe(2000)
  })

  it('迁移抛错也必须能解除静默期(失败路径不残留写保护)', async () => {
    const gate = createMigrationGate()
    const release = await gate.begin()
    if (release === null) throw new Error('unreachable')
    try {
      throw new Error('模拟:迁移中途抛错')
    } catch {
      /* 调用方(migrateUserDataToNewDir)在 finally 里释放 */
    } finally {
      release()
    }
    expect(gate.isMigrating()).toBe(false)
    await expect(gate.runWrite(() => 'writable')).resolves.toBe('writable')
  })
})

// ---- M4 Task 2 C①:旁路(不 await)写操作的登记 ---------------------------------

describe('trackDetached:不 await 的旁路写操作也计入在途(M4 Task 2 C①)', () => {
  it('登记在途(begin 的 drain 会等它),调用方不必 await', async () => {
    const gate = createMigrationGate()
    let done = false
    const task = gate.trackDetached(async () => {
      await sleep(30) // 模拟自动备份/自动发布这类"后台跑一会儿"的旁路动作
      done = true
      return 'backup'
    })
    expect(task).not.toBeNull()
    expect(gate.inFlightWrites()).toBe(1) // 同步登记:不 await 也看得见

    // begin 会等它结束(drain 覆盖旁路动作 —— 这正是旧实现漏掉的那一笔)
    const release = await gate.begin()
    expect(done).toBe(true)
    expect(gate.inFlightWrites()).toBe(0)
    await expect(task).resolves.toBe('backup')
    if (release === null) throw new Error('unreachable')
    release()
    expect(gate.isMigrating()).toBe(false)
  })

  it('静默期内返回 null(不启动新的旁路动作;调用方据此外加中文日志)', async () => {
    const gate = createMigrationGate()
    const release = await gate.begin()
    let executed = false
    const task = gate.trackDetached(() => {
      executed = true
      return 'never'
    })
    expect(task).toBeNull()
    expect(executed).toBe(false) // 零副作用
    expect(gate.inFlightWrites()).toBe(0) // 没启动就不该占着在途计数(否则 drain 会被自己堵住)
    if (release === null) throw new Error('unreachable')
    release()
    // 退出静默期后恢复正常
    const after = gate.trackDetached(() => 'ok')
    await expect(after).resolves.toBe('ok')
  })

  it('异步抛错:在途计数照样注销,错误交回调用方(由其 console.warn,不上抛)', async () => {
    const gate = createMigrationGate()
    const task = gate.trackDetached(async () => {
      await sleep(1)
      throw new Error('自动备份失败')
    })
    expect(gate.inFlightWrites()).toBe(1)
    await expect(task).rejects.toThrow('自动备份失败')
    expect(gate.inFlightWrites()).toBe(0)
  })

  it('**同步抛错**:计数不泄漏(否则 drain 会被永久堵住)', async () => {
    const gate = createMigrationGate()
    const task = gate.trackDetached((): string => {
      throw new Error('同步就炸了')
    })
    expect(task).not.toBeNull()
    await expect(task).rejects.toThrow('同步就炸了')
    expect(gate.inFlightWrites()).toBe(0)
    // 之后仍可正常进入/退出静默期(计数没被卡住)
    const release = await gate.begin({ drainTimeoutMs: 10 })
    expect(release).not.toBeNull()
    if (release === null) throw new Error('unreachable')
    release()
  })

  it('旁路动作挂住时:begin 到点仍放行(drain 上限同样适用,不把迁移卡死)', async () => {
    const gate = createMigrationGate()
    let releaseHanging: () => void = () => undefined
    const hanging = gate.trackDetached(
      () =>
        new Promise<void>((resolve) => {
          releaseHanging = resolve
        })
    )
    const beginAt = Date.now()
    const release = await gate.begin({ drainTimeoutMs: 20 })
    expect(release).not.toBeNull()
    expect(gate.isMigrating()).toBe(true)
    expect(Date.now() - beginAt).toBeLessThan(1000)
    releaseHanging()
    await hanging
    if (release === null) throw new Error('unreachable')
    release()
    expect(gate.inFlightWrites()).toBe(0)
  })
})
