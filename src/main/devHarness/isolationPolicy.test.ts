import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CUSTOM_ACP_CHAT_ONLY_CWD } from '@shared/customAcp';
import { IPC } from '@shared/ipc';
import type { SessionMeta } from '@shared/types';

import { ENGINE_ISOLATION_MATRIX, harnessEngineEnv, sanitizedHarnessEnv } from './engineIsolation';
import {
  assertHarnessIpcAllowed,
  assertHarnessRpcAllowed,
  beginHarnessIpc,
  configureHarnessIsolation,
  configureHarnessSafeStorage,
  configureHarnessWorkspaceAccess,
  endHarnessIpc,
  HarnessIsolationError,
  harnessEnabled,
  harnessOwnedRaceIds,
  isHarnessWebUrlAllowed,
  seedHarnessOwnedRaces,
  seedHarnessOwnedSessions,
  setHarnessRunLease,
  trackHarnessIpcResult,
  trackHarnessRpcResult,
} from './isolationPolicy';

let root = '';
let sandbox = '';
let userData = '';
let sessionMetas = new Map<string, SessionMeta>();
let workspaceFolders = new Map<string, string[]>();
let existingTerminals = new Set<string>();
let existingCronIds = new Set<string>();
let defaultAppDescriptor: PropertyDescriptor | undefined;

function makeMeta(id: string, cwd: string, extra: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine: 'kimi',
    title: id,
    cwd,
    chatMode: 'work',
    modelId: 'synthetic',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...extra,
  };
}

function ownSession(meta: SessionMeta): void {
  sessionMetas.set(meta.id, meta);
  trackHarnessIpcResult(IPC.sessionCreate, { id: meta.id });
}

beforeEach(() => {
  defaultAppDescriptor = Object.getOwnPropertyDescriptor(process, 'defaultApp');
  Object.defineProperty(process, 'defaultApp', { value: true, configurable: true, writable: true });
  vi.stubEnv('CS_TEST_HARNESS', '1');
  root = mkdtempSync(join(tmpdir(), 'cs-harness-policy-'));
  sandbox = join(root, 'sandboxes');
  userData = join(root, 'userdata');
  sessionMetas = new Map();
  workspaceFolders = new Map();
  existingTerminals = new Set();
  existingCronIds = new Set();
  configureHarnessIsolation({ bootId: 'boot-test', profileDir: root, sandboxDir: sandbox });
  configureHarnessWorkspaceAccess({
    userDataDir: userData,
    metaOf: (sessionId) => sessionMetas.get(sessionId),
    workspaceFoldersById: (workspaceId) => workspaceFolders.get(workspaceId),
    terminalExists: (id) => existingTerminals.has(id),
    cronTaskExists: (id) => existingCronIds.has(id),
  });
});

afterEach(() => {
  if (defaultAppDescriptor) Object.defineProperty(process, 'defaultApp', defaultAppDescriptor);
  else Reflect.deleteProperty(process, 'defaultApp');
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('HarnessIsolationPolicy', () => {
  it('Codex Provider 目录只读通道允许访问，隐藏设置写入仍拒绝', () => {
    expect(() => assertHarnessIpcAllowed(IPC.codexProviderCatalog, ['openai', {}])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.codexProviderCatalogsGet, [])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.settingsSet, [{ codexHiddenModels: ['gpt-test'] }])).toThrow(HarnessIsolationError);
  });

  it('只读 appInfoGet / systemThemeGet 与纯界面 themeSync 允许访问；terminal:* 仅放行沙盒 + 自有会话/已登记终端', () => {
    expect(() => assertHarnessIpcAllowed(IPC.appInfoGet, [])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.systemThemeGet, [])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.themeSync, [{ mode: 'light' }])).not.toThrow();

    // 未拥有会话 / 越界 cwd / 未登记终端 id / 缺 owner 或带 owner 碰撞既有终端 一律硬拒
    existingTerminals.add('preexisting-term');
    expect(() => assertHarnessIpcAllowed(IPC.terminalCreate, ['preexisting-term', sandbox])).toThrow(HarnessIsolationError);
    trackHarnessIpcResult(IPC.sessionCreate, { id: 'owned-session' });
    expect(() => assertHarnessIpcAllowed(IPC.terminalCreate, ['preexisting-term', sandbox, 'owned-session'])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.terminalCreate, ['t1', sandbox, 's1'])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.terminalCreate, ['t1', '/real-project', 'owned-session'])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.terminalResize, ['t1', 80, 24])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.terminalInput, ['t1', 'ls\n'])).toThrow(HarnessIsolationError);

    // handler 失败（未调用 trackHarnessIpcResult）不得预登记终端 id
    expect(() => assertHarnessIpcAllowed(IPC.terminalCreate, ['t-fail', sandbox, 'owned-session'])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.terminalInput, ['t-fail', 'ls\n'])).toThrow(HarnessIsolationError);

    // 自有会话 + 沙盒 cwd 成功建档后，仅该终端 id 的 input/resize/dispose 放行；dispose 成功后立即失效
    expect(() => assertHarnessIpcAllowed(IPC.terminalCreate, ['t1', sandbox, 'owned-session'])).not.toThrow();
    trackHarnessIpcResult(IPC.terminalCreate, '', ['t1', sandbox, 'owned-session']);
    expect(() => assertHarnessIpcAllowed(IPC.terminalInput, ['t1', 'ls\n'])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.terminalResize, ['t1', 80, 24])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.terminalResize, ['t1', 0, 24])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.terminalInput, ['t2', 'ls\n'])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.terminalDispose, ['t2'])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.terminalDispose, ['t1'])).not.toThrow();
    trackHarnessIpcResult(IPC.terminalDispose, undefined, ['t1']);
    expect(() => assertHarnessIpcAllowed(IPC.terminalInput, ['t1', 'ls\n'])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.terminalResize, ['t1', 80, 24])).toThrow(HarnessIsolationError);
  });

  it('cronSave/cronDelete 仅放行沙盒路径 + 全量自有会话 + 显式安全非保留 id，cronRunNow 保持拦截', () => {
    trackHarnessIpcResult(IPC.sessionCreate, { id: 'owned-cron-session' });
    existingCronIds.add('preexisting-cron');
    expect(() => assertHarnessIpcAllowed(IPC.cronSave, [{ id: '', cwd: sandbox }])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.cronSave, [{ id: 'new', cwd: sandbox }])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.cronSave, [{ id: '_unsafe', cwd: sandbox }])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.cronSave, [{ id: 'preexisting-cron', cwd: sandbox }])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.cronSave, [{ id: 'c1', cwd: '/real-project' }])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.cronSave, [{ id: 'c1', cwd: sandbox, sessionId: 'foreign' }])).toThrow(HarnessIsolationError);
    // 多目标 sessionIds 逐项校验（严禁只校验第 0 项漏放第 1..N 项）
    expect(() => assertHarnessIpcAllowed(IPC.cronSave, [{ id: 'c1', cwd: sandbox, sessionIds: ['owned-cron-session', 'foreign'] }])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.cronSave, [{ id: 'c1', cwd: sandbox, sessionIds: [{ sessionId: 'owned-cron-session' }] }])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.cronSave, [{ id: 'c1', cwd: sandbox, sessionIds: [] }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.cronDelete, ['unowned-cron'])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.cronRunNow, ['c1'])).toThrow(HarnessIsolationError);

    // handler 失败（未调用 trackHarnessIpcResult）不得授予删除权
    const failedTask = { id: 'cron-fail-1', cwd: sandbox, sessionId: 'owned-cron-session' };
    expect(() => assertHarnessIpcAllowed(IPC.cronSave, [failedTask])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.cronDelete, ['cron-fail-1'])).toThrow(HarnessIsolationError);

    const validTask = {
      id: 'cron-e2e-1',
      name: 'E2E',
      cron: '0 9 * * *',
      prompt: 'hi',
      engine: 'kimi',
      cwd: sandbox,
      sessionId: 'owned-cron-session',
      sessionIds: ['owned-cron-session'],
      enabled: false,
      createdAt: 1,
    };
    expect(() => assertHarnessIpcAllowed(IPC.cronSave, [validTask])).not.toThrow();
    trackHarnessIpcResult(IPC.cronSave, [validTask], [validTask]);
    expect(() => assertHarnessIpcAllowed(IPC.cronDelete, ['cron-e2e-1'])).not.toThrow();
    trackHarnessIpcResult(IPC.cronDelete, [], ['cron-e2e-1']);
    expect(() => assertHarnessIpcAllowed(IPC.cronDelete, ['cron-e2e-1'])).toThrow(HarnessIsolationError);
  });

  it('文件写必须同时约束目标与自报 root，生产路径在调用前硬拒', () => {
    const target = join(sandbox, 'demo', 'a.ts');
    expect(() => assertHarnessIpcAllowed(IPC.fsWrite, [target, 'body', sandbox])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.fsWrite, [target, 'body', join(sandbox, 'demo')])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.fsWrite, [target, 'body', '/'])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.fsWrite, ['/real-project/a.ts', 'body', '/real-project'])).toThrow(
      HarnessIsolationError,
    );
  });

  it('会话删除只允许当前 boot + run 登记的所有权，标题不是证据', () => {
    expect(() => assertHarnessIpcAllowed(IPC.sessionDelete, ['imported-session'])).toThrow('not owned');
    trackHarnessIpcResult(IPC.sessionCreate, { id: 'owned-session', title: '[another-run] forged' });
    expect(() => assertHarnessIpcAllowed(IPC.sessionDelete, ['owned-session'])).not.toThrow();
    setHarnessRunLease('next-run');
    expect(() => assertHarnessIpcAllowed(IPC.sessionDelete, ['owned-session'])).toThrow('active run');
  });

  it('run 租约等待在途 IPC 清零，并拒绝日常 Chrome 与敏感设置', () => {
    beginHarnessIpc();
    expect(() => setHarnessRunLease('busy-run')).toThrow('in flight');
    endHarnessIpc();
    expect(setHarnessRunLease('free-run')).toEqual({ runId: 'free-run', generation: 1 });
    expect(() => assertHarnessIpcAllowed(IPC.settingsSet, [{ browserUse: { mode: 'everyday' } }])).toThrow('forbidden');
    expect(() => assertHarnessIpcAllowed(IPC.settingsSet, [{ remote: { enabled: true } }])).toThrow('not allowed');
  });

  it('默认拒绝未知、越界读取与原生截图，profile 凭据不可经 fs/attachment 读取', () => {
    expect(() => assertHarnessIpcAllowed('future:unknown', [])).toThrow('allowlist');
    expect(() => assertHarnessIpcAllowed(IPC.fsGitStatus, ['/real-project'])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.gitBaseContent, ['/real-project', '/real-project/a.ts'])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.attachmentDataUrl, ['/real-project/photo.png'])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.attachmentDataUrl, [join(sandbox, 'photo.png')])).not.toThrow();
    for (const secret of ['instance.json', 'remote-identity.json', 'webPasswords.json', 'userdata/settings.json', 'home/.codex/auth.json']) {
      expect(() => assertHarnessIpcAllowed(IPC.attachmentDataUrl, [join(root, secret)])).toThrow('outside the Harness sandbox');
      expect(() => assertHarnessIpcAllowed(IPC.fsRead, [join(root, secret)])).toThrow('outside the Harness sandbox');
    }
    expect(() => assertHarnessIpcAllowed(IPC.fsTree, [sandbox, '../../instance.json'])).toThrow('outside the Harness sandbox');
    expect(() => assertHarnessIpcAllowed(IPC.fsTree, [sandbox, 'demo'])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.webExternalCapture, [{ id: 'window-1' }])).toThrow(HarnessIsolationError);
  });

  it('Harness 只在真实 Electron dev 进程显式开启', () => {
    expect(harnessEnabled()).toBe(true);
    Object.defineProperty(process, 'defaultApp', { value: false, configurable: true, writable: true });
    expect(harnessEnabled()).toBe(false);
    Reflect.deleteProperty(process, 'defaultApp');
    expect(harnessEnabled()).toBe(false);
    Object.defineProperty(process, 'defaultApp', { value: true, configurable: true, writable: true });
    vi.stubEnv('CS_TEST_HARNESS', '0');
    expect(harnessEnabled()).toBe(false);
  });

  it('重复 configure 同路径幂等，不重置 run 租约与所有权', () => {
    expect(setHarnessRunLease('run-a')).toEqual({ runId: 'run-a', generation: 1 });
    trackHarnessIpcResult(IPC.sessionCreate, { id: 'owned-session' });
    configureHarnessIsolation({ bootId: 'boot-test', profileDir: root, sandboxDir: sandbox });
    expect(() => assertHarnessIpcAllowed(IPC.sessionDelete, ['owned-session'])).not.toThrow();
    expect(setHarnessRunLease('run-b')).toEqual({ runId: 'run-b', generation: 2 });
  });

  it('fsWatch 逐项校验，fsMove/fsCopy 同时约束源与目标，fsResolve 只认本 run 会话', () => {
    expect(() => assertHarnessIpcAllowed(IPC.fsWatch, [[join(sandbox, 'a.ts')]])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.fsWatch, [[join(sandbox, 'a.ts'), '/real-project/a.ts']])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.fsMove, [sandbox, join(sandbox, 'a.ts'), '/real-project'])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.fsCopy, [sandbox, join(sandbox, 'a.ts'), join(sandbox, 'dest')])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.fsResolve, ['unknown-session', 'a.ts'])).toThrow('not owned');
    trackHarnessIpcResult(IPC.sessionCreate, { id: 'owned-session' });
    expect(() => assertHarnessIpcAllowed(IPC.fsResolve, ['owned-session', 'a.ts'])).not.toThrow();
  });

  it('远程 RPC 只有显式开启后才可用，且共享同一沙盒与所有权边界', () => {
    expect(() => assertHarnessRpcAllowed('session.list', {})).toThrow('disabled');
    vi.stubEnv('CS_HARNESS_WITH_REMOTE', '1');
    expect(() => assertHarnessRpcAllowed('session.create', { cwd: '/real-project' })).toThrow(HarnessIsolationError);
    expect(() => assertHarnessRpcAllowed('session.create', { cwd: sandbox, workspaceId: 'real-workspace' })).toThrow(HarnessIsolationError);
    expect(() => assertHarnessRpcAllowed('session.create', { cwd: sandbox, worktree: true })).toThrow('worktree creation');
    expect(() => assertHarnessRpcAllowed('terminal.open', { sessionId: 's1' })).toThrow('not owned');
    trackHarnessRpcResult('session.create', { id: 'owned-rpc' });
    expect(() => assertHarnessRpcAllowed('terminal.open', { sessionId: 'owned-rpc' })).not.toThrow();
    expect(() => assertHarnessRpcAllowed('terminal.input', { sessionId: 'owned-rpc', data: 'ls\n' })).not.toThrow();
    expect(() => assertHarnessRpcAllowed('terminal.attach', { sessionId: 'owned-rpc', terminalId: 't1' })).not.toThrow();
    expect(() => assertHarnessRpcAllowed('terminal.attach', { sessionId: 'owned-rpc' })).toThrow('missing terminal id');
    expect(() => assertHarnessRpcAllowed('settings.update', { browserUse: { mode: 'everyday' } })).toThrow('validated');
    expect(() =>
      assertHarnessRpcAllowed('settings.update', { browserUse: { mode: 'everyday' } }, { sanitizedSettingsPatch: { browserUse: { mode: 'everyday' } } }),
    ).toThrow('forbidden');
    expect(() =>
      assertHarnessRpcAllowed('settings.update', { remote: { enabled: true } }, { sanitizedSettingsPatch: { remote: { enabled: true } } }),
    ).toThrow('remote settings');
    expect(() =>
      assertHarnessRpcAllowed('settings.update', { language: 'en' }, { sanitizedSettingsPatch: { language: 'en' } }),
    ).not.toThrow();
    expect(() => assertHarnessRpcAllowed('session.list', {})).not.toThrow();
  });

  it('profile 持久化的历史会话在重启后仍可驱动，但当前 run 新建会话仍受 run 租约约束', () => {
    seedHarnessOwnedSessions(['persisted-session']);
    expect(() => assertHarnessIpcAllowed(IPC.sessionPrompt, [{ sessionId: 'persisted-session', text: 'hi' }])).not.toThrow();
    setHarnessRunLease('new-run');
    expect(() => assertHarnessIpcAllowed(IPC.sessionPrompt, [{ sessionId: 'persisted-session', text: 'hi' }])).not.toThrow();
    trackHarnessIpcResult(IPC.sessionCreate, { id: 'current-run-session' });
    expect(() => assertHarnessIpcAllowed(IPC.sessionPrompt, [{ sessionId: 'current-run-session', text: 'hi' }])).not.toThrow();
    setHarnessRunLease('other-run');
    expect(() => assertHarnessIpcAllowed(IPC.sessionPrompt, [{ sessionId: 'current-run-session', text: 'hi' }])).toThrow('active run');
  });

  it('RPC session.create 返回 {sessionId, session} 也登记所有权并可发送/归档', () => {
    vi.stubEnv('CS_HARNESS_WITH_REMOTE', '1');
    trackHarnessRpcResult('session.create', { sessionId: 'rpc-owned', session: { id: 'rpc-owned' } });
    for (const method of ['session.send', 'session.enqueue', 'session.cancel', 'session.setArchived', 'session.markRead', 'approval.respond', 'session.rename']) {
      expect(() => assertHarnessRpcAllowed(method, { sessionId: 'rpc-owned' })).not.toThrow();
      expect(() => assertHarnessRpcAllowed(method, { sessionId: 'foreign-session' })).toThrow('active run');
    }
  });

  it('远程只读状态通道不被 remote: 前缀误拦截，写通道仍默认关闭', () => {
    expect(() => assertHarnessIpcAllowed(IPC.remoteGetStatus, [])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.remotePushList, [])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.remoteGetHostSecret, [])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.remoteConfigure, [{ enabled: true }])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.remoteGeneratePairing, [])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.remoteRevokeDevice, ['device-1'])).toThrow(HarnessIsolationError);
    vi.stubEnv('CS_HARNESS_WITH_REMOTE', '1');
    expect(() => assertHarnessIpcAllowed(IPC.remoteGeneratePairing, [])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.remoteRevokeDevice, ['device-1'])).not.toThrow();
  });

  it('Harness 远程配置只接受隔离 LAN，拒绝外部中继与其他 provider', () => {
    vi.stubEnv('CS_HARNESS_WITH_REMOTE', '1');
    expect(() => assertHarnessIpcAllowed(IPC.remoteConfigure, [{ enabled: true, providers: { lan: { enabled: true } } }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.remoteConfigure, [{ relayUrl: 'wss://relay.example/ws' }])).toThrow('external relayUrl');
    expect(() => assertHarnessIpcAllowed(IPC.remoteConfigure, [{ relayExtraUrls: ['wss://relay.example/ws'] }])).toThrow('extra relay URLs');
    expect(() => assertHarnessIpcAllowed(IPC.remoteConfigure, [{ providers: { tailscale: { enabled: true } } }])).toThrow('provider tailscale');
    expect(() => assertHarnessIpcAllowed(IPC.remoteConfigure, [{ tailscaleRelayEnabled: true }])).toThrow('provider tailscale');
    expect(() => assertHarnessIpcAllowed(IPC.remoteConfigure, [{ tailscaleRelayEnabled: false }])).toThrow('provider tailscale');
    expect(() => assertHarnessIpcAllowed(IPC.remoteConfigure, [{ lanRelayEnabled: false }])).toThrow('only the isolated LAN');
    expect(() => assertHarnessIpcAllowed(IPC.remoteConfigure, [{ lanRelayEnabled: true }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.remoteConfigure, [{ providers: { lan: { enabled: false } } }])).toThrow('only the isolated LAN');
    expect(() => assertHarnessIpcAllowed(IPC.remoteConfigure, [{ providers: { lan: {} } }])).toThrow('only the isolated LAN');
  });

  it('PWA 正常只读 RPC 不被 allowlist 误伤', () => {
    vi.stubEnv('CS_HARNESS_WITH_REMOTE', '1');
    for (const method of [
      'cron.list',
      'cron.runs',
      'workspace.list',
      'project.list',
      'sessionLink.state',
      'archive.deleteFlowStatus',
      'subagent.getApplyStatus',
      'worktree.pendingSummary',
    ]) {
      expect(() => assertHarnessRpcAllowed(method, {})).not.toThrow();
    }
    expect(() => assertHarnessRpcAllowed('cron.save', {})).toThrow('allowlist');
  });

  it('SessionLink 仅放行自有会话的只读查询（IPC/RPC），写通道保持硬拒', () => {
    expect(() => assertHarnessIpcAllowed(IPC.sessionLinkState, [])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.sessionLinkListCandidates, [null])).toThrow('invalid session-link request');
    expect(() => assertHarnessIpcAllowed(IPC.sessionLinkListCandidates, [[]])).toThrow('invalid session-link request');
    expect(() => assertHarnessIpcAllowed(IPC.sessionLinkListCandidates, [{ hostSessionId: '   ' }])).toThrow('missing session id');
    expect(() => assertHarnessIpcAllowed(IPC.sessionLinkListCandidates, [{ hostSessionId: 'foreign' }])).toThrow('not owned');
    expect(() => assertHarnessIpcAllowed(IPC.sessionLinkSourceOutline, [{ hostSessionId: 'foreign' }])).toThrow('not owned');
    expect(() => assertHarnessIpcAllowed(IPC.sessionLinkOutline, [{ hostSessionId: 'foreign', targetSessionId: 'owned-a' }])).toThrow('not owned');

    const a = join(sandbox, 'repo-a');
    const b = join(sandbox, 'repo-b');
    ownSession(makeMeta('owned-a', a));
    ownSession(makeMeta('owned-b', b));
    expect(() => assertHarnessIpcAllowed(IPC.sessionLinkListCandidates, [{ hostSessionId: 'owned-a', query: 'fork' }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.sessionLinkSourceOutline, [{ hostSessionId: 'owned-a' }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.sessionLinkOutline, [{ hostSessionId: 'owned-a', targetSessionId: 'owned-b' }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.sessionLinkOutline, [{ hostSessionId: 'owned-a', targetSessionId: 'foreign' }])).toThrow('not owned');
    expect(() => assertHarnessIpcAllowed(IPC.sessionLinkOutline, [{ hostSessionId: 'owned-a', targetSessionId: '  ' }])).toThrow('missing session id');

    for (const deniedIpc of [IPC.sessionLinkSubmit, IPC.sessionLinkCancel, IPC.sessionLinkDismissAlerts]) {
      expect(() => assertHarnessIpcAllowed(deniedIpc, [{ hostSessionId: 'owned-a' }])).toThrow('operation family is disabled');
    }

    // RPC 仍受 CS_HARNESS_WITH_REMOTE=1 门禁约束
    expect(() => assertHarnessRpcAllowed('sessionLink.listCandidates', { hostSessionId: 'owned-a' })).toThrow('disabled');
    vi.stubEnv('CS_HARNESS_WITH_REMOTE', '1');
    expect(() => assertHarnessRpcAllowed('sessionLink.state', {})).not.toThrow();
    expect(() => assertHarnessRpcAllowed('sessionLink.listCandidates', { hostSessionId: 'owned-a' })).not.toThrow();
    expect(() => assertHarnessRpcAllowed('sessionLink.listCandidates', { sessionId: 'owned-a' })).not.toThrow();
    expect(() => assertHarnessRpcAllowed('sessionLink.listCandidates', { hostSessionId: 'foreign' })).toThrow('not owned');
    expect(() => assertHarnessRpcAllowed('sessionLink.listCandidates', { sessionId: '  ' })).toThrow('missing session id');
    expect(() => assertHarnessRpcAllowed('sessionLink.sourceOutline', { sessionId: 'owned-a' })).not.toThrow();
    expect(() => assertHarnessRpcAllowed('sessionLink.sourceOutline', { hostSessionId: 'foreign' })).toThrow('not owned');
    expect(() => assertHarnessRpcAllowed('sessionLink.outline', { sessionId: 'owned-a', targetSessionId: 'owned-b' })).not.toThrow();
    expect(() => assertHarnessRpcAllowed('sessionLink.outline', { hostSessionId: 'owned-a', targetSessionId: 'foreign' })).toThrow('not owned');
    expect(() => assertHarnessRpcAllowed('sessionLink.outline', { hostSessionId: 'foreign', targetSessionId: 'owned-b' })).toThrow('not owned');

    for (const deniedRpc of ['sessionLink.submit', 'sessionLink.cancel', 'sessionLink.dismissAlerts']) {
      expect(() => assertHarnessRpcAllowed(deniedRpc, { hostSessionId: 'owned-a', linkId: 'l1' })).toThrow('allowlist');
    }
  });

  it('提示词读写走真实 IPC 且不开放原生文件导入导出', () => {
    expect(() => assertHarnessIpcAllowed(IPC.promptsList, [])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.promptsSave, [{ title: 't', content: 'c' }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.promptsTogglePin, ['p1'])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.promptsRecordUse, ['p1'])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.promptsImportFile, ['replace'])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.promptsExportFile, [])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.raceBattleReportSave, [{ filename: 'a.png', ext: 'png', data: new Uint8Array([1]) }])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.promptsRevealFile, [])).toThrow(HarnessIsolationError);
    vi.stubEnv('CS_HARNESS_WITH_REMOTE', '1');
    expect(() => assertHarnessRpcAllowed('prompts.recordUse', { id: 'p1' })).not.toThrow();
  });

  it('自定义 ACP 配置与只读扫描走隔离 userData IPC，原生文件框与外部进程探针保持硬拒', () => {
    expect(() => assertHarnessIpcAllowed(IPC.customAcpList, [])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.customAcpUpsert, [{ label: 'Demo', enabled: true, command: 'node', args: [] }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.customAcpDelete, ['demo'])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.customAcpReorder, [['demo']])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.customAcpSetGroupAnchor, [{ afterBuiltin: 'codex' }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.customAcpDiscover, [])).not.toThrow();

    expect(() => assertHarnessIpcAllowed(IPC.customAcpGetTrustSummary, ['demo', CUSTOM_ACP_CHAT_ONLY_CWD])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.customAcpGetTrustSummary, ['demo', join(sandbox, 'repo')])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.customAcpGetTrustSummary, ['', CUSTOM_ACP_CHAT_ONLY_CWD])).toThrow('missing custom ACP profile id');
    expect(() => assertHarnessIpcAllowed(IPC.customAcpGetTrustSummary, ['demo', '/etc'])).toThrow('outside the Harness sandbox');

    expect(() => assertHarnessIpcAllowed(IPC.customAcpProbe, ['demo', 'handshake'])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.customAcpPickExecutable, [])).toThrow(HarnessIsolationError);
  });

  it('派生会话与父会话同属当前 run，允许继续驱动和清理', () => {
    trackHarnessIpcResult(IPC.sessionCreate, { id: 'parent' });
    trackHarnessIpcResult(IPC.sessionFork, { id: 'sidechat' });
    trackHarnessIpcResult(IPC.sessionForkEngine, { id: 'engine-fork' });
    expect(() => assertHarnessIpcAllowed(IPC.sessionPrompt, [{ sessionId: 'sidechat', text: 'hi' }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.sessionDelete, ['sidechat'])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.sessionDelete, ['engine-fork'])).not.toThrow();
    vi.stubEnv('CS_HARNESS_WITH_REMOTE', '1');
    trackHarnessRpcResult('session.fork', { sessionId: 'rpc-sidechat' });
    expect(() => assertHarnessRpcAllowed('session.send', { sessionId: 'rpc-sidechat', text: 'hi' })).not.toThrow();
  });

  it('sidechat.open / sidechat.promote 校验自有归属并把产物纳入当前 run', () => {
    trackHarnessIpcResult(IPC.sessionCreate, { id: 'host-sc' });
    vi.stubEnv('CS_HARNESS_WITH_REMOTE', '0');
    expect(() => assertHarnessRpcAllowed('sidechat.open', { parentId: 'host-sc' })).toThrow('remote RPC is disabled');
    vi.stubEnv('CS_HARNESS_WITH_REMOTE', '1');

    expect(() => assertHarnessRpcAllowed('sidechat.open', { parentId: 'host-sc' })).not.toThrow();
    expect(() => assertHarnessRpcAllowed('sidechat.open', { parentId: 'foreign-host' })).toThrow('not owned');
    expect(() => assertHarnessRpcAllowed('sidechat.open', { sessionId: 'host-sc' })).toThrow('missing session id');
    expect(() => assertHarnessRpcAllowed('session.send', { sessionId: 'mobile-branch-1', text: 'hi' })).toThrow('not owned');

    trackHarnessRpcResult('sidechat.open', { id: 'mobile-branch-1', sidechat: true });
    expect(() => assertHarnessRpcAllowed('session.send', { sessionId: 'mobile-branch-1', text: 'hi' })).not.toThrow();
    expect(() => assertHarnessRpcAllowed('sidechat.promote', { sessionId: 'mobile-branch-1', opId: 'op-mobile-1' })).not.toThrow();

    trackHarnessRpcResult('sidechat.promote', { sessionId: 'mobile-promoted-1', session: { id: 'mobile-promoted-1' } });
    expect(() => assertHarnessRpcAllowed('session.send', { sessionId: 'mobile-promoted-1', text: 'after promote' })).not.toThrow();
    expect(() => assertHarnessRpcAllowed('sidechat.close', { sessionId: 'mobile-branch-1' })).toThrow('not in the Harness allowlist');
  });

  it('Workspace 创建与绑定逐根校验，Worktree 创建仍默认拒绝', () => {
    const a = join(sandbox, 'a');
    const b = join(sandbox, 'b');
    workspaceFolders.set('ws-ok', [a, b]);
    workspaceFolders.set('ws-bad', [a, '/real-project']);
    expect(() => assertHarnessIpcAllowed(IPC.workspaceCreate, [{ folders: [a, b] }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.workspaceCreate, [{ folders: [a, '/real-project'] }])).toThrow('outside the Harness sandbox');
    expect(() => assertHarnessIpcAllowed(IPC.sessionCreate, [{ cwd: a, workspaceId: 'ws-ok' }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.sessionCreate, [{ cwd: a, workspaceId: 'ws-bad' }])).toThrow('outside the Harness sandbox');
    expect(() => assertHarnessIpcAllowed(IPC.sessionCreate, [{ cwd: a, workspaceId: 'ws-missing' }])).toThrow('workspace folders are unavailable');
    expect(() => assertHarnessIpcAllowed(IPC.sessionCreate, [{ cwd: a, worktree: { mode: 'new' } }])).toThrow('worktree is disabled');
    expect(() => assertHarnessIpcAllowed(IPC.worktreeInspect, [{ workspaceId: 'ws-ok' }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.worktreeInspect, [{ workspaceId: 'ws-bad' }])).toThrow('outside the Harness sandbox');
    vi.stubEnv('CS_HARNESS_WITH_REMOTE', '1');
    expect(() => assertHarnessRpcAllowed('workspace.create', { folders: [a, b] })).not.toThrow();
    expect(() => assertHarnessRpcAllowed('workspace.create', { folders: [a, '/real-project'] })).toThrow('outside the Harness sandbox');
    expect(() => assertHarnessRpcAllowed('session.create', { cwd: a, workspaceId: 'ws-ok' })).not.toThrow();
    expect(() => assertHarnessRpcAllowed('worktree.inspect', { workspaceId: 'ws-bad' })).toThrow('outside the Harness sandbox');
  });

  it('Worktree 操作要求自有会话的全部有效根都在沙盒内，持久化旧会话不豁免', () => {
    const a = join(sandbox, 'a');
    const b = join(sandbox, 'b');
    ownSession(makeMeta('parent', a, { workspaceRoots: [a, b] }));
    for (const channel of [IPC.worktreeIsolatePrecheck, IPC.worktreeBranchToWorktree, IPC.worktreeImplementPlanInWorktree]) {
      expect(() => assertHarnessIpcAllowed(channel, [{ sessionId: 'parent' }])).not.toThrow();
      expect(() => assertHarnessIpcAllowed(channel, [{ sessionId: 'foreign' }])).toThrow('not owned');
    }
    expect(() => assertHarnessIpcAllowed(IPC.worktreeCurrentBranch, ['parent'])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.worktreeDeletePrecheck, ['parent'])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.worktreeMergePrecheck, ['parent'])).not.toThrow();
    ownSession(makeMeta('bad-parent', a, { workspaceRoots: [a, '/real-project'] }));
    expect(() => assertHarnessIpcAllowed(IPC.worktreeBranchToWorktree, [{ sessionId: 'bad-parent' }])).toThrow('outside the Harness sandbox');
    sessionMetas.set('persisted-outside', makeMeta('persisted-outside', '/real-project'));
    seedHarnessOwnedSessions(['persisted-outside']);
    expect(() => assertHarnessIpcAllowed(IPC.worktreeIsolatePrecheck, [{ sessionId: 'persisted-outside' }])).toThrow('outside the Harness sandbox');
    ownSession(makeMeta('entity-parent', a, { workspaceId: 'ws-entity' }));
    workspaceFolders.set('ws-entity', [a, b]);
    expect(() => assertHarnessIpcAllowed(IPC.worktreeIsolatePrecheck, [{ sessionId: 'entity-parent' }])).not.toThrow();
    vi.stubEnv('CS_HARNESS_WITH_REMOTE', '1');
    for (const method of ['worktree.isolatePrecheck', 'worktree.branchToWorktree', 'worktree.implementPlanInWorktree']) {
      expect(() => assertHarnessRpcAllowed(method, { sessionId: 'parent' })).not.toThrow();
      expect(() => assertHarnessRpcAllowed(method, { sessionId: 'bad-parent' })).toThrow('outside the Harness sandbox');
    }
    expect(() => assertHarnessRpcAllowed('worktree.mergePrecheck', { sessionId: 'parent' })).not.toThrow();
    expect(() => assertHarnessRpcAllowed('worktree.mergePrecheck', { sessionId: 'bad-parent' })).toThrow('outside the Harness sandbox');
  });

  it('派生 meta/session 均登记 ownership，文件访问只扩展到受管 worktrees 子树', () => {
    const wtA = join(userData, 'worktrees', 'repo-a', 'branch-a');
    const wtB = join(userData, 'worktrees', 'repo-b', 'branch-b');
    const child = makeMeta('child', wtA, { workspaceRoots: [wtA, wtB] });
    sessionMetas.set(child.id, child);
    trackHarnessIpcResult(IPC.worktreeBranchToWorktree, { meta: child });
    expect(() => assertHarnessIpcAllowed(IPC.sessionPrompt, [{ sessionId: 'child', text: 'hi' }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.fsRead, [join(wtA, 'a.ts')])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.fsWrite, [join(wtA, 'a.ts'), 'body', wtA])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.worktreeCurrentBranch, ['child'])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.worktreeDeletePrecheck, ['child'])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.worktreeMergePrecheck, ['child'])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.worktreeBranchToWorktree, [{ sessionId: 'child' }])).toThrow('outside the Harness sandbox');
    expect(() => assertHarnessIpcAllowed(IPC.fsRead, [join(userData, 'settings.json')])).toThrow('outside the Harness sandbox');
    expect(() => assertHarnessIpcAllowed(IPC.fsRead, ['/real-project/a.ts'])).toThrow('outside the Harness sandbox');
    const outside = join(root, 'outside-sandbox');
    mkdirSync(outside, { recursive: true });
    mkdirSync(wtA, { recursive: true });
    symlinkSync(outside, join(wtA, 'escape'), 'dir');
    expect(() => assertHarnessIpcAllowed(IPC.fsRead, [join(wtA, 'escape', 'a.ts')])).toThrow('outside the Harness sandbox');
    const rpcChild = makeMeta('rpc-child', wtB, { workspaceRoots: [wtB] });
    sessionMetas.set(rpcChild.id, rpcChild);
    trackHarnessRpcResult('worktree.implementPlanInWorktree', { session: rpcChild });
    vi.stubEnv('CS_HARNESS_WITH_REMOTE', '1');
    expect(() => assertHarnessRpcAllowed('session.send', { sessionId: 'rpc-child', text: 'hi' })).not.toThrow();
    expect(() => assertHarnessRpcAllowed('session.workspaceUpdate', { sessionId: 'rpc-child', members: [wtB] })).not.toThrow();
    const updated = makeMeta('updated-child', wtA);
    sessionMetas.set(updated.id, updated);
    trackHarnessIpcResult(IPC.sessionWorkspaceUpdate, { meta: updated });
    expect(() => assertHarnessIpcAllowed(IPC.worktreeDeletePrecheck, ['updated-child'])).not.toThrow();
  });

  it('sessionWorkspaceUpdate 同时约束 members、activeCwd 与工作区实体', () => {
    const a = join(sandbox, 'a');
    const b = join(sandbox, 'b');
    const wt = join(userData, 'worktrees', 'repo', 'branch');
    ownSession(makeMeta('workspace-parent', a, { workspaceRoots: [a, b] }));
    workspaceFolders.set('ws-ok', [a, b]);
    workspaceFolders.set('ws-bad', [a, '/real-project']);
    expect(() => assertHarnessIpcAllowed(IPC.sessionWorkspaceUpdate, [{ sessionId: 'workspace-parent', members: [a, wt], activeCwd: wt, workspaceId: 'ws-ok' }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.sessionWorkspaceUpdate, [{ sessionId: 'workspace-parent', members: ['/real-project'] }])).toThrow('outside the Harness sandbox');
    expect(() => assertHarnessIpcAllowed(IPC.sessionWorkspaceUpdate, [{ sessionId: 'workspace-parent', activeCwd: '/real-project' }])).toThrow('outside the Harness sandbox');
    expect(() => assertHarnessIpcAllowed(IPC.sessionWorkspaceUpdate, [{ sessionId: 'workspace-parent', workspaceId: 'ws-bad' }])).toThrow('outside the Harness sandbox');
    vi.stubEnv('CS_HARNESS_WITH_REMOTE', '1');
    expect(() => assertHarnessRpcAllowed('session.workspaceUpdate', { sessionId: 'workspace-parent', members: [a, wt], activeCwd: wt })).not.toThrow();
    expect(() => assertHarnessRpcAllowed('session.workspaceUpdate', { sessionId: 'workspace-parent', members: ['/real-project'] })).toThrow('outside the Harness sandbox');
  });

  it('sessionPrompt 只允许本 run 会话与沙盒内附件/选区路径', () => {
    trackHarnessIpcResult(IPC.sessionCreate, { id: 'owned-session' });
    const prompt = { sessionId: 'owned-session', text: 'hi', attachments: [join(sandbox, 'demo', 'a.pdf')] };
    expect(() => assertHarnessIpcAllowed(IPC.sessionPrompt, [prompt])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.sessionPrompt, [{ ...prompt, sessionId: 'foreign' }])).toThrow('not owned');
    expect(() => assertHarnessIpcAllowed(IPC.sessionPrompt, [{ ...prompt, attachments: ['/etc/passwd'] }])).toThrow(
      'outside the Harness sandbox',
    );
    expect(() =>
      assertHarnessIpcAllowed(IPC.sessionPrompt, [{
        ...prompt,
        selections: [{ id: 's1', path: '/etc/passwd', fileName: 'passwd', ext: '', startLine: 1, endLine: 1, text: '' }],
      }]),
    ).toThrow('outside the Harness sandbox');
    expect(() =>
      assertHarnessIpcAllowed(IPC.sessionPrompt, [{
        ...prompt,
        selections: [{ id: 'a1', kind: 'annotation', instruction: 'x', url: 'https://x', attachmentPath: join(sandbox, 'demo', 'shot.png') }],
      }]),
    ).not.toThrow();
  });

  it('sessionCreate 拒绝 worktree/race 派生字段', () => {
    for (const field of ['worktree', 'raceId', 'derivedKind', 'parentSessionId', 'scheduleAntigravitySlot']) {
      expect(() => assertHarnessIpcAllowed(IPC.sessionCreate, [{ engine: 'kimi', cwd: sandbox, [field]: 'x' }])).toThrow(
        'disabled in Harness mode',
      );
    }
    expect(() => assertHarnessIpcAllowed(IPC.sessionCreate, [{ engine: 'kimi', cwd: sandbox }])).not.toThrow();
  });

  it('会话写通道与变更路径只允许本 run 会话与沙盒内路径', () => {
    expect(() => assertHarnessIpcAllowed(IPC.sessionSetModel, ['foreign', 'm'])).toThrow('not owned');
    expect(() => assertHarnessIpcAllowed(IPC.sessionAppendNote, ['foreign', 'note'])).toThrow('not owned');
    trackHarnessIpcResult(IPC.sessionCreate, { id: 'owned-session' });
    expect(() => assertHarnessIpcAllowed(IPC.sessionSetModel, ['owned-session', 'm'])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.sessionAppendNote, ['owned-session', 'note'])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.sessionChangesDiff, ['owned-session', '../../etc/passwd'])).toThrow(
      'escapes the session sandbox',
    );
    expect(() => assertHarnessIpcAllowed(IPC.sessionChangesDiff, ['owned-session', '/etc/passwd'])).toThrow(
      'outside the Harness sandbox',
    );
    expect(() => assertHarnessIpcAllowed(IPC.sessionChangesDiff, ['owned-session', 'src/a.ts'])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.sessionChangesDiff, ['foreign', 'src/a.ts'])).toThrow('not owned');
  });

  it('RPC allowlist 对齐真实路由（approval.respond）并约束附件路径', () => {
    vi.stubEnv('CS_HARNESS_WITH_REMOTE', '1');
    trackHarnessRpcResult('session.create', { sessionId: 'rpc-owned' });
    expect(() => assertHarnessRpcAllowed('approval.respond', { sessionId: 'rpc-owned' })).not.toThrow();
    expect(() => assertHarnessRpcAllowed('approval.respond', { sessionId: 'foreign' })).toThrow('active run');
    expect(() => assertHarnessRpcAllowed('session.getMeta', { sessionId: 'foreign' })).not.toThrow();
    expect(() => assertHarnessRpcAllowed('race.list', {})).not.toThrow();
    expect(() => assertHarnessRpcAllowed('session.send', { sessionId: 'rpc-owned', text: 'hi', attachments: ['/etc/passwd'] })).toThrow(
      'outside the Harness sandbox',
    );
    expect(() => assertHarnessRpcAllowed('permission.respond', { sessionId: 'rpc-owned' })).toThrow('allowlist');
  });

  it('configureHarnessSafeStorage 仅在 Linux Harness 隔离 keyring，仅 --with-remote 开启 basic_text', () => {
    const appendSwitch = vi.fn();
    const setUsePlainTextEncryption = vi.fn();
    const mockApp = { commandLine: { appendSwitch } };
    const mockSafeStorage = { setUsePlainTextEncryption };

    configureHarnessSafeStorage(mockApp, mockSafeStorage, {}, 'linux');
    expect(appendSwitch).not.toHaveBeenCalled();
    expect(setUsePlainTextEncryption).not.toHaveBeenCalled();

    configureHarnessSafeStorage(mockApp, mockSafeStorage, { CS_TEST_HARNESS: '1', CS_HARNESS_WITH_REMOTE: '1' }, 'darwin');
    expect(appendSwitch).not.toHaveBeenCalled();
    expect(setUsePlainTextEncryption).not.toHaveBeenCalled();

    configureHarnessSafeStorage(mockApp, mockSafeStorage, { CS_TEST_HARNESS: '1' }, 'linux');
    expect(appendSwitch).toHaveBeenCalledWith('password-store', 'basic');
    expect(setUsePlainTextEncryption).not.toHaveBeenCalled();

    appendSwitch.mockClear();
    configureHarnessSafeStorage(mockApp, mockSafeStorage, { CS_TEST_HARNESS: '1', CS_HARNESS_WITH_REMOTE: '1' }, 'linux');
    expect(appendSwitch).toHaveBeenCalledWith('password-store', 'basic');
    expect(setUsePlainTextEncryption).toHaveBeenCalledWith(true);
  });

  it('settings:set 放行 race 字段，仍拒绝 remote 等非白名单字段', () => {
    expect(() => assertHarnessIpcAllowed(IPC.settingsSet, [{ race: { defaultAuditorPresetIds: ['builtin:general'] } }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.settingsSet, [{ remote: { enabled: true } }])).toThrow('not allowed');
  });

  it('race IPC 校验 cwd/parentSessionId/attachments 并按 ownedRaces 与 role meta.raceId 授权', () => {
    const host = makeMeta('host-1', join(sandbox, 'demo'));
    ownSession(host);
    expect(() => assertHarnessIpcAllowed(IPC.raceCreate, [{ cwd: '', parentSessionId: 'host-1' }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.raceCreate, [{ cwd: '', parentSessionId: '' }])).toThrow('cwd or parentSessionId is required');
    expect(() => assertHarnessIpcAllowed(IPC.raceCreate, [{}])).toThrow('cwd or parentSessionId is required');
    sessionMetas.set('legacy-host', makeMeta('legacy-host', '/real-project'));
    seedHarnessOwnedSessions(['legacy-host']);
    expect(() => assertHarnessIpcAllowed(IPC.raceCreate, [{ cwd: '', parentSessionId: 'legacy-host' }])).toThrow('outside the Harness sandbox');
    expect(() => assertHarnessIpcAllowed(IPC.raceCreate, [{ cwd: join(sandbox, 'demo'), parentSessionId: 'host-1', attachments: [join(sandbox, 'demo', 'a.png')] }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.raceCreate, [{ cwd: '/etc' }])).toThrow('outside the Harness sandbox');
    expect(() => assertHarnessIpcAllowed(IPC.raceCreate, [{ cwd: '', parentSessionId: 'foreign' }])).toThrow('not owned');
    expect(() => assertHarnessIpcAllowed(IPC.raceCreate, [{ cwd: '', attachments: ['/etc/passwd'] }])).toThrow('outside the Harness sandbox');

    expect(() => assertHarnessIpcAllowed(IPC.raceGet, ['race-1'])).toThrow('race is not owned');
    expect(() => assertHarnessIpcAllowed(IPC.raceArtifact, [{ raceId: 'race-1', kind: 'finalPlan' }])).toThrow('race is not owned');
    expect(() => assertHarnessIpcAllowed(IPC.raceArtifact, [null])).toThrow('missing race id');
    expect(() => assertHarnessIpcAllowed(IPC.raceArtifact, ['race-1'])).toThrow('missing race id');
    expect(() => assertHarnessIpcAllowed('race:set-auditor-roster', ['race-1', []])).toThrow('race is not owned');
    expect(() => assertHarnessIpcAllowed('race:retry-auditor', ['race-1', 'auditor2'])).toThrow('race is not owned');
    expect(() => assertHarnessIpcAllowed('race:eliminate-auditor', ['race-1', 'auditor2'])).toThrow('race is not owned');

    trackHarnessIpcResult(IPC.raceCreate, { id: 'race-1' });
    expect(harnessOwnedRaceIds()).toEqual(['race-1']);
    sessionMetas.set('auditor-1', makeMeta('auditor-1', join(sandbox, 'demo'), { raceId: 'race-1' }));
    sessionMetas.set('foreign-role', makeMeta('foreign-role', join(sandbox, 'demo'), { raceId: 'race-foreign' }));

    expect(() => assertHarnessIpcAllowed(IPC.raceGet, ['race-1'])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.raceHandoffToHost, [{ raceId: 'race-1' }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.raceHandoffToHost, [{ raceId: 'race-foreign' }])).toThrow('race is not owned');
    expect(() => assertHarnessIpcAllowed(IPC.raceHandoffToHost, [null])).toThrow('missing race handoff request');
    expect(() => assertHarnessIpcAllowed(IPC.raceDistillStart, [{ hostSessionId: 'host-1', mode: 'plan_only', launchRunId: 'lr-1' }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.raceDistillStart, [{ hostSessionId: 'foreign' }])).toThrow('not owned');
    expect(() => assertHarnessIpcAllowed(IPC.raceDistillStart, [{ hostSessionId: 'legacy-host' }])).toThrow('outside the Harness sandbox');
    expect(() => assertHarnessIpcAllowed(IPC.raceDistillStart, [null])).toThrow('missing race distill request');
    expect(() => assertHarnessIpcAllowed(IPC.raceDistillCancel, ['host-1'])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.raceDistillCancel, ['foreign'])).toThrow('not owned');
    expect(() => assertHarnessIpcAllowed(IPC.raceDistillGet, ['host-1'])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.raceDistillGet, ['foreign'])).toThrow('not owned');
    expect(() => assertHarnessIpcAllowed(IPC.raceArtifact, [{ raceId: 'race-1', kind: 'finalPlan' }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.raceArtifact, [{ raceId: 'race-foreign', kind: 'finalPlan' }])).toThrow('race is not owned');
    expect(() => assertHarnessIpcAllowed(IPC.raceUpdateRole, ['race-1', 'auditor', { engine: 'codex' }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed('race:set-auditor-roster', ['race-1', []])).not.toThrow();
    expect(() => assertHarnessIpcAllowed('race:retry-auditor', ['race-1', 'auditor2'])).not.toThrow();
    expect(() => assertHarnessIpcAllowed('race:eliminate-auditor', ['race-1', 'auditor2'])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.sessionSetModel, ['auditor-1', 'synthetic'])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.sessionSetModel, ['foreign-role', 'synthetic'])).toThrow('not owned');
    expect(() => assertHarnessIpcAllowed(IPC.raceSendSteering, ['race-1', 'auditor-1', 'go', [join(sandbox, 'demo', 'note.md')]])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.raceSendSteering, ['race-1', 'foreign-role', 'go'])).toThrow('not owned');
    expect(() => assertHarnessIpcAllowed(IPC.raceSendSteering, ['race-1', 'auditor-1', 'go', ['/etc/passwd']])).toThrow('outside the Harness sandbox');
    expect(() => assertHarnessIpcAllowed(IPC.sessionRaceResultPatch, [{ sessionId: 'host-1', raceId: 'race-1', delivery: {} }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.sessionRaceResultPatch, [{ sessionId: 'foreign', raceId: 'race-1', delivery: {} }])).toThrow('not owned');
    expect(() => assertHarnessIpcAllowed(IPC.sessionRaceResultPatch, [{ sessionId: 'host-1', raceId: 'race-foreign', delivery: {} }])).toThrow('race is not owned');
    expect(() => assertHarnessIpcAllowed(IPC.sessionRaceResultPatch, [null])).toThrow('missing race result patch request');

    seedHarnessOwnedRaces(['race-persisted']);
    setHarnessRunLease('run-next');
    expect(() => assertHarnessIpcAllowed(IPC.raceGet, ['race-1'])).toThrow('race is not owned');
    expect(() => assertHarnessIpcAllowed(IPC.raceGet, ['race-persisted'])).not.toThrow();
  });

  it('race RPC 放行控制与多审计路由，保留所有权和沙盒校验', () => {
    vi.stubEnv('CS_HARNESS_WITH_REMOTE', '1');
    const host = makeMeta('rpc-host', join(sandbox, 'demo'));
    sessionMetas.set(host.id, host);
    trackHarnessRpcResult('session.create', { sessionId: host.id });

    expect(() => assertHarnessRpcAllowed('race.defaults', {})).not.toThrow();
    expect(() => assertHarnessRpcAllowed('race.create', {
      parentSessionId: host.id,
      attachments: [{ name: 'img.png', mime: 'image/png', dataBase64: 'QQ==' }],
    })).not.toThrow();
    expect(() => assertHarnessRpcAllowed('race.create', { parentSessionId: 'foreign' })).toThrow('not owned');
    sessionMetas.set('legacy-rpc-host', makeMeta('legacy-rpc-host', '/real-project'));
    seedHarnessOwnedSessions(['legacy-rpc-host']);
    expect(() => assertHarnessRpcAllowed('race.create', { parentSessionId: 'legacy-rpc-host' })).toThrow('outside the Harness sandbox');
    expect(() => assertHarnessRpcAllowed('race.create', { parentSessionId: host.id, cwd: '/etc' })).toThrow('outside the Harness sandbox');
    expect(() => assertHarnessRpcAllowed('race.create', { parentSessionId: host.id, attachments: ['/etc/passwd'] })).toThrow('outside the Harness sandbox');
    expect(() => assertHarnessRpcAllowed('race.distillStart', { hostSessionId: host.id, mode: 'plan_only', launchRunId: 'lr-1' })).not.toThrow();
    expect(() => assertHarnessRpcAllowed('race.distillStart', { hostSessionId: 'foreign' })).toThrow('not owned');
    expect(() => assertHarnessRpcAllowed('race.distillStart', { hostSessionId: 'legacy-rpc-host' })).toThrow('outside the Harness sandbox');
    expect(() => assertHarnessRpcAllowed('race.distillCancel', { hostSessionId: host.id })).not.toThrow();
    expect(() => assertHarnessRpcAllowed('race.distillCancel', { hostSessionId: 'foreign' })).toThrow('not owned');
    expect(() => assertHarnessRpcAllowed('race.distillGet', { hostSessionId: host.id })).not.toThrow();
    expect(() => assertHarnessRpcAllowed('race.distillGet', { hostSessionId: 'foreign' })).toThrow('not owned');
    expect(() => assertHarnessRpcAllowed('race.unsubscribeLane', {})).not.toThrow();
    expect(() => assertHarnessRpcAllowed('race.unsubscribeLane', { raceId: 'rpc-race-1' })).toThrow('race is not owned');
    expect(() => assertHarnessRpcAllowed('race.get', { raceId: 'rpc-race-1' })).toThrow('race is not owned');

    trackHarnessRpcResult('race.create', { raceId: 'rpc-race-1', race: { id: 'rpc-race-1' } });
    expect(() => assertHarnessRpcAllowed('race.get', { raceId: 'rpc-race-1' })).not.toThrow();
    expect(() => assertHarnessRpcAllowed('race.handoffToHost', { raceId: 'rpc-race-1' })).not.toThrow();
    expect(() => assertHarnessRpcAllowed('race.setAuditorRoster', { raceId: 'rpc-race-1', auditors: [] })).not.toThrow();
    expect(() => assertHarnessRpcAllowed('race.retryAuditor', { raceId: 'rpc-race-1', role: 'auditor2' })).not.toThrow();
    expect(() => assertHarnessRpcAllowed('race.eliminateAuditor', { raceId: 'rpc-race-1', role: 'auditor2' })).not.toThrow();
    expect(() => assertHarnessRpcAllowed('race.unsubscribeLane', { raceId: 'rpc-race-1' })).not.toThrow();
    expect(() => assertHarnessRpcAllowed('race.steer', {
      raceId: 'rpc-race-1',
      attachments: [{ name: 'doc.md', mime: 'text/markdown', dataBase64: 'QQ==' }],
    })).not.toThrow();
    expect(() => assertHarnessRpcAllowed('race.steer', { raceId: 'rpc-race-1', attachments: ['/etc/passwd'] })).toThrow('outside the Harness sandbox');
  });

  it('停靠 web:* 仅放行自有会话与受控回环/沙盒 URL，外网/越界路径及敏感 web:* 通道一律硬拒', () => {
    const htmlFile = join(sandbox, 'demo.html');
    const outsideDir = join(root, 'outside-web');
    mkdirSync(sandbox, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, join(sandbox, 'web-escape'), 'dir');
    const fileUrl = (p: string) => `file://${p.replace(/\\/g, '/')}`;

    // URL 白名单纯判定
    expect(isHarnessWebUrlAllowed('about:blank')).toBe(true);
    expect(isHarnessWebUrlAllowed('http://127.0.0.1:41234/page.html')).toBe(true);
    expect(isHarnessWebUrlAllowed('http://localhost:3000/')).toBe(true);
    expect(isHarnessWebUrlAllowed('http://[::1]:5173/')).toBe(true);
    expect(isHarnessWebUrlAllowed(fileUrl(htmlFile))).toBe(true);
    expect(isHarnessWebUrlAllowed(fileUrl(join(sandbox, 'web-escape', 'secret.html')))).toBe(false);
    expect(isHarnessWebUrlAllowed('file:///etc/passwd')).toBe(false);
    expect(isHarnessWebUrlAllowed('file://evil-host/etc/passwd')).toBe(false);
    expect(isHarnessWebUrlAllowed('https://example.com/')).toBe(false);
    expect(isHarnessWebUrlAllowed('http://localhost.evil.com/')).toBe(false);
    expect(isHarnessWebUrlAllowed('http://127.0.0.1.evil.com/')).toBe(false);
    expect(isHarnessWebUrlAllowed('javascript:alert(1)')).toBe(false);
    expect(isHarnessWebUrlAllowed('data:text/html,<h1>hi</h1>')).toBe(false);

    // 未拥有会话一律硬拒
    expect(() => assertHarnessIpcAllowed(IPC.webOpen, [{ sessionId: 'foreign', url: 'http://127.0.0.1:3000/' }])).toThrow('not owned');
    expect(() => assertHarnessIpcAllowed(IPC.webSetBounds, [{ sessionId: 'foreign', rect: null }])).toThrow('not owned');
    expect(() => assertHarnessIpcAllowed(IPC.webFreezeFrame, [{ sessionId: 'foreign' }])).toThrow('not owned');

    // 自有会话放行受控生命周期与回环/沙盒 URL
    trackHarnessIpcResult(IPC.sessionCreate, { id: 'web-owned' });
    expect(() => assertHarnessIpcAllowed(IPC.webOpen, [{ sessionId: 'web-owned' }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.webOpen, [{ sessionId: 'web-owned', url: '' }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.webOpen, [{ sessionId: 'web-owned', url: 'http://127.0.0.1:3000/' }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.webOpen, [{ sessionId: 'web-owned', url: 'https://example.com/' }])).toThrow('not allowed');
    expect(() => assertHarnessIpcAllowed(IPC.webNavigate, [{ sessionId: 'web-owned', url: htmlFile }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.webNavigate, [{ sessionId: 'web-owned', url: '/etc/passwd' }])).toThrow('not allowed');
    expect(() => assertHarnessIpcAllowed(IPC.webNavigate, [{ sessionId: 'web-owned', url: join(sandbox, 'web-escape', 'a.html') }])).toThrow('not allowed');
    expect(() => assertHarnessIpcAllowed(IPC.webNavigate, [{ sessionId: 'web-owned', url: 'localhost:4321' }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.webTabNew, [{ sessionId: 'web-owned', url: 'http://localhost:4321/b' }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.webTabNew, [{ sessionId: 'web-owned', url: 'https://example.com/' }])).toThrow('not allowed');
    expect(() => assertHarnessIpcAllowed(IPC.webSetBounds, [{ sessionId: 'web-owned', rect: null }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.webFreezeFrame, [{ sessionId: 'web-owned' }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.webGetState, [{ sessionId: 'web-owned' }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.webClose, [{ sessionId: 'web-owned' }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.webUrlPool, [{ root: sandbox }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.webUrlPool, [{ root: '/real-project' }])).toThrow('outside the Harness sandbox');

    // 高危/外部 web:* 通道保持硬拒
    for (const ch of [
      IPC.webChromeProfiles,
      IPC.webChromeImport,
      IPC.webTrustCert,
      IPC.webOpenDevtools,
      IPC.webUrlProbe,
      IPC.webClearAllData,
      IPC.webPasswordList,
      IPC.webBookmarkExportHtml,
    ]) {
      expect(() => assertHarnessIpcAllowed(ch, [{ sessionId: 'web-owned' }])).toThrow(HarnessIsolationError);
    }

    // live 模式允许外链 HTTP(S)，但仍禁止沙盒外 file://
    vi.stubEnv('CS_TEST_LIVE', '1');
    expect(isHarnessWebUrlAllowed('https://example.com/')).toBe(true);
    expect(isHarnessWebUrlAllowed('file:///etc/passwd')).toBe(false);
    expect(isHarnessWebUrlAllowed(fileUrl(htmlFile))).toBe(true);
  });
});

describe('全引擎隔离矩阵', () => {
  it('覆盖全部引擎并剥离进程环境凭据', () => {
    expect(Object.keys(ENGINE_ISOLATION_MATRIX).sort()).toEqual(
      ['acp', 'antigravity', 'claude', 'codex', 'dsh', 'kimi', 'omp', 'opencode', 'pi'].sort(),
    );
    const env = sanitizedHarnessEnv({ PATH: '/bin', OPENAI_API_KEY: 'secret', CODEBUDDY_AUTH_TOKEN: 'secret', SAFE: '1' });
    expect(env).toEqual({ PATH: '/bin', SAFE: '1' });
    expect(sanitizedHarnessEnv({ OPENAI_API_KEY: 'live-key' }, true)).toEqual({});
    expect(sanitizedHarnessEnv({ OPENAI_API_KEY: 'live-key', CS_HARNESS_LIVE_KEYS: 'OPENAI_API_KEY' }, true)).toEqual({
      OPENAI_API_KEY: 'live-key',
      CS_HARNESS_LIVE_KEYS: 'OPENAI_API_KEY',
    });
    expect(sanitizedHarnessEnv({ AWS_ACCESS_KEY_ID: 'secret', SSH_AUTH_SOCK: '/tmp/agent' }, true)).toEqual({});
  });

  it('Pi 与 OMP 使用各自 HOME，Opencode 不继承生产配置', () => {
    const source = {
      CS_HARNESS_PROFILE_DIR: root,
      OPENCODE_CONFIG_CONTENT: '{"mcp":{"production":true}}',
      PI_CODING_AGENT_DIR: '/real/pi',
      CODEBUDDY_AUTH_TOKEN: 'secret',
    };
    const pi = harnessEngineEnv('pi', source);
    const omp = harnessEngineEnv('omp', source);
    expect(pi.PI_CODING_AGENT_DIR).toBe(join(root, 'engine-homes', 'pi'));
    expect(omp.PI_CODING_AGENT_DIR).toBe(join(root, 'engine-homes', 'omp'));
    expect(omp.CODEBUDDY_AUTH_TOKEN).toBeUndefined();
    const opencode = harnessEngineEnv('opencode', source);
    expect(opencode.OPENCODE_CONFIG_CONTENT).toBeUndefined();
    expect(opencode.OPENCODE_CONFIG_DIR).toBe(join(root, 'engine-homes', 'opencode', 'config'));
    expect(opencode.HOME).toBe(join(root, 'home'));
  });
});

describe('启动期只读/界面与受控读取通道', () => {
  it('放行纯状态同步/隔离 profile 只读通道，并按自有会话与沙盒边界约束', () => {
    for (const ch of [
      IPC.appLoginItemGet,
      IPC.appContextMenuGet,
      IPC.worktreePendingSummary,
      IPC.compatAuditGet,
      IPC.xagentParentSignals,
      IPC.webSyncSessions,
      IPC.webThemeSync,
      IPC.webMainBridgeReady,
      IPC.webBookmarkSnapshot,
      IPC.webChromeHistory,
    ]) {
      expect(() => assertHarnessIpcAllowed(ch, [])).not.toThrow();
    }

    expect(() => assertHarnessIpcAllowed(IPC.fsGitStatus, [sandbox])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.htmlPreviewPublish, [{ id: 'p1', html: '<p>hi</p>', revision: 1 }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.htmlPreviewRelease, ['p1'])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.htmlPreviewSave, ['p1'])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.htmlPreviewOpenExternal, ['p1'])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed('html-preview:unknown', ['p1'])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.gitBaseContent, [sandbox, 'src/a.ts'])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.gitBaseContent, [sandbox, '../outside.ts'])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.gitBaseContent, ['/real-project', 'a.ts'])).toThrow(HarnessIsolationError);

    expect(() => assertHarnessIpcAllowed(IPC.turnUsageCosts, ['foreign-session', []])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.webDebugWatch, [{ sessionId: 'foreign-session', on: true }])).toThrow(HarnessIsolationError);
    trackHarnessIpcResult(IPC.sessionCreate, { id: 'owned-read' });
    expect(() => assertHarnessIpcAllowed(IPC.turnUsageCosts, ['owned-read', []])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.webDebugWatch, [{ sessionId: 'owned-read', on: true }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.webRecordSnapshot, [{ sessionId: 'owned-read' }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.webAnnotationsSnapshot, [{ sessionId: 'owned-read' }])).not.toThrow();

    vi.stubEnv('CS_HARNESS_WITH_REMOTE', '1');
    expect(() => assertHarnessRpcAllowed('screencast.activity', { sessionId: 'foreign-session' })).toThrow(HarnessIsolationError);
    expect(() => assertHarnessRpcAllowed('screencast.activity', { sessionId: 'owned-read' })).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.settingsSet, [{ onboardingCompleted: true }])).not.toThrow();
    try {
      assertHarnessIpcAllowed(IPC.settingsSet, [{ codexHiddenModels: ['x'] }]);
      throw new Error('expected HarnessIsolationError');
    } catch (err) {
      expect(err).toBeInstanceOf(HarnessIsolationError);
      expect((err as HarnessIsolationError).detail).toContain('codexHiddenModels');
    }
  });
});
