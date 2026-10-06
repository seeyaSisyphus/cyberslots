/**
 * TowerGlyph — 塔（Tower）的图标字形（12–13px）。
 *
 * 为什么不用 lucide 的 `TowerControl`：它在 12px 下细节糊成一团（桁架 + 天线 +
 * 底座挤在 24 单位网格里）。本字形按 12 单位网格重画，只保留三个可辨特征 ——
 * 两条外斜腿 + 中柱、一道横向拉杆、顶部两道扩散信号弧（对应「控制塔调度多个
 * agent」的语义）。与 brand 的星芒同族：几何、对称、小尺寸下仍可辨。
 *
 * 桌面 `Composer.TowerToggle` 与 `TowerRail` 共用同一字形，避免两处画两个版本。
 */

export default function TowerGlyph({ size = 12 }: { size?: number }): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 12 12" fill="none" aria-hidden>
      {/* 塔身：两条外斜腿 + 中柱 */}
      <path
        d="M2.6 10.4 4.9 4.2M9.4 10.4 7.1 4.2M6 10.4V4.4"
        stroke="currentColor"
        strokeWidth="1.1"
        strokeLinecap="round"
      />
      {/* 横向拉杆 */}
      <path d="M3.9 7.4h4.2" stroke="currentColor" strokeWidth="1" strokeLinecap="round" />
      {/* 顶部信号弧（两道，向外扩散 = 广播 / 调度） */}
      <path d="M4.5 2.9a2.1 2.1 0 0 1 3 0" stroke="currentColor" strokeWidth="1" strokeLinecap="round" />
      <path
        d="M3.3 1.7a3.9 3.9 0 0 1 5.4 0"
        stroke="currentColor"
        strokeWidth="1"
        strokeLinecap="round"
        opacity="0.55"
      />
    </svg>
  );
}
