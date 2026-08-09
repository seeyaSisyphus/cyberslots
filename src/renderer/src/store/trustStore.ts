/**
 * trustStore — workspaceTrust 确认流（renderer 侧）。
 *
 * pendingTrust 由 chatStore（createSession / sendPromptTo）与 raceStore
 * （startRace）的信任卡口设入，TrustDialog（App 根部挂载）展示；确认后
 * trust.confirm IPC 写本程序记录 + 传播引擎原生状态，然后 resume 重试
 * 被拦截的动作。独立成 store 是为了让 chatStore 与 raceStore 都能触发
 * 而不产生循环依赖（chatStore 已 import raceStore）。
 */

import { create } from 'zustand';

import type { EngineId } from '@shared/types';

import { rlog } from '../log/logger';

export interface PendingTrust {
  engine: EngineId;
  cwd: string;
  /** 确认信任后要重试的动作（重新发起被拦截的 create/prompt/race）。 */
  resume: () => Promise<void> | void;
}

interface TrustStore {
  pendingTrust: PendingTrust | null;
  /** 设入待确认项（已有弹窗时覆盖 —— 用户上一次取消后新动作优先）。 */
  requestTrust(p: PendingTrust): void;
  /** 确认：写信任记录 + 传播引擎 → 重试被拦动作。 */
  confirmTrust(): Promise<void>;
  cancelTrust(): void;
}

export const useTrustStore = create<TrustStore>((set, get) => ({
  pendingTrust: null,
  requestTrust: (p) => set({ pendingTrust: p }),
  async confirmTrust() {
    const p = get().pendingTrust;
    if (!p) return;
    set({ pendingTrust: null });
    const res = await window.cyberslots.trustConfirm({ engine: p.engine, cwd: p.cwd }).catch((err) => {
      rlog.error('trust', 'trustConfirm ipc failed', { engine: p.engine, cwd: p.cwd }, err);
      return undefined;
    });
    // 本程序记录已写、引擎原生状态同步失败不阻断重试 — 记日志即可
    //（下轮会话引擎侧可能再次询问/降级，主进程卡口以本程序记录为准）。
    if (res?.warning) {
      rlog.warn('trust', 'engine trust propagation failed', { engine: p.engine, cwd: p.cwd, warning: res.warning });
    }
    await p.resume();
  },
  cancelTrust: () => set({ pendingTrust: null }),
}));
