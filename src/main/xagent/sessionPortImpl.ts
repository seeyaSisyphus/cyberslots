/**
 * sessionPortImpl — 将 Electron 主进程服务（SessionManager / SettingsStore / Catalog / Pricing）
 * 适配为 XAgent 领域层窄端口（无 Electron UI 依赖，零引擎硬编码）。
 */

import { matchCatalogModelEntry, resolveEngineTargetDefaults } from '@shared/engineTargetDefaults';
import { DEFAULT_XAGENT_SETTINGS } from '@shared/xagent';
import type { XAgentEngineSnapshot } from '@shared/xagentResolve';
import type { EngineEvent, EngineId, KimiCatalogModel, SessionMeta, SessionStatus, UsageInfo } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import type { DshCatalogService } from '../engine/dsh/DshCatalog';
import { getEngineSettingsCatalog, listAvailableEngines, type WarmAntigravityFn } from '../engine/engineCatalogFacade';
import type { OpencodeServerHost } from '../engine/opencode/OpencodeServerHost';
import type { SessionManager } from '../engine/SessionManager';
import { priceRowSegments } from '../engine/session/sessionUsageLedgerCoordinator';
import { SubagentStream } from '../engine/subagentStream';
import { pricingTable } from '../usage/pricing';
import type {
  XAgentCatalogPort,
  XAgentCreateDerivedRequest,
  XAgentSessionPort,
  XAgentSessionUsageSnapshot,
  XAgentSettingsPort,
  XAgentStreamFrame,
  XAgentSubagentStream,
} from './ports';

export function createXAgentSessionPort(
  sessions: SessionManager,
  settings: SettingsStore,
  normalizeModelName: (raw: string) => string,
  settleWindowFn: (engine: EngineId) => number,
): XAgentSessionPort {
  return {
    metaOf(sessionId: string): SessionMeta | undefined {
      return sessions.metaOf(sessionId);
    },
    hasSession(sessionId: string): boolean {
      return !!sessions.metaOf(sessionId);
    },
    statusOf(sessionId: string): SessionStatus | undefined {
      return sessions.metaOf(sessionId)?.status;
    },
    createDerivedSession(req: XAgentCreateDerivedRequest): Promise<SessionMeta> {
      return sessions.create({
        engine: req.engine,
        cwd: req.cwd,
        workspaceId: req.workspaceId,
        modelId: req.modelId,
        // XAgent 已通过 resolveXAgentTarget 完成引擎默认+模型能力解析：undefined 传 null，避免 sessions.create 二次回灌 engineDefaults.effort。
        effort: req.effort ?? null,
        agentPreset: req.agentPreset,
        permissionMode: req.permissionMode,
        planMode: req.planMode,
        worktree: req.worktree ? { mode: 'new' } : undefined,
        title: req.title,
        parentSessionId: req.parentSessionId,
        derivedKind: req.derivedKind,
      });
    },
    prompt(
      sessionId: string,
      text: string,
      attachments?: string[],
      effort?: string,
      origin: 'auto' | 'user' = 'auto',
      ack?: 'dispatch',
      onPostAckError?: (info: { reason: string; turnStarted: boolean }) => void,
    ) {
      return sessions.prompt(
        sessionId,
        text,
        attachments,
        effort,
        undefined,
        origin,
        undefined,
        ack,
        false,
        undefined,
        undefined,
        onPostAckError,
      );
    },
    isDispatching(sessionId: string): boolean {
      return sessions.isDispatching(sessionId);
    },
    steer(sessionId: string, text: string, attachments?: string[]): Promise<boolean> {
      return sessions.steer(sessionId, text, attachments);
    },
    async cancel(sessionId: string): Promise<void> {
      await sessions.cancel(sessionId);
    },
    async closeDerived(sessionId: string): Promise<void> {
      await sessions.close(sessionId);
    },
    async closeAndDeleteDerived(sessionId: string): Promise<void> {
      // delete 内部会在 close 之前先等 scanSettle 并吸纳共享工作区台账，避免先 close 丢弃在途回合。
      await sessions.delete(sessionId, { worktreeForce: true });
    },
    async configureDerivedForReuse(
      sessionId: string,
      config: { modelId?: string; effort?: string; permissionMode: import('@shared/types').PermissionMode },
    ): Promise<void> {
      const meta = sessions.metaOf(sessionId);
      if (!meta) throw new Error('Original child session is no longer available');
      if (config.modelId) {
        await sessions.rehomeAntigravitySlotForModel?.(sessionId, config.modelId, config.effort);
        if (meta.modelId !== config.modelId) await sessions.setModel(sessionId, config.modelId);
      }
      if (meta.permissionMode !== config.permissionMode) await sessions.setMode(sessionId, config.permissionMode);
      const effectiveEffort = config.effort
        ? (sessions.clampAntigravityEffortForSession?.(sessionId, config.effort, config.modelId) ?? config.effort)
        : null;
      sessions.setEffort(sessionId, effectiveEffort);
    },
    subscribe(sessionId: string, listener: (event: EngineEvent) => void): () => void {
      return sessions.subscribe(sessionId, listener);
    },
    transcript(sessionId: string): string {
      return sessions.transcript(sessionId);
    },
    automatedPromptBlockingStatus(sessionId: string): string | null {
      return sessions.automatedPromptBlockingStatus(sessionId);
    },
    pendingAccountRecovery(sessionId: string) {
      return sessions.pendingAccountRecovery(sessionId);
    },
    answerPermission(sessionId: string, requestId: string, optionId?: string | string[], note?: string): void {
      // 端口契约是同步的（ApprovalRelay 在审批回调里回写子会话，不得阻塞父会话 UI；同步抛错
      // 由调用方 try/catch 承接）。异步适配器（opencode 表单）的落库由 SessionManager 挂在
      // promise 链上继续执行，故此处刻意不等待 —— 改成 async 会把同步抛错变成 rejection。
      void sessions.answerPermission(sessionId, requestId, optionId, note);
    },
    injectHostEvent(sessionId: string, event: EngineEvent): boolean {
      return sessions.injectHostEvent(sessionId, event);
    },
    currentTurnId(sessionId: string): number {
      return sessions.currentTurnId(sessionId);
    },
    announceUser(sessionId: string, text: string): void {
      sessions.announceUser(sessionId, text);
    },
    estimateCostUsd(
      sessionId: string,
      usage: UsageInfo,
      contextUsed?: number,
      resolvedModel?: string,
    ): number | undefined {
      const meta = sessions.metaOf(sessionId);
      const raw = (resolvedModel?.trim() || meta?.modelId || '').trim();
      if (!raw && !usage.byModel?.length) return undefined;
      const input = usage.inputTokens ?? 0;
      const output = usage.outputTokens ?? 0;
      const cached = usage.cachedInputTokens ?? 0;
      if (input + output + cached <= 0) return undefined;
      const table = pricingTable();
      const segs = priceRowSegments(
        {
          ts: Date.now(),
          calls: usage.apiCalls ?? 1,
          input,
          output,
          cached,
          contextUsed,
          model: raw ? normalizeModelName(raw) : '',
          ...(raw ? { display: raw } : {}),
          ...(usage.byModel?.length ? { byModel: usage.byModel } : {}),
        },
        settings.get().cnyRate,
        table,
      );
      let sum = 0;
      let anyPriced = false;
      for (const s of segs) {
        if (s.pricing) {
          anyPriced = true;
          sum += s.costUsd;
        }
      }
      return anyPriced ? sum : undefined;
    },
    captureUsageSnapshot(sessionId: string): XAgentSessionUsageSnapshot | undefined {
      return sessions.snapshotSessionUsage(sessionId);
    },
    settleWindowMs(engine: EngineId): number {
      return settleWindowFn(engine);
    },
    createSubagentStream(emit: (frame: XAgentStreamFrame) => void): XAgentSubagentStream {
      return new SubagentStream({ emit });
    },
  };
}

export function createXAgentCatalogPort(
  settings: SettingsStore,
  extras?: {
    opencodeHost?: OpencodeServerHost;
    dshCatalog?: DshCatalogService;
    kimiCatalog?: (force?: boolean, allowStart?: boolean) => Promise<readonly KimiCatalogModel[]>;
    kimiCatalogSnapshot?: (force?: boolean, allowStart?: boolean) => Promise<{ models: readonly KimiCatalogModel[]; revision: number }>;
    kimiCatalogRevision?: () => number;
    warmAntigravity?: WarmAntigravityFn;
    onOcProviderNames?: (names: Record<string, string>) => void;
  },
): XAgentCatalogPort {
  const kimiCatalog = extras?.kimiCatalog;
  return {
    async getCatalog(): Promise<readonly XAgentEngineSnapshot[]> {
      const [availList, modelCatalog] = await Promise.all([
        listAvailableEngines(false, settings),
        getEngineSettingsCatalog({
          settings,
          opencodeHost: extras?.opencodeHost,
          dshCatalog: extras?.dshCatalog,
          kimiCatalog: kimiCatalog ? (force) => kimiCatalog(force, false) : undefined,
          kimiCatalogSnapshot: extras?.kimiCatalogSnapshot
            ? (force) => extras.kimiCatalogSnapshot!(force, false)
            : undefined,
          kimiCatalogRevision: extras?.kimiCatalogRevision,
          warmAntigravity: extras?.warmAntigravity,
          onOcProviderNames: extras?.onOcProviderNames,
        }).catch(() => undefined),
      ]);
      const defs = settings.get().engineDefaults;
      return availList.map((item) => {
        const seg = modelCatalog?.[item.id];
        const models = seg?.models?.map((m) => ({
          id: m.value,
          label: m.label,
          efforts: m.efforts,
          ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
        }));
        const fallbackModelId = seg?.defaultModelId || models?.[0]?.id;
        const seedModelId = defs?.[item.id]?.modelId?.trim() || fallbackModelId || '';
        const seedMatched = seedModelId ? matchCatalogModelEntry(seedModelId, models) : undefined;
        const resolved = resolveEngineTargetDefaults({
          engineDefaults: defs?.[item.id],
          catalogDefaultModelId: fallbackModelId,
          effortsForModel: (id) => matchCatalogModelEntry(id, models)?.efforts,
          catalogDefaultEffortForModel: (id) => {
            const matched = matchCatalogModelEntry(id, models);
            if (matched) return matched.defaultEffort ?? (matched.efforts?.length === 0 ? undefined : seg?.defaultEffort);
            return seg?.defaultEffort;
          },
          catalogKnown: Boolean(seedMatched && Array.isArray(seedMatched.efforts)),
          modelEffortsKnown: (id) => {
            const matched = matchCatalogModelEntry(id, models);
            return Boolean(matched && Array.isArray(matched.efforts));
          },
          fallbackToMaxEffort: false,
        });
        return {
          id: item.id,
          available: item.available,
          ...(resolved.defaultModelId ? { defaultModelId: resolved.defaultModelId } : {}),
          ...(resolved.defaultEffort ? { defaultEffort: resolved.defaultEffort } : {}),
          models,
        };
      });
    },
  };
}

export function createXAgentSettingsPort(settings: SettingsStore): XAgentSettingsPort {
  return {
    getSettings() {
      const s = settings.get();
      return {
        xagent: s.xagent ?? DEFAULT_XAGENT_SETTINGS,
        engineDefaults: s.engineDefaults,
        claudeMcpConfig: s.claudeMcpConfig,
      };
    },
  };
}
