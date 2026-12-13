/**
 * 双端共享 i18n 基座汇总（契约 206 · 纯数据，严禁 @shared/* 自别名或平台/DOM/React 依赖）。
 */
import { changesEn, changesZh, type ChangesI18nKey } from './changes';
import { composerSettingsEn, composerSettingsZh, type ComposerSettingsI18nKey } from './composer';
import { errorRetryEn, errorRetryZh, type ErrorRetryI18nKey } from './errorRetry';
import { railsMiscEn, railsMiscZh, type RailsMiscI18nKey } from './railsMisc';
import { railsOnboardingEn, railsOnboardingZh, type RailsOnboardingI18nKey } from './railsOnboarding';
import { railsScheduledEn, railsScheduledZh, type RailsScheduledI18nKey } from './railsScheduled';
import { settingEffectsEn, settingEffectsZh, type SettingEffectsI18nKey } from './settingEffects';
import { sessionLinkEn, sessionLinkZh, type SessionLinkI18nKey } from './sessionLink';
import { sharedUiEn, sharedUiZh, type SharedUiI18nKey } from './sharedUi';
import { swarmEn, swarmZh, type SwarmI18nKey } from './swarm';
import { worktreeIsolateEn, worktreeIsolateZh, type WorktreeIsolateI18nKey } from './worktreeIsolate';
import { worktreeRailEn, worktreeRailZh, type WorktreeRailI18nKey } from './worktreeRail';
import { xagentDispatchEn, xagentDispatchZh, type XAgentDispatchI18nKey } from './xagentDispatch';

export {
  changesEn,
  changesZh,
  composerSettingsEn,
  composerSettingsZh,
  errorRetryEn,
  errorRetryZh,
  railsMiscEn,
  railsMiscZh,
  railsOnboardingEn,
  railsOnboardingZh,
  railsScheduledEn,
  railsScheduledZh,
  settingEffectsEn,
  settingEffectsZh,
  sessionLinkEn,
  sessionLinkZh,
  sharedUiEn,
  sharedUiZh,
  swarmEn,
  swarmZh,
  worktreeIsolateEn,
  worktreeIsolateZh,
  worktreeRailEn,
  worktreeRailZh,
  xagentDispatchEn,
  xagentDispatchZh,
};
export type {
  ChangesI18nKey,
  ComposerSettingsI18nKey,
  ErrorRetryI18nKey,
  RailsMiscI18nKey,
  RailsOnboardingI18nKey,
  RailsScheduledI18nKey,
  SettingEffectsI18nKey,
  SessionLinkI18nKey,
  SharedUiI18nKey,
  SwarmI18nKey,
  WorktreeIsolateI18nKey,
  WorktreeRailI18nKey,
  XAgentDispatchI18nKey,
};

export const sharedI18nZh = {
  ...changesZh,
  ...composerSettingsZh,
  ...errorRetryZh,
  ...swarmZh,
  ...railsMiscZh,
  ...railsOnboardingZh,
  ...railsScheduledZh,
  ...settingEffectsZh,
  ...sessionLinkZh,
  ...sharedUiZh,
  ...worktreeIsolateZh,
  ...worktreeRailZh,
  ...xagentDispatchZh,
} as const;

export type SharedI18nKey = keyof typeof sharedI18nZh;

export const sharedI18nEn: Record<SharedI18nKey, string> = {
  ...changesEn,
  ...composerSettingsEn,
  ...errorRetryEn,
  ...swarmEn,
  ...railsMiscEn,
  ...railsOnboardingEn,
  ...railsScheduledEn,
  ...settingEffectsEn,
  ...sessionLinkEn,
  ...sharedUiEn,
  ...worktreeIsolateEn,
  ...worktreeRailEn,
  ...xagentDispatchEn,
};
