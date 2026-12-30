/**
 * SkillProposalAppService — 技能提案保存与状态查询的跨端应用服务。
 *
 * 桌面 IPC 与手机 RPC 共用本服务，统一校验：
 * - 会话可见性（允许 sidechat 分支，拒绝 raceId 与远程归档会话，返回结构化失败）；
 * - `settings.get().skillManager` 开关门禁（关闭时统一返回 `'manager-off'`）；
 * - 工具消息完整性、错误正文与预期目标 hash 归一化；
 * - 磁盘状态发生变化时通过 `domainEvents` 广播 `settings.changed`。
 */

import { SKILL_TARGET_IDS } from '@shared/extensionRegistry';
import type {
  SkillProposalSaveRequest,
  SkillProposalSaveResult,
  SkillProposalStatusRequest,
  SkillProposalStatusResult,
  SlashItem,
  SlashListRequest,
} from '@shared/ipc';
import { isRemoteVisible, type RemoteSlashItem } from '@shared/remote';
import { isHiddenDerivedSession } from '@shared/sessionPolicy';
import { isErrorToolResultText, validateProposal } from '@shared/skillProposal';
import type { AppSettings, SessionMeta, SkillTargetId, SlashCommandInfo, UnifiedMessage } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { normalizeExpectedHash, skillProposalStatuses } from '../extension/skillProposalStatus';
import { getSharedSkillService, type SkillService } from '../extension/skillService';
import { listSlashItems } from '../slash/slashService';
import { L } from '../i18n';
import { log } from '../log/logger';
import { AppCodedError } from './appResult';
import type { DomainEventBus } from './domainEventBus';

const SCOPE = 'app.skillProposal';

export interface SkillProposalSessionsPort {
  metaOf?(sessionId: string): SessionMeta | undefined;
  list(): SessionMeta[];
  getMessages(sessionId: string): UnifiedMessage[];
  extraRootsOf?(sessionId: string): string[];
  warmUp?(sessionId: string): Promise<void>;
  runtimeSnapshotFor?(sessionId: string): { commands?: SlashCommandInfo[] } | undefined;
}

export interface SkillProposalDeps {
  settings: { get(): AppSettings };
  sessions: SkillProposalSessionsPort;
  skillService?: Pick<SkillService, 'saveProposal' | 'proposalStatusBatch'>;
  /** 预留托管技能根目录解析口（保持扩展钩子，不引入 electron）。 */
  managedSkillsRoot?: () => string;
  domainEvents?: Pick<DomainEventBus, 'emit'>;
}

export interface SkillProposalOptions {
  /** true = 远端边界：归档会话视为不可见（返回结构化 message-not-found）。 */
  enforceRemoteVisible?: boolean;
}

export class SkillProposalAppService {
  constructor(private readonly deps: SkillProposalDeps) {}

  private resolveSkillService(): Pick<SkillService, 'saveProposal' | 'proposalStatusBatch'> {
    if (this.deps.skillService) return this.deps.skillService;
    return getSharedSkillService(this.deps.settings as SettingsStore);
  }

  private findMeta(sessionId: string): SessionMeta | undefined {
    return this.deps.sessions.metaOf?.(sessionId) ?? this.deps.sessions.list().find((m) => m.id === sessionId);
  }

  private emitSettingsIfChanged(result: SkillProposalSaveResult): void {
    // partial / io-error / conflict 也可能已投影部分目标或写入磁盘；保守通知双端对账。
    if (result.ok || result.targets !== undefined || result.code === 'io-error') {
      this.deps.domainEvents?.emit({ type: 'settings.changed', next: this.deps.settings.get() });
    }
  }

  async save(req: SkillProposalSaveRequest, opts?: SkillProposalOptions): Promise<SkillProposalSaveResult> {
    if (!req || typeof req.sessionId !== 'string' || !req.sessionId || typeof req.messageId !== 'string' || !req.messageId) {
      return { ok: false, code: 'invalid-request', error: L('缺少 sessionId / messageId', 'Missing sessionId / messageId') };
    }
    if (!Number.isInteger(req.index) || req.index < 0) {
      return { ok: false, code: 'invalid-request', error: L('提案下标非法', 'Invalid proposal index') };
    }

    const meta = this.findMeta(req.sessionId);
    // race 角色属 hidden 派生会话，只读判定必须先于可见性校验，否则远程侧被 message-not-found 掩盖。
    if (meta?.raceId) {
      return { ok: false, code: 'invalid-request', error: 'Race role sessions are read-only' };
    }
    if (opts?.enforceRemoteVisible && (!meta || meta.archived || isHiddenDerivedSession(meta))) {
      return { ok: false, code: 'message-not-found', error: L('会话不存在或已归档', 'Session does not exist or is archived') };
    }

    if (!this.deps.settings.get().skillManager) {
      log.warn(SCOPE, 'skill proposal save rejected: manager off', {
        sessionId: req.sessionId,
        messageId: req.messageId,
        index: req.index,
      });
      return { ok: false, code: 'manager-off', error: L('skill 管理器已关闭，无法保存技能提案', 'Skill manager is disabled; cannot save skill proposal') };
    }

    let messages: UnifiedMessage[];
    try {
      messages = this.deps.sessions.getMessages(req.sessionId);
    } catch {
      return { ok: false, code: 'message-not-found', error: L('会话不存在或消息库不可读', 'Session does not exist or message store is unreadable') };
    }

    const msg = messages.find((m) => m.id === req.messageId);
    if (!msg) return { ok: false, code: 'message-not-found', error: L('找不到该技能提案消息', 'Skill proposal message not found') };
    if (msg.kind !== 'tool_call' || msg.toolKind !== 'skill_proposal') {
      return { ok: false, code: 'not-proposal', error: L('该消息不是技能提案', 'This message is not a skill proposal') };
    }
    if (msg.status !== 'completed') {
      return { ok: false, code: 'not-completed', error: L('提案尚未完成或已失败，不能保存', 'Proposal has not completed or has failed and cannot be saved') };
    }
    if (isErrorToolResultText(msg.content?.text)) {
      return { ok: false, code: 'error-result', error: L('工具结果为错误，不能保存', 'Tool result is an error and cannot be saved') };
    }

    const items = msg.content?.skillProposals?.items ?? [];
    if (req.index >= items.length) {
      return { ok: false, code: 'index-out-of-range', error: L('提案下标越界', 'Proposal index out of range') };
    }

    const proposal = validateProposal(items[req.index]);
    if (!proposal) {
      return { ok: false, code: 'invalid-proposal', error: L('提案内容不合法，无法保存', 'Invalid proposal content; cannot save') };
    }

    const rawTargets = Array.isArray(req.targets) ? req.targets : [];
    const targets: SkillTargetId[] = SKILL_TARGET_IDS.filter((t) => rawTargets.includes(t));
    const expectedHash = normalizeExpectedHash(req.expectedHash);
    const service = this.resolveSkillService();
    const extraRoots = this.deps.sessions.extraRootsOf?.(req.sessionId) ?? meta?.workspaceRoots ?? [];

    let result: SkillProposalSaveResult;
    try {
      result = await service.saveProposal({
        sessionId: req.sessionId,
        messageId: req.messageId,
        index: req.index,
        targets,
        proposal,
        cwd: meta?.cwd ?? '',
        engine: meta?.engine,
        extraRoots,
        ...(expectedHash !== undefined ? { expectedHash } : {}),
      });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      log.warn(SCOPE, 'skill proposal save threw', {
        sessionId: req.sessionId,
        messageId: req.messageId,
        index: req.index,
        error,
      });
      this.deps.domainEvents?.emit({ type: 'settings.changed', next: this.deps.settings.get() });
      return { ok: false, code: 'io-error', error };
    }

    this.emitSettingsIfChanged(result);
    return result;
  }

  async status(req: SkillProposalStatusRequest, opts?: SkillProposalOptions): Promise<SkillProposalStatusResult> {
    if (!req || typeof req.sessionId !== 'string' || !req.sessionId || typeof req.messageId !== 'string' || !req.messageId) {
      return { ok: false, code: 'invalid-request', error: L('缺少 sessionId / messageId', 'Missing sessionId / messageId') };
    }

    const meta = this.findMeta(req.sessionId);
    if (meta?.raceId) {
      return { ok: false, code: 'invalid-request', error: 'Race role sessions are read-only' };
    }
    if (opts?.enforceRemoteVisible && (!meta || meta.archived || isHiddenDerivedSession(meta))) {
      return { ok: false, code: 'message-not-found', error: L('会话不存在或已归档', 'Session does not exist or is archived') };
    }

    let messages: UnifiedMessage[];
    try {
      messages = this.deps.sessions.getMessages(req.sessionId);
    } catch {
      return { ok: false, code: 'message-not-found', error: L('会话不存在或消息库不可读', 'Session does not exist or message store is unreadable') };
    }

    const service = this.resolveSkillService() as SkillService;
    const extraRoots = this.deps.sessions.extraRootsOf?.(req.sessionId) ?? meta?.workspaceRoots ?? [];

    return skillProposalStatuses(
      service,
      {
        sessionId: req.sessionId,
        messageId: req.messageId,
        msg: messages.find((m) => m.id === req.messageId),
        cwd: meta?.cwd ?? '',
        engine: meta?.engine,
        extraRoots,
        skillManager: this.deps.settings.get().skillManager,
      },
      req.indexes,
    );
  }

  /** 桌面端斜线命令候选清单：skillManager 开时叠加托管技能根 + 会话额外根。 */
  async listSlash(req: SlashListRequest): Promise<SlashItem[]> {
    const managedRoot = this.deps.settings.get().skillManager ? this.deps.managedSkillsRoot?.() : undefined;
    const extraRoots = req.sessionId ? (this.deps.sessions.extraRootsOf?.(req.sessionId) ?? []) : [];
    return listSlashItems(req.cwd, req.engine, req.pushedCommands, managedRoot, extraRoots);
  }

  /** 手机端斜线命令候选清单：复用同源扫描与额外根，投影 4 字段摘要。 */
  async listRemoteSlash(sessionId: string): Promise<RemoteSlashItem[]> {
    const meta = this.findMeta(sessionId);
    if (!meta || !isRemoteVisible(meta)) {
      throw new AppCodedError('not-found', 'session not found');
    }
    if (!this.deps.sessions.runtimeSnapshotFor?.(meta.id)?.commands) {
      await this.deps.sessions.warmUp?.(meta.id).catch(() => undefined);
    }
    const managedRoot = this.deps.settings.get().skillManager ? this.deps.managedSkillsRoot?.() : undefined;
    const pushed = this.deps.sessions.runtimeSnapshotFor?.(meta.id)?.commands ?? [];
    const extraRoots = this.deps.sessions.extraRootsOf?.(meta.id) ?? [];
    const items = await listSlashItems(meta.cwd ?? '', meta.engine, pushed, managedRoot, extraRoots);
    return items.map((it) => ({
      name: it.name,
      description: it.description,
      kind: it.kind,
      scope: it.scope,
    }));
  }
}
