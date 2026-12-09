/**
 * SessionLinkReader — 跨对话候选项列表、目录探测与切片物化。
 *
 * 职责：
 * - 从活跃与未隐藏会话计算候选项（同工作区优先，排除 `sidechat`/`raceId`/`derivedKind` 与宿主自身）；
 * - 提供 `getOutline` / `readSlice` / `materializeReadLinks`；
 * - 强执行跨工作区访问门禁（settings.allowCrossWorkspace === false 时 fail-closed）。
 */

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { redactErrorRaw } from '@shared/errorDetail';
import { cutText } from '@shared/text';
import {
  DEFAULT_SESSION_LINK_SETTINGS,
  computeWorkspaceScopeKey,
  hasDispatchSessionLinkItems,
  isEligibleSessionLinkTarget,
  isSessionHiddenFromLinkCatalog,
  isSessionLinkMcpCapable,
  previewSessionText,
  sanitizeSessionLinkDraftItems,
  sessionKindForMeta,
  type SessionLinkCandidate,
  type SessionLinkDraftItem,
  type SessionLinkOutlineResponse,
  type SessionLinkReadScope,
} from '@shared/sessionLink';
import {
  buildReferencedSessionsEnvelope,
  buildSessionLinkOutline,
  buildSessionLinkSlice,
  type MultiSliceSourceItem,
  type SessionSliceOutput,
} from '@shared/sessionLinkSlice';
import { formatSessionLinkPlainText } from '@shared/sessionLinkChips';
import { collectTurnOutline } from '@shared/turnOutline';
import type { SessionLinkSessionPort, SessionLinkSettingsPort } from './ports';
import { AsyncCompactionReader } from './compactionReadersAsync';
import { escapeXmlAttr } from './sessionLinkReturnHelpers';

export class SessionLinkReader {
  private readonly compaction = new AsyncCompactionReader();

  constructor(
    private readonly sessions: SessionLinkSessionPort,
    private readonly settings: SessionLinkSettingsPort,
  ) {}

  private async loadMessages(sessionId: string): Promise<UnifiedMessage[]> {
    if (typeof this.sessions.getMessagesAsync === 'function') {
      return this.sessions.getMessagesAsync(sessionId);
    }
    return this.sessions.getMessages(sessionId);
  }

  private requireAllowedHost(hostSessionId: string | undefined): SessionMeta {
    const id = typeof hostSessionId === 'string' ? hostSessionId.trim() : '';
    if (!id) throw new Error('hostSessionId is required for SessionLink');
    const hostMeta = this.sessions.metaOf(id);
    if (!hostMeta) throw new Error(`Host session not found: ${id}`);
    if (hostMeta.archived || isSessionHiddenFromLinkCatalog(hostMeta)) {
      throw new Error('Archived or internal sessions cannot initiate SessionLink operations');
    }
    return hostMeta;
  }

  listCandidates(req: {
    hostSessionId: string;
    query?: string;
    includeArchived?: boolean;
  }): SessionLinkCandidate[] {
    const cfg = this.settings.get() ?? DEFAULT_SESSION_LINK_SETTINGS;
    if (!cfg.enabled) return [];

    const hostMeta = this.sessions.metaOf(req.hostSessionId);
    if (!hostMeta || hostMeta.archived || isSessionHiddenFromLinkCatalog(hostMeta)) {
      return [];
    }
    const hostWsKey = computeWorkspaceScopeKey(hostMeta);
    const q = (req.query ?? '').trim().toLowerCase();
    const includeArchived = Boolean(req.includeArchived);

    const rows: Array<{ sameWs: boolean; updatedAt: number; item: SessionLinkCandidate }> = [];

    for (const meta of this.sessions.list()) {
      if (meta.id === req.hostSessionId) continue;
      if (isSessionHiddenFromLinkCatalog(meta)) continue;
      if (meta.archived && !includeArchived) continue;

      const targetWs = computeWorkspaceScopeKey(meta);
      const elig = isEligibleSessionLinkTarget({
        targetSessionId: meta.id,
        hostSessionId: req.hostSessionId,
        targetWorkspaceKey: targetWs,
        hostWorkspaceKey: hostWsKey,
        allowCrossWorkspace: cfg.allowCrossWorkspace,
        mode: 'read',
        archived: meta.archived,
        hidden: false,
      });
      if (!elig.ok) continue;

      const title = redactErrorRaw(meta.title || meta.id);
      const cwd = !elig.crossWorkspace && meta.cwd ? meta.cwd : undefined;
      if (q) {
        const hay = `${title}\n${cwd ?? ''}\n${meta.engine}\n${meta.id}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }

      const cachedMsgs =
        typeof this.sessions.peekCachedMessages === 'function'
          ? (this.sessions.peekCachedMessages(meta.id) ?? [])
          : this.sessions.getMessages(meta.id);
      const turnCount = collectTurnOutline(cachedMsgs).length;
      let rawPreviewText: string | undefined;
      if (!elig.crossWorkspace) {
        for (let i = cachedMsgs.length - 1; i >= 0; i -= 1) {
          const m = cachedMsgs[i]!;
          if (m.kind === 'user') {
            const formatted = formatSessionLinkPlainText(m.text, m.sessionLinks).trim();
            if (formatted) {
              rawPreviewText = formatted;
              break;
            }
          } else if (m.kind === 'text' && m.text.trim()) {
            rawPreviewText = m.text;
            break;
          }
        }
      }
      const lastMessagePreview = rawPreviewText ? previewSessionText(redactErrorRaw(rawPreviewText)) : undefined;

      rows.push({
        sameWs: !elig.crossWorkspace,
        updatedAt: meta.updatedAt || meta.createdAt || 0,
        item: {
          sessionId: meta.id,
          title,
          engine: meta.engine,
          kind: sessionKindForMeta(meta),
          ...(cwd ? { cwd } : {}),
          workspaceKey: targetWs,
          ...(meta.archived ? { archived: true } : {}),
          running: meta.status === 'running' || meta.status === 'awaiting' || meta.status === 'starting',
          turnCount,
          updatedAt: meta.updatedAt || meta.createdAt || 0,
          ...(lastMessagePreview ? { lastMessagePreview } : {}),
          sameWorkspace: !elig.crossWorkspace,
          mcpSupported: isSessionLinkMcpCapable(meta.engine),
        },
      });
    }

    rows.sort((a, b) => {
      if (a.sameWs !== b.sameWs) return a.sameWs ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });

    return rows.slice(0, 60).map((r) => r.item);
  }

  async getOutline(req: {
    hostSessionId: string;
    targetSessionId: string;
    offset?: number;
    limit?: number;
    charBudget?: number;
  }): Promise<SessionLinkOutlineResponse> {
    const cfg = this.settings.get() ?? DEFAULT_SESSION_LINK_SETTINGS;
    if (!cfg.enabled) throw new Error('SessionLink is disabled');

    const { hostMeta, targetMeta } = this.requireAllowedTarget(req.targetSessionId, req.hostSessionId, 'read');
    const messages = await this.loadMessages(targetMeta.id);
    const summary = await this.compaction.readSummaryAsync(targetMeta, messages);
    return buildSessionLinkOutline({
      meta: targetMeta,
      messages,
      offset: req.offset,
      limit: req.limit,
      hasCompactionSummary: Boolean(summary),
      hostWorkspaceKey: computeWorkspaceScopeKey(hostMeta),
      charBudget: req.charBudget,
    });
  }

  async readSlice(req: {
    hostSessionId: string;
    targetSessionId: string;
    scope: SessionLinkReadScope;
    turnIds?: string[];
    turnIndices?: number[];
    includeTools?: boolean;
    charBudget?: number;
  }): Promise<SessionSliceOutput> {
    const cfg = this.settings.get() ?? DEFAULT_SESSION_LINK_SETTINGS;
    if (!cfg.enabled) throw new Error('SessionLink is disabled');

    const { hostMeta, targetMeta } = this.requireAllowedTarget(req.targetSessionId, req.hostSessionId, 'read');
    const messages = await this.loadMessages(targetMeta.id);
    const compactionSummary =
      req.scope === 'full_summary'
        ? await this.compaction.readSummaryAsync(targetMeta, messages)
        : undefined;
    const includeMcpReadHint = cfg.mcpToolsEnabled && isSessionLinkMcpCapable(hostMeta.engine);

    return buildSessionLinkSlice({
      meta: targetMeta,
      messages,
      scope: req.scope,
      turnIds: req.turnIds,
      turnIndices: req.turnIndices,
      compactionSummary,
      includeTools: req.includeTools,
      charBudget: req.charBudget,
      hostWorkspaceKey: computeWorkspaceScopeKey(hostMeta),
      includeMcpReadHint,
    });
  }

  /**
   * 仅限发起派发时加载当前宿主会话自身的轮次目录（绝不放宽 `isEligibleSessionLinkTarget` 的 `self` 禁令）。
   */
  async getSourceOutline(req: {
    hostSessionId: string;
    offset?: number;
    limit?: number;
    charBudget?: number;
  }): Promise<SessionLinkOutlineResponse> {
    const cfg = this.settings.get() ?? DEFAULT_SESSION_LINK_SETTINGS;
    if (!cfg.enabled) throw new Error('SessionLink is disabled');

    const hostMeta = this.requireAllowedHost(req.hostSessionId);
    const messages = await this.loadMessages(hostMeta.id);
    const summary = await this.compaction.readSummaryAsync(hostMeta, messages);
    return buildSessionLinkOutline({
      meta: hostMeta,
      messages,
      offset: req.offset,
      limit: req.limit,
      hasCompactionSummary: Boolean(summary),
      hostWorkspaceKey: computeWorkspaceScopeKey(hostMeta),
      charBudget: req.charBudget,
    });
  }

  /**
   * 在写入 `dispatched` 审计卡之前捕获宿主会话 A 的只读上下文快照，供目标会话 B 模型侧消费。
   * 跨工作区脱敏口径以目标 B 为视角（`hostWorkspaceKey = targetWs`）。
   */
  async materializeSourceContext(req: {
    sourceSessionId: string;
    targetSessionId: string;
    scope: SessionLinkReadScope;
    turnIds?: string[];
    turnIndices?: number[];
    charBudget?: number;
  }): Promise<{ text: string; scope: SessionLinkReadScope; turnCount: number }> {
    const cfg = this.settings.get() ?? DEFAULT_SESSION_LINK_SETTINGS;
    if (!cfg.enabled) return { text: '', scope: req.scope, turnCount: 0 };
    if (req.charBudget !== undefined && req.charBudget < 350) {
      return { text: '', scope: req.scope, turnCount: 0 };
    }

    const { hostMeta: sourceMeta, targetMeta } = this.requireAllowedTarget(
      req.targetSessionId,
      req.sourceSessionId,
      'dispatch',
    );
    const messages = await this.loadMessages(sourceMeta.id);
    const compactionSummary =
      req.scope === 'full_summary'
        ? await this.compaction.readSummaryAsync(sourceMeta, messages)
        : undefined;
    const targetWs = computeWorkspaceScopeKey(targetMeta);
    const slice = buildSessionLinkSlice({
      meta: sourceMeta,
      messages,
      scope: req.scope,
      turnIds: req.turnIds,
      turnIndices: req.turnIndices,
      compactionSummary,
      charBudget: req.charBudget,
      hostWorkspaceKey: targetWs,
      includeMcpReadHint: cfg.mcpToolsEnabled && isSessionLinkMcpCapable(targetMeta.engine),
      tagName: 'dispatch_source_context',
    });
    const selectedCount = slice.selectedTurnCount ?? 0;
    if (selectedCount === 0 && !compactionSummary?.trim()) {
      return { text: '', scope: slice.scope, turnCount: 0 };
    }
    return {
      text: slice.text,
      scope: slice.scope,
      turnCount: selectedCount,
    };
  }

  /** 将提问/排队项中的多个 `mode === 'read'` 胶囊在 40K（或指定预算）总帽内统一物化为 `<referenced_session>` 信封。 */
  async materializeReadLinks(
    hostSessionId: string,
    links: readonly SessionLinkDraftItem[],
    totalBudget?: number,
  ): Promise<string> {
    if (hasDispatchSessionLinkItems(links)) {
      throw new Error('Dispatch SessionLink items must be executed via sessionLink.submit');
    }
    const cfg = this.settings.get() ?? DEFAULT_SESSION_LINK_SETTINGS;
    const reads = (sanitizeSessionLinkDraftItems(links, cfg.defaultReadScope) ?? []).filter((l) => l.mode === 'read');
    if (!cfg.enabled || reads.length === 0) return '';

    const budgetCap = totalBudget !== undefined ? Math.max(0, totalBudget) : 40_000;
    if (budgetCap < 350) return '';
    const hostMeta = this.sessions.metaOf(hostSessionId);
    if (!hostMeta || isSessionHiddenFromLinkCatalog(hostMeta)) return '';
    const hostWs = computeWorkspaceScopeKey(hostMeta);
    const includeMcpReadHint = cfg.mcpToolsEnabled && isSessionLinkMcpCapable(hostMeta.engine);

    const validSources: MultiSliceSourceItem[] = [];
    const fallbackNotices: string[] = [];
    let noticesChars = 0;

    for (const link of reads) {
      const targetMeta = this.sessions.metaOf(link.targetSessionId);
      if (!targetMeta || isSessionHiddenFromLinkCatalog(targetMeta)) {
        const notice = `<referenced_session id="${escapeXmlAttr(cutText(link.targetSessionId, 64))}" status="unavailable">Target session is no longer available.</referenced_session>`;
        if (noticesChars + notice.length + 2 <= budgetCap) {
          fallbackNotices.push(notice);
          noticesChars += notice.length + 2;
        }
        continue;
      }
      const targetWs = computeWorkspaceScopeKey(targetMeta);
      const elig = isEligibleSessionLinkTarget({
        targetSessionId: targetMeta.id,
        hostSessionId,
        targetWorkspaceKey: targetWs,
        hostWorkspaceKey: hostWs,
        allowCrossWorkspace: cfg.allowCrossWorkspace,
        mode: 'read',
        archived: targetMeta.archived,
        hidden: false,
      });
      if (!elig.ok) {
        const notice = `<referenced_session id="${escapeXmlAttr(cutText(targetMeta.id, 64))}" status="blocked">Cross-workspace session read blocked by settings.</referenced_session>`;
        if (noticesChars + notice.length + 2 <= budgetCap) {
          fallbackNotices.push(notice);
          noticesChars += notice.length + 2;
        }
        continue;
      }
      const messages = await this.loadMessages(targetMeta.id);
      const compactionSummary =
        link.readScope === 'full_summary'
          ? await this.compaction.readSummaryAsync(targetMeta, messages)
          : undefined;
      validSources.push({
        link,
        meta: targetMeta,
        messages,
        compactionSummary,
      });
    }

    const usedBeforeSlice = noticesChars;
    const materialized = buildReferencedSessionsEnvelope({
      items: validSources,
      hostWorkspaceKey: hostWs,
      includeMcpReadHint,
      totalBudget: budgetCap,
      initialUsedChars: usedBeforeSlice,
    }).text;

    return [...fallbackNotices, ...(materialized ? [materialized] : [])].join('\n\n');
  }

  private requireAllowedTarget(
    targetSessionId: string,
    hostSessionId: string | undefined,
    mode: 'read' | 'dispatch',
  ): { hostMeta: SessionMeta; targetMeta: SessionMeta } {
    const hostMeta = this.requireAllowedHost(hostSessionId);
    const targetMeta = this.sessions.metaOf(targetSessionId);
    if (!targetMeta) throw new Error(`Target session not found: ${targetSessionId}`);
    if (isSessionHiddenFromLinkCatalog(targetMeta)) {
      throw new Error('Target internal derived session cannot be linked');
    }
    const cfg = this.settings.get() ?? DEFAULT_SESSION_LINK_SETTINGS;
    const elig = isEligibleSessionLinkTarget({
      targetSessionId: targetMeta.id,
      hostSessionId: hostMeta.id,
      targetWorkspaceKey: computeWorkspaceScopeKey(targetMeta),
      hostWorkspaceKey: computeWorkspaceScopeKey(hostMeta),
      allowCrossWorkspace: cfg.allowCrossWorkspace,
      mode,
      archived: targetMeta.archived,
      hidden: false,
    });
    if (!elig.ok) {
      throw new Error(`SessionLink target blocked: ${elig.reason ?? 'ineligible'}`);
    }
    return { hostMeta, targetMeta };
  }
}
