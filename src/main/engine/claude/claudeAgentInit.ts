/**
 * claudeAgentInit — Claude Code 子代理角色定义、内置开关/接管、initialize.agents
 * 同步与 `system/init` 运行时面漂移/MCP 故障审计。
 */

import { randomUUID } from 'node:crypto';

import type { PermissionMode, ResolvedSubagentDef } from '@shared/types';
import { subagentDefsKey } from '@shared/subagentCapabilities';
import { builtinAgentEnvOverrides, builtinAgentSwitchKey, engineBuiltinAgent, engineBuiltinAgents } from '@shared/subagentPresets';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import { canonicalPathKey } from '../../util/pathIdentity';
import { compatAudit } from '../compatAudit';
import { reportProtocolIssue, type CanonicalFrameSink } from '../ir';
import type { ToolCardController } from '../lifecycle/toolCardController';
import { buildToolContent } from '../toolCard';
import {
  type ClaudeSubagentCard,
  effectiveClaudeMode,
  KNOWN_CLAUDE_CAPABILITIES,
  KNOWN_CLAUDE_TOOLS,
  toSubagentMeta,
} from './claudeWire';
import {
  claudeModelBaseId,
  claudeOfficialModelFamily,
  claudeSubagentModelOverridesAll,
  isOfficialClaudeModelId,
  readClaudeEnv,
  resolveClaudeActualModelId,
  resolveClaudeCustomModelId,
} from './resolveClaude';

export interface ClaudeAgentInitHost {
  readonly emitFrame: CanonicalFrameSink;
  readonly toolCards: ToolCardController;
  hasChild: () => boolean;
  send: (obj: Record<string, unknown>) => boolean;
  getCwd: () => string;
  getCliEntry: () => string | undefined;
  getMode: () => PermissionMode;
  getPlan: () => boolean;
  getPendingModePushCount: () => number;
  getTurnId: () => number;
  getModelId?: () => string | undefined;
  getResolvedModel?: () => string | undefined;
  emitSubagentsUpdate: (patch: { applied: boolean; key: string; degraded?: boolean; reverted?: boolean }) => void;
}

export class ClaudeAgentInit {
  subagentDefs: ResolvedSubagentDef[] = [];
  builtinSwitches: string[] = [];
  takeovers: string[] = [];
  pendingAgentsKey: string | undefined;
  appliedAgentsKey: string | undefined;
  /** 最近一次向协调器报过 `applied: false` 的挂起指纹；用于在未发 prompt 前撤回改动时精准摘除挂起态。 */
  private stagedPendingKey: string | undefined;
  readonly agentInitRequests = new Map<string, string>();
  agentInitAckTimer: NodeJS.Timeout | undefined;
  agentInitAckFor: string | undefined;
  private readonly surfaceDriftSeen = new Set<string>();
  private mcpFailureReported = false;

  constructor(
    private readonly host: ClaudeAgentInitHost,
    initial: {
      subagentRoles?: ResolvedSubagentDef[];
      builtinAgentSwitches?: string[];
      builtinAgentTakeovers?: string[];
      cliEntry?: string;
    },
  ) {
    this.subagentDefs = initial.subagentRoles ?? [];
    this.builtinSwitches = [...(initial.builtinAgentSwitches ?? [])].sort();
    this.takeovers = [...(initial.builtinAgentTakeovers ?? [])].sort();
    this.appliedAgentsKey =
      this.subagentDefs.length || this.builtinSwitches.length || this.takeovers.length ? undefined : '';
    const override = readClaudeEnv()['CLAUDE_CODE_SUBAGENT_MODEL'];
    if (override && claudeSubagentModelOverridesAll(initial.cliEntry) && this.subagentDefs.some((d) => d.model)) {
      this.host.emitFrame({ kind: 'subagents.conflict', env: 'CLAUDE_CODE_SUBAGENT_MODEL', active: true });
    }
  }

  /** 是否存在需要在下次回合边界通过重启进程生效的 subagent/env/takeover 变更。 */
  hasPendingAgentRestart(): boolean {
    return this.pendingAgentsKey !== undefined && this.pendingAgentsKey !== this.appliedAgentsKey;
  }

  /** SessionManager 在设置/会话覆盖变更后调用：只记账，真正下发发生在下一个回合边界或下次 spawn。 */
  private emitPendingOrRevert(nextKey: string): boolean {
    if (nextKey === this.appliedAgentsKey) {
      if (this.stagedPendingKey !== undefined) {
        const cancelledKey = this.stagedPendingKey;
        this.stagedPendingKey = undefined;
        this.host.emitSubagentsUpdate({ applied: true, key: cancelledKey, reverted: true });
      }
      return false;
    }
    this.stagedPendingKey = nextKey;
    this.host.emitSubagentsUpdate({ applied: false, key: nextKey });
    return true;
  }

  /** 热更新子代理定义（含清空全部角色）；实际重拉/下发仍发生在回合边界。 */
  setSubagentModels(defs: ResolvedSubagentDef[]): void {
    const next = this.agentsKey(defs);
    this.subagentDefs = defs;
    this.pendingAgentsKey = next;
    if (next === this.appliedAgentsKey && this.stagedPendingKey === undefined) return;
    const override = readClaudeEnv()['CLAUDE_CODE_SUBAGENT_MODEL'];
    this.host.emitFrame({
      kind: 'subagents.conflict',
      env: 'CLAUDE_CODE_SUBAGENT_MODEL',
      active: claudeSubagentModelOverridesAll(this.host.getCliEntry()) && !!override && defs.some((d) => d.model),
    });
    const pending = this.emitPendingOrRevert(next);
    log.info('engine.claude', 'subagent models staged', { roles: defs.length, pending });
  }

  /** 引擎内置代理开关的 env 指纹（只含台账登记的受控变量；空 = 不注入）。 */
  private builtinEnvKey(): string {
    const env = builtinAgentEnvOverrides('claude', this.builtinSwitches);
    return Object.keys(env)
      .sort()
      .map((k) => k + '=' + env[k])
      .join(',');
  }

  /** 同名接管指纹（启用的原生 agent 名，排序后拼串；空 = 不接管）。 */
  private builtinTakeoverKey(): string {
    if (!this.takeovers.length) return '';
    const native = engineBuiltinAgents('claude')
      .filter((a) => a.takeover && this.takeovers.includes(builtinAgentSwitchKey('claude', a.id)))
      .map((a) => a.id)
      .sort();
    return native.join(',');
  }

  /** 换进程指纹 = 子代理角色表 ⊕ 内置代理 env 开关 ⊕ 同名接管：任一变化都要重 spawn。 */
  agentsKey(defs: ResolvedSubagentDef[]): string {
    const env = this.builtinEnvKey();
    const takeover = this.builtinTakeoverKey();
    const base = subagentDefsKey(defs);
    const extra = [env ? 'env:' + env : '', takeover ? 'takeover:' + takeover : ''].filter(Boolean).join('|');
    return extra ? base + '|' + extra : base;
  }

  /** 同名接管变更（把来源角色顶到原生槽位）：只记账 + 广播待生效。 */
  setBuiltinAgentTakeovers(keys: string[] | undefined): void {
    const next = [...(keys ?? [])].sort();
    if (next.join(',') === this.takeovers.join(',')) return;
    this.takeovers = next;
    const key = this.agentsKey(this.subagentDefs);
    this.pendingAgentsKey = key;
    this.emitPendingOrRevert(key);
    log.info('engine.claude', 'builtin agent takeovers staged', { takeovers: this.builtinTakeoverKey() || '(none)' });
  }

  /** 引擎内置代理开关变更：只记账 + 广播待生效，真正换进程发生在下一条 prompt 的回合边界。 */
  setBuiltinAgentSwitches(switches: string[] | undefined): void {
    const next = [...(switches ?? [])].sort();
    if (next.join(',') === this.builtinSwitches.join(',')) return;
    this.builtinSwitches = next;
    const key = this.agentsKey(this.subagentDefs);
    this.pendingAgentsKey = key;
    this.emitPendingOrRevert(key);
    log.info('engine.claude', 'builtin agent switches staged', {
      switches: next.join(',') || '(none)',
      env: this.builtinEnvKey() || '(none)',
    });
  }

  /** 子代理实际模型与本应用配置意图对账（不一致只进兼容性审计并补发卡面元数据帧）。 */
  auditSubagentModelDrift(toolUseId: string, card: ClaudeSubagentCard): void {
    if (!card.model || !card.agentType || card.driftCheckedFor === card.model) return;
    const intent = this.subagentIntentModel(card.agentType);
    if (!intent || intent === 'inherit') return;
    card.driftCheckedFor = card.model;
    card.configured = intent;
    const expected = claudeModelBaseId(resolveClaudeActualModelId(intent));
    const actual = claudeModelBaseId(card.model);
    if (!expected || !actual || this.subagentModelMatchesIntent(expected, actual)) return;
    card.drift = true;
    const detail = `${card.agentType}: 配置 ${intent} → ${expected}，引擎回报 ${card.model}`;
    log.warn('engine.claude', 'subagent model drift', { slug: card.agentType, intent, expected, actual: card.model });
    compatAudit.record('claude', 'model-drift', detail, { slug: card.agentType, intent, expected, actual: card.model });
    const meta = toSubagentMeta(card);
    if (!meta) return;
    this.host.toolCards.emitOpen({
      turnId: this.host.getTurnId(),
      toolCallId: toolUseId,
      mode: 'patch',
      content: buildToolContent({ subagent: meta }),
    });
  }

  /** 判断引擎回报的实际模型是否与本应用配置意图一致：
   *  - 精确一致（含网关经 ANTHROPIC_DEFAULT_*_MODEL 重定向后的映射值）→ 匹配；
   *  - 期望基名为官方裸别名（haiku/sonnet/opus/fable/opusplan/best，涵盖 `sonnet[1m]`、`ANTHROPIC_MODEL=sonnet`
   *    等合法形态）→ 与对应官方完整模型 ID 视为一致；网关重定向为第三方模型时 expected 为第三方名，不走此分支；
   *  - 期望为 `default` 时：若主会话同处 `default` 槽且已观测到主会话解析模型，则按同家族严格对账防跨家族劫持，
   *    否则校验官方 `claude-*` 模型 ID（第三方改写仍判漂移）。 */
  private subagentModelMatchesIntent(expected: string, actual: string): boolean {
    const expectedLower = expected.toLowerCase();
    const actualLower = actual.toLowerCase();
    if (expectedLower === actualLower) return true;
    if (expectedLower === 'sonnet' || expectedLower === 'opus' || expectedLower === 'haiku' || expectedLower === 'fable') {
      return claudeOfficialModelFamily(actual) === expectedLower;
    }
    if (expectedLower === 'opusplan') {
      const fam = claudeOfficialModelFamily(actual);
      return fam === 'opus' || fam === 'sonnet';
    }
    if (expectedLower === 'best') {
      return isOfficialClaudeModelId(actual);
    }
    if (expectedLower === 'default') {
      const resolved = this.host.getResolvedModel?.();
      const resolvedBase = resolved ? claudeModelBaseId(resolved).toLowerCase() : '';
      const hostModel = this.host.getModelId?.()?.trim().toLowerCase();
      if (resolvedBase && (!hostModel || hostModel === 'default')) {
        if (actualLower === resolvedBase) return true;
        const resolvedFam = claudeOfficialModelFamily(resolvedBase);
        const actualFam = claudeOfficialModelFamily(actual);
        return !!(resolvedFam && actualFam && resolvedFam === actualFam);
      }
      return isOfficialClaudeModelId(actual);
    }
    return false;
  }

  /** 该 agentType 对应的本应用配置模型（先按角色 slug 直查，再按同名接管反查来源角色）。 */
  private subagentIntentModel(agentType: string): string | undefined {
    const direct = this.subagentDefs.find((d) => d.slug === agentType)?.model;
    if (direct) return direct;
    const agent = engineBuiltinAgent('claude', agentType);
    const takeover = agent?.takeover;
    if (!agent || !takeover || !this.takeovers.includes(builtinAgentSwitchKey('claude', agent.id))) return undefined;
    return this.subagentDefs.find((d) => d.slug === takeover.appRoleSlug)?.model;
  }

  private agentDefinition(def: ResolvedSubagentDef): Record<string, unknown> {
    const agent: Record<string, unknown> = { description: def.description, prompt: def.prompt ?? '' };
    const model =
      def.model && def.model !== 'inherit'
        ? def.model === 'custom'
          ? resolveClaudeCustomModelId()
          : def.model
        : undefined;
    if (model) agent.model = model;
    if (def.tools?.length) agent.tools = def.tools;
    return agent;
  }

  private takeoverBindings(): Map<string, ResolvedSubagentDef> {
    const out = new Map<string, ResolvedSubagentDef>();
    if (!this.takeovers.length) return out;
    for (const agent of engineBuiltinAgents('claude')) {
      const src = agent.takeover?.appRoleSlug;
      if (!src || !this.takeovers.includes(builtinAgentSwitchKey('claude', agent.id))) continue;
      const def = this.subagentDefs.find((d) => d.slug === src);
      if (!def) {
        log.warn('engine.claude', 'builtin agent takeover skipped: source role missing', { agent: agent.id, role: src });
        continue;
      }
      out.set(agent.id, def);
    }
    return out;
  }

  private buildAgentsPayload(): Record<string, Record<string, unknown>> {
    const agents: Record<string, Record<string, unknown>> = {};
    const takenOver = this.takeoverBindings();
    const superseded = new Set([...takenOver.values()].map((d) => d.slug));
    for (const def of this.subagentDefs) {
      if (superseded.has(def.slug)) continue;
      agents[def.slug] = this.agentDefinition(def);
    }
    for (const [nativeId, def] of takenOver) agents[nativeId] = this.agentDefinition(def);
    return agents;
  }

  /** spawn 后把当前 defs 下发（删光角色重启也清 pending，纯冷启动零配置仍零帧）。 */
  syncAgentsInit(): void {
    if (!this.host.hasChild()) return;
    clearTimeout(this.agentInitAckTimer);
    this.agentInitAckTimer = undefined;
    this.agentInitAckFor = undefined;
    this.agentInitRequests.clear();

    const key = this.agentsKey(this.subagentDefs);
    const prevStaged = this.stagedPendingKey;
    const hadDifferentApplied = this.appliedAgentsKey !== undefined && this.appliedAgentsKey !== key;
    this.appliedAgentsKey = key;
    this.pendingAgentsKey = key;
    this.stagedPendingKey = undefined;
    if (!this.subagentDefs.length) {
      if (prevStaged !== undefined || hadDifferentApplied) {
        this.host.emitSubagentsUpdate({ applied: true, key: prevStaged ?? key, degraded: false });
      }
      return;
    }
    const requestId = `agents-init-${randomUUID().slice(0, 8)}`;
    this.agentInitRequests.set(requestId, key);
    this.host.send({
      type: 'control_request',
      request_id: requestId,
      request: { subtype: 'initialize', agents: this.buildAgentsPayload() },
    });
    log.info('engine.claude', 'subagent initialize sent', { requestId, roles: this.subagentDefs.length });
    this.agentInitAckFor = requestId;
    this.agentInitAckTimer = setTimeout(() => {
      this.agentInitAckTimer = undefined;
      this.agentInitAckFor = undefined;
      const reqKey = this.agentInitRequests.get(requestId) ?? key;
      this.agentInitRequests.delete(requestId);
      if (this.stagedPendingKey === reqKey) this.stagedPendingKey = undefined;
      this.host.emitSubagentsUpdate({ applied: true, key: reqKey, degraded: true });
      log.warn('engine.claude', 'subagent initialize ack timeout (treated as delivered)', { requestId });
    }, 5000);
    this.agentInitAckTimer.unref?.();
  }

  /** initialize 的 control_response 处理（返回 true 表示已消费 agents-init-*）。 */
  handleAgentsInitResponse(requestId: string, subtype: string | undefined): boolean {
    if (!requestId.startsWith('agents-init-')) return false;
    const ackKey = this.agentInitRequests.get(requestId);
    if (ackKey === undefined) return true;
    this.agentInitRequests.delete(requestId);
    if (this.agentInitAckFor === requestId) {
      this.agentInitAckTimer?.unref?.();
      clearTimeout(this.agentInitAckTimer);
      this.agentInitAckTimer = undefined;
      this.agentInitAckFor = undefined;
    }
    if (this.stagedPendingKey === ackKey) this.stagedPendingKey = undefined;
    const ok = subtype === 'success';
    log[ok ? 'info' : 'warn'](
      'engine.claude',
      ok ? 'subagent initialize acknowledged' : 'subagent initialize rejected',
      { requestId, subtype: subtype ?? '' },
    );
    this.host.emitSubagentsUpdate({ applied: true, key: ackKey, degraded: !ok });
    if (!ok) {
      this.host.emitFrame({
        kind: 'system.notice',
        turnId: -1,
        text: L(
          '当前 Claude Code 版本不支持子代理角色配置，已按主线程模型继续运行',
          'This Claude Code version does not support subagent role configuration; continuing with main-thread models',
        ),
      });
    }
    return true;
  }

  /** 清理在途 initialize ACK 定时器并复位每代审计节流状态（spawn/dispose 用）。 */
  resetGenerationState(options: { resetMcpFailureReported: boolean; resetAppliedKey: boolean }): void {
    clearTimeout(this.agentInitAckTimer);
    this.agentInitAckTimer = undefined;
    this.agentInitAckFor = undefined;
    this.agentInitRequests.clear();
    if (options.resetMcpFailureReported) this.mcpFailureReported = false;
    if (options.resetAppliedKey) {
      this.appliedAgentsKey = undefined;
      this.stagedPendingKey = undefined;
    }
  }

  /** `system/init` 运行时面审计（契约 282：上游新增能力必须可见）。 */
  auditInitSurface(init: {
    readonly tools: readonly string[];
    readonly capabilities: readonly string[];
    readonly permissionMode?: string;
    readonly cwd?: string;
  }): void {
    for (const name of init.tools) {
      if (!name || name.startsWith('mcp__')) continue;
      if (!KNOWN_CLAUDE_TOOLS.has(name)) this.recordSurfaceDrift(`init.tools:+${name}`);
    }
    for (const cap of init.capabilities) {
      if (cap && !KNOWN_CLAUDE_CAPABILITIES.has(cap)) this.recordSurfaceDrift(`init.capabilities:+${cap}`);
    }
    const reportedMode = init.permissionMode;
    const expectedMode = effectiveClaudeMode(this.host.getMode(), this.host.getPlan());
    if (reportedMode && this.host.getPendingModePushCount() === 0 && reportedMode !== expectedMode) {
      this.recordSurfaceDrift(`init.permissionMode:${reportedMode}!=${expectedMode}`);
    }
    const reportedCwd = init.cwd;
    const cwd = this.host.getCwd();
    if (reportedCwd && cwd && canonicalPathKey(reportedCwd) !== canonicalPathKey(cwd)) {
      this.recordSurfaceDrift(`init.cwd:${reportedCwd}`);
    }
  }

  private recordSurfaceDrift(detail: string): void {
    if (this.surfaceDriftSeen.has(detail)) return;
    this.surfaceDriftSeen.add(detail);
    reportProtocolIssue({ kind: 'unknown', engine: 'claude', detail: `surface:${detail}` });
    log.info('engine.claude', 'init surface drift', { detail });
  }

  /** MCP 连接失败 / 无效配置提示（每代 spawn 只发一次，init 每回合重发防刷屏）。 */
  reportMcpStatus(failed: readonly string[], invalid: readonly string[]): void {
    if (this.mcpFailureReported) return;
    if (!failed.length && !invalid.length) return;
    this.mcpFailureReported = true;
    const parts: string[] = [];
    if (failed.length) parts.push(L(`连接失败：${failed.join('、')}`, `connection failed: ${failed.join(', ')}`));
    if (invalid.length) parts.push(L(`配置无效被跳过：${invalid.join('、')}`, `skipped (invalid config): ${invalid.join(', ')}`));
    this.host.emitFrame({
      kind: 'error',
      source: 'client',
      message: L(
        `MCP 服务器${parts.join('；')}（不影响其余功能，检查其命令/环境后重开会话）。`,
        `MCP server ${parts.join('; ')} (other features unaffected — check its command/env, then reopen the session).`,
      ),
    });
  }
}
