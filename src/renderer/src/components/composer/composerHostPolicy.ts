/**
 * composerHostPolicy — 桌面端 Composer 三种宿主形态策略单一真源。
 *
 * 区分完整会话列（`chat`）、总控台实况网格卡内嵌（`mission-card`）与总控台
 * 放大弹窗（`mission-zoom`）三类宿主的聚焦、上浮展开、TopRails 过滤、portal
 * 策略与全局动作边界，避免组件散落隐式条件分支。
 */

export type ComposerHostMode = 'chat' | 'mission-card' | 'mission-zoom';

export interface ComposerHostPolicy {
  readonly mode: ComposerHostMode;
  readonly expandBehavior: 'float' | 'promote-zoom' | 'none';
  readonly topRailsFilter: 'all' | 'card-compact';
  readonly portalMenus: boolean;
  readonly compactAutocomplete: boolean;
  readonly autoFocusOnMount: boolean;
  readonly allowRaceAction: boolean;
  readonly allowExpandAction: boolean;
  readonly allowSwarmModalHost: boolean;
  readonly showOnboardingTip: boolean;
  readonly showCollapseAction: boolean;
}

const POLICIES: Record<ComposerHostMode, ComposerHostPolicy> = {
  chat: {
    mode: 'chat',
    expandBehavior: 'float',
    topRailsFilter: 'all',
    portalMenus: false,
    compactAutocomplete: false,
    autoFocusOnMount: true,
    allowRaceAction: true,
    allowExpandAction: true,
    allowSwarmModalHost: true,
    showOnboardingTip: true,
    showCollapseAction: false,
  },
  'mission-card': {
    mode: 'mission-card',
    expandBehavior: 'promote-zoom',
    topRailsFilter: 'card-compact',
    portalMenus: true,
    compactAutocomplete: true,
    autoFocusOnMount: true,
    allowRaceAction: false,
    allowExpandAction: true,
    allowSwarmModalHost: false,
    showOnboardingTip: false,
    showCollapseAction: true,
  },
  'mission-zoom': {
    mode: 'mission-zoom',
    expandBehavior: 'none',
    topRailsFilter: 'all',
    portalMenus: true,
    compactAutocomplete: false,
    autoFocusOnMount: false,
    allowRaceAction: false,
    allowExpandAction: false,
    allowSwarmModalHost: false,
    showOnboardingTip: false,
    showCollapseAction: false,
  },
};

export function resolveComposerHostPolicy(mode: ComposerHostMode = 'chat'): ComposerHostPolicy {
  return POLICIES[mode];
}
