// 导演规划文件服务:书目录 _plan/ 侧车的纯读写(plan.json / 状态.json / 章纲/<sortKey>.json /
// 摘要/<sortKey>.json / menu.json / 偏好.md)。
// 纯 Node fs/path,禁 Electron;校验归一化见 Task 3,本文件只做读写。
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { MenuCard } from './parse' // 方向卡经 parse 再导出(单一来源 shared/types.ts);type-only,无运行时环
import type {
  ChapterPlan,
  ChapterSummary,
  DirectorState,
  PlanDoc,
  写作档位
} from '../../shared/types'
// 类型单一来源 src/shared/types.ts:本文件仅 import+re-export,
// 保持既有 `import type { ... } from './planfiles'` 调用方路径不变(见 parse/engine/prompts/ipc/测试)。
export type {
  ChapterPlan,
  ChapterSummary,
  DirectorState,
  PlanDoc,
  写作档位
} from '../../shared/types'

// 侧车文件名/目录名的**唯一来源**:数据目录迁移的内容校验(src/main/userdata.ts)复用
// PLAN_DIR / STATE_NAME / PREF_NAME,不再重抄一份字面量(改这里即可,不会两处漂移)。
export const PLAN_DIR = '_plan'
const OUTLINE_DIR = '章纲'
const SUMMARY_DIR = '摘要'
export const STATE_NAME = '状态.json'
export const PREF_NAME = '偏好.md'
const MENU_NAME = 'menu.json'

const DEFAULT_STATE: DirectorState = {
  step: 'idle',
  currentKey: null,
  reviewedKeys: [],
  档位: '每章',
  version: 0
}

function defaultState(): DirectorState {
  return { ...DEFAULT_STATE, reviewedKeys: [...DEFAULT_STATE.reviewedKeys] }
}

/** 档位守卫:仅接受三个合法字面量。 */
export function is写作档位(v: unknown): v is 写作档位 {
  return v === '每章' || v === '每卷' || v === '全自动'
}

function sidecarPath(root: string, bookId: string, ...seg: string[]): string {
  return join(root, bookId, PLAN_DIR, ...seg)
}

async function ensureSidecarDir(root: string, bookId: string, ...seg: string[]): Promise<void> {
  await mkdir(sidecarPath(root, bookId, ...seg), { recursive: true })
}

// 通用底层:容错读(ENOENT / 坏 JSON → fallback)
export async function loadJson<T>(p: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(p, 'utf8')) as T
  } catch {
    return fallback
  }
}

// 通用底层:UTF-8 缩进 JSON 写(父目录由调用方确保)
export async function saveJson(p: string, v: unknown): Promise<void> {
  await writeFile(p, JSON.stringify(v, null, 2), 'utf8')
}

export async function readPlan(root: string, bookId: string): Promise<PlanDoc | null> {
  return loadJson<PlanDoc | null>(sidecarPath(root, bookId, 'plan.json'), null)
}

export async function savePlan(root: string, bookId: string, doc: PlanDoc): Promise<void> {
  await ensureSidecarDir(root, bookId)
  await saveJson(sidecarPath(root, bookId, 'plan.json'), doc)
}

// ---- menu.json(总编圈定的方向卡,generatePlan 的锚点) ----------------------

/** 落盘总编选定的方向卡到 _plan/menu.json(选择文本已归一,与 MenuCard 同形)。 */
export async function saveMenu(root: string, bookId: string, choice: MenuCard): Promise<void> {
  await ensureSidecarDir(root, bookId)
  await saveJson(sidecarPath(root, bookId, MENU_NAME), choice)
}

/** 读回方向卡;未选择/坏 JSON 返回 null。 */
export async function readMenu(root: string, bookId: string): Promise<MenuCard | null> {
  return loadJson<MenuCard | null>(sidecarPath(root, bookId, MENU_NAME), null)
}

export async function readChapterPlan(
  root: string,
  bookId: string,
  sortKey: string
): Promise<ChapterPlan | null> {
  return loadJson<ChapterPlan | null>(
    sidecarPath(root, bookId, OUTLINE_DIR, `${sortKey}.json`),
    null
  )
}

export async function saveChapterPlan(root: string, bookId: string, p: ChapterPlan): Promise<void> {
  await ensureSidecarDir(root, bookId, OUTLINE_DIR)
  await saveJson(sidecarPath(root, bookId, OUTLINE_DIR, `${p.sortKey}.json`), p)
}

// ---- 章节摘要侧车 (_plan/摘要/{sortKey}.json, M2a Task 2) -------------------------

/** 落盘一章的结构化摘要到 _plan/摘要/{sortKey}.json(目录自动建;sortKey 由调用方回填校验)。 */
export async function saveSummary(root: string, bookId: string, s: ChapterSummary): Promise<void> {
  await ensureSidecarDir(root, bookId, SUMMARY_DIR)
  await saveJson(sidecarPath(root, bookId, SUMMARY_DIR, `${s.sortKey}.json`), s)
}

/** 读回某章摘要;该章尚无摘要/坏 JSON 返回 null(与 readChapterPlan 同语义)。 */
export async function readSummary(
  root: string,
  bookId: string,
  sortKey: string
): Promise<ChapterSummary | null> {
  return loadJson<ChapterSummary | null>(
    sidecarPath(root, bookId, SUMMARY_DIR, `${sortKey}.json`),
    null
  )
}

export async function readState(root: string, bookId: string): Promise<DirectorState> {
  const raw = await loadJson<Partial<DirectorState> | null>(
    sidecarPath(root, bookId, STATE_NAME),
    null
  )
  if (raw === null) return defaultState() // 缺失/坏 JSON → 全新默认态
  // 旧版 状态.json(无 reviewedKeys/档位)迁移:只补缺省字段,不动已落盘进度
  const reviewedKeys = Array.isArray(raw.reviewedKeys)
    ? raw.reviewedKeys.filter((k): k is string => typeof k === 'string' && /^[0-9]{3}$/.test(k))
    : []
  return {
    ...DEFAULT_STATE,
    ...raw,
    reviewedKeys,
    档位: is写作档位(raw.档位) ? raw.档位 : DEFAULT_STATE.档位
  }
}

export async function saveState(root: string, bookId: string, s: DirectorState): Promise<void> {
  await ensureSidecarDir(root, bookId)
  // 每次落盘 version+1(单调递增,供断点恢复 / 并发核对)
  await saveJson(sidecarPath(root, bookId, STATE_NAME), { ...s, version: s.version + 1 })
}

// 追加偏好.md 一行 [ISO时间戳] text;每行自含换行,顺序即追加顺序
//
// M2a Task 7 并发修复:append 是「读-改-写」(先 readPreferences 全文、再 writeFile 整文件),
// 并发 append(或 append 与 clearPreferences 交错)会互相覆盖 —— 各自读到旧全文,后写者吞掉
// 先写者的行,或清空后又把旧行「复活」。故偏好读/写全部经模块级 per-book promise 队列串行
// (键 = 偏好.md 路径,两本书互不阻塞;顺序即调用顺序,绝不交错;与 audit.ts per-path 队列同法)。
// 队列元素吞错续行:某次写失败只让该次调用 reject,后续写照常排队(不毒化整条链)。
export async function appendPreference(root: string, bookId: string, text: string): Promise<void> {
  return enqueuePref(root, bookId, async () => {
    await ensureSidecarDir(root, bookId)
    const file = sidecarPath(root, bookId, PREF_NAME)
    // 队内直读(不经公共 readPreferences 的队列——本读-改-写整体已在队内,再排队会自锁)
    const prev = await readPreferencesRaw(file)
    const sep = prev !== '' && !prev.endsWith('\n') ? '\n' : ''
    await writeFile(file, prev + sep + `[${new Date().toISOString()}] ${text}` + '\n', 'utf8')
  })
}

/** 偏好文件原始直读(ENOENT/读失败 → 空串);仅限队内任务与 readPreferences 使用。 */
async function readPreferencesRaw(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8')
  } catch {
    return ''
  }
}

/** 偏好读/写串行队列(per-book,键 = 偏好.md 绝对路径;见 appendPreference 注释)。 */
const prefQueues = new Map<string, Promise<void>>()

/** 把一次偏好文件操作(读/追加/清空)排进 per-book 队列并返回其自身 Promise。 */
function enqueuePref<T>(root: string, bookId: string, task: () => Promise<T>): Promise<T> {
  const file = sidecarPath(root, bookId, PREF_NAME)
  const prev = prefQueues.get(file) ?? Promise.resolve()
  const run = prev.catch(() => undefined).then(task) // 前序失败不影响本次排队
  prefQueues.set(
    file,
    run.then(
      () => undefined,
      () => undefined
    )
  ) // 队列只记「已排完」,错误交由调用方各自的 run 观察
  return run
}

// 返回偏好.md 全文;文件不存在返回空串
// (M2a Task 7:经 per-book 队列 —— 读到的永远是该时刻的已提交内容,不会读到写了一半的文件)
export async function readPreferences(root: string, bookId: string): Promise<string> {
  return enqueuePref(root, bookId, () => readPreferencesRaw(sidecarPath(root, bookId, PREF_NAME)))
}

// 清空偏好.md:写回空串并保留文件(保持文件存在比删除更稳:后续 appendPreference 天然续行,
// 无 ENOENT/目录重建竞态;文件缺失时也幂等创建空文件,不抛错)
// (M2a Task 7:经 per-book 队列 —— 与并发 append 顺序执行,清空后绝不「复活」旧行)
export async function clearPreferences(root: string, bookId: string): Promise<void> {
  return enqueuePref(root, bookId, async () => {
    await ensureSidecarDir(root, bookId)
    await writeFile(sidecarPath(root, bookId, PREF_NAME), '', 'utf8')
  })
}
