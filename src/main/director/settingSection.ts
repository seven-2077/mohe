// 角色/世界观档案的「设定源组装」共享模块(M3 Task 1 ① 抽取)。
//
// 为什么抽出来:档案自 M2b Task 3 起是写正文/章纲的权威设定源,而 M3 又要求一致性检查
// (quality/consistency)也把档案并入设定源。若两处各写一遍「读两类档案 → composeSettingSection
// → 算 charNames → 对 plan 人物卡同名去重」,口径迟早漂移(截断上限、名字序、空正文跳过、
// 去重条件)。故把这两件事收敛到本文件:
//   - collectSettingInjection:读 角色/ 与 世界观/ 档案 → composeSettingSection 注入文本 +
//     会被注入的角色名集合(charNames);
//   - dedupePlanCharacters:plan 人物卡按 charNames 同名去重(档案优先的单一事实来源)。
// director/engine(outline/write)与 quality/consistency(一致性检查)共用同一实现。
//
// 约束:纯 Node fs(经 domain/settingstore 的 listSettings)+ 纯函数;禁 Electron、无网络。
import { composeSettingSection, listSettings } from '../domain/settingstore'
import type { SettingInfo } from '../../shared/types'
import type { PlanDoc } from './planfiles'

/**
 * 一次设定源读盘的结果(write/outline 与一致性检查共用的注入输入)。
 */
export interface SettingInjection {
  /** 注入文本(composeSettingSection 口径:按名字序、跳过空正文、每类 ≤ 1500 字);无可注入档案 → '' */
  text: string
  /**
   * 会被注入(档案正文非空、确实进了 text)的角色名;供 dedupePlanCharacters 对 plan
   * 人物卡做同名去重。空正文文件不进注入、也不在此列(其人物卡应原样保留)。
   */
  charNames: string[]
  /** 角色类档案(原始列表,便于调用方查看/测试;listSettings 已按名字序) */
  chars: SettingInfo[]
  /** 世界观类档案(原始列表) */
  worlds: SettingInfo[]
}

/**
 * 读一本书的 角色/世界观 档案并组装注入文本 + 角色名集合(engine 与 consistency 的唯一组装点)。
 * 容错口径沿用 listSettings:目录缺失/单个文件读失败 → 该项不存在(不抛错);空书返回
 * { text:'', charNames:[], chars:[], worlds:[] }。
 */
export async function collectSettingInjection(
  root: string,
  bookId: string
): Promise<SettingInjection> {
  const [chars, worlds] = await Promise.all([
    listSettings(root, bookId, 'char'),
    listSettings(root, bookId, 'world')
  ])
  return {
    text: composeSettingSection(chars, worlds),
    charNames: chars.filter((c) => c.body.trim() !== '').map((c) => c.name),
    chars,
    worlds
  }
}

/**
 * 设定注入的同名去重策略(角色档案优先于 plan 人物卡,写死并文档化):
 * outline 阶段会把「全书规划(renderPlanSummary 含 人物卡:姓名——定位,性格…)」与新增的
 * 【书中设定·角色】档案同时渲染进消息;若某人物已存在 角色/<姓名>.md 且档案正文非空
 * (即确实会被注入),则剔除其 plan 人物卡那一行 —— 同一人物只保留更详尽、用户可编辑的档案版,
 * 避免「卡片摘要 + 档案全文」双份出现且互相不一致;无档案文件的人物卡原样保留。
 * write 阶段本就不渲染全书规划(无人物卡),故无需去重,档案整体注入。
 * 一致性检查(quality/consistency)同理:去重后的 plan 人物卡与档案段同时进入 user 提示词,
 * 报告里不会因同一人物出现两处互相矛盾的描述而误报。
 * 返回新 PlanDoc;人物未变化时返回原引用(零拷贝)。
 */
export function dedupePlanCharacters(plan: PlanDoc, charNames: ReadonlySet<string>): PlanDoc {
  if (charNames.size === 0) return plan
  const kept = plan.人物.filter((c) => !charNames.has(c.姓名.trim()))
  return kept.length === plan.人物.length ? plan : { ...plan, 人物: kept }
}
