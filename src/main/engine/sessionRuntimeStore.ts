/**
 * SessionRuntimeStore — 会话运行时状态的单一权威写者。
 */

import type { EngineEvent, PermissionMode } from '@shared/types';

interface RuntimeSnapshot {
  models?: { current: string; available: string[] };
  thinking?: { current: string; available: string[]; model?: string };
  modes?: { current: PermissionMode; available: PermissionMode[]; planMode: boolean };
  commands?: Array<{ name: string; description?: string }>;
}

interface CapabilityStatus {
  state: 'ready' | 'degraded-version' | 'degraded-host' | 'degraded-catalog-pending' | 'unsupported';
  reason?: string;
}

/**
 * 会话运行时状态 — 主进程唯一权威
 */
export class SessionRuntimeStore {
  private readonly snapshots = new Map<string, RuntimeSnapshot>();
  private readonly capabilities = new Map<string, Record<string, CapabilityStatus>>();
  private readonly revisions = new Map<string, number>();

  /** 更新 models 快照 */
  updateModels(sessionId: string, current: string, available: string[]): void {
    const cur = this.snapshots.get(sessionId) ?? {};
    this.snapshots.set(sessionId, { ...cur, models: { current, available } });
    this.bumpRevision(sessionId);
  }

  /** 更新 thinking 档位 */
  updateThinking(sessionId: string, current: string, available: string[], model?: string): void {
    const cur = this.snapshots.get(sessionId) ?? {};
    this.snapshots.set(sessionId, { ...cur, thinking: { current, available, ...(model ? { model } : {}) } });
    this.bumpRevision(sessionId);
  }

  /** 更新权限模式 */
  updateModes(sessionId: string, current: PermissionMode, available: PermissionMode[], planMode: boolean): void {
    const cur = this.snapshots.get(sessionId) ?? {};
    this.snapshots.set(sessionId, { ...cur, modes: { current, available, planMode } });
    this.bumpRevision(sessionId);
  }

  /** 更新命令目录 */
  updateCommands(sessionId: string, commands: Array<{ name: string; description?: string }>): void {
    const cur = this.snapshots.get(sessionId) ?? {};
    this.snapshots.set(sessionId, { ...cur, commands });
    this.bumpRevision(sessionId);
  }

  /** 设置能力就绪度 */
  setCapabilityStatus(sessionId: string, face: string, status: CapabilityStatus): void {
    const cur = this.capabilities.get(sessionId) ?? {};
    cur[face] = status;
    this.capabilities.set(sessionId, cur);
  }

  /** 获取快照 */
  get(sessionId: string): RuntimeSnapshot | undefined {
    return this.snapshots.get(sessionId);
  }

  /** 获取能力状态 */
  getCapability(sessionId: string, face: string): CapabilityStatus | undefined {
    return this.capabilities.get(sessionId)?.[face];
  }

  /** 获取 revision */
  getRevision(sessionId: string): number {
    return this.revisions.get(sessionId) ?? 0;
  }

  /** 清除会话状态 */
  clear(sessionId: string): void {
    this.snapshots.delete(sessionId);
    this.capabilities.delete(sessionId);
    this.revisions.delete(sessionId);
  }

  private bumpRevision(sessionId: string): void {
    const cur = this.revisions.get(sessionId) ?? 0;
    this.revisions.set(sessionId, cur + 1);
  }
}
