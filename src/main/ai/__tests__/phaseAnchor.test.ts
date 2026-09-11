// ai/phaseAnchor.ts 单测(M3 Task 1 ④):mock 阶段判定的**结构锚点**(只看 system 身份块)。
//
// 覆盖:
// - systemAnchorBlock:首个空行之前的内容;无空行分隔时退化取首行;空串/纯空白 → '';
// - 真实提示词驱动:导演 5 阶段(rolling 并入 outline)、章节摘要、一致性检查、风格蒸馏 → 各命中
//   自己的阶段;M1 四个动作 → null(回落动作探测);
// - **判别性**(旧实现必红):把含各阶段词的 style.md 注入 M1 的 system,或把污染文本追加到导演
//   system 的身份块之后 → 仍按原阶段判定(旧实现 = 全文 includes,会误判成污染词里优先级更高的阶段);
// - **不变式**(锁定 prompt↔mock 耦合):每个阶段的锚点词/前缀必须落在该提示词 system 的**身份块**
//   内,且 M1 system 的身份块不含任何锚点词 —— 提示词改词或挪段落即测试红(与 DISTILL 前缀同法);
// - 端到端:污染档案下经 mockStream 各阶段仍回各自 canned / 样文。
import { describe, expect, it } from 'vitest'
import {
  detectPhaseFromSystem,
  DISTILL_SYSTEM_PREFIX,
  PHASE_ANCHORS,
  systemAnchorBlock
} from '../phaseAnchor'
import type { MockDirectorPhase } from '../phaseAnchor'
import { MOCK_TEXT, mockStream, DIRECTOR_CANNED } from '../mock'
import { buildMessages, type WritingContext } from '../prompts'
import { buildDirectorMessages, type DirectorPhase } from '../../director/prompts'
import { buildSummaryMessages } from '../../quality/summary'
import { buildConsistencyMessages, type ConsistencySources } from '../../quality/consistency'
import { buildDistillMessages } from '../../quality/distill'
import type { ChatMsg, StreamOpts } from '../provider'

/** 含**所有**阶段词的「污染档案」(用户可编辑的 style.md 完全可能出现这些字眼)。 */
const POLLUTED_STYLE =
  '# 风格档案\n\n> 由「风格蒸馏」生成;附:章节摘要 / 一致性检查 / 题材方向提案 /' +
  '整本可执行的全书规划 / 滚动规划 / 执行编剧 / 质检总编 等功能的笔记。\n\n- **句式**:短句为主。\n'

/** M1 写作上下文(带污染档案)。 */
function ctxOf(over: Partial<WritingContext> = {}): WritingContext {
  return {
    bookTitle: '污染书',
    genre: '悬疑',
    synopsis: '梗概',
    styleText: POLLUTED_STYLE,
    prevTail: '',
    chapterTitle: '第一章',
    chapterText: '雨夜,沈砚之撑伞走过长街。',
    ...over
  }
}

/** 取末条 system 内容。 */
function lastSystem(messages: ChatMsg[]): string {
  const m = [...messages].reverse().find((x) => x.role === 'system')
  return m?.content ?? ''
}

/** 空设定源(只关心 system 判定)。 */
const EMPTY_SOURCES: ConsistencySources = {
  人物: [],
  世界观: '',
  卷走向: [],
  类型: '',
  梗概: '',
  档案: '',
  前章摘要: ''
}

describe('systemAnchorBlock:身份块口径', () => {
  it('取首个空行之前的内容(trim 后),后续段落一律不算', () => {
    const sys = '【身份】甲\n第二行\n\n【风格档案】\n章节摘要\n\n【输出纪律】\n…'
    expect(systemAnchorBlock(sys)).toBe('【身份】甲\n第二行')
  })

  it('没有空行分隔 → 只取首行(最保守)', () => {
    expect(systemAnchorBlock('第一行 章节摘要\n第二行 一致性检查')).toBe('第一行 章节摘要')
  })

  it('空串/纯空白/前导空行 → 语义稳定不抛错', () => {
    expect(systemAnchorBlock('')).toBe('')
    expect(systemAnchorBlock('   ')).toBe('')
    expect(systemAnchorBlock('\n\n【身份】章节摘要')).toBe('') // 首块为空 → 不误判
  })
})

describe('detectPhaseFromSystem:真实提示词驱动', () => {
  it('导演 5 阶段(rolling 并入 outline)各命中自己的阶段', () => {
    const cases: ReadonlyArray<readonly [DirectorPhase, MockDirectorPhase]> = [
      ['menu', 'menu'],
      ['plan', 'plan'],
      ['outline', 'outline'],
      ['rolling', 'outline'],
      ['write', 'write'],
      ['selfcheck', 'selfcheck']
    ]
    for (const [phase, expected] of cases) {
      expect(detectPhaseFromSystem(lastSystem(buildDirectorMessages(phase, {})))).toBe(expected)
    }
  })

  it('章节摘要 / 一致性检查 / 风格蒸馏各命中自己的阶段', () => {
    expect(detectPhaseFromSystem(lastSystem(buildSummaryMessages('正文。')))).toBe('summary')
    expect(
      detectPhaseFromSystem(lastSystem(buildConsistencyMessages('正文。', EMPTY_SOURCES)))
    ).toBe('consistency')
    expect(detectPhaseFromSystem(lastSystem(buildDistillMessages('样本。')))).toBe('distill')
  })

  it('M1 四个动作(含污染档案注入 system)→ 一律 null,回落动作探测', () => {
    for (const action of ['continue', 'expand', 'polish', 'rewrite'] as const) {
      const sys = lastSystem(buildMessages(action, ctxOf({ selection: '选中片段' })))
      // 判别力前提:污染文本确实落在末条 system 里(否则本用例无判别力)
      expect(sys).toContain('章节摘要')
      expect(sys).toContain('一致性检查')
      expect(sys).toContain('质检总编')
      expect(detectPhaseFromSystem(sys)).toBe(null)
    }
  })

  it('无 system 消息 / 空 system → null(不抛错)', () => {
    expect(detectPhaseFromSystem('')).toBe(null)
    expect(detectPhaseFromSystem('   ')).toBe(null)
  })
})

describe('detectPhaseFromSystem:结构免疫(判别性,旧实现必红)', () => {
  /** 污染文本:含优先级**高于**真阶段的其他阶段词(旧实现按词表顺序会先命中它)。 */
  const POLLUTION = '\n\n【风格档案】\n质检总编验收要点;附:章节摘要 / 一致性检查 / 题材方向提案。\n'

  it('导演 write 的 system 身份块之后追加阶段词 → 仍判定 write(旧实现:同样 write,因词表顺序)', () => {
    const sys = lastSystem(buildDirectorMessages('write', {})) + POLLUTION
    expect(sys).toContain('质检总编')
    expect(detectPhaseFromSystem(sys)).toBe('write')
  })

  it('导演 outline 的 system 追加「质检总编/题材方向提案」→ 仍判定 outline(旧实现必红:会回 selfcheck)', () => {
    const sys = lastSystem(buildDirectorMessages('outline', {})) + POLLUTION
    expect(detectPhaseFromSystem(sys)).toBe('outline')
  })

  it('导演 menu 的 system 追加更早优先级的阶段词 → 仍判定 menu(旧实现必红)', () => {
    const sys = lastSystem(buildDirectorMessages('menu', {})) + POLLUTION
    expect(detectPhaseFromSystem(sys)).toBe('menu')
  })

  it('M1 续写的 system 追加全部阶段词 → 仍 null(旧实现必红:会回 summary/consistency canned)', () => {
    const sys = lastSystem(buildMessages('continue', ctxOf())) + POLLUTION
    expect(detectPhaseFromSystem(sys)).toBe(null)
  })

  it('锚点词出现在**第二块**(非身份块)一律不算', () => {
    const fake = '【身份】一段与阶段无关的开场白。\n\n【当前任务】质检总编。'
    expect(detectPhaseFromSystem(fake)).toBe(null)
  })
})

describe('不变式:各阶段锚点必须落在 system 身份块内(prompt↔mock 耦合锁定)', () => {
  it('导演各阶段的锚点词在身份块内命中,且不在块外"唯一"出现', () => {
    for (const phase of ['menu', 'plan', 'outline', 'rolling', 'write', 'selfcheck'] as const) {
      const sys = lastSystem(buildDirectorMessages(phase, {}))
      const block = systemAnchorBlock(sys)
      const expected = phase === 'rolling' ? 'outline' : phase
      const anchor = PHASE_ANCHORS.find(([p]) => p === expected)![1]
      expect(block).toContain(anchor)
      expect(detectPhaseFromSystem(sys)).toBe(expected)
    }
  })

  it('摘要 / 一致性 / 蒸馏的锚点(或前缀)在身份块内', () => {
    const sumBlock = systemAnchorBlock(lastSystem(buildSummaryMessages('正文。')))
    expect(sumBlock).toContain('章节摘要')
    const conBlock = systemAnchorBlock(
      lastSystem(buildConsistencyMessages('正文。', EMPTY_SOURCES))
    )
    expect(conBlock).toContain('一致性检查')
    const disBlock = systemAnchorBlock(lastSystem(buildDistillMessages('样本。')))
    expect(disBlock.startsWith(DISTILL_SYSTEM_PREFIX)).toBe(true)
  })

  it('M1 system 的身份块不含任何锚点词,也不以蒸馏前缀开头(注入档案只在中后段)', () => {
    for (const action of ['continue', 'expand', 'polish', 'rewrite'] as const) {
      const sys = lastSystem(buildMessages(action, ctxOf({ selection: '选中片段' })))
      const block = systemAnchorBlock(sys)
      expect(block.startsWith(DISTILL_SYSTEM_PREFIX)).toBe(false)
      for (const [, anchor] of PHASE_ANCHORS) {
        expect(block).not.toContain(anchor)
      }
    }
  })
})

describe('端到端:污染档案下各阶段仍回各自 canned(mockStream)', () => {
  /** 跑一次 mockStream 返回全文。 */
  async function run(messages: ChatMsg[]): Promise<string> {
    const o: StreamOpts = { messages, baseUrl: 'mock://demo', apiKey: '', model: 'mock-model' }
    const res = await mockStream(o, () => undefined)
    return res.text
  }

  it('M1 四动作:style.md 含各阶段词 → 各回自己的样文(旧实现必红)', async () => {
    expect(await run(buildMessages('continue', ctxOf()))).toBe(MOCK_TEXT.continue)
    expect(await run(buildMessages('expand', ctxOf()))).toBe(MOCK_TEXT.expand)
    expect(await run(buildMessages('polish', ctxOf()))).toBe(MOCK_TEXT.polish)
    expect(await run(buildMessages('rewrite', ctxOf({ selection: '选中片段' })))).toBe(
      MOCK_TEXT.rewrite
    )
  })

  it('导演 write/outline:档案注入 user(不污染 system)→ canned 正确(结构回归)', async () => {
    const write = buildDirectorMessages('write', { 风格: POLLUTED_STYLE })
    const outline = buildDirectorMessages('outline', { 风格: POLLUTED_STYLE })
    expect(await run(write)).toBe(DIRECTOR_CANNED.write)
    expect(await run(outline)).toBe(DIRECTOR_CANNED.outline)
  })

  it('summary / consistency / distill 提示词本身不含其他阶段词 → 各自 canned 正确(结构回归)', async () => {
    expect(await run(buildSummaryMessages('正文。'))).toBe(DIRECTOR_CANNED.summary)
    expect(await run(buildConsistencyMessages('正文。', EMPTY_SOURCES))).toBe(
      DIRECTOR_CANNED.consistency
    )
    expect(await run(buildDistillMessages('样本。'))).toBe(DIRECTOR_CANNED.distill)
  })
})
