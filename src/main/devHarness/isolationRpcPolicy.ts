import { checkHarnessSessionLinkRpc } from './sessionLinkPolicy';
import { assertTurnChangeRpcParams } from './turnChangeIsolation';

export interface HarnessRpcPolicyPort {
  harnessEnabled(): boolean;
  configuration(): { profileDir: string; sandboxDir: string };
  deny(channel: string, detail: string): never;
  requireSourceSandboxPath(channel: string, value: unknown): void;
  requireSandboxPath(channel: string, value: unknown): void;
  requireWorkspaceFolders(channel: string, workspaceId: unknown, opts?: { sourceOnly?: boolean }): void;
  requireOwnedSessionRoots(channel: string, value: unknown, opts?: { sourceOnly?: boolean }): void;
  ownedSessionValue(value: unknown): string | undefined;
  requireOwnedSessionId(channel: string, sessionId: string | undefined): void;
  requireOwnedRaceId(channel: string, raceId: unknown): void;
  checkPromptPayload(channel: string, req: { attachments?: unknown; selections?: unknown }): void;
  checkSessionChangePath(channel: string, value: unknown): void;
}

const HARNESS_ALLOWED_RPC = new Set([
  'session.list',
  'session.listArchived',
  'session.digests',
  'session.getMessages',
  'session.getMessagesTail',
  'session.getTurnOutline',
  'session.messageBody',
  'session.workflowTranscript',
  'session.locate',
  'session.search',
  'session.getQueued',
  'session.getMeta',
  'session.getRuntime',
  'session.selectionSnapshot',
  'session.getUserImages',
  'session.getProviderCatalog',
  'session.changesList',
  'session.changesDiff',
  'engine.listAvailable',
  'engine.settingsCatalog',
  'settings.getPublic',
  'usage.stats',
  'usage.providerQuota',
  'race.list',
  'race.defaults',
  'race.seedCandidates',
  'prompts.list',
  'prompts.recordUse',
  'cron.list',
  'cron.runs',
  'workspace.list',
  'project.list',
  'sessionLink.state',
  'archive.deleteFlowStatus',
  'subagent.getApplyStatus',
  'worktree.pendingSummary',
  'notification.list',
  'notification.markRead',
  'notification.markReadForSession',
  'notification.markAllRead',
  'notification.clearRead',
  'approval.list',
  'device.createTransfer',
  'device.ping',
  'device.setVisibility',
  'device.report',
  'device.logs',
]);

export function assertHarnessRpcAllowed(
  method: string,
  params: Record<string, unknown>,
  options: { sanitizedSettingsPatch?: unknown } | undefined,
  port: HarnessRpcPolicyPort,
): void {
  const {
    requireSourceSandboxPath,
    requireSandboxPath,
    requireWorkspaceFolders,
    requireOwnedSessionRoots,
    ownedSessionValue,
    requireOwnedSessionId,
    requireOwnedRaceId,
    checkPromptPayload,
    checkSessionChangePath,
  } = port;

  function deny(channel: string, detail: string): never {
    return port.deny(channel, detail);
  }

  function checkRpcAttachmentPaths(channel: string, value: unknown, label = 'attachments'): void {
    if (value === undefined || value === null) return;
    if (!Array.isArray(value)) deny(channel, `${label} must be an array`);
    for (const item of value) {
      if (typeof item === 'string') {
        requireSandboxPath(channel, item);
      } else if (!item || typeof item !== 'object' || Array.isArray(item)) {
        deny(channel, `${label} entries must be sandbox paths or upload objects`);
      }
    }
  }

  function checkRemoteSettingsPatch(channel: string, patch: unknown): void {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) deny(channel, 'settings patch must be validated');
    if (Object.prototype.hasOwnProperty.call(patch, 'remote')) deny(channel, 'remote settings are not writable');
    const browserUse = (patch as { browserUse?: { mode?: unknown } }).browserUse;
    if (browserUse?.mode === 'everyday') deny(channel, 'everyday Chrome mode is forbidden');
  }

  if (!port.harnessEnabled()) return;
  const { profileDir, sandboxDir } = port.configuration();
  if (!profileDir || !sandboxDir) deny(method, 'isolation policy is not configured');
  if (process.env.CS_HARNESS_WITH_REMOTE !== '1') deny(method, 'remote RPC is disabled in this Harness run');
  if (method === 'workspace.create') {
    if (!Array.isArray(params.folders)) deny(method, 'workspace folders must be an array');
    for (const folder of params.folders) requireSourceSandboxPath(method, folder);
    return;
  }
  if (method === 'worktree.inspect') {
    if (params.cwd !== undefined) requireSourceSandboxPath(method, params.cwd);
    if (params.workspaceId !== undefined) requireWorkspaceFolders(method, params.workspaceId, { sourceOnly: true });
    return;
  }
  if (method === 'worktree.isolatePrecheck' || method === 'worktree.branchToWorktree' || method === 'worktree.implementPlanInWorktree') {
    requireOwnedSessionRoots(method, params, { sourceOnly: true });
    return;
  }
  if (method === 'worktree.mergePrecheck') {
    requireOwnedSessionRoots(method, params);
    return;
  }
  if (method === 'session.workspaceUpdate') {
    requireOwnedSessionRoots(method, params);
    if (params.members !== undefined) {
      if (!Array.isArray(params.members)) deny(method, 'workspace members must be an array');
      for (const member of params.members) requireSandboxPath(method, member);
    }
    if (params.activeCwd !== undefined) requireSandboxPath(method, params.activeCwd);
    if (params.workspaceId !== undefined) requireWorkspaceFolders(method, params.workspaceId);
    return;
  }
  if (method === 'session.create') {
    if (params.worktree !== undefined) deny(method, 'worktree creation is disabled in Harness mode');
    for (const field of ['raceId', 'derivedKind', 'parentSessionId', 'scheduleAntigravitySlot']) {
      if (params[field] !== undefined) deny(method, `${field} is disabled in Harness mode`);
    }
    requireSourceSandboxPath(method, params.cwd);
    if (params.workspaceId !== undefined) requireWorkspaceFolders(method, params.workspaceId, { sourceOnly: true });
    return;
  }
  if (method === 'trust.confirm') {
    requireSandboxPath(method, params.cwd);
    return;
  }
  if (method === 'settings.update') {
    if (!options || !Object.prototype.hasOwnProperty.call(options, 'sanitizedSettingsPatch')) {
      deny(method, 'settings patch must be validated before asserting Harness access');
    }
    checkRemoteSettingsPatch(method, options.sanitizedSettingsPatch);
    return;
  }
  if (method === 'session.send' || method === 'session.enqueue') {
    requireOwnedSessionId(method, ownedSessionValue(params));
    checkPromptPayload(method, params);
    return;
  }
  if (method === 'session.changesDiff') {
    requireOwnedSessionId(method, ownedSessionValue(params));
    checkSessionChangePath(method, params.path);
    return;
  }
  if (method === 'race.create') {
    requireOwnedSessionRoots(method, params.parentSessionId);
    if (params.cwd !== undefined && params.cwd !== '') requireSandboxPath(method, params.cwd);
    checkRpcAttachmentPaths(method, params.images, 'images');
    checkRpcAttachmentPaths(method, params.attachments, 'attachments');
    return;
  }
  if (method === 'race.distillStart') {
    requireOwnedSessionRoots(method, typeof params.hostSessionId === 'string' ? params.hostSessionId : undefined);
    return;
  }
  if (method === 'race.distillCancel' || method === 'race.distillGet') {
    requireOwnedSessionId(method, typeof params.hostSessionId === 'string' ? params.hostSessionId : undefined);
    return;
  }
  if (method === 'race.unsubscribeLane') {
    if (params.raceId !== undefined) requireOwnedRaceId(method, params.raceId);
    if (params.sessionId !== undefined) {
      requireOwnedSessionId(method, typeof params.sessionId === 'string' ? params.sessionId : undefined);
    }
    return;
  }
  const ownedRaceRpcMethods = new Set([
    'race.get',
    'race.messages',
    'race.subscribeLane',
    'race.steer',
    'race.cancelSteer',
    'race.dismissSteer',
    'race.stop',
    'race.resume',
    'race.adopt',
    'race.revise',
    'race.finalize',
    'race.reopen',
    'race.setPreJudgeMode',
    'race.artifact',
    'race.handoffToHost',
    'race.messageBody',
    'race.workflowTranscript',
    'race.overrideAudit',
    'race.eliminateRacer',
    'race.retryRacer',
    'race.acceptPreJudge',
    'race.dismissPreJudge',
    'race.updateRole',
    'race.stopRole',
    'race.restartPlanning',
    'race.rerunJudge',
    'race.revokeAdopt',
    // Multi-role audit RPCs (registered on cs-1224-zfxh branch; kept as literals here to avoid editing rpcRaceRoutes.ts).
    'race.setAuditorRoster',
    'race.retryAuditor',
    'race.eliminateAuditor',
  ]);
  if (ownedRaceRpcMethods.has(method)) {
    requireOwnedRaceId(method, params.raceId);
    if (method === 'race.steer') {
      checkRpcAttachmentPaths(method, params.images, 'images');
      checkRpcAttachmentPaths(method, params.attachments, 'attachments');
    }
    return;
  }
  if (method === 'sidechat.open') {
    requireOwnedSessionId(method, typeof params.parentId === 'string' ? params.parentId : undefined);
    return;
  }
  const terminalRpcMethods = new Set([
    'terminal.open',
    'terminal.input',
    'terminal.resize',
    'terminal.dispose',
    'terminal.list',
    'terminal.attach',
    'terminal.detach',
  ]);
  if (terminalRpcMethods.has(method)) {
    requireOwnedSessionId(method, ownedSessionValue(params));
    if (method === 'terminal.attach' || method === 'terminal.detach') {
      if (typeof params.terminalId !== 'string' || !params.terminalId) deny(method, 'missing terminal id');
    }
    return;
  }
  const ownedRpcMethods = new Set([
    'approval.respond',
    'session.cancel',
    'session.setArchived',
    'session.markRead',
    'session.rename',
    'session.setModel',
    'session.setEffort',
    'session.setMode',
    'session.setPlanMode',
    'session.setPinned',
    'session.setLocked',
    'session.setSwarm',
    'session.warmUp',
    'session.compact',
    'session.continue',
    'session.retryCancel',
    'session.retryNow',
    'session.undo',
    'session.fork',
    'sidechat.promote',
    'session.forkToEngine',
    'session.send',
    'session.enqueue',
    'session.changesList',
    'session.turnChanges',
    'session.turnChangesSummary',
    'session.turnFileDiff',
    'screencast.activity',
  ]);
  if (ownedRpcMethods.has(method)) {
    requireOwnedSessionId(method, ownedSessionValue(params));
    assertTurnChangeRpcParams(method, params, deny, requireSandboxPath);
    return;
  }
  if (checkHarnessSessionLinkRpc(method, params, requireOwnedSessionId)) return;
  if (HARNESS_ALLOWED_RPC.has(method)) return;
  deny(method, 'RPC method is not in the Harness allowlist');
}
