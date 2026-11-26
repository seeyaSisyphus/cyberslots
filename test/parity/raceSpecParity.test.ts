/**
 * G-RACE-1：赛马规格真源全链路一致性校验（防规格表与实现层静默漂移）。
 *
 * 穷举校验：
 *  1. `RaceCommandType` (AST) ↔ `RACE_COMMAND_SPECS` ↔ `RACE_DESTRUCTIVE_CONFIRM_SPECS` ↔ `IPC` / `preload`；
 *  2. `RACE_COMMAND_SPECS` ↔ `RaceControlAppService` 方法定义、准入门控与运行时拒绝行为；
 *  3. `RACE_COMMAND_SPECS` ↔ `src/main/ipc/race.ipc.ts` 全部通道注册与委托；
 *  4. `RACE_COMMAND_SPECS` ↔ `src/main/remote/rpcRaceRoutes.ts` 路由表与 `rpcRaceHandlers.ts` 实现；
 *  5. `RACE_COMMAND_SPECS` ↔ `resolveRaceSurfaceActions`（desktop / mobile 双端能力位与确认策略对齐）；
 *  6. `RACE_PRE_JUDGE_MODE_SPECS`、`RACE_ARTIFACT_SPECS`（↔ `RemoteRaceArtifactKind` / `RACE_ARTIFACT_KINDS`）与 `RACE_ACTION_ORDER`。
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

const captured = vi.hoisted(() => ({
  ipcHandlers: new Map<string, (_e: unknown, ...args: unknown[]) => unknown>(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/cyberslots-race-spec-parity', on: () => undefined, whenReady: () => Promise.resolve() },
  ipcMain: {
    handle: (ch: string, fn: (_e: unknown, ...args: unknown[]) => unknown) => {
      captured.ipcHandlers.set(ch, fn);
    },
  },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));

vi.mock('../../src/main/log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { IPC } from '@shared/ipc';
import {
  RACE_ROLES,
  raceAwaitingDecision,
  raceWaitingForUser,
  type RaceGroup,
  type RacePreJudgeMode,
  type RaceRole,
} from '@shared/race';
import {
  RACE_PARAMLESS_COMMANDS,
  raceAvailableCommands,
  raceCommandAllowed,
  type RaceCommandType,
} from '@shared/raceMachine';
import { preJudgeVisible } from '@shared/raceRoleState';
import { RACE_PRE_JUDGE_MODES } from '@shared/raceSettings';
import {
  RACE_ACTION_GROUPS,
  RACE_ACTION_ORDER,
  RACE_ARTIFACT_KIND_ORDER,
  RACE_ARTIFACT_SPECS,
  RACE_COMMAND_SPECS,
  RACE_CONFIRM_ARMED_TIMEOUT_MS,
  RACE_DESTRUCTIVE_CONFIRM_SPECS,
  RACE_PRE_JUDGE_MODE_SPECS,
  desktopArtifactKindToRemote,
  preJudgeModeAutoFinalizes,
  preJudgeModeHasRole,
  preJudgeModeSpec,
  raceActionSlotIndex,
  raceCommandConfirmMode,
} from '@shared/raceSpec';
import type { RemoteRaceArtifactKind } from '@shared/remote';
import {
  buildRaceRoleViewModelFields,
  computeRaceViewStaticMeta,
  resolveRaceSurfaceActions,
  type RaceRoleViewModel,
  type RaceSurfaceActions,
  type RaceSurfacePlatform,
  type RaceViewModel,
} from '@shared/raceViewModel';
import { AppCodedError } from '../../src/main/app/appResult';
import { RACE_ARTIFACT_KINDS, RaceControlAppService, readRaceArtifactBody } from '../../src/main/app/raceControl';
import { registerRaceIpc } from '../../src/main/ipc/race.ipc';
import { createRaceRoutes } from '../../src/main/remote/rpcRaceRoutes';
import type { RpcRaceHost } from '../../src/main/remote/rpcRaceHandlers';

const ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

function parseSource(rel: string): ts.SourceFile {
  const text = readFileSync(path.join(ROOT, rel), 'utf8');
  return ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isNonNullExpression(cur)) {
    cur = cur.expression;
  }
  return cur;
}

function chainOf(expr: ts.Expression): string {
  const e = unwrapExpr(expr);
  if (e.kind === ts.SyntaxKind.ThisKeyword) return 'this';
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e)) {
    const head = chainOf(e.expression);
    return head ? `${head}.${e.name.text}` : e.name.text;
  }
  if (ts.isCallExpression(e)) return `${chainOf(e.expression)}()`;
  return '';
}

function extractStringUnionAlias(rel: string, typeName: string): string[] {
  const sf = parseSource(rel);
  const out: string[] = [];
  for (const stmt of sf.statements) {
    if (!ts.isTypeAliasDeclaration(stmt) || stmt.name.text !== typeName) continue;
    if (ts.isUnionTypeNode(stmt.type)) {
      for (const member of stmt.type.types) {
        if (ts.isLiteralTypeNode(member) && ts.isStringLiteral(member.literal)) {
          out.push(member.literal.text);
        }
      }
    }
  }
  return out;
}

function extractRaceCommandTypesFromMachine(): string[] {
  const sf = parseSource('src/shared/raceMachine.ts');
  const out: string[] = [];
  for (const stmt of sf.statements) {
    if (!ts.isTypeAliasDeclaration(stmt) || stmt.name.text !== 'RaceCommand') continue;
    if (!ts.isUnionTypeNode(stmt.type)) continue;
    for (const member of stmt.type.types) {
      if (!ts.isTypeLiteralNode(member)) continue;
      for (const prop of member.members) {
        if (
          ts.isPropertySignature(prop) &&
          ts.isIdentifier(prop.name) &&
          prop.name.text === 'type' &&
          prop.type &&
          ts.isLiteralTypeNode(prop.type) &&
          ts.isStringLiteral(prop.type.literal)
        ) {
          out.push(prop.type.literal.text);
        }
      }
    }
  }
  return out;
}

function extractAppServiceMethods(rel: string, className: string): Map<string, ts.MethodDeclaration> {
  const sf = parseSource(rel);
  const out = new Map<string, ts.MethodDeclaration>();
  for (const stmt of sf.statements) {
    if (ts.isClassDeclaration(stmt) && stmt.name?.text === className) {
      for (const member of stmt.members) {
        if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name)) {
          out.set(member.name.text, member);
        }
      }
    }
  }
  return out;
}

function callsInside(node: ts.Node): Array<{ chain: string; node: ts.CallExpression }> {
  const out: Array<{ chain: string; node: ts.CallExpression }> = [];
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      out.push({ chain: chainOf(n.expression), node: n });
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return out;
}

function extractIpcHandlers(rel: string): Map<string, ts.Node> {
  const sf = parseSource(rel);
  const out = new Map<string, ts.Node>();
  const visit = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      (n.expression.text === 'handle' || n.expression.text === 'handleIpc')
    ) {
      const [channel, handler] = n.arguments;
      if (
        channel &&
        ts.isPropertyAccessExpression(channel) &&
        ts.isIdentifier(channel.expression) &&
        channel.expression.text === 'IPC' &&
        handler
      ) {
        out.set(channel.name.text, handler);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

function extractPreloadIpcInvokes(rel: string): Set<string> {
  const sf = parseSource(rel);
  const keys = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && chainOf(n.expression) === 'ipcRenderer.invoke') {
      const first = n.arguments[0];
      if (
        first &&
        ts.isPropertyAccessExpression(first) &&
        ts.isIdentifier(first.expression) &&
        first.expression.text === 'IPC'
      ) {
        keys.add(first.name.text);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return keys;
}

function extractRpcRaceRoutes(rel: string): Map<string, string> {
  const sf = parseSource(rel);
  const routes = new Map<string, string>();
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'defineRpcRoutes') {
      const arg = n.arguments[0];
      if (arg && ts.isObjectLiteralExpression(arg)) {
        for (const prop of arg.properties) {
          if (!ts.isPropertyAssignment(prop)) continue;
          const key = ts.isStringLiteral(prop.name) ? prop.name.text : undefined;
          if (!key) continue;
          const calls = callsInside(prop.initializer);
          const handlerCall = calls.find((c) => c.chain.startsWith('raceHandlers.'));
          if (handlerCall) {
            routes.set(key, handlerCall.chain.slice('raceHandlers.'.length));
          }
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return routes;
}

function extractExportedFunctions(rel: string): Map<string, ts.FunctionDeclaration> {
  const sf = parseSource(rel);
  const out = new Map<string, ts.FunctionDeclaration>();
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      out.set(stmt.name.text, stmt);
    }
  }
  return out;
}

function makeGroup(overrides: Partial<RaceGroup> = {}): RaceGroup {
  return {
    id: 'race-spec-1',
    prompt: 'Verify raceSpec alignment',
    cwd: '/tmp/repo',
    parentSessionId: 'host-1',
    roles: {
      racerA: { engine: 'codex', modelId: 'gpt-5' },
      racerB: { engine: 'kimi', modelId: 'k3' },
      racerC: { engine: 'claude', modelId: 'sonnet' },
      judge: { engine: 'codex', modelId: 'gpt-5' },
      builder: { engine: 'codex', modelId: 'gpt-5' },
      auditor: { engine: 'codex', modelId: 'gpt-5' },
    },
    stage: 'planning',
    sessions: { racerA: 's-racerA', racerB: 's-racerB', racerC: 's-racerC' },
    finalPlanVersion: 0,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 3,
    revision: 1,
    createdAt: 100,
    updatedAt: 200,
    ...overrides,
  };
}

function makeViewModelFromGroup(
  g: RaceGroup,
  opts: {
    sessionStatus?: Partial<Record<RaceRole, 'running' | 'idle' | 'error' | 'closed'>>;
    includeBodies?: boolean;
  } = {},
): RaceViewModel {
  const staticMeta = computeRaceViewStaticMeta(g);
  const roleViews: Partial<Record<RaceRole, RaceRoleViewModel>> = {};
  const allRoles: RaceRole[] = [...RACE_ROLES, ...(preJudgeVisible(g) || g.roles.preJudge || g.sessions.preJudge ? (['preJudge'] as const) : [])];
  for (const role of allRoles) {
    const sid = g.sessions[role];
    const status = opts.sessionStatus?.[role];
    roleViews[role] = buildRaceRoleViewModelFields({
      group: g,
      role,
      sessionId: sid,
      status,
      backgroundPending: false,
      activity: undefined,
      finished: g.stage === 'done',
      active: false,
    });
  }
  return {
    head: { producerEpoch: 1, seq: 1, revision: g.revision ?? 0 },
    id: g.id,
    prompt: g.prompt,
    ...(staticMeta.cwdGroupId ? { cwdGroupId: staticMeta.cwdGroupId } : {}),
    ...(opts.includeBodies ? { cwd: g.cwd } : {}),
    parentSessionId: g.parentSessionId,
    stage: g.stage,
    circuitRank: staticMeta.circuitRank,
    fillRank: staticMeta.fillRank,
    stageClock: {
      running: !g.interrupted && !g.error && g.stage !== 'done' && g.stage !== 'config',
      elapsedMs: 100,
      clockId: `${g.id}:${g.stage}`,
    },
    interrupted: g.interrupted,
    error: g.error,
    outcomeKind: staticMeta.outcomeKind,
    delivered: g.delivered,
    running:
      g.stage !== 'done' &&
      g.stage !== 'config' &&
      !g.interrupted &&
      !g.error &&
      !staticMeta.awaitingDecision &&
      !staticMeta.awaitingFinalize &&
      !staticMeta.needsAttention,
    needsAttention: staticMeta.needsAttention,
    canResumeDirectly: staticMeta.canResumeDirectly,
    awaitingDecision: staticMeta.awaitingDecision,
    awaitingFinalize: staticMeta.awaitingFinalize,
    preJudgeReviewing: staticMeta.preJudgeReviewing,
    ...(g.preJudgeMode ? { preJudgeMode: g.preJudgeMode } : {}),
    ...(staticMeta.designateFallbackReason ? { designateFallbackReason: staticMeta.designateFallbackReason } : {}),
    ...(g.preJudgeRecommendation
      ? {
          preJudgeRecommendation: {
            strategy: g.preJudgeRecommendation.strategy,
            summary: g.preJudgeRecommendation.summary,
            hasDetail: Boolean(g.preJudgeRecommendation.detail),
          },
        }
      : {}),
    ...(g.adopt ? { adoptStrategy: g.adopt.strategy, ...(g.adopt.comment ? { adoptComment: g.adopt.comment } : {}) } : {}),
    annotationsCount: g.annotations.length,
    artifacts: staticMeta.artifacts,
    finalPlanVersion: g.finalPlanVersion,
    hasFinalPlan: staticMeta.hasFinalPlan,
    ...(g.audit ? { audit: { passed: g.audit.passed, issues: g.audit.issues, hasBody: Boolean(g.audit.body?.trim()) } } : {}),
    auditOverridden: g.auditOverridden,
    repairRound: g.repairRound,
    maxRepairRounds: g.maxRepairRounds,
    roles: {
      racerA: { engine: 'codex', modelId: 'gpt-5' },
      racerB: { engine: 'kimi', modelId: 'k3' },
      racerC: { engine: 'claude', modelId: 'sonnet' },
      judge: { engine: 'codex', modelId: 'gpt-5' },
      builder: { engine: 'codex', modelId: 'gpt-5' },
      auditor: { engine: 'codex', modelId: 'gpt-5' },
      ...(g.roles.preJudge ? { preJudge: { engine: g.roles.preJudge.engine, modelId: g.roles.preJudge.modelId } } : {}),
    },
    sessions: { ...g.sessions },
    eliminated: g.eliminated ? [...g.eliminated] : [],
    availableRoles: staticMeta.availableRoles,
    pitRoles: staticMeta.pitRoles,
    roleViews,
    availableCommands: staticMeta.availableCommands,
    banner: staticMeta.banner,
    pill: {
      kind: g.error ? 'error' : g.interrupted ? 'interrupted' : 'running',
      action: g.error ? 'error' : g.interrupted ? 'resume' : 'open',
      shortAction: g.error ? 'error' : g.interrupted ? 'resume' : undefined,
      roleError: false,
    },
    noticeSignature: staticMeta.noticeSignature,
    createdAt: g.createdAt,
    updatedAt: g.updatedAt,
  };
}

describe('G-RACE-1 · raceSpec 全链路规格真源对齐门禁', () => {
  it('RaceCommandType (AST) ↔ RACE_COMMAND_SPECS ↔ RACE_DESTRUCTIVE_CONFIRM_SPECS ↔ IPC / preload 全量一致', () => {
    const astCommandTypes = extractRaceCommandTypesFromMachine();
    const specKeys = Object.keys(RACE_COMMAND_SPECS);
    expect(astCommandTypes.length).toBeGreaterThan(0);
    expect(specKeys.sort()).toEqual([...astCommandTypes].sort());

    const preloadKeys = extractPreloadIpcInvokes('src/preload/index.ts');
    const paramlessInSpecs: string[] = [];
    const destructiveInSpecs: string[] = [];

    for (const cmd of astCommandTypes as RaceCommandType[]) {
      const spec = RACE_COMMAND_SPECS[cmd];
      expect(spec.type).toBe(cmd);
      expect(IPC[spec.ipcKey]).toBe(spec.ipcChannel);
      expect(preloadKeys.has(spec.ipcKey)).toBe(true);
      expect(spec.rpcMethod.startsWith('race.')).toBe(true);
      expect(spec.confirmMode.desktop).toBe(spec.confirmMode.mobile);

      if (!spec.roleScoped) {
        paramlessInSpecs.push(cmd);
      }
      if (spec.destructive !== 'none') {
        destructiveInSpecs.push(cmd);
        expect(spec.confirmMode.desktop).toBe('two-step-3s');
        expect(spec.confirmMode.mobile).toBe('two-step-3s');
        expect(RACE_DESTRUCTIVE_CONFIRM_SPECS[cmd as keyof typeof RACE_DESTRUCTIVE_CONFIRM_SPECS]).toEqual({
          command: cmd,
          confirmMode: 'two-step-3s',
          timeoutMs: RACE_CONFIRM_ARMED_TIMEOUT_MS,
        });
      } else {
        expect(spec.confirmMode.desktop).toBe('direct');
        expect(spec.confirmMode.mobile).toBe('direct');
      }
    }

    expect(paramlessInSpecs.sort()).toEqual([...RACE_PARAMLESS_COMMANDS].sort());
    expect(destructiveInSpecs.sort()).toEqual(
      Object.values(RACE_DESTRUCTIVE_CONFIRM_SPECS)
        .filter((s) => s.confirmMode === 'two-step-3s')
        .map((s) => s.command)
        .sort(),
    );
  });

  it('RACE_COMMAND_SPECS ↔ RaceControlAppService 方法存在、调用 assertCommandAllowed 且在 aborted 终态拒绝越界命令', () => {
    const methods = extractAppServiceMethods('src/main/app/raceControl.ts', 'RaceControlAppService');
    const abortedGroup = makeGroup({ stage: 'done', outcome: 'aborted', delivered: false });
    const mockRace = Object.fromEntries(
      [
        'list',
        'get',
        'create',
        'adopt',
        'revise',
        'finalize',
        'resume',
        'overrideAudit',
        'updateRole',
        'retryRacer',
        'stopRole',
        'eliminateRacer',
        'restartPlanning',
        'cancel',
        'acceptPreJudge',
        'dismissPreJudge',
        'sendSteering',
        'cancelSteering',
        'dismissSteering',
        'getPendingSteerAttachments',
        'rerunJudge',
        'revokeAdopt',
      ].map((k) => [k, k === 'get' ? () => abortedGroup : k === 'list' ? () => [abortedGroup] : vi.fn(() => true)]),
    );
    const service = new RaceControlAppService({ race: mockRace as never });

    for (const cmd of Object.keys(RACE_COMMAND_SPECS) as RaceCommandType[]) {
      const spec = RACE_COMMAND_SPECS[cmd];
      const methodDecl = methods.get(spec.appServiceMethod);
      expect(methodDecl, `RaceControlAppService 缺少方法 ${spec.appServiceMethod}`).toBeDefined();
      const protoFn = (RaceControlAppService.prototype as unknown as Record<string, unknown>)[spec.appServiceMethod];
      expect(typeof protoFn).toBe('function');

      // AST 检查：每个命令方法必须经过 assertCommandAllowed(..., { type: cmd })
      const methodText = methodDecl!.getText();
      expect(methodText).toContain(`assertCommandAllowed`);
      expect(methodText).toContain(`type: '${cmd}'`);

      // 运行时检查：在 done/aborted 态开启 checkAllowed 必须一致拒绝并抛 AppCodedError('race-invalid-state')
      const invokeWithCheck = (): void => {
        switch (cmd) {
          case 'adopt':
            service.adopt('race-spec-1', 'adoptA', undefined, { checkAllowed: true });
            return;
          case 'revise':
            service.revise('race-spec-1', 'note', { checkAllowed: true });
            return;
          case 'eliminateRacer':
            service.eliminateRacer('race-spec-1', 'racerA', { checkAllowed: true });
            return;
          case 'retryRacer':
            service.retryRacer('race-spec-1', 'racerA', { checkAllowed: true });
            return;
          case 'stopRole':
            service.stopRole('race-spec-1', 'builder', { checkAllowed: true });
            return;
          case 'updateRole':
            service.updateRole('race-spec-1', 'builder', { engine: 'codex', modelId: 'gpt-5' }, { checkAllowed: true });
            return;
          default:
            (service[spec.appServiceMethod as keyof RaceControlAppService] as (
              id: string,
              opts?: { checkAllowed?: boolean },
            ) => void)('race-spec-1', { checkAllowed: true });
        }
      };

      let caught: unknown;
      try {
        invokeWithCheck();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AppCodedError);
      expect((caught as AppCodedError).code).toBe('race-invalid-state');
    }
  });

  it('RACE_COMMAND_SPECS ↔ src/main/ipc/race.ipc.ts 通道注册与 apps.raceControl 委托全量对齐', async () => {
    const astHandlers = extractIpcHandlers('src/main/ipc/race.ipc.ts');
    captured.ipcHandlers.clear();
    const raceControlMocks = Object.fromEntries(
      Object.values(RACE_COMMAND_SPECS).map((spec) => [spec.appServiceMethod, vi.fn(() => true)]),
    );
    registerRaceIpc({
      race: { viewModel: vi.fn(), viewModels: vi.fn(() => []), get: vi.fn() } as never,
      apps: { raceControl: raceControlMocks } as never,
    } as never);

    for (const spec of Object.values(RACE_COMMAND_SPECS)) {
      const handlerAst = astHandlers.get(spec.ipcKey);
      expect(handlerAst, `race.ipc.ts 缺少 IPC.${spec.ipcKey}`).toBeDefined();
      const calls = callsInside(handlerAst!);
      expect(calls.some((c) => c.chain === `apps.raceControl.${spec.appServiceMethod}`)).toBe(true);

      const registered = captured.ipcHandlers.get(spec.ipcChannel);
      expect(registered, `registerRaceIpc 未注册 ${spec.ipcChannel}`).toBeTypeOf('function');
      await registered!({}, 'race-spec-1', 'adoptA', 'arg3');
      expect(raceControlMocks[spec.appServiceMethod]).toHaveBeenCalled();
    }
  });

  it('RACE_COMMAND_SPECS ↔ src/main/remote/rpcRaceRoutes.ts ↔ rpcRaceHandlers.ts 全量对齐', () => {
    const astRoutes = extractRpcRaceRoutes('src/main/remote/rpcRaceRoutes.ts');
    const astHandlerFns = extractExportedFunctions('src/main/remote/rpcRaceHandlers.ts');

    const baseGroup = makeGroup({
      stage: 'judging',
      preJudgeMode: 'suggest',
      preJudgeRecommendation: { strategy: 'adoptA', summary: 'A', detail: 'detail' },
      finalPlan: '## Plan',
      finalPlanVersion: 1,
      audit: { passed: false, issues: ['i1'], body: 'FAIL' },
      sessions: { racerA: 'sA', racerB: 'sB', racerC: 'sC', judge: 'sJ', builder: 'sBld' },
    });
    const runtimeRaceControl = Object.fromEntries(
      Object.values(RACE_COMMAND_SPECS).map((spec) => [spec.appServiceMethod, vi.fn(() => true)]),
    );
    const mockHost = {
      deps: {
        race: {
          get: () => baseGroup,
          remoteViewModel: () => makeViewModelFromGroup(baseGroup),
          isAwaitingBgDrain: () => false,
        },
        sessions: { getMessages: () => [], metaOf: () => undefined },
      },
      apps: {
        raceControl: runtimeRaceControl,
      },
    } as unknown as RpcRaceHost;
    const runtimeRoutes = createRaceRoutes(() => mockHost);

    for (const spec of Object.values(RACE_COMMAND_SPECS)) {
      const handlerName = astRoutes.get(spec.rpcMethod);
      expect(handlerName, `rpcRaceRoutes.ts 缺少路由 ${spec.rpcMethod}`).toBeDefined();
      expect(typeof runtimeRoutes[spec.rpcMethod]).toBe('function');

      const fnDecl = astHandlerFns.get(handlerName!);
      expect(fnDecl, `rpcRaceHandlers.ts 缺少导出函数 ${handlerName}`).toBeDefined();
      const calls = callsInside(fnDecl!);
      expect(
        calls.some((c) => c.chain === `host.apps.raceControl.${spec.appServiceMethod}`),
        `${handlerName} 必须委托 host.apps.raceControl.${spec.appServiceMethod}`,
      ).toBe(true);

      if (spec.roleScoped) {
        const fnText = fnDecl!.getText();
        expect(fnText).toContain('checkAllowed: true');
        if (spec.type === 'updateRole' || spec.type === 'stopRole') {
          expect(fnText).toContain('preJudge');
        }
      }
    }

    // 运行时路由派发验证（对所有 15 个命令）
    const routeParams: Record<RaceCommandType, Record<string, unknown>> = {
      adopt: { raceId: baseGroup.id, strategy: 'adoptA' },
      revise: { raceId: baseGroup.id, annotation: 'fix' },
      finalize: { raceId: baseGroup.id },
      rerunJudge: { raceId: baseGroup.id },
      revokeAdopt: { raceId: baseGroup.id },
      acceptPreJudge: { raceId: baseGroup.id },
      dismissPreJudge: { raceId: baseGroup.id },
      restartPlanning: { raceId: baseGroup.id },
      eliminateRacer: { raceId: baseGroup.id, role: 'racerC' },
      retryRacer: { raceId: baseGroup.id, role: 'racerA' },
      updateRole: { raceId: baseGroup.id, role: 'preJudge', cfg: { engine: 'codex', modelId: 'gpt-5' } },
      stopRole: { raceId: baseGroup.id, role: 'preJudge' },
      overrideAudit: { raceId: baseGroup.id },
      reopen: { raceId: baseGroup.id, addRounds: 2 },
      setPreJudgeMode: { raceId: baseGroup.id, mode: 'off' },
      resume: { raceId: baseGroup.id },
      cancel: { raceId: baseGroup.id },
    };
    for (const cmd of Object.keys(RACE_COMMAND_SPECS) as RaceCommandType[]) {
      const spec = RACE_COMMAND_SPECS[cmd];
      runtimeRoutes[spec.rpcMethod]!(routeParams[cmd], {});
      expect(runtimeRaceControl[spec.appServiceMethod]).toHaveBeenCalled();
    }
  });

  it('RACE_COMMAND_SPECS ↔ resolveRaceSurfaceActions（desktop / mobile 双端确认模式与可用门控全对齐）', () => {
    const scenarios: Array<{
      name: string;
      group: RaceGroup;
      sessionStatus?: Partial<Record<RaceRole, 'running' | 'idle' | 'error' | 'closed'>>;
    }> = [
      {
        name: 'planning-running',
        group: makeGroup({ stage: 'planning', sessions: { racerA: 'sA', racerB: 'sB', racerC: 'sC' } }),
        sessionStatus: { racerA: 'running', racerB: 'error', racerC: 'running' },
      },
      {
        name: 'planning-interrupted',
        group: makeGroup({ stage: 'planning', interrupted: true, sessions: { racerA: 'sA', racerB: 'sB' } }),
        sessionStatus: { racerA: 'idle', racerB: 'idle' },
      },
      {
        name: 'judging-prejudge-rec',
        group: makeGroup({
          stage: 'judging',
          preJudgeMode: 'suggest',
          preJudgeSettled: true,
          preJudgeRecommendation: { strategy: 'adoptA', summary: 'A', detail: 'detail' },
          sessions: { racerA: 'sA', racerB: 'sB', preJudge: 'sPre', judge: 'sJ' },
        }),
        sessionStatus: { preJudge: 'idle', judge: 'idle' },
      },
      {
        name: 'judging-adopted-pre-plan',
        group: makeGroup({
          stage: 'judging',
          preJudgeMode: 'off',
          adopt: { strategy: 'adoptA' },
          sessions: { racerA: 'sA', racerB: 'sB', judge: 'sJ' },
        }),
        sessionStatus: { judge: 'running' },
      },
      {
        name: 'judging-with-final-plan',
        group: makeGroup({
          stage: 'judging',
          adopt: { strategy: 'adoptA' },
          finalPlan: '## Final Plan',
          finalPlanVersion: 1,
          sessions: { racerA: 'sA', racerB: 'sB', judge: 'sJ' },
        }),
        sessionStatus: { judge: 'idle' },
      },
      {
        name: 'repairing-audit-failed',
        group: makeGroup({
          stage: 'repairing',
          adopt: { strategy: 'adoptA' },
          finalPlan: '## Final Plan',
          finalPlanVersion: 1,
          audit: { passed: false, issues: ['fix me'], body: 'FAIL' },
          repairRound: 1,
          sessions: { builder: 'sBld', auditor: 'sAud' },
        }),
        sessionStatus: { builder: 'running', auditor: 'idle' },
      },
      {
        name: 'done-undelivered',
        group: makeGroup({
          stage: 'done',
          outcome: 'undelivered',
          delivered: false,
          audit: { passed: false, issues: ['still failing'], body: 'FAIL' },
          repairRound: 3,
          maxRepairRounds: 3,
        }),
      },
      {
        name: 'done-aborted',
        group: makeGroup({
          stage: 'done',
          outcome: 'aborted',
          delivered: false,
        }),
      },
    ];

    const paramlessMap: Record<
      Exclude<RaceCommandType, 'eliminateRacer' | 'retryRacer' | 'updateRole' | 'stopRole'>,
      (vm: RaceViewModel, s: RaceSurfaceActions) => boolean
    > = {
      adopt: (_vm, s) => s.stageBody.canAdopt,
      revise: (_vm, s) => s.stageBody.canRevise,
      finalize: (_vm, s) => s.stageBody.canFinalize,
      rerunJudge: (_vm, s) => s.stageBody.canRerunJudge,
      revokeAdopt: (_vm, s) => s.stageBody.canRevokeAdopt,
      acceptPreJudge: (_vm, s) => s.stageBody.canAcceptPreJudge,
      dismissPreJudge: (_vm, s) => s.stageBody.canDismissPreJudge,
      restartPlanning: (_vm, s) => s.stageBody.canRestartPlanning && s.topbar.canRestartPlanning,
      overrideAudit: (_vm, s) => s.stageBody.canOverrideAudit,
      reopen: (_vm, s) => s.stageBody.canReopen,
      setPreJudgeMode: (_vm, s) => s.stageBody.canSetPreJudgeMode,
      resume: (vm, s) => (vm.interrupted ? s.topbar.showResume && s.banner.showResume : true),
      cancel: (_vm, s) => s.topbar.canStopRace,
    };

    const platforms: readonly RaceSurfacePlatform[] = ['desktop', 'mobile'];
    for (const sc of scenarios) {
      for (const platform of platforms) {
        const vm = makeViewModelFromGroup(sc.group, {
          sessionStatus: sc.sessionStatus,
          includeBodies: platform === 'desktop',
        });
        const surface = resolveRaceSurfaceActions(vm, { platform });

        expect(surface.stageBody.restartPlanningConfirmMode).toBe(raceCommandConfirmMode('restartPlanning', platform));
        expect(surface.stageBody.abortConfirmMode).toBe(raceCommandConfirmMode('cancel', platform));
        expect(surface.stageBody.overrideConfirmMode).toBe(raceCommandConfirmMode('overrideAudit', platform));
        expect(surface.stageBody.eliminateConfirmMode).toBe(raceCommandConfirmMode('eliminateRacer', platform));

        const availSet = new Set(vm.availableCommands);
        expect([...availSet].sort()).toEqual([...raceAvailableCommands(sc.group)].sort());
        for (const cmd of RACE_PARAMLESS_COMMANDS) {
          if (cmd === 'resume') {
            if (vm.interrupted) {
              expect(availSet.has('resume')).toBe(true);
              expect(paramlessMap.resume(vm, surface)).toBe(true);
            } else if (sc.group.stage === 'done') {
              expect(availSet.has('resume')).toBe(false);
              expect(surface.topbar.showResume).toBe(false);
              expect(surface.banner.showResume).toBe(false);
            }
            continue;
          }
          expect(paramlessMap[cmd](vm, surface), `${sc.name} (${platform}) ${cmd}`).toBe(availSet.has(cmd));
        }

        // 角色级命令与 laneHeader 对齐（当角色不处于运行中且处于正确子条件时）
        for (const role of [...RACE_ROLES, 'preJudge'] as RaceRole[]) {
          const rv = vm.roleViews[role];
          const lh = surface.laneHeader[role];
          if (!rv || !lh) continue;
          expect(lh.showStop).toBe(rv.canStop);
          expect(lh.showTune).toBe(rv.canTune);
          expect(lh.showEliminate).toBe(rv.canEliminate);
          if (lh.showStop) expect(raceCommandAllowed(sc.group, { type: 'stopRole', role }).ok).toBe(true);
          if (lh.showTune) expect(raceCommandAllowed(sc.group, { type: 'updateRole', role }).ok).toBe(true);
          if (lh.showEliminate) expect(raceCommandAllowed(sc.group, { type: 'eliminateRacer', role }).ok).toBe(true);
          if (role === 'racerA' || role === 'racerB' || role === 'racerC') {
            if (lh.showRetry) expect(raceCommandAllowed(sc.group, { type: 'retryRacer', role }).ok).toBe(true);
          }
        }
      }
    }
  });

  it('RACE_PRE_JUDGE_MODE_SPECS (AST RacePreJudgeMode ↔ RACE_PRE_JUDGE_MODES) 与各判据单源对齐', () => {
    const astModes = extractStringUnionAlias('src/shared/race.ts', 'RacePreJudgeMode');
    expect(astModes.sort()).toEqual([...RACE_PRE_JUDGE_MODES].sort());
    expect(Object.keys(RACE_PRE_JUDGE_MODE_SPECS).sort()).toEqual([...RACE_PRE_JUDGE_MODES].sort());

    expect(preJudgeModeSpec(undefined)).toEqual(RACE_PRE_JUDGE_MODE_SPECS.off);
    for (const mode of RACE_PRE_JUDGE_MODES as readonly RacePreJudgeMode[]) {
      const spec = RACE_PRE_JUDGE_MODE_SPECS[mode];
      expect(spec.mode).toBe(mode);
      expect(preJudgeModeHasRole(mode)).toBe(spec.hasPreJudgeRole);
      expect(preJudgeModeAutoFinalizes(mode)).toBe(spec.autoFinalizes);
      expect(preJudgeVisible({ preJudgeMode: mode })).toBe(spec.hasPreJudgeRole);
      expect(spec.usesDesignateStrategy).toBe(mode === 'designate');

      const gNoPreCfg = makeGroup({ stage: 'judging', preJudgeMode: mode });
      const staticMeta = computeRaceViewStaticMeta(gNoPreCfg);
      expect(staticMeta.availableRoles.includes('preJudge')).toBe(spec.hasPreJudgeRole);
      expect(staticMeta.pitRoles.includes('preJudge')).toBe(spec.hasPreJudgeRole);
      expect(staticMeta.preJudgeReviewing).toBe(spec.showsInPreJudgeReviewing);
      expect(raceAwaitingDecision(gNoPreCfg)).toBe(!spec.showsInPreJudgeReviewing);
      expect(
        raceWaitingForUser({ stage: 'judging', annotations: [], finalPlanVersion: 0, preJudgeMode: mode }),
      ).toBe(!spec.showsInPreJudgeReviewing);

      const gWithPreCfg = makeGroup({
        stage: 'judging',
        preJudgeMode: mode,
        roles: { ...makeGroup().roles, preJudge: { engine: 'kimi', modelId: 'k3' } },
      });
      expect(raceCommandAllowed(gWithPreCfg, { type: 'updateRole', role: 'preJudge' }).ok).toBe(spec.hasPreJudgeRole);

      const gAdopted = makeGroup({ stage: 'judging', preJudgeMode: mode, adopt: { strategy: 'adoptA' } });
      expect(computeRaceViewStaticMeta(gAdopted).banner.canRevokeAdopt).toBe(!spec.autoFinalizes);
    }
  });

  it('RACE_ARTIFACT_SPECS (AST RemoteRaceArtifactKind ↔ RACE_ARTIFACT_KINDS ↔ readRaceArtifactBody) 与 RACE_ACTION_ORDER 对齐', () => {
    const astArtifactKinds = extractStringUnionAlias('src/shared/remote.ts', 'RemoteRaceArtifactKind');
    expect(astArtifactKinds.sort()).toEqual(Object.keys(RACE_ARTIFACT_SPECS).sort());
    expect([...RACE_ARTIFACT_KIND_ORDER].sort()).toEqual(Object.keys(RACE_ARTIFACT_SPECS).sort());
    expect([...RACE_ARTIFACT_KINDS].sort()).toEqual(Object.keys(RACE_ARTIFACT_SPECS).sort());

    const sampleGroup = makeGroup({
      contextSeed: 'CS',
      artifacts: {
        planA: 'PA',
        planB: 'PB',
        planC: 'PC',
        rebuttalA: 'RA',
        rebuttalB: 'RB',
        rebuttalC: 'RC',
      },
      finalPlan: 'FP',
      audit: { passed: true, issues: [], body: 'AB' },
      preJudgeRecommendation: { strategy: 'adoptA', summary: 'S', detail: 'PJ' },
    });

    for (const kind of astArtifactKinds as RemoteRaceArtifactKind[]) {
      const spec = RACE_ARTIFACT_SPECS[kind];
      expect(spec.kind).toBe(kind);
      expect(desktopArtifactKindToRemote(spec.desktopKind)).toBe(kind);
      expect(readRaceArtifactBody(sampleGroup, kind).length).toBeGreaterThan(0);
    }

    // 契约 687：动作簇顺序与分组完整无重无漏
    expect(RACE_ACTION_ORDER).toEqual([
      'steer',
      'auxiliary',
      'eliminate',
      'external',
      'tune',
      'stopOrRetry',
      'zoomOrClose',
    ]);
    expect([
      ...RACE_ACTION_GROUPS.configAndAux,
      ...RACE_ACTION_GROUPS.lifecycle,
      ...RACE_ACTION_GROUPS.viewClosure,
    ]).toEqual([...RACE_ACTION_ORDER]);
    for (let i = 1; i < RACE_ACTION_ORDER.length; i++) {
      expect(raceActionSlotIndex(RACE_ACTION_ORDER[i - 1]!)).toBeLessThan(
        raceActionSlotIndex(RACE_ACTION_ORDER[i]!),
      );
    }
  });
});
