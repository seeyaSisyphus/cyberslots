/**
 * openTargetIcons — 「用外部程序打开」的官方彩色品牌图标（桌面端唯一真源）。
 *
 * 此前同一个「用外部程序打开」在两处长成两副样子：右侧 rail / 侧栏 ⋯ 菜单
 * （OpenInRail.OpenInList）用彩色品牌图标，文件预览菜单（FilePreview.OpenInMenu）
 * 却用 lucide 单色线稿；且 Git Bash 用的是通用 Git 红标。本模块把图标与目标清单
 * 收敛到一处，两个入口共用，杜绝再次漂移。
 *
 * 图标来源（均为官方图形，非臆造）：
 * - VS Code：官方蓝领结（Simple Icons，CC0）。
 * - 文件管理器：Windows 资源管理器黄蓝文件夹立体造型。
 * - Git Bash：**Git for Windows 官方四色菱形**（红/蓝/绿/黄四象限 + 白色分支字形
 *   镂空）。注意：通用 Git 的红色标并不是 Git Bash 的图标，真实图标是四色菱形。
 * - Terminal：Windows Terminal 官方深灰窗口（三段式标题栏）+ >_ 提示符。
 *
 * 配色口径：品牌图形一律用官方固定色（浅深两模式均可辨识），不随主题墨色变化；
 * 与 fileBrandLogos 的品牌 logo 策略同源（品牌固定色不受「只用主题语义色板」约束）。
 */

import { useId, type ComponentType } from 'react';

import type { OpenerId, OpenTarget } from '@shared/ipc';

export type OpenerIconComponent = ComponentType<{ size?: number; className?: string }>;

/** 官方 VS Code 经典蓝领结图标（识别度极高）。 */
export function VsCodeIcon({ size = 15, className = '' }: { size?: number; className?: string }): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className={className}>
      <path
        d="M23.15 2.587L18.21.21a1.494 1.494 0 0 0-1.705.29l-9.46 8.63-4.12-3.128a.999.999 0 0 0-1.276.057L.327 7.261A1 1 0 0 0 .326 8.74L3.899 12 .326 15.26a1 1 0 0 0 .001 1.479L1.65 17.94a.999.999 0 0 0 1.276.057l4.12-3.128 9.46 8.63a1.492 1.492 0 0 0 1.704.29l4.94-2.377A1.5 1.5 0 0 0 24 20.06V3.939a1.5 1.5 0 0 0-.85-1.352zm-5.146 14.861L10.826 12l7.178-5.448v10.896z"
        fill="#007ACC"
      />
    </svg>
  );
}

/** 经典 Windows 文件资源管理器图标（黄蓝双层文件夹立体造型，区分于普通的纯线稿文件夹）。 */
export function ExplorerIcon({ size = 15, className = '' }: { size?: number; className?: string }): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className={className} fill="none">
      <path
        d="M2.5 5.5A1.5 1.5 0 0 1 4 4h4.379a1.5 1.5 0 0 1 1.06.44l1.622 1.62a1.5 1.5 0 0 0 1.06.44H20a1.5 1.5 0 0 1 1.5 1.5v2H2.5v-4.5z"
        fill="#FFA000"
      />
      <rect x="5" y="6.5" width="14" height="6.5" rx="1" fill="#00A4EF" opacity="0.9" />
      <path
        d="M2 10h20l-1.6 9.6a1.5 1.5 0 0 1-1.48 1.25H5.08a1.5 1.5 0 0 1-1.48-1.25L2 10z"
        fill="#FFCA28"
      />
    </svg>
  );
}

/**
 * Git for Windows 官方图标：四色菱形（红顶 / 蓝左 / 绿右 / 黄底），象限之间与
 * 分支字形均为透明镂空 —— 故用 <mask> 挖空而不是叠白线（白线在暗色皮肤上会变成
 * 突兀的亮条，且浅色皮肤下又与白底糊在一起）。
 *
 * 几何按官方 256px 图标逐像素量得（比例 24/256 换算到 24 视口）：
 * - 四个象限是以 (12,6)/(6,12)/(18,12)/(12,18) 为中心的 45° 旋转正方形，
 *   外顶点即菱形四顶点 (12,0)/(24,12)/(12,24)/(0,12)；
 * - 象限之间沿两条对角线留缝（实测垂直宽 ~0.86）；
 * - 分支字形 = 主干（x=12，y 7.13→17.06，宽 1.5）+ 三个节点圆（r 1.8，
 *   分别在上/下/右端）+ 左上斜线（(8.4,3.5)→(17,12)，宽 1.46），
 *   斜线左上端由菱形边自然裁断。
 */
export function GitBashIcon({ size = 15, className = '' }: { size?: number; className?: string }): JSX.Element {
  // 掩膜 id 逐实例唯一：同一菜单里该图标会出现多次（多文件夹 × 多工具），
  // 重复 id 会让后续实例全部解析到第一个 <mask>（内容相同渲染无碍，但属脏 DOM）。
  const maskId = `open-in-gitbash-${useId().replace(/:/g, '')}`;
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className={className}>
      <defs>
        <mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
          <rect width="24" height="24" fill="#fff" />
          <g fill="#000" stroke="#000">
            {/* 象限之间的透明分隔缝（沿菱形两条对角线） */}
            <path d="M6 6L18 18" fill="none" strokeWidth="0.86" />
            <path d="M18 6L6 18" fill="none" strokeWidth="0.86" />
            {/* 分支字形：斜线 + 主干 + 上/下/右三节点 */}
            <path d="M8.4 3.5L17 12" fill="none" strokeWidth="1.46" />
            <path d="M12 7.13V17.06" fill="none" strokeWidth="1.5" />
            <circle cx="12" cy="7.13" r="1.8" stroke="none" />
            <circle cx="12" cy="17.06" r="1.8" stroke="none" />
            <circle cx="17" cy="12" r="1.8" stroke="none" />
          </g>
        </mask>
      </defs>
      {/* 四色象限 —— 色值取自官方 256px 原图实测 */}
      <g mask={`url(#${maskId})`}>
        <path d="M12 0L18 6L12 12L6 6Z" fill="#FF8080" />
        <path d="M0 12L6 6L12 12L6 18Z" fill="#80B3FF" />
        <path d="M12 12L18 6L24 12L18 18Z" fill="#8DD35F" />
        <path d="M6 18L12 12L18 18L12 24Z" fill="#FFE680" />
      </g>
    </svg>
  );
}

/**
 * Windows Terminal 官方图标：深灰机身 + 三段式标题栏（#CCCCCC / #999999 / #666666）
 * + 浅色 >_ 提示符。官方 SVG 是 48 视口带渐变与投影滤镜，此处按 24 视口收敛为
 * 无滤镜纯色版（15~16px 渲染下滤镜不可见，纯色反而更锐利）。
 */
export function TerminalIcon({ size = 15, className = '' }: { size?: number; className?: string }): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className={className}>
      {/* 机身（官方 #333→#4D4D4D 渐变取中值） */}
      <path
        d="M1.2 3h21.6c.66 0 1.2.54 1.2 1.2v15.6c0 .66-.54 1.2-1.2 1.2H1.2A1.2 1.2 0 0 1 0 19.8V4.2C0 3.54.54 3 1.2 3Z"
        fill="#3F3F3F"
      />
      {/* 三段式标题栏（官方配色） */}
      <path d="M0 4.2C0 3.54.54 3 1.2 3H8v3.5H0V4.2Z" fill="#CCCCCC" />
      <path d="M8 3h8v3.5H8V3Z" fill="#999999" />
      <path d="M16 3h6.8c.66 0 1.2.54 1.2 1.2v2.3H16V3Z" fill="#666666" />
      {/* 提示符 >_ */}
      <path d="M3 8.45 7.55 13 3 17.5" fill="none" stroke="#E6E6E6" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      <rect x="11.5" y="15.9" width="9" height="2.4" rx="1" fill="#E6E6E6" />
    </svg>
  );
}

/** 打开目标（含真实彩色品牌图标）。显示名走 i18n（fileManager / openInTerminal）。 */
export const OPEN_TARGETS = [
  { id: 'vscode' as const, labelKey: null, label: 'VS Code', icon: VsCodeIcon },
  { id: 'explorer' as const, labelKey: 'fileManager' as const, label: '', icon: ExplorerIcon },
  { id: 'gitbash' as const, labelKey: null, label: 'Git Bash', icon: GitBashIcon },
  { id: 'wt' as const, labelKey: 'openInTerminal' as const, label: '', icon: TerminalIcon },
] satisfies Array<{
  id: OpenTarget;
  labelKey: 'fileManager' | 'openInTerminal' | null;
  label: string;
  icon: OpenerIconComponent;
}>;

/** explorer/wt 系统自带、无需检测；其余（OpenerId）按本机可用性过滤。 */
export function needsDetect(id: OpenTarget): id is OpenerId {
  return id === 'vscode' || id === 'cursor' || id === 'gitbash';
}
