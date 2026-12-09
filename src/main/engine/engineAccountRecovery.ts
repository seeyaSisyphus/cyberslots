import type { AntigravityAccountSlotId } from '@shared/antigravity';
import type { SessionMeta } from '@shared/types';
import {
  createAntigravityRecoveryPoolPort,
  disposeAntigravityAccountPool,
} from '../providers/antigravity/accountPool';
import type { AntigravityActiveSessionHint } from '../providers/antigravity/ports';
import type { AntigravityRecovery, AntigravityRecoveryReplayExtras } from './antigravity/antigravityRecovery';
import { createAntigravitySessionRecovery } from './antigravity/antigravitySessionRecovery';

export type SessionAccountRecovery = AntigravityRecovery;
export type { AntigravityActiveSessionHint };
export { isAntigravityModelUnavailableError } from './antigravity/antigravityTurnError';

export interface SessionAccountRecoveryDeps {
  rootDir: () => string;
  cliPath: () => string | undefined;
  meta: (sessionId: string) => SessionMeta | undefined;
  enabled: (meta: SessionMeta) => boolean;
  handover: (
    sessionId: string,
    slot: AntigravityAccountSlotId,
    replayOriginal: boolean,
    options?: { activateSlot?: boolean; skipSeed?: boolean },
  ) => Promise<void>;
  announce: (sessionId: string, text: string) => Promise<void>;
  resume: (
    sessionId: string,
    text: string,
    attachments: string[] | undefined,
    effort: string | undefined,
    commandId?: string,
    extras?: AntigravityRecoveryReplayExtras,
  ) => Promise<void>;
  resumeGoal: (
    sessionId: string,
    objective: string,
    attachments: string[] | undefined,
    commandId?: string,
  ) => Promise<void>;
  onRecoveryAborted?: (sessionId: string, reason: 'error' | 'cancelled', commandId?: string) => void;
  activeSessions?: () => readonly AntigravityActiveSessionHint[];
}

/** 创建会话级多账号故障恢复器（隔离 antigravity 账号池与 SessionManager 之间的具体引擎依赖）。 */
export function createSessionAccountRecovery(deps: SessionAccountRecoveryDeps): SessionAccountRecovery {
  return createAntigravitySessionRecovery({
    accountPool: createAntigravityRecoveryPoolPort({
      rootDir: deps.rootDir,
      cliPath: deps.cliPath,
    }),
    meta: deps.meta,
    enabled: deps.enabled,
    handover: deps.handover,
    announce: deps.announce,
    resume: deps.resume,
    resumeGoal: deps.resumeGoal,
    onRecoveryAborted: deps.onRecoveryAborted,
    activeSessions: deps.activeSessions,
  });
}

/** 释放进程级账号池资源（应用退出 / disposeAll 调用）。 */
export function disposeEngineAccountPool(): Promise<void> {
  return disposeAntigravityAccountPool();
}
