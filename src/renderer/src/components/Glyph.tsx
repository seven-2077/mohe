// 工业风统一图标集(终末地风格 recipes §20):自绘 24×24 路径,1.6px 方形线帽,单色描边。
// 取代顶栏等处混用的 emoji(🚀💾✎🔍⚙)——emoji 跨系统渲染不一致,且违反单强调色体系。
// 路径均来自 endfield-style skill 验证过的 12 glyph 集,这里按动作语义挑选。
const PATHS: Record<string, string> = {
  /** 发布/发送:右上箭头 */
  arrow: 'M4 18 H18 V6 M12 12 L18 6 M14 6 H18 V10',
  /** 备份/存档:方括号容器 */
  bracket: 'M8 4 H4 V20 H8 M16 4 H20 V20 H16',
  /** 搜索/定位:十字准星 */
  crosshair: 'M12 3 V8 M12 16 V21 M3 12 H8 M16 12 H21 M6 6 L18 18 M18 6 L6 18',
  /** 编辑/写作:笔尖 */
  nib: 'M7 5 H17 L13 15 H11 Z M11.5 5 V14 M10 18 H14 V21 H10 Z',
  /** 设置/配置:节点连接 */
  nodes: 'M5 6 H11 V12 H5 Z M15 10 H21 V16 H15 Z M11 9 H15 M18 16 V20 H8 V17',
  /** 风格/文风:流动笔触 */
  wave: 'M2 14 C5 6 8 6 11 12 C14 18 17 18 22 10',
  /** 更多/展开:双箭头 */
  chevron: 'M9 5 L15 12 L9 19 M15 5 L21 12 L15 19'
}

export type GlyphName = keyof typeof PATHS

interface GlyphProps {
  name: GlyphName
  /** 渲染像素尺寸(默认 14,顶栏按钮用) */
  size?: number
}

/** 统一工业 glyph:描边色继承当前文字色,stroke-width 固定 1.6,线帽方形。 */
export function Glyph({ name, size = 14 }: GlyphProps): React.JSX.Element {
  return (
    <svg
      className="ef-glyph"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
    >
      <path d={PATHS[name]} />
    </svg>
  )
}
