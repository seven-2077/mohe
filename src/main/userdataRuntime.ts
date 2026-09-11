// M4 Task 1 ②③:数据目录落点的**最早执行点**与迁移动作的主进程侧(含 Electron 副作用)。
//
// 为什么单独成模块:ESM/CJS 的 import 是提升执行的 —— 把决策写成 index.ts 里的普通语句,
// 会晚于 `import './ipc'` 的模块体执行;而 ipc.ts 在模块加载期就构造了 searchFreshness /
// publishThrottle 等单例。故把「决策 + app.setPath」放进这个被 index.ts **第一条 import**
// 引入的副作用模块,保证在任何其它 main 模块加载前、且远早于 app.whenReady() 时就定好落点。
//
// 纯逻辑(决策矩阵、迁移、校验、回滚)全在 ./userdata(零 Electron 依赖、可单测),
// 本文件只做三件事:①启动期决策并 app.setPath;②向渲染层报告现状;③执行一次性迁移并切换写入目标。

import { existsSync, mkdirSync } from 'node:fs'
import { app } from 'electron'
import type { DataMigrationResult, UserDataDirInfo } from '../shared/types'
import {
  LEGACY_USER_DATA_DIR_NAME,
  NEW_USER_DATA_DIR_NAME,
  migrateUserDataToNewDir,
  resolveUserDataDir
} from './userdata'
import type { UserDataDecision } from './userdata'

/** 启动期数据目录决策(模块加载即定;此后 app.getPath('userData') 恒为 decision.dir)。 */
export const USER_DATA_DECISION: UserDataDecision = resolveUserDataDir({
  appDataDir: app.getPath('appData'),
  exists: existsSync
})

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * 显式指定 userData/sessionData(**必须在任何 app.getPath('userData') 读取之前**,且早于 ready)。
 *
 * 两点必须注意:
 * - 先 mkdirSync 再 setPath:electron.d.ts 的 setPath 注释要求目录已存在,否则抛错
 *   (开发期实测:Electron 39 + Windows
 *   对 userData 并未抛错 —— 属版本相关实现细节,先建目录既满足文档契约,也保证随后 Electron
 *   建 profile/缓存时有目录可用,成本只是一次 mkdir);
 * - sessionData 决定 cookies/缓存的落点,文档要求在 ready 前覆盖,否则改不动 —— 这里一并指到
 *   同一目录,保持"沿用旧目录"时与改名前的行为完全一致(旧目录里本来就有 Chromium 配置)。
 *
 * 失败不硬崩:只记中文错误日志;下面的日志一律打印**实际生效**的 app.getPath('userData'),
 * 这样真出了切换失败也一眼能看出来(设置弹窗展示的也是这个实际路径)。
 */
try {
  mkdirSync(USER_DATA_DECISION.dir, { recursive: true })
  app.setPath('userData', USER_DATA_DECISION.dir)
  app.setPath('sessionData', USER_DATA_DECISION.dir)
} catch (err) {
  console.error(`[userdata] 数据目录切换失败,将使用 Electron 默认目录:${errorText(err)}`)
}

{
  const d = USER_DATA_DECISION
  const effective = app.getPath('userData')
  if (d.reason === 'legacy-exists') {
    // 硬约束(零丢失)要求的日志标注
    const hint = d.canMigrate
      ? `;可在设置中迁移到新目录「${NEW_USER_DATA_DIR_NAME}」`
      : `;新目录已存在,未提供迁移`
    console.log(
      `[userdata] 沿用既有数据目录:${effective}(改名前的「${LEGACY_USER_DATA_DIR_NAME}」目录,` +
        `书库/设置/账本原样不动${hint})`
    )
  } else if (d.reason === 'migrated') {
    console.log(`[userdata] 使用已迁移的数据目录:${effective}(旧目录已备份保留)`)
  } else if (d.reason === 'new-exists') {
    console.log(`[userdata] 使用数据目录:${effective}(新目录)`)
  } else {
    console.log(`[userdata] 首次安装,使用数据目录:${effective}`)
  }
  if (effective !== d.dir) {
    console.error(`[userdata] 实际生效目录与决定的目录不一致:期望 ${d.dir},实际 ${effective}`)
  }
}

/** 数据目录现状(IPC `app:dataDirInfo`):当前生效目录 + 旧/新目录 + 决策原因 + 是否可迁移。 */
export function currentDataDirInfo(): UserDataDirInfo {
  // 每次现取:迁移完成 / 用户手工删改目录后,UI 刷新即得到新的事实
  const d = resolveUserDataDir({ appDataDir: app.getPath('appData'), exists: existsSync })
  return {
    currentDir: app.getPath('userData'),
    legacyDir: d.legacyDir,
    newDir: d.newDir,
    reason: d.reason,
    canMigrate: d.canMigrate,
    legacyExists: d.legacyExists
  }
}

/**
 * 一次性迁移到新目录(IPC `app:migrateData`):复制 → 校验 → 旧目录改名为 `.bak-{ts}`。
 * 编排全部在 ./userdata.migrateUserDataToNewDir(可单测、失败回滚),这里只加三件 Electron 侧的事:
 *   ① **迁移期间进入写保护静默期**(migrationGate):编排在复制前 begin、成功/失败/抛错都在 finally
 *      里 release —— 期间一切写类 IPC 被中文拒绝(见 migrationGate.ts 文件头,评审 P1);
 *   ② 迁移成功后**立刻**把本进程的 userData/sessionData 指到新目录 —— 否则"迁移完成 → 用户重启"
 *      之间写的章节会落回旧路径而丢失(见 userdata.ts 文件头 (b));
 *   ③ 中文日志:进入静默期、成功(新目录与备份路径)、失败(原因;旧目录仍原样)各记一条。
 * 迁移成功后需要用户**重启应用**才完全切换(Chromium 的会话/缓存目录在 ready 后改不动);
 * 故这里不自动 relaunch —— 用户可能还有未保存的稿子,由 UI 提示重启。
 */
export async function migrateDataToNewDir(): Promise<DataMigrationResult> {
  const d = resolveUserDataDir({ appDataDir: app.getPath('appData'), exists: existsSync })
  if (!d.canMigrate) {
    return {
      ok: false,
      error: d.legacyExists
        ? `目标目录已存在,迁移中止(不覆盖、不合并):${d.newDir}`
        : `没有可迁移的旧数据目录:${d.legacyDir}`
    }
  }

  console.log('[userdata] 迁移开始:进入写保护静默期(迁移期间的保存/备份/发布等写操作会被拒绝)')
  const res = await migrateUserDataToNewDir({ legacyDir: d.legacyDir, newDir: d.newDir })
  if (!res.ok) {
    console.warn(`[userdata] 迁移失败(原数据未改动,已退出写保护):${res.error}`)
    return res
  }

  try {
    app.setPath('userData', res.newDir)
    app.setPath('sessionData', res.newDir)
  } catch (err) {
    console.warn(`[userdata] 迁移完成但本进程写入目标切换失败(请尽快重启):${errorText(err)}`)
  }
  console.log(
    `[userdata] 迁移完成(已退出写保护):数据已迁到 ${res.newDir}(书库 ${res.books} 本,` +
      `settings.json ${res.settingsBytes} 字节已逐字节校验,章节正文抽样与导演侧车已比对);` +
      `旧目录已备份为 ${res.backupDir};请重启应用以完全切换`
  )
  return res
}
