/**
 * 跨端应用服务结构契约（防回潮）。
 *
 * 桌面 IPC 与手机 RPC 共用应用服务层是**结构事实**，不是行为断言能覆盖的：两端
 * 行为单测各自绿着，但只要有人在某个 handler 里顺手把级联/副作用重新写一遍，
 * 双端就会再次分叉。本文件用 TypeScript AST 直接读真实源码，钉住三件事：
 *
 *   ① IPC `settingsSet` / `sessionSetArchived` / `sessionDelete` 必须委托 `apps.*`；
 *   ② RPC `updateSettings` / `sessionSetArchived` / `sessionDelete` 必须委托
 *      `this.applications().*`，且对应体内不得重写已迁移的公共调用（RPC 守卫里的
 *      `sessions.list / isDispatching / isUndoing` 合法，不在禁令内）；
 *   ③ 生产组合根只真实调用一次 `createApplicationServices(...)`，并把**同一个**
 *      `application` 标识注入 `initRemoteSafely` 与 `registerIpc`。
 *
 * 判据本身用合成反例自检（direct 级联 / 重写副作用 / 缺少委托 / 双实例 / 只 import
 * 不调用），确保「真会红」；真实源码现状必须零违规。
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { describe, expect, it } from 'vitest';
import ts from 'typescript';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function parseText(text: string, fileName = 'fixture.ts'): ts.SourceFile {
  return ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function sourceOf(rel: string): string {
  return readFileSync(path.join(ROOT, rel), 'utf8');
}

function parseFile(rel: string): ts.SourceFile {
  return parseText(sourceOf(rel), rel);
}

// ------------------------------------------------------------------ 调用链提取

interface CallHit {
  /** `a.b.c` / `this.applications().settings.update` 形态的调用链。 */
  chain: string;
  node: ts.CallExpression;
}

function chainOf(expr: ts.Expression): string {
  if (expr.kind === ts.SyntaxKind.ThisKeyword) return 'this';
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) {
    const head = chainOf(expr.expression);
    return head ? `${head}.${expr.name.text}` : expr.name.text;
  }
  if (ts.isCallExpression(expr)) return `${chainOf(expr.expression)}()`;
  if (ts.isParenthesizedExpression(expr)) return chainOf(expr.expression);
  if (ts.isNonNullExpression(expr)) return chainOf(expr.expression);
  return '';
}

function segmentsOf(chain: string): string[] {
  return chain.replace(/\(\)/g, '').split('.').filter(Boolean);
}

function callsWithin(node: ts.Node): CallHit[] {
  const out: CallHit[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) out.push({ chain: chainOf(n.expression), node: n });
    ts.forEachChild(n, visit);
  };
  visit(node);
  return out;
}

function endsWithSegments(actual: readonly string[], suffix: readonly string[]): boolean {
  if (actual.length < suffix.length) return false;
  const offset = actual.length - suffix.length;
  return suffix.every((seg, i) => actual[offset + i] === seg);
}

// ------------------------------------------------------------------ 定位端入口

/** IPC 注册：`handle(IPC.<name>, handler)`（`handleIpc as handle` 别名两种都认）。 */
function ipcHandlers(sf: ts.SourceFile): Map<string, ts.Node> {
  const out = new Map<string, ts.Node>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      (node.expression.text === 'handle' || node.expression.text === 'handleIpc')
    ) {
      const [channel, handler] = node.arguments;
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
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** `class RpcHandler` 的方法表。 */
function rpcMethods(sf: ts.SourceFile): Map<string, ts.MethodDeclaration> {
  const out = new Map<string, ts.MethodDeclaration>();
  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) && node.name?.text === 'RpcHandler') {
      for (const member of node.members) {
        if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name)) out.set(member.name.text, member);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** 顶层导出函数表（如 `rpcCronSkillHandlers.ts` 等拆分模块）。 */
function exportedFunctions(sf: ts.SourceFile): Map<string, ts.FunctionDeclaration> {
  const out = new Map<string, ts.FunctionDeclaration>();
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) out.set(stmt.name.text, stmt);
  }
  return out;
}

// ------------------------------------------------------------------ 委托判据

/** 已迁移的公共写入副作用：对应体内再出现即端内重复实现。 */
const COMMON_SIDE_EFFECTS = {
  suffixes: [
    ['settings', 'set'],
    ['sessions', 'refreshSubagentRoles'],
    ['sessions', 'refreshBuiltinAgentOverrides'],
    ['sessions', 'requestSubagentApply'],
  ],
  leaves: ['setMainLang', 'setUserPricing', 'setPricingExcluded', 'resolveHiddenModelsDeltaPatch'],
};

/** 已迁移的级联：对应体内直接调用即绕过应用服务（含 notificationCenter 链）。 */
const CASCADE_SIDE_EFFECTS = {
  suffixes: [
    ['sessions', 'setArchived'],
    ['sessions', 'delete'],
    ['cron', 'setSessionArchived'],
    ['cron', 'deleteBySession'],
    ['notifications', 'markReadForSession'],
    ['notificationCenter', 'markReadForSession'],
    ['race', 'onSessionDeleted'],
  ],
  leaves: [] as string[],
};

interface DelegationSpec {
  label: string;
  handler: ts.Node | undefined;
  /** 期望的委托调用链（含 receiver，精确匹配）。 */
  expectedChain: string;
  /** 期望的实参原文（顺序敏感）。 */
  argTexts: string[];
  forbidden: { suffixes: string[][]; leaves: string[] };
}

function checkDelegation(sf: ts.SourceFile, spec: DelegationSpec): string[] {
  const violations: string[] = [];
  if (!spec.handler) {
    violations.push(`${spec.label}: 找不到对应 handler/method`);
    return violations;
  }
  const calls = callsWithin(spec.handler);
  const hits = calls.filter((c) => c.chain === spec.expectedChain);
  if (hits.length !== 1) {
    violations.push(`${spec.label}: 期望恰好一次 ${spec.expectedChain} 委托，实际 ${hits.length} 次`);
  }
  const hit = hits[0];
  if (hit) {
    const actualArgs = hit.node.arguments.map((a) => a.getText(sf));
    if (actualArgs.length !== spec.argTexts.length) {
      violations.push(
        `${spec.label}: 委托参数个数 ${actualArgs.length} ≠ ${spec.argTexts.length}（${actualArgs.join(', ')}）`,
      );
    } else {
      spec.argTexts.forEach((expected, i) => {
        const actual = actualArgs[i];
        if (actual !== expected) {
          violations.push(`${spec.label}: 第 ${i + 1} 个委托参数应为 ${expected}，实际 ${actual ?? '<缺失>'}`);
        }
      });
    }
  }
  for (const call of calls) {
    if (call.chain === spec.expectedChain) continue;
    const segs = segmentsOf(call.chain);
    if (spec.forbidden.suffixes.some((suffix) => endsWithSegments(segs, suffix))) {
      violations.push(`${spec.label}: 仍直接调用 ${call.chain}（应经应用服务委托）`);
      continue;
    }
    const leaf = segs[segs.length - 1] ?? '';
    if (spec.forbidden.leaves.includes(leaf)) {
      violations.push(`${spec.label}: 仍直接调用 ${call.chain}（应经应用服务委托）`);
    }
  }
  return violations;
}

const IPC_DOMAIN_FILES = [
  'src/main/ipc.ts',
  'src/main/ipc/session.ipc.ts',
  'src/main/ipc/engine.ipc.ts',
  'src/main/ipc/race.ipc.ts',
  'src/main/ipc/cron.ipc.ts',
  'src/main/ipc/worktree.ipc.ts',
  'src/main/ipc/extension.ipc.ts',
  'src/main/ipc/system.ipc.ts',
] as const;

function checkIpcDelegations(input: ts.SourceFile | readonly ts.SourceFile[]): string[] {
  const sfs = Array.isArray(input) ? input : [input];
  const handlers = new Map<string, { node: ts.Node; sf: ts.SourceFile }>();
  for (const sf of sfs) {
    for (const [k, node] of ipcHandlers(sf)) {
      handlers.set(k, { node, sf });
    }
  }
  const fallbackSf = sfs[0];
  const sSet = handlers.get('settingsSet');
  const sArch = handlers.get('sessionSetArchived');
  const sDel = handlers.get('sessionDelete');
  return [
    ...checkDelegation(sSet?.sf ?? fallbackSf, {
      label: 'IPC.settingsSet',
      handler: sSet?.node,
      expectedChain: 'apps.settings.update',
      argTexts: ['rawPatch'],
      forbidden: COMMON_SIDE_EFFECTS,
    }),
    ...checkDelegation(sArch?.sf ?? fallbackSf, {
      label: 'IPC.sessionSetArchived',
      handler: sArch?.node,
      expectedChain: 'apps.sessionLifecycle.archive',
      argTexts: ['sessionId', 'archived'],
      forbidden: CASCADE_SIDE_EFFECTS,
    }),
    ...checkDelegation(sDel?.sf ?? fallbackSf, {
      label: 'IPC.sessionDelete',
      handler: sDel?.node,
      expectedChain: 'apps.sessionLifecycle.delete',
      argTexts: ['sessionId', 'opts'],
      forbidden: CASCADE_SIDE_EFFECTS,
    }),
  ];
}

interface ServiceCallSpec {
  label: string;
  handler: ts.Node | undefined;
  expectedChain: string;
  forbidden: { suffixes: string[][]; leaves: string[] };
}

function checkServiceCallDelegation(spec: ServiceCallSpec): string[] {
  const violations: string[] = [];
  if (!spec.handler) {
    violations.push(`${spec.label}: 找不到对应 handler/function`);
    return violations;
  }
  const calls = callsWithin(spec.handler);
  if (!calls.some((c) => c.chain === spec.expectedChain)) {
    violations.push(`${spec.label}: 缺少对 ${spec.expectedChain} 的委托调用`);
  }
  for (const call of calls) {
    if (call.chain === spec.expectedChain) continue;
    const segs = segmentsOf(call.chain);
    if (spec.forbidden.suffixes.some((suffix) => endsWithSegments(segs, suffix))) {
      violations.push(`${spec.label}: 仍直接调用 ${call.chain}（应经应用服务委托）`);
      continue;
    }
    const leaf = segs[segs.length - 1] ?? '';
    if (spec.forbidden.leaves.includes(leaf)) {
      violations.push(`${spec.label}: 仍直接调用 ${call.chain}（应经应用服务委托）`);
    }
  }
  return violations;
}

const COMMIT2_FORBIDDEN_BYPASS = {
  suffixes: [
    ['sessions', 'prompt'],
    ['sessions', 'setSubagentModel'],
    ['sessions', 'workspaceCreate'],
    ['cron', 'save'],
    ['race', 'create'],
  ],
  leaves: ['saveProposal', 'skillProposalStatuses', 'buildCommitPrompt', 'buildConflictResolutionPrompt', 'sidechatNeedsGuard'],
};

function collectIpcHandlers(input: ts.SourceFile | readonly ts.SourceFile[]): Map<string, ts.Node> {
  const sfs = Array.isArray(input) ? input : [input];
  const handlers = new Map<string, ts.Node>();
  for (const sf of sfs) {
    for (const [k, node] of ipcHandlers(sf)) handlers.set(k, node);
  }
  return handlers;
}

function checkCommit2IpcDelegations(input: ts.SourceFile | readonly ts.SourceFile[]): string[] {
  const handlers = collectIpcHandlers(input);
  return [
    ...checkServiceCallDelegation({
      label: 'IPC.sessionPrompt',
      handler: handlers.get('sessionPrompt'),
      expectedChain: 'apps.sessionDispatch.prompt',
      forbidden: COMMIT2_FORBIDDEN_BYPASS,
    }),
    ...checkServiceCallDelegation({
      label: 'IPC.skillProposalSave',
      handler: handlers.get('skillProposalSave'),
      expectedChain: 'apps.skillProposal.save',
      forbidden: COMMIT2_FORBIDDEN_BYPASS,
    }),
    ...checkServiceCallDelegation({
      label: 'IPC.worktreeMergeDispatch',
      handler: handlers.get('worktreeMergeDispatch'),
      expectedChain: 'apps.worktree.mergeDispatch',
      forbidden: COMMIT2_FORBIDDEN_BYPASS,
    }),
    ...checkServiceCallDelegation({
      label: 'IPC.workspaceCreate',
      handler: handlers.get('workspaceCreate'),
      expectedChain: 'apps.workspaceCatalog.workspaceCreate',
      forbidden: COMMIT2_FORBIDDEN_BYPASS,
    }),
    ...checkServiceCallDelegation({
      label: 'IPC.cronSave',
      handler: handlers.get('cronSave'),
      expectedChain: 'apps.cron.save',
      forbidden: COMMIT2_FORBIDDEN_BYPASS,
    }),
    ...checkServiceCallDelegation({
      label: 'IPC.sessionSetSubagentModel',
      handler: handlers.get('sessionSetSubagentModel'),
      expectedChain: 'apps.subagentRole.setSessionModel',
      forbidden: COMMIT2_FORBIDDEN_BYPASS,
    }),
    ...checkServiceCallDelegation({
      label: 'IPC.raceCreate',
      handler: handlers.get('raceCreate'),
      expectedChain: 'apps.raceControl.create',
      forbidden: COMMIT2_FORBIDDEN_BYPASS,
    }),
  ];
}

function checkCommit2RpcDelegations(sources: {
  sessionRoutes: ts.SourceFile;
  cronSkill: ts.SourceFile;
  worktreeFs: ts.SourceFile;
  race: ts.SourceFile;
}): string[] {
  const sessionRouteFns = exportedFunctions(sources.sessionRoutes);
  const cronSkillFns = exportedFunctions(sources.cronSkill);
  const worktreeFns = exportedFunctions(sources.worktreeFs);
  const raceFns = exportedFunctions(sources.race);
  return [
    ...checkServiceCallDelegation({
      label: 'RPC sessionSend',
      handler: sessionRouteFns.get('remoteSessionSend'),
      expectedChain: 'host.apps.sessionDispatch.dispatchAsync',
      forbidden: COMMIT2_FORBIDDEN_BYPASS,
    }),
    ...checkServiceCallDelegation({
      label: 'RPC sessionSetSubagentModel',
      handler: sessionRouteFns.get('remoteSessionSetSubagentModel'),
      expectedChain: 'host.apps.subagentRole.setSessionModel',
      forbidden: COMMIT2_FORBIDDEN_BYPASS,
    }),
    ...checkServiceCallDelegation({
      label: 'RPC skillProposalSave',
      handler: cronSkillFns.get('skillProposalSave'),
      expectedChain: 'host.apps.skillProposal.save',
      forbidden: COMMIT2_FORBIDDEN_BYPASS,
    }),
    ...checkServiceCallDelegation({
      label: 'RPC cronSave',
      handler: cronSkillFns.get('cronSave'),
      expectedChain: 'host.apps.cron.save',
      forbidden: COMMIT2_FORBIDDEN_BYPASS,
    }),
    ...checkServiceCallDelegation({
      label: 'RPC worktreeMergeDispatchRpc',
      handler: worktreeFns.get('worktreeMergeDispatchRpc'),
      expectedChain: 'host.apps.worktree.mergeDispatch',
      forbidden: COMMIT2_FORBIDDEN_BYPASS,
    }),
    ...checkServiceCallDelegation({
      label: 'RPC workspaceCreate',
      handler: worktreeFns.get('workspaceCreate'),
      expectedChain: 'host.apps.workspaceCatalog.workspaceCreate',
      forbidden: COMMIT2_FORBIDDEN_BYPASS,
    }),
    ...checkServiceCallDelegation({
      label: 'RPC raceCreate',
      handler: raceFns.get('raceCreate'),
      expectedChain: 'host.apps.raceControl.create',
      forbidden: COMMIT2_FORBIDDEN_BYPASS,
    }),
  ];
}

function checkRpcDelegations(sf: ts.SourceFile): string[] {
  const methods = rpcMethods(sf);
  return [
    ...checkDelegation(sf, {
      label: 'RPC updateSettings',
      handler: methods.get('updateSettings'),
      expectedChain: 'this.applications().settings.update',
      argTexts: ['sanitized'],
      forbidden: COMMON_SIDE_EFFECTS,
    }),
    ...checkDelegation(sf, {
      label: 'RPC sessionSetArchived',
      handler: methods.get('sessionSetArchived'),
      expectedChain: 'this.applications().sessionLifecycle.archive',
      argTexts: ['meta.id', 'archived'],
      forbidden: CASCADE_SIDE_EFFECTS,
    }),
    ...checkDelegation(sf, {
      label: 'RPC sessionDelete',
      handler: methods.get('sessionDelete'),
      expectedChain: 'this.applications().sessionLifecycle.delete',
      argTexts: ['meta.id'],
      forbidden: CASCADE_SIDE_EFFECTS,
    }),
    ...checkDelegation(sf, {
      label: 'RPC sidechatClose',
      handler: methods.get('sidechatClose'),
      expectedChain: 'this.applications().sessionLifecycle.delete',
      argTexts: ['meta.id'],
      forbidden: CASCADE_SIDE_EFFECTS,
    }),
  ];
}

// ------------------------------------------------------------------ 组合根判据

function callPassesApplication(call: ts.CallExpression, appName: string): boolean {
  return call.arguments.some((arg) => {
    if (ts.isIdentifier(arg) && arg.text === appName) return true;
    if (!ts.isObjectLiteralExpression(arg)) return false;
    return arg.properties.some((prop) => {
      if (ts.isShorthandPropertyAssignment(prop)) return prop.name.text === appName;
      if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) return false;
      return prop.name.text === 'application' && ts.isIdentifier(prop.initializer) && prop.initializer.text === appName;
    });
  });
}

function checkCompositionRoot(sf: ts.SourceFile): string[] {
  const violations: string[] = [];
  const factoryCalls: ts.CallExpression[] = [];
  const remoteCalls: ts.CallExpression[] = [];
  const ipcCalls: ts.CallExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      if (node.expression.text === 'createApplicationServices') factoryCalls.push(node);
      else if (node.expression.text === 'initRemoteSafely') remoteCalls.push(node);
      else if (node.expression.text === 'registerIpc') ipcCalls.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  if (factoryCalls.length !== 1) {
    violations.push(`生产组合根: createApplicationServices 真实调用应恰一次，实际 ${factoryCalls.length} 次`);
    return violations;
  }
  const factoryCall = factoryCalls[0];
  const declaration = factoryCall?.parent;
  if (!declaration || !ts.isVariableDeclaration(declaration) || !ts.isIdentifier(declaration.name)) {
    violations.push('生产组合根: createApplicationServices 的返回值未赋给具名标识，无法核对同一实例注入');
    return violations;
  }
  const appName = declaration.name.text;
  if (!remoteCalls.some((call) => callPassesApplication(call, appName))) {
    violations.push(`生产组合根: initRemoteSafely 未注入同一 application 标识（${appName}）`);
  }
  if (!ipcCalls.some((call) => callPassesApplication(call, appName))) {
    violations.push(`生产组合根: registerIpc 未注入同一 application 标识（${appName}）`);
  }
  return violations;
}

/** remoteService.ts：`new RpcHandler({...})` 必须原样转发 `application: deps.application`。 */
function checkRemoteServiceForwarding(sf: ts.SourceFile): string[] {
  const violations: string[] = [];
  const ctorCalls: ts.NewExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'RpcHandler') {
      ctorCalls.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  if (ctorCalls.length !== 1) {
    violations.push(`remoteService: 期望恰好一次 new RpcHandler(...) 构造，实际 ${ctorCalls.length} 次`);
    return violations;
  }
  const depsArg = ctorCalls[0]?.arguments?.[0];
  if (!depsArg || !ts.isObjectLiteralExpression(depsArg)) {
    violations.push('remoteService: new RpcHandler(...) 首参不是对象字面量，无法核对 application 转发');
    return violations;
  }
  const forwarded = depsArg.properties.filter(
    (prop): prop is ts.PropertyAssignment =>
      ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === 'application',
  );
  if (forwarded.length !== 1) {
    violations.push(
      `remoteService: new RpcHandler(...) 应恰好一次转发 application: deps.application，实际 ${forwarded.length} 次`,
    );
    return violations;
  }
  const initializer = forwarded[0]?.initializer;
  if (!initializer || chainOf(initializer) !== 'deps.application') {
    violations.push('remoteService: application 转发必须原样是 deps.application（不得换源或包一层）');
  }
  return violations;
}

// ------------------------------------------------------------------ 真实源码

describe('跨端应用服务委托契约（真实源码 AST）', () => {
  it('IPC settingsSet / sessionSetArchived / sessionDelete 全部委托应用服务，且不重写公共副作用', () => {
    expect(checkIpcDelegations(IPC_DOMAIN_FILES.map((rel) => parseFile(rel)))).toEqual([]);
  });

  it('RPC updateSettings / sessionSetArchived / sessionDelete / sidechatClose 全部委托应用服务，守卫内的只读判定不受影响', () => {
    expect(checkRpcDelegations(parseFile('src/main/remote/rpcHandler.ts'))).toEqual([]);
  });

  it('生产组合根只创建一个 application，并把同一实例注入 initRemoteSafely 与 registerIpc', () => {
    expect(checkCompositionRoot(parseFile('src/main/index.ts'))).toEqual([]);
  });

  it('RemoteService 把注入的 application 原样转发给 RpcHandler（application: deps.application）', () => {
    expect(checkRemoteServiceForwarding(parseFile('src/main/remote/remoteService.ts'))).toEqual([]);
  });

  it('Commit 2.1 七个应用服务在桌面 IPC 与远程 RPC 全部委托到位且无绕过直调', () => {
    expect(checkCommit2IpcDelegations(IPC_DOMAIN_FILES.map((rel) => parseFile(rel)))).toEqual([]);
    expect(
      checkCommit2RpcDelegations({
        sessionRoutes: parseFile('src/main/remote/rpcSessionRoutes.ts'),
        cronSkill: parseFile('src/main/remote/rpcCronSkillHandlers.ts'),
        worktreeFs: parseFile('src/main/remote/rpcWorktreeFsHandlers.ts'),
        race: parseFile('src/main/remote/rpcRaceHandlers.ts'),
      }),
    ).toEqual([]);
  });
});

// ------------------------------------------------------------------ 判据自检

const LEGAL_IPC = `
function registerIpc() {
  handle(IPC.settingsSet, (_e, rawPatch) => apps.settings.update(rawPatch));
  handle(IPC.sessionSetArchived, (_e, sessionId, archived) => apps.sessionLifecycle.archive(sessionId, archived));
  handle(IPC.sessionDelete, (_e, sessionId, opts) => apps.sessionLifecycle.delete(sessionId, opts));
}
`;

const LEGAL_RPC = `
class RpcHandler {
  private updateSettings(params) {
    const sanitized = params;
    const { next } = this.applications().settings.update(sanitized);
    return next;
  }
  private sessionSetArchived(params) {
    const archived = true;
    const meta = { id: 's1' };
    // 守卫里的只读判定合法。
    this.deps.sessions.list().find((s) => s.id === meta.id);
    this.deps.sessions.isDispatching(meta.id);
    this.deps.sessions.isUndoing(meta.id);
    this.applications().sessionLifecycle.archive(meta.id, archived);
    return {};
  }
  private async sessionDelete(params) {
    const meta = { id: 's1' };
    await this.applications().sessionLifecycle.delete(meta.id);
    return {};
  }
  private async sidechatClose(params) {
    const meta = { id: 's1' };
    await this.applications().sessionLifecycle.delete(meta.id);
    return {};
  }
}
`;

const LEGAL_ROOT = `
const application = createApplicationServices({ settings, sessions });
const remote = initRemoteSafely({ settings, application });
registerIpc(sessions, application);
`;

const LEGAL_REMOTE_SERVICE = `
class RemoteService {
  constructor(deps) {
    this.rpc = new RpcHandler({ settings: deps.settings, sessions: deps.sessions, application: deps.application });
  }
}
`;

describe('结构契约判据自检（反例必须红）', () => {
  it('合法合成源码零违规（判据不误报）', () => {
    expect(checkIpcDelegations(parseText(LEGAL_IPC))).toEqual([]);
    expect(checkRpcDelegations(parseText(LEGAL_RPC))).toEqual([]);
    expect(checkCompositionRoot(parseText(LEGAL_ROOT))).toEqual([]);
    expect(checkRemoteServiceForwarding(parseText(LEGAL_REMOTE_SERVICE))).toEqual([]);
  });

  it('真实源码副本被改回旧写法时必须红（不是只测合成夹具）', () => {
    const ipcText = sourceOf('src/main/ipc/system.ipc.ts');
    const mutatedIpc = ipcText.replace(
      'const { before, patch, next } = apps.settings.update(rawPatch);',
      'settings.set(rawPatch);\n    const { before, patch, next } = apps.settings.update(rawPatch);',
    );
    expect(mutatedIpc).not.toBe(ipcText);
    expect(
      checkIpcDelegations([
        ...IPC_DOMAIN_FILES.filter((f) => f !== 'src/main/ipc/system.ipc.ts').map((f) => parseFile(f)),
        parseText(mutatedIpc, 'src/main/ipc/system.ipc.ts'),
      ]).some(
        (v) => v.includes('settingsSet') && v.includes('settings.set'),
      ),
    ).toBe(true);

    const doubledRoot = `${sourceOf('src/main/index.ts')}\nexport const extraApplication = createApplicationServices({});\n`;
    expect(
      checkCompositionRoot(parseText(doubledRoot, 'src/main/index.ts')).some((v) => v.includes('2 次')),
    ).toBe(true);
  });

  it('反例：IPC settingsSet 重新写公共副作用 → 红', () => {
    const bad = LEGAL_IPC.replace(
      'apps.settings.update(rawPatch)',
      '{ settings.set(rawPatch); setMainLang("en"); sessions.refreshSubagentRoles([]); return apps.settings.update(rawPatch); }',
    );
    const violations = checkIpcDelegations(parseText(bad));
    expect(violations.some((v) => v.includes('settingsSet') && v.includes('settings.set'))).toBe(true);
    expect(violations.some((v) => v.includes('settingsSet') && v.includes('setMainLang'))).toBe(true);
    expect(violations.some((v) => v.includes('settingsSet') && v.includes('refreshSubagentRoles'))).toBe(true);
  });

  it('反例：IPC 归档/删除直接调级联 → 红', () => {
    const bad = LEGAL_IPC
      .replace(
        'apps.sessionLifecycle.archive(sessionId, archived)',
        '{ sessions.setArchived(sessionId, archived); cron.setSessionArchived(sessionId, archived); }',
      )
      .replace('apps.sessionLifecycle.delete(sessionId, opts)', 'sessions.delete(sessionId, opts)');
    const violations = checkIpcDelegations(parseText(bad));
    expect(violations.some((v) => v.includes('sessionSetArchived') && v.includes('sessions.setArchived'))).toBe(true);
    expect(violations.some((v) => v.includes('sessionSetArchived') && v.includes('cron.setSessionArchived'))).toBe(true);
    expect(violations.some((v) => v.includes('sessionDelete') && v.includes('sessions.delete'))).toBe(true);
  });

  it('反例：缺少委托调用 → 红', () => {
    const ipc = checkIpcDelegations(parseText(LEGAL_IPC.replace('apps.settings.update(rawPatch)', 'rawPatch')));
    expect(ipc.some((v) => v.includes('settingsSet') && v.includes('实际 0 次'))).toBe(true);

    const rpc = checkRpcDelegations(
      parseText(LEGAL_RPC.replace('this.applications().sessionLifecycle.delete(meta.id)', 'Promise.resolve()')),
    );
    expect(rpc.some((v) => v.includes('sessionDelete') && v.includes('实际 0 次'))).toBe(true);
  });

  it('反例：RPC 重新写公共副作用 / 直接级联 → 红', () => {
    const bad = LEGAL_RPC.replace(
      'const { next } = this.applications().settings.update(sanitized);',
      '{ this.deps.settings.set(sanitized); setMainLang("en"); this.deps.sessions.refreshBuiltinAgentOverrides([]); this.deps.sessions.requestSubagentApply("kimi"); }\n    const { next } = this.applications().settings.update(sanitized);',
    )
      .replace(
        'this.applications().sessionLifecycle.archive(meta.id, archived);',
        'this.deps.sessions.setArchived(meta.id, archived); this.deps.cron.setSessionArchived(meta.id, archived); this.applications().sessionLifecycle.archive(meta.id, archived);',
      )
      .replace(
        'await this.applications().sessionLifecycle.delete(meta.id);',
        'this.deps.cron.deleteBySession(meta.id); await this.applications().sessionLifecycle.delete(meta.id);',
      );
    const violations = checkRpcDelegations(parseText(bad));
    expect(violations.some((v) => v.includes('updateSettings') && v.includes('settings.set'))).toBe(true);
    expect(violations.some((v) => v.includes('updateSettings') && v.includes('setMainLang'))).toBe(true);
    expect(violations.some((v) => v.includes('sessionSetArchived') && v.includes('sessions.setArchived'))).toBe(true);
    expect(violations.some((v) => v.includes('sessionDelete') && v.includes('cron.deleteBySession'))).toBe(true);
  });

  it('反例：sidechatClose 直接删除 / 新增禁用副作用 / notificationCenter+race 级联 → 红', () => {
    const sidechatMethod = "private async sidechatClose(params) {\n    const meta = { id: 's1' };\n    await this.applications().sessionLifecycle.delete(meta.id);\n    return {};\n  }";
    const badSidechat = LEGAL_RPC.replace(
      sidechatMethod,
      "private async sidechatClose(params) {\n    const meta = { id: 's1' };\n    this.deps.sessions.delete(meta.id);\n    return {};\n  }",
    );
    expect(badSidechat).not.toBe(LEGAL_RPC);
    expect(
      checkRpcDelegations(parseText(badSidechat)).some(
        (v) => v.includes('sidechatClose') && v.includes('sessions.delete'),
      ),
    ).toBe(true);

    const missingSidechat = LEGAL_RPC.replace(sidechatMethod, 'private async sidechatClose(params) { return {}; }');
    expect(
      checkRpcDelegations(parseText(missingSidechat)).some(
        (v) => v.includes('sidechatClose') && v.includes('实际 0 次'),
      ),
    ).toBe(true);

    const badSettings = LEGAL_RPC.replace(
      'const { next } = this.applications().settings.update(sanitized);',
      'this.applications().settings.update(sanitized);\n    setUserPricing([]);\n    setPricingExcluded([]);\n    resolveHiddenModelsDeltaPatch({}, {});\n    const next = {};',
    );
    const settingsViolations = checkRpcDelegations(parseText(badSettings));
    expect(settingsViolations.some((v) => v.includes('setUserPricing'))).toBe(true);
    expect(settingsViolations.some((v) => v.includes('setPricingExcluded'))).toBe(true);
    expect(settingsViolations.some((v) => v.includes('resolveHiddenModelsDeltaPatch'))).toBe(true);

    const badCascade = LEGAL_RPC.replace(
      'await this.applications().sessionLifecycle.delete(meta.id);',
      'notificationCenter().markReadForSession(meta.id);\n    this.deps.race?.onSessionDeleted(meta.id);\n    await this.applications().sessionLifecycle.delete(meta.id);',
    );
    const cascadeViolations = checkRpcDelegations(parseText(badCascade));
    expect(cascadeViolations.some((v) => v.includes('notificationCenter().markReadForSession'))).toBe(true);
    expect(cascadeViolations.some((v) => v.includes('race.onSessionDeleted'))).toBe(true);
  });

  it('反例：RemoteService 未转发 / 换源转发 application → 红', () => {
    const missing = checkRemoteServiceForwarding(
      parseText('class RemoteService { constructor(deps) { this.rpc = new RpcHandler({ settings: deps.settings }); } }'),
    );
    expect(missing.some((v) => v.includes('application: deps.application'))).toBe(true);

    const wrongSource = checkRemoteServiceForwarding(
      parseText('class RemoteService { constructor(deps) { this.rpc = new RpcHandler({ application: other.application }); } }'),
    );
    expect(wrongSource.some((v) => v.includes('原样是 deps.application'))).toBe(true);

    const spreadForm = checkRemoteServiceForwarding(
      parseText(
        'class RemoteService { constructor(deps) { this.rpc = new RpcHandler({ ...(deps.application ? { application: deps.application } : {}) }); } }',
      ),
    );
    expect(spreadForm.some((v) => v.includes('恰好一次转发'))).toBe(true);
  });

  it('反例：组合根双实例 / 未注入 / 只 import 不调用 → 红', () => {
    const twice = checkCompositionRoot(
      parseText('const a = createApplicationServices({});\nconst b = createApplicationServices({});\ninitRemoteSafely({ application: a });\nregisterIpc(a);'),
    );
    expect(twice.some((v) => v.includes('恰一次') && v.includes('2 次'))).toBe(true);

    const importOnly = checkCompositionRoot(parseText("import { createApplicationServices } from './x';\n"));
    expect(importOnly.some((v) => v.includes('恰一次') && v.includes('0 次'))).toBe(true);

    const missingRemote = checkCompositionRoot(
      parseText('const application = createApplicationServices({});\ninitRemoteSafely({ settings });\nregisterIpc(sessions, application);'),
    );
    expect(missingRemote.some((v) => v.includes('initRemoteSafely'))).toBe(true);

    const missingIpc = checkCompositionRoot(
      parseText('const application = createApplicationServices({});\ninitRemoteSafely({ application });\nregisterIpc(sessions);'),
    );
    expect(missingIpc.some((v) => v.includes('registerIpc'))).toBe(true);

    const wrongIdentity = checkCompositionRoot(
      parseText(
        'const application = createApplicationServices({});\nconst other = {};\ninitRemoteSafely({ application: other });\nregisterIpc(sessions, other);',
      ),
    );
    expect(wrongIdentity.some((v) => v.includes('initRemoteSafely'))).toBe(true);
    expect(wrongIdentity.some((v) => v.includes('registerIpc'))).toBe(true);
  });

  it('反例：Commit 2.1 七个应用服务缺失委托或绕过直调 → 红', () => {
    const wtIpcText = sourceOf('src/main/ipc/worktree.ipc.ts');
    const mutatedIpc = wtIpcText.replace(
      'handle(IPC.worktreeMergeDispatch, (_e, req: WorktreeMergeDispatchRequest) => apps.worktree.mergeDispatch(req));',
      'handle(IPC.worktreeMergeDispatch, (_e, req: WorktreeMergeDispatchRequest) => buildCommitPrompt(req));',
    );
    expect(mutatedIpc).not.toBe(wtIpcText);
    const ipcViolations = checkCommit2IpcDelegations(parseText(mutatedIpc, 'src/main/ipc/worktree.ipc.ts'));
    expect(ipcViolations.some((v) => v.includes('IPC.worktreeMergeDispatch') && v.includes('缺少对 apps.worktree.mergeDispatch'))).toBe(true);
    expect(ipcViolations.some((v) => v.includes('IPC.worktreeMergeDispatch') && v.includes('buildCommitPrompt'))).toBe(true);

    const wtText = sourceOf('src/main/remote/rpcWorktreeFsHandlers.ts');
    const mutatedWt = wtText.replace(
      'host.apps.worktree.mergeDispatch(',
      'buildCommitPrompt(',
    );
    expect(mutatedWt).not.toBe(wtText);
    const rpcViolations = checkCommit2RpcDelegations({
      sessionRoutes: parseFile('src/main/remote/rpcSessionRoutes.ts'),
      cronSkill: parseFile('src/main/remote/rpcCronSkillHandlers.ts'),
      worktreeFs: parseText(mutatedWt, 'src/main/remote/rpcWorktreeFsHandlers.ts'),
      race: parseFile('src/main/remote/rpcRaceHandlers.ts'),
    });
    expect(rpcViolations.some((v) => v.includes('RPC worktreeMergeDispatchRpc') && v.includes('缺少对 host.apps.worktree.mergeDispatch'))).toBe(true);
    expect(rpcViolations.some((v) => v.includes('RPC worktreeMergeDispatchRpc') && v.includes('buildCommitPrompt'))).toBe(true);
  });
});
