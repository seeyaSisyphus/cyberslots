import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IPC } from '@shared/ipc';

import { ENGINE_ISOLATION_MATRIX, harnessEngineEnv, sanitizedHarnessEnv } from './engineIsolation';
import {
  assertHarnessIpcAllowed,
  assertHarnessRpcAllowed,
  beginHarnessIpc,
  configureHarnessIsolation,
  endHarnessIpc,
  HarnessIsolationError,
  harnessEnabled,
  seedHarnessOwnedSessions,
  setHarnessRunLease,
  trackHarnessIpcResult,
  trackHarnessRpcResult,
} from './isolationPolicy';

let root = '';
let sandbox = '';
let defaultAppDescriptor: PropertyDescriptor | undefined;

beforeEach(() => {
  defaultAppDescriptor = Object.getOwnPropertyDescriptor(process, 'defaultApp');
  Object.defineProperty(process, 'defaultApp', { value: true, configurable: true, writable: true });
  vi.stubEnv('CS_TEST_HARNESS', '1');
  root = mkdtempSync(join(tmpdir(), 'cs-harness-policy-'));
  sandbox = join(root, 'sandboxes');
  configureHarnessIsolation({ bootId: 'boot-test', profileDir: root, sandboxDir: sandbox });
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
    expect(() => assertHarnessRpcAllowed('session.create', { cwd: sandbox, workspaceId: 'real-workspace' })).toThrow('workspace creation');
    expect(() => assertHarnessRpcAllowed('session.create', { cwd: sandbox, worktree: true })).toThrow('worktree creation');
    expect(() => assertHarnessRpcAllowed('terminal.open', { sessionId: 's1' })).toThrow('allowlist');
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

  it('提示词读写走真实 IPC 且不开放原生文件导入导出', () => {
    expect(() => assertHarnessIpcAllowed(IPC.promptsList, [])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.promptsSave, [{ title: 't', content: 'c' }])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.promptsTogglePin, ['p1'])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.promptsRecordUse, ['p1'])).not.toThrow();
    expect(() => assertHarnessIpcAllowed(IPC.promptsImportFile, ['replace'])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.promptsExportFile, [])).toThrow(HarnessIsolationError);
    expect(() => assertHarnessIpcAllowed(IPC.promptsRevealFile, [])).toThrow(HarnessIsolationError);
    vi.stubEnv('CS_HARNESS_WITH_REMOTE', '1');
    expect(() => assertHarnessRpcAllowed('prompts.recordUse', { id: 'p1' })).not.toThrow();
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

  it('sessionCreate 拒绝 workspace/worktree/race 派生字段', () => {
    for (const field of ['workspaceId', 'worktree', 'raceId', 'derivedKind', 'parentSessionId', 'scheduleAntigravitySlot']) {
      expect(() => assertHarnessIpcAllowed(IPC.sessionCreate, [{ engine: 'kimi', cwd: sandbox, [field]: 'x' }])).toThrow(
        'disabled in Harness mode',
      );
    }
    expect(() => assertHarnessIpcAllowed(IPC.sessionCreate, [{ engine: 'kimi', cwd: sandbox }])).not.toThrow();
  });

  it('会话写通道与变更路径只允许本 run 会话与沙盒内路径', () => {
    expect(() => assertHarnessIpcAllowed(IPC.sessionSetModel, ['foreign', 'm'])).toThrow('not owned');
    trackHarnessIpcResult(IPC.sessionCreate, { id: 'owned-session' });
    expect(() => assertHarnessIpcAllowed(IPC.sessionSetModel, ['owned-session', 'm'])).not.toThrow();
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
});

describe('8 引擎隔离矩阵', () => {
  it('覆盖全部引擎并剥离进程环境凭据', () => {
    expect(Object.keys(ENGINE_ISOLATION_MATRIX).sort()).toEqual(
      ['antigravity', 'claude', 'codex', 'dsh', 'kimi', 'omp', 'opencode', 'pi'].sort(),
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
