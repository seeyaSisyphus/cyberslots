/**
 * conversationSurface — 桌面端全部对话流宿主的能力与几何配置唯一真源。
 *
 * 四类统一对话列（`main` / `sidechat` / `mission-zoom` / `mission-card`）共享
 * `<ConversationColumnShell>` + `<StreamViewport>`；任何能力缺省或特化都必须在此处
 * 以带 `reason` 的声明登记，其余特殊流组件（subagent / race-lane）在豁免清单显式登记。
 * 并发测试会反向扫描所有 `useStickToBottom` 调用方与宿主的直接浮层挂载，防止第 5/6 套私生视口漂移。
 */

import type { ConversationSurfaceState } from './ConversationColumnShell';
import {
  CHAT_CARD_RADIUS_PX,
  CHAT_OUTER_GUTTER_PX,
  COMPOSER_VISUAL_TANGENT_PX,
  MISSION_CARD_CARD_RADIUS_PX,
  MISSION_CARD_HOST_RADIUS_PX,
  MISSION_CARD_OUTER_GUTTER_PX,
  MISSION_ZOOM_CARD_RADIUS_PX,
  MISSION_ZOOM_HOST_RADIUS_PX,
  MISSION_ZOOM_OUTER_GUTTER_PX,
  type ChatColumnMode,
} from '../chatColumnLayout';
import type { ComposerHostMode } from '../composer/composerHostPolicy';

export type PermissionSheetHostMode = 'chat' | 'mission-card';

export type UnifiedConversationSurface = 'main' | 'sidechat' | 'mission-zoom' | 'mission-card';

export type ExemptConversationSurface = 'subagent-inline' | 'subagent-modal' | 'race-lane';

export type ConversationSurface = UnifiedConversationSurface | ExemptConversationSurface;

export type CapabilityToggle<Extra extends object | undefined = undefined> =
  | (Extra extends undefined ? { readonly enabled: true } : { readonly enabled: true } & Extra)
  | { readonly enabled: false; readonly reason: string };

export interface ConcentricGeometry {
  readonly hostRadiusPx: number | null;
  readonly outerGutterPx: number;
  readonly cardRadiusPx: number;
  /** 16px 切点是否适用：null 表示 400px 紧凑网格卡采用自身紧凑边距（px-[18px] / px-1.5），不套用 16px 直线切点。 */
  readonly tangentInsetPx: number | null;
  /** 为 true 时表示大窗显式复用 chat 同款输入盒圆角（rounded-modal 24px），不强求 hostRadius - outerGutter === cardRadius。 */
  readonly matchChatCardRadius?: true;
}

export interface ConversationSurfaceProfile {
  readonly surface: UnifiedConversationSurface;
  readonly hostFile: string;
  readonly columnMode: ChatColumnMode;
  readonly composerHostMode: ComposerHostMode | 'sidechat-exempt';
  readonly permissionHostMode: PermissionSheetHostMode;
  readonly dataChatScroll: boolean;
  readonly scrollerTabIndex: boolean;
  readonly scrollerFocusVisibleRing: boolean;
  readonly scrollerQuiet: boolean;
  /** 是否启用对话列宽命中区（12px）悬停加粗纵向滚动条（`.mc-scroll`），当前启用：main / mission-zoom / mission-card。
   *  sidechat 仍为 4px：窄列命中区占比是独立体验取舍（独立开关，不随 main 联动）。 */
  readonly scrollerHoverExpand: boolean;
  readonly overscrollContain: boolean;
  readonly contentContainerClass: string;
  readonly turnRail: CapabilityToggle<{ readonly compactHit: boolean }>;
  readonly questionPin: CapabilityToggle;
  readonly backToBottom: CapabilityToggle;
  readonly permissionSheet: CapabilityToggle;
  /** 是否启用渐进挂载（按尾部 40 项起步 + 上下双占位按需补挂；避免大历史一次性全挂引发 2s+ 长任务）。 */
  readonly progressiveMount: CapabilityToggle;
  /** 是否允许在宿主列内原地展开 subagent / 工作流明细；紧凑卡禁用后统一走窗口级 ExecTranscriptModalHost。 */
  readonly inlineSubagentDetail: CapabilityToggle;
  readonly concentricGeometry: ConcentricGeometry;
}

export const SURFACE_PROFILES: Record<UnifiedConversationSurface, ConversationSurfaceProfile> = {
  main: {
    surface: 'main',
    hostFile: 'src/renderer/src/components/ChatView.tsx',
    columnMode: 'chat',
    composerHostMode: 'chat',
    permissionHostMode: 'chat',
    dataChatScroll: true,
    scrollerTabIndex: true,
    scrollerFocusVisibleRing: false,
    scrollerQuiet: false,
    scrollerHoverExpand: true,
    overscrollContain: false,
    contentContainerClass: 'flex min-h-full min-w-0 flex-col gap-4 py-6',
    turnRail: { enabled: true, compactHit: false },
    questionPin: { enabled: true },
    backToBottom: { enabled: true },
    permissionSheet: { enabled: true },
    progressiveMount: { enabled: true },
    inlineSubagentDetail: { enabled: true },
    concentricGeometry: {
      hostRadiusPx: null,
      outerGutterPx: CHAT_OUTER_GUTTER_PX,
      cardRadiusPx: CHAT_CARD_RADIUS_PX,
      tangentInsetPx: COMPOSER_VISUAL_TANGENT_PX,
    },
  },
  sidechat: {
    surface: 'sidechat',
    hostFile: 'src/renderer/src/components/SideChatPanel.tsx',
    columnMode: 'chat',
    composerHostMode: 'sidechat-exempt',
    permissionHostMode: 'chat',
    dataChatScroll: false,
    scrollerTabIndex: false,
    scrollerFocusVisibleRing: false,
    scrollerQuiet: false,
    scrollerHoverExpand: false,
    overscrollContain: false,
    contentContainerClass: 'flex min-w-0 flex-col gap-3 py-3 text-[13px]',
    turnRail: { enabled: true, compactHit: false },
    questionPin: { enabled: true },
    backToBottom: { enabled: true },
    permissionSheet: { enabled: true },
    progressiveMount: { enabled: true },
    inlineSubagentDetail: { enabled: true },
    concentricGeometry: {
      hostRadiusPx: null,
      outerGutterPx: CHAT_OUTER_GUTTER_PX,
      cardRadiusPx: CHAT_CARD_RADIUS_PX,
      tangentInsetPx: COMPOSER_VISUAL_TANGENT_PX,
    },
  },
  'mission-zoom': {
    surface: 'mission-zoom',
    hostFile: 'src/renderer/src/components/mission/MissionControlQuickZoom.tsx',
    columnMode: 'mission-zoom',
    composerHostMode: 'mission-zoom',
    permissionHostMode: 'chat',
    dataChatScroll: false,
    scrollerTabIndex: true,
    scrollerFocusVisibleRing: true,
    scrollerQuiet: true,
    scrollerHoverExpand: true,
    overscrollContain: true,
    contentContainerClass: 'flex min-h-full min-w-0 flex-col gap-4 py-6',
    turnRail: { enabled: true, compactHit: true },
    questionPin: { enabled: true },
    backToBottom: { enabled: true },
    permissionSheet: { enabled: true },
    progressiveMount: { enabled: true },
    inlineSubagentDetail: { enabled: true },
    concentricGeometry: {
      hostRadiusPx: MISSION_ZOOM_HOST_RADIUS_PX,
      outerGutterPx: MISSION_ZOOM_OUTER_GUTTER_PX,
      cardRadiusPx: MISSION_ZOOM_CARD_RADIUS_PX,
      tangentInsetPx: COMPOSER_VISUAL_TANGENT_PX,
      matchChatCardRadius: true,
    },
  },
  'mission-card': {
    surface: 'mission-card',
    hostFile: 'src/renderer/src/components/mission/LiveSessionCard.tsx',
    columnMode: 'mission-card',
    composerHostMode: 'mission-card',
    permissionHostMode: 'mission-card',
    dataChatScroll: false,
    scrollerTabIndex: false,
    scrollerFocusVisibleRing: false,
    scrollerQuiet: true,
    scrollerHoverExpand: true,
    overscrollContain: false,
    contentContainerClass: 'flex min-h-full min-w-0 flex-col gap-3',
    turnRail: {
      enabled: false,
      reason: '400px 紧凑实况网格卡默认仅显示最近 2 轮，左缘无刻度留白槽且轮次定位由 Quick Zoom 承担',
    },
    questionPin: {
      enabled: false,
      reason: '400px 紧凑实况网格卡默认仅显示最近 2 轮且顶部用于更早轮次续载胶囊，避免双顶浮层重叠',
    },
    backToBottom: { enabled: true },
    permissionSheet: { enabled: true },
    progressiveMount: {
      enabled: false,
      reason: '400px 紧凑实况网格卡默认按 maxTurns=2 切片并依赖 PrependAnchorGuard 续载更早轮次，无需叠加全量渐进占位',
    },
    inlineSubagentDetail: {
      enabled: false,
      reason: '400px 紧凑实况网格卡高度受限且多层内滚易裁切卡头/关闭入口，subagent 与工作流明细统一走窗口级 ExecTranscriptModalHost 大窗',
    },
    concentricGeometry: {
      hostRadiusPx: MISSION_CARD_HOST_RADIUS_PX,
      outerGutterPx: MISSION_CARD_OUTER_GUTTER_PX,
      cardRadiusPx: MISSION_CARD_CARD_RADIUS_PX,
      tangentInsetPx: null,
    },
  },
};

export const EXEMPT_CONVERSATION_SURFACES: Record<
  ExemptConversationSurface,
  { readonly hostFile: string; readonly reason: string }
> = {
  'subagent-inline': {
    hostFile: 'src/renderer/src/components/stream/TranscriptPane.tsx',
    reason: '子代理内嵌过程流消费 SubagentTranscriptEntry 而非 UnifiedMessage，默认置顶 initialPosition="top" 且无回合刻度与提问胶囊',
  },
  'subagent-modal': {
    hostFile: 'src/renderer/src/components/SubagentTranscript.tsx',
    reason: '子代理过程弹窗复用 TranscriptPane 次级视口展示 SubagentTranscriptEntry，无统一输入框与 PermissionSheet',
  },
  'race-lane': {
    hostFile: 'src/renderer/src/components/race/RaceLane.tsx',
    reason: '赛马泳道使用独立双向对比/并行滚动布局、RaceSteerRail、RaceInterventionDock 与内联审批卡，不属于单一主会话列',
  },
};

/**
 * 生产源码中允许直接调用 `useStickToBottom` 的唯一完整登记表。
 * 并发/架构一致性测试会反向扫描 `src/renderer/src/**` 并核对集合完全一致。
 */
export const STICK_TO_BOTTOM_REGISTERED_CALLERS: Record<string, string> = {
  'src/renderer/src/components/ChatView.tsx': 'unified-surface:main（经 ConversationColumnShell + StreamViewport 托管）',
  'src/renderer/src/components/SideChatPanel.tsx': 'unified-surface:sidechat（经 ConversationColumnShell + StreamViewport 托管）',
  'src/renderer/src/components/mission/SessionStreamBody.tsx': 'unified-surface:mission-zoom|mission-card 共享数据与历史预加载包装器（经 StreamViewport 托管）',
  'src/renderer/src/components/stream/TranscriptPane.tsx': 'exempt:subagent-inline|subagent-modal',
  'src/renderer/src/components/stream/ActivityWindow.tsx': 'nested:activity-window（3 行高活动历史内层视口）',
  'src/renderer/src/components/race/RaceLane.tsx': 'exempt:race-lane',
};

/** 桌面跨 Portal 原语（必须在 portal 入口包 `<ConversationSurfaceReset>`）。 */
export const REGISTERED_PORTAL_RESET_OWNERS = [
  'src/renderer/src/layers/LayerSurface.tsx',
  'src/renderer/src/components/PopoverSurface.tsx',
  'src/renderer/src/components/Tip.tsx',
  'src/renderer/src/components/Select.tsx',
  'src/renderer/src/components/UndoConfirmDialog.tsx',
  'src/renderer/src/components/Composer.tsx',
  'src/renderer/src/components/composer/AutocompletePortal.tsx',
] as const;

export function resolveSurfaceProfile(surface: UnifiedConversationSurface): ConversationSurfaceProfile {
  return SURFACE_PROFILES[surface];
}

/** 脱离列壳单独挂载的原子单测场景（surface === null 且未跨 Portal）保持可原地展开；
 *  跨 Portal 归零（isPortalReset === true）或紧凑卡则禁原地展开，防止静默继承。 */
export function isInlineSubagentDetailEnabled(state: ConversationSurfaceState): boolean {
  if (state.isPortalReset) return false;
  return state.surface === null || SURFACE_PROFILES[state.surface].inlineSubagentDetail.enabled;
}

export function resolveComposerHostForSurface(
  surface: Exclude<UnifiedConversationSurface, 'sidechat'>,
): ComposerHostMode {
  const mode = SURFACE_PROFILES[surface].composerHostMode;
  if (mode === 'sidechat-exempt') {
    throw new Error(`Surface "${surface}" uses an exempted mini-composer`);
  }
  return mode;
}
