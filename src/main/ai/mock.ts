// Mock Provider(Task 9 / M1.5 Task 5):baseUrl 以 mock:// 开头时,不走网络、由本模块产出假流式文本。
//
// 用途(M1 收尾验收 + M1.5 导演冒烟):
// - 无需任何真实 API Key 即可端到端冒烟(流式/采纳/放弃/取消 + 导演整本流水线)与 UI 演示;
// - runner 在 provider 解析后判断 isMockUrl(baseUrl) → 用 mockStream 取代 io.streamChat;
//   导演引擎(engine.ts)在 chatText 内按同一规则分流 mock://;testConnection 对 mock:// 直连成功。
//
// 约束(计划 Global Constraints):纯 TS,不 import Electron / node:*;无网络;定时器即 setTimeout。
//
// 设计说明:
// - 动作探测(优先,系统文本优先):从 o.messages 末条 system 的**身份块**(首个空行之前的内容;
//   见 ai/phaseAnchor 的「结构锚点口径」)探测阶段锚点(engine/prompts 的 buildSystem 各阶段
//   【当前任务】行:题材方向提案/整本可执行的全书规划/滚动规划/执行编剧/质检总编,quality/summary
//   的「章节摘要」、quality/consistency 的「一致性检查」、quality/distill 的身份行前缀)。
//   命中 → 返回该阶段的 canned JSON(菜单 2 张卡/PlanDoc 1 卷 2 人物/ChapterPlan 节拍 2 标题候选 3/
//   自检通过/摘要结构化 JSON/一致性分级问题 JSON)或一段 200-300 字正文;
//   M1 提示词的身份块不含这些锚点词、且被注入的 style.md 只落在 system 的中后段
//   → 天然不误判(旧实现扫全文 includes,档案含阶段词时会误判;M3 Task 1 ④ 已改为结构锚点)。
// - write 正文差异化(M2c Task 4):write 分支不再逐字回同一段 canned,而是经 mockVariants
//   按末条 user 文本区分——不带章次/版本信号(冷启动第 1 章:无前文衔接、无偏好;style.md
//   默认档案对每章恒在,不算信号)回基准 DIRECTOR_WRITE_TEXT;续章(带【前文衔接】)/换版
//   (带【总编偏好】)按文本哈希从预设段落池组合一版,使 mock 下章节/版本内容可区分。
// - 动作探测(M1 回落):未命中导演阶段时,从末条 user 内容取「【任务】」行(该行由
//   prompts.buildMessages 生成,含且仅含当前动作的关键词:续写/扩写/润色/重写),据此选择样文;
//   取不到任务行则全文探测,仍不中则回落续写样文(不抛错——mock 对任意提示词都要能"写出来")。
// - 流式帧:整篇文本切成若干帧(导演 JSON 阶段恰 2 帧;正文沿用 3-5 帧规则),逐帧经 onChunk
//   输出,帧间 sleep 模拟延迟;延迟前后各查一次 signal.aborted,已取消即抛 name='AbortError'
//   (与真实 fetch 中止同形,runner 的 isAbort 分支会把它收尾为「已取消」);已产出的帧保留。
// - MOCK_TEXT 四篇样文均为数百字的中文正文,续写篇刻意以未解之事收束(章尾钩子感)。
import type { StreamOpts, StreamResult } from './provider'
import {
  detectPhaseFromSystem,
  lastSystemContent,
  lastUserContent,
  type MockDirectorPhase
} from './phaseAnchor'

export type MockAction = 'continue' | 'expand' | 'polish' | 'rewrite'

/**
 * 导演/质检 JSON 阶段(mock:// 下按 system 身份块锚点识别后回 canned 输出)。
 * 类型与判定实现在 ai/phaseAnchor(M3 Task 1 ④ 抽出,供提示词测试共用同一份锚点常量);
 * 此处 re-export 保持既有调用方/测试的 import 路径不变。
 */
export type { MockDirectorPhase } from './phaseAnchor'
export { DISTILL_SYSTEM_PREFIX, PHASE_ANCHORS, systemAnchorBlock } from './phaseAnchor'

/** baseUrl 是否指向内置 mock provider(mock:// 前缀)。 */
export const isMockUrl = (u: string): boolean => u.startsWith('mock://')

/** 每帧之间的模拟延迟(演示节奏;流式可见、整篇 ~0.5-0.6s 完成,便于 UI 停止/观察)。 */
export const MOCK_FRAME_DELAY_MS = 120

// ---- 导演阶段 canned(M1.5 Task 5)------------------------------------------
// 字段对齐 planfiles.PlanDoc / ChapterPlan 与 parse.normalize*;经 engine 全流程可解析入库。

/** 方向提案:恰好 2 张方向卡(键用 Task 4 的「一句话」,parse 亦兼容旧键)。 */
export const DIRECTOR_MENU_JSON = JSON.stringify({
  方向: [
    {
      题材: '星际公路片:师徒驾驶老旧货运飞船在边疆跑短途,货单里藏着不能问的秘密',
      卖点: ['师徒羁绊', '黑色幽默', '旧飞船美学'],
      一句话: '老船长与徒弟接下神秘货单,发现货箱里睡着一个不该存在的人'
    },
    {
      题材: '小镇悬疑:一封匿名信把逃亡多年的记者卷回故乡旧案',
      卖点: ['多线群像', '反转密度'],
      一句话: '旧案卷宗重新打开,镇上每个人都有一段不能说的那一夜'
    }
  ]
})

/** 全书规划:1 卷 3 章 / 2 人物(PlanDoc 全字段到场;卷章数=3 支撑 Task 9 自动档位
 *  冒烟「001 审完 → 全自动连写 002-003 到卷末/完成停」)。 */
export const DIRECTOR_PLAN_JSON = JSON.stringify({
  题材: '星际公路片',
  卖点: ['师徒羁绊', '黑色幽默', '旧飞船美学'],
  世界观:
    '太阳系边疆殖民地,老货运飞船跑短途线路,航道之外是无人监管的暗区,旧时代的信标与残骸漂浮其间。',
  人物: [
    { 姓名: '老吴', 定位: '主角船长', 性格: '嘴硬心软' },
    { 姓名: '小满', 定位: '徒弟', 性格: '机灵莽撞' }
  ],
  卷: [
    {
      标题: '第一卷:上路',
      走向: '接下神秘货单,货箱秘密初显;师徒在暗区边缘第一次面临拆与不拆的抉择',
      章数建议: 3
    }
  ]
})

/** 章纲:节拍 2、标题候选 3(ChapterPlan 全字段到场;sortKey 由引擎保存时回填)。 */
export const DIRECTOR_OUTLINE_JSON = JSON.stringify({
  目的: '小满发现货箱里有动静,师徒决定不声张,绕行暗区去查清货单的来历',
  开头钩子: '深夜,驾驶舱灯光骤暗,货舱深处传来一声不属于金属的闷响',
  节拍: [
    {
      目标: '小满潜入货舱查看',
      障碍: '老吴不许他碰货箱',
      悬念: '箱壁浮现一组会发光的旧日信标编号'
    },
    {
      目标: '师徒决定改道暗区',
      障碍: '燃料只够直航,绕行要多跑三天',
      悬念: '通讯台跳出一段没有署名的倒数文字'
    }
  ],
  情绪: '紧张里透着荒诞',
  章末钩子: '屏幕上的倒计数停在了零,货舱里却安静得像什么都没发生过',
  预计字数: 2000,
  标题候选: ['货箱在动', '会发光的编号', '别拆,里面有个人']
})

/** 自检:直接通过(保持简单;不过场景由 fake 单测覆盖)。 */
export const DIRECTOR_SELFCHECK_JSON = JSON.stringify({ 通过: true, 问题: [], 建议: '' })

/** 章节摘要(M2a Task 2):结构对齐 ChapterSummary(缺 sortKey——归档键由 summarizeChapter 回填);
 *  摘要 ≤300 字;出场人物取既有 canned 世界(老吴/小满)以贴合 mock 正文。 */
export const DIRECTOR_SUMMARY_JSON = JSON.stringify({
  摘要: '小满深夜潜入货舱查看动静,发现箱壁浮现一组会发光的旧日信标编号。老吴赶到后不许他碰货箱,师徒为是否绕行暗区起争执,最终决定改道多跑三天,去查清这份货单的来历。临近暗区时通讯台跳出一段没有署名的倒数文字,货舱里却安静下来,悬念压在了结尾。',
  关键变化: [
    '小满发现货箱里有不明动静,深夜潜入查看',
    '箱壁浮现一组会发光的旧日信标编号',
    '师徒决定绕行暗区,多跑三天查清货单来历',
    '通讯台出现一段没有署名的倒数文字'
  ],
  出场人物: ['老吴', '小满'],
  情绪: '紧张里透着荒诞,收束在悬而未决的悬念上'
})

/** 一致性检查(M2a Task 3):结构对齐 quality/consistency.CIssue——1 条 🟠 时间线问题
 *  (canned 契约:mock:// 下 checkConsistency 应得到恰好 1 条、级别 🟠、类型 时间线 的问题)。 */
export const DIRECTOR_CONSISTENCY_JSON = JSON.stringify({
  问题: [
    {
      级别: '🟠',
      类型: '时间线',
      章节依据: '本章末尾:师徒在通讯台跳出无署名倒计时文字的当夜就逼近暗区边界,货舱随之安静下来',
      设定依据: 'plan.json 卷走向:师徒绕行暗区要多跑三天,倒计时应发生在抵达暗区之前',
      说明: '时间线可能冲突:本章把改道与逼近暗区压缩在同一夜,与卷走向「多跑三天」的行程不一致,建议核对天数表述。'
    }
  ]
})

/** 风格蒸馏(M2b Task 4):结构对齐 quality/distill.normalizeDistillNote —— 提炼 canned 契约:
 *  mock:// 下 distill({样本, chat}) 应归一成功并产出可采纳的草稿(文风要点四字段 + 偏好 + 不适配点)。
 *  内容按 mock 正文默认世界观(老吴/小满的太空货运)给出可执行描述;与样本无关(mock 不做真分析)。 */
export const DIRECTOR_DISTILL_JSON = JSON.stringify({
  文风要点: {
    句式: '短句与中句交错推进,动作与场景白描先行;对白多以「谁:话」直陈、不加引号;心理描写克制,少用长定语与解释性复句。',
    用词: '口语化、生活化;多用具象名词(仪表盘、星图、货舱、信标)与准确的动作动词;少成语套话、少华丽形容与网络新词。',
    氛围: '冷冽克制的太空生活流:紧张感靠声响、灯影与沉默的细节累积,荒诞处点到即止,不煽情、不喊口号。',
    禁忌: [
      '大段内心独白与心理分析',
      '排比式抒情与华丽辞藻堆叠',
      '说明文式世界观讲解(设定应化入情节)',
      '同一种紧张手法连续重复(如每段都用警报渲染)'
    ]
  },
  示例改写偏好:
    '把「她心里十分难过」式直陈改为行为与物件细节:写她手上的动作、屋里落下的光与声音,让读者自己读出情绪。',
  不适配点: [
    '样张带「飞船/边疆殖民地」意象,若本书题材与之无关,请删除示例中的具象用词',
    '极度口语化的短句节奏只适合动作与对话场景,抒情/议论段落可适当放宽'
  ]
})

/** 正文样文:200-300 字中文正文(落盘即为此段)。 */
export const DIRECTOR_WRITE_TEXT =
  '夜航灯在驾驶舱里一闪一闪地报着警,老吴没有去看。他盯着星图边缘那条慢慢成形的航线,货舱深处又传来一声闷响,这一次比上一回近得多。小满趴在舱门上听了半晌,回头压着嗓子说:它在挪窝。两人对视,谁都没有先开口。星云从窗外缓缓流过,像一匹被风掀开的旧绸缎。半晌,老吴把烟掐灭,说了句:到了暗区再拆箱。可通讯台忽然亮了,一段没有署名的文字跳上屏幕,只写了一行字:别拆,那里面睡着的,是你们要找的人。小满的手悬在关闭键上方,迟迟没有按下去。船身的报警声更急了,仿佛整艘船都在替他做决定。'

/** 各阶段 canned 全文(帧拼接后 == 本值;write 值为「无上下文的基准正文」,差异化见 mockVariants)。 */
export const DIRECTOR_CANNED: Record<MockDirectorPhase, string> = {
  menu: DIRECTOR_MENU_JSON,
  plan: DIRECTOR_PLAN_JSON,
  outline: DIRECTOR_OUTLINE_JSON,
  selfcheck: DIRECTOR_SELFCHECK_JSON,
  write: DIRECTOR_WRITE_TEXT,
  summary: DIRECTOR_SUMMARY_JSON,
  consistency: DIRECTOR_CONSISTENCY_JSON,
  distill: DIRECTOR_DISTILL_JSON
}

// ---- write 正文差异化(M2c Task 4)-------------------------------------------
// 评审记录:write 阶段对任何请求都回同一段 canned 正文,续章/换一版落盘内容逐字相同,
// 「换版证据」只能靠快照内容标记/计数,不能在 mock 下直接看出换了一版。
// 这里把 write 分支改为按调用上下文产生可区分变体:
// - mock 拿不到 sortKey 原文(write 的 user 消息不含编号段),识别信号取末条 user 文本本身——
//   续章时 write 请求带【前文衔接】(上一章末原文),换版/有反馈时带【总编偏好】(review 每次
//   追加一行);冷启动第 1 章不带二者(style.md 默认档案对每章恒在、不属章次/版本信号,不算);
// - 无 前文衔接/总编偏好 → 回原 canned 正文(幂等:同一请求永远同一结果,引擎 cold-start 冒烟
//   与既有 write 单测的基准正文语义不变);
// - 带任一信号 → 对整条 user 文本做轻量哈希(FNV-1a 32bit),以哈希播种确定性 RNG,逐槽位
//   从预设段落池取段(开篇/发现/决策/章末钩子 各 3 选 1,另按一比特决定是否插入一段过场),
//   拼接为一段自然中文正文:同输入稳定;不同输入大概率落到不同组合(最多 3×3×3×2×3=162 种);
//   只换措辞与段落,不注入「第 n 版/版本」类元标记,正文仍是干净纯文本。

/** user 文本是否携带「章次/版本」上下文信号的判定:命中任一 write 上下文段头即视为「非基准请求」。 */
const WRITE_CTX_RE = /【(?:前文衔接|总编偏好)/

/** 变体槽位候选(每段单独自然成文;用 ASCII 逗号/冒号 + 全角句号,与既有样文一致)。 */
const OPENING_POOL: readonly string[] = [
  '夜航灯在驾驶舱里一闪一闪地报着警,老吴没有去看。他盯着星图边缘那条慢慢成形的航线,货舱深处又传来一声闷响,这一次比上一回近得多。',
  '船尾的警报又响过一轮,橙色的光在驾驶舱里转了小半圈才熄。老吴没有伸手去按,他把目光从舷窗外的星云上收回来,落在仪表盘上。他听得出来,刚才那声闷响不是船体的,是从货舱方向来的。',
  '夜里第二回,老吴是被那声响动叫醒的。他在折叠椅上睁开眼,先竖起耳朵去追声音的来路——闷,沉,隔着一层铁皮,像有什么东西在货舱里翻了个身。星图上,光标停在原地,一动不动。'
]

const DISCOVERY_POOL: readonly string[] = [
  '小满趴在舱门上听了半晌,回头压着嗓子说:它在挪窝。两人对视,谁都没有先开口。',
  '小满蹲在货舱门口,耳朵贴上去听了一会儿,脸上的笑慢慢没了。他退回来,声音压得很低:里头有活气。老吴手里的烟烧到了滤嘴,烫了一下指头,他才把它按熄。',
  '小满去了一趟货舱,回来时脚步比去时轻。他靠着门框说:我没开箱,就听了一耳朵,箱子里有动静,像是什么东西在换姿势。说完他看了老吴一眼,那一眼里什么话都有了。'
]

const DECISION_POOL: readonly string[] = [
  '星云从窗外缓缓流过,像一匹被风掀开的旧绸缎。半晌,老吴把烟掐灭,说了句:到了暗区再拆箱。',
  '暗区的边界在星图上是一条被虫啃过的虚线。老吴盯着它看了很久,最后把烟头按在仪表盘边上,说:绕道。三天油够不够我来算,箱,到了那边再开。',
  '小满以为老吴会骂他多事,可老吴只把星图推到他面前,用指节在暗区边缘重重敲了两下:货不是我们的,可祸是。绕过去,趁天亮前把这段路走完,箱里的东西,等有地方跑再说。'
]

/** 可选过场段(哈希一比特决定是否插入,进一步拉开版本间距)。 */
const EXTRA_POOL: readonly string[] = [
  '货舱的灯不知何时暗了一路,走廊尽头那扇铁门内侧,有人用指甲划下过几道浅痕,字迹新得不像话。小满没有告诉老吴自己数过——从里往外数,一共有七道,像在倒数什么日子。'
]

const HOOK_POOL: readonly string[] = [
  '可通讯台忽然亮了,一段没有署名的文字跳上屏幕,只写了一行字:别拆,那里面睡着的,是你们要找的人。小满的手悬在关闭键上方,迟迟没有按下去。船身的报警声更急了,仿佛整艘船都在替他做决定。',
  '通讯台就在这时亮了,屏幕上没有信号来源,只有一行字静静躺着:别拆,那里面睡着的,是你们要找的人。小满伸出去按关机键的手停在半空。警报一声紧过一声,像整艘船都在替他拿主意。',
  '灯影晃了一下,通讯台自己醒了,一行字从屏幕那头慢慢爬过来,没有署名,只有一句:别拆,那里面睡着的,是你们要找的人。小满的手指搭在电源键上,按不下去。满舱的警报声仿佛已经有了共同的答案,只等他们中的一个先认。'
]

/** 轻量字符串哈希(FNV-1a,32 位,无符号;纯函数,同串恒同值、微小差异全盘翻转)。 */
function hashText(text: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/** 由种子产生确定序列的伪随机数(splitmix32;同种子 → 同序列,保证幂等)。 */
function seededRng(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x9e3779b9) >>> 0
    let z = s
    z = Math.imul(z ^ (z >>> 16), 0x21f0aaad)
    z = Math.imul(z ^ (z >>> 15), 0x735a2d97)
    z = z ^ (z >>> 15)
    return z >>> 0
  }
}

/** 按种子从段落池组合一段自然正文(开篇→发现→决策→[过场]→章末钩子,段落间空行)。 */
function composeWriteVariant(seed: number): string {
  const rng = seededRng(seed)
  const pick = (pool: readonly string[]): string => pool[rng() % pool.length]
  const parts = [pick(OPENING_POOL), pick(DISCOVERY_POOL), pick(DECISION_POOL)]
  if ((rng() & 1) === 1) parts.push(pick(EXTRA_POOL))
  parts.push(pick(HOOK_POOL))
  return parts.join('\n\n')
}

/**
 * 导演 write 阶段的正文变体选择(纯函数;M2c Task 4)。
 * @param userText 末条 user 消息内容(识别信号:续章的【前文衔接】/换版后的【总编偏好】等上下文段)
 * @returns 一段自然中文正文(>100 字,纯文本无元标记):
 *  - 不带章次/版本信号(冷启动第 1 章/同一请求重放;style.md 恒在不算信号)→ 基准正文
 *    DIRECTOR_WRITE_TEXT(幂等,引擎 cold-start 冒烟依赖此语义);
 *  - 带信号 → 按文本哈希在预设段落池组合一版正文,同输入稳定、不同输入大概率不同。
 */
export function mockVariants(userText: string): string {
  const trimmed = userText.trim()
  if (trimmed === '' || !WRITE_CTX_RE.test(trimmed)) return DIRECTOR_WRITE_TEXT
  return composeWriteVariant(hashText(trimmed))
}

/** 四动作样文(数百字中文正文;样文即"模型回包",磁盘采纳后落的就是这些字)。 */
export const MOCK_TEXT: Record<MockAction, string> = {
  continue:
    '夜风从巷口涌进来,吹得旧书店门楣上的风铃一阵乱响。沈砚之收住脚步,回身望去,暖黄的灯光从帘缝间漏出,仿佛有人正候他多时。他推门而入,柜台后空无一人,一盏青瓷灯压在摊开的书页上,墨迹未干,竟写着他的名字。他俯身细看,纸页沙沙作响,灯焰忽然一矮。帘后传来极轻的脚步声,他攥紧袖口问:谁在那里?无人应答。风铃又响一声,这一回,是从书店深处传来的。他快步绕过柜台,后门半掩,门外长街空荡,只有一张纸贴在门板上:明日戌时,码头第三根缆桩。他认得那笔迹——半年前,就是这行字把他引到旧城区,害他平白丢了三个月的清净。他原想烧掉,可指尖沾上的墨色在灯下泛着微微的青光,与寻常墨汁不同。他心头一沉,把纸折好收进内袋,转身要走,却听见柜台下传来一声若有若无的轻响,像是有人用指甲在木板上缓缓划过。他蹲下身,见柜底贴着一张泛黄的旧照,照片上的人穿着他今天的衣服,站在同一扇门前,正冲他微笑。',
  expand:
    '雨斜着落下来,敲在瓦檐上,又顺着凹槽汇成细流,在台阶前积成浅浅的水洼。灯烛被风推得摇晃,光晕在墙上浮沉,照出两个人影:一个坐着,脊背绷直,指节抵在膝上;另一个靠着窗,指间夹着烟,半天没有吸一口。烟灰落下来,被雨声盖住。屋里静得能听见彼此的呼吸,偶尔有一两声远远的汽笛从江边传来,又很快被雨吞没。桌上的茶凉了,杯沿结着一圈水汽,谁都没有先开口的意思。良久,坐着的人动了一下,从怀里摸出半张票根,压在杯底,推向前去。窗边的人低头看了一眼,没有接,只说:天亮前,还来得及后悔。雨没有停的意思。她伸手拨了拨灯芯,火苗窜高了一截,映出桌上那些摊开的旧信。信纸泛黄,边角卷起,墨色深浅不一,看得出写了很久,又改了很多遍。她拿起最上面一封,犹豫片刻,还是放了回去:有些话,说出口就收不回来了。屋里重新安静下来。远处传来第一声鸡鸣,雨势渐歇,天边泛起一层青灰的光。',
  polish:
    '天刚擦亮,街上的雾气还没散尽。他站在屋檐下,肩头落了一层薄霜,呵出的白气在眼前散开又聚拢。门内传来脚步声,他却没有回头。他知道来的人是谁,也知道该说些什么,可话到嘴边,只剩下沉默。雾里有人递过来一把伞,伞柄还带着体温。他接过去,握了握,终究没有道谢,转身走进雾里。身后那扇门轻轻合上,像一声叹息,很快被晨光淹没。他沿着长街一直走,走到桥头才停下,回头望了一眼:雾更浓了,那座房子的轮廓已经模糊,只剩窗里一点灯火,像嵌在雾里的一粒琥珀。他忽然明白,有些人就是这样,只在你生命里停一个早晨,却让你记一辈子。他把伞撑开,发现伞骨上拴着一枚小小的铜铃,风一吹,叮叮作响,清脆得像有人在他耳边说话。他低头看了很久,终究没有把铃解下来,只是把伞收好,继续往桥那头走去。晨光一点点亮起来,雾气退到江面上,身后那座城彻底醒了。',
  rewrite:
    '他推开那扇虚掩的门时,月光恰好从云缝里漏下来,照见满地碎瓷。屋子像是被人翻过:抽屉敞着,书散了一地,椅子的布面被划开一道长口,露出里面发黄的棉絮。他站在原地没有动,目光慢慢扫过每一处,最后落在窗台上那盆被扶正的兰花上。花叶上沾着几滴露水,显然是刚浇过。他蹲下去,指尖在泥土表面捻了捻,土是湿的,却凉得不自然。有人在他之前来过,走得匆忙,却还是记得把花浇好。他直起身,窗外的云又合拢了,屋里重新暗下来,只有他一个人,站在满地狼藉中央,轻轻笑了一下。那笑意很快收住。他走到书桌前,桌角的灰烬还温着,余下一角没烧尽的纸,上面只剩半个字:渡。他把那角纸小心收进怀里,又看了一眼兰花,忽然想起什么,转身朝厨房走去。灶台擦得干净,水缸里却只剩浅浅一层,瓢沿搭着。他舀起半瓢水,想了想,又倒了回去——那人既费心浇了花,便不会再回来取水。他回到堂屋,把倒在地上的椅子扶正,顺手理了理散落的书,像替谁收拾一场仓促的告别。'
}

/** 取末条 user / system 消息内容的两个小工具已抽到 ai/phaseAnchor(与结构锚点判定同处)。 */

/** 从用户提示词探测动作:优先看「【任务】」行(prompts.buildMessages 生成,含且仅含当前动作关键词),
 * 避免把用户【额外要求】里偶发的他动作词误判;取不到任务行则对全文探测。
 * 未命中任何关键词回落 continue(对任意提示词都能产出文本,不抛错)。 */
function detectAction(prompt: string): MockAction {
  const taskLine = prompt.split('\n').find((l) => l.includes('【任务】')) ?? prompt
  if (taskLine.includes('续写')) return 'continue'
  if (taskLine.includes('扩写')) return 'expand'
  if (taskLine.includes('润色')) return 'polish'
  if (taskLine.includes('重写')) return 'rewrite'
  return 'continue'
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 与真实 fetch 中止同形的错误:name='AbortError'(runner 的 isAbort 据此判「已取消」)。 */
function abortError(): Error {
  const err = new Error('The operation was aborted')
  err.name = 'AbortError'
  return err
}

/**
 * 把整篇文本切为 3-5 帧(约每 90 字一帧,clamp 到 [3,5]);帧按字符均分、保证每帧非空。
 * 帧拼接后与原文完全一致(冒烟/采纳写盘不受分帧影响)。
 */
function splitFrames(text: string): string[] {
  const n = Math.min(5, Math.max(3, Math.round(text.length / 90)))
  return splitEven(text, n)
}

/** 均匀切成 n 帧(字符均分、每帧非空;n<=1 或文本过短 → 整篇单帧)。帧拼接即原文。 */
function splitEven(text: string, n: number): string[] {
  if (n <= 1 || text.length <= n) return [text]
  const size = Math.ceil(text.length / n)
  const out: string[] = []
  for (let i = 0; i < n; i++) {
    const start = i * size
    if (start >= text.length) break
    out.push(text.slice(start, Math.min(text.length, start + size)))
  }
  return out.length > 0 ? out : [text]
}

/**
 * 逐帧输出公共循环:帧间 sleep 模拟延迟;signal 已取消(含延迟期间被取消)即抛 AbortError。
 * 帧拼接 == 返回值(调用方可直接整体采纳);已产出的帧保留,与 provider 网络流取消语义一致。
 */
async function streamFrames(
  frames: string[],
  onChunk: (text: string) => void,
  signal?: AbortSignal
): Promise<StreamResult> {
  let text = ''
  for (const frame of frames) {
    if (signal?.aborted) throw abortError() // 上一帧之后、等待期间被取消
    await sleep(MOCK_FRAME_DELAY_MS)
    if (signal?.aborted) throw abortError() // 延迟期间被取消
    text += frame
    onChunk(frame)
  }
  return { text, finishReason: 'stop' }
}

/**
 * Mock 流式:不发任何网络请求。
 * - 导演/质检 JSON 阶段优先:末条 system 的**身份块**命中阶段锚点 → 回该阶段 canned(JSON 阶段
 *   恰 2 帧,正文 200-300 字沿用 3-5 帧),让 mock:// 能驱动导演整本流水线与 M2a 章节摘要/
 *   一致性检查;M3 Task 1 ④ 起锚点只在身份块内匹配,故注入 system 中后段的 style.md 不会误判;
 * - 否则按 M1 动作输出预设样文,分 3-5 帧逐帧经 onChunk 回调;
 * - 帧间 sleep 模拟延迟;signal 已取消(含延迟期间被取消)即抛 AbortError。
 * @param o       请求参数(仅读 messages 判阶段/动作;baseUrl/apiKey/model 均不使用)
 * @param onChunk 每帧增量文本回调
 * @param signal  取消信号(可选)
 * @returns       完整文本与 finishReason='stop'(帧拼接 == 返回值,调用方可整体采纳)
 */
export async function mockStream(
  o: StreamOpts,
  onChunk: (text: string) => void,
  signal?: AbortSignal
): Promise<StreamResult> {
  if (signal?.aborted) throw abortError()
  // 阶段判定走 ai/phaseAnchor 的结构锚点(只看 system 身份块;注入进 system 的档案文本不参与)
  const dirPhase = detectPhaseFromSystem(lastSystemContent(o.messages))
  if (dirPhase !== null) {
    // write 正文按调用上下文差异化(mockVariants:无上下文→基准 canned;带上下文→哈希组合变体);
    // JSON 四阶段仍回各自 canned(菜单/规划/章纲/自检输出必须稳定可解析,不变)。
    const text =
      dirPhase === 'write' ? mockVariants(lastUserContent(o.messages)) : DIRECTOR_CANNED[dirPhase]
    // 分帧按阶段适度:JSON 阶段恰 2 帧(引擎逐段收集,拼接后 parse);正文沿用 3-5 帧节奏
    const frames = dirPhase === 'write' ? splitFrames(text) : splitEven(text, 2)
    return streamFrames(frames, onChunk, signal)
  }
  const full = MOCK_TEXT[detectAction(lastUserContent(o.messages))]
  return streamFrames(splitFrames(full), onChunk, signal)
}
