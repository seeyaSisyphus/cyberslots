/**
 * Pi 扩展 UI 提问卡远端全链回归（placeholder / prefill）。
 *
 * 链路：`PiAdapter.handleUiRequest` 的 permission.request（原生形态带
 * `input.placeholder` / `editor.prefill`）→ `ApprovalTracker.add`（固定字段集曾
 * 漏拷这两个字段，手机端提问卡只能显示硬编码占位、`editor` 预填正文丢失）→
 * `approval.new` 推送 / `approval.list` 快照 → 手机端 `PendingApproval`。
 *
 * 两条不变量：
 *   1. 有值 → 原样透传（手机端可显示占位提示、预填正文可直接编辑提交）；
 *   2. 无值 → **不带键**（旧卡 / 其它引擎形状不变，消费端 `?? 默认` 兜底）。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => 'C:/cyberslots-test-data' },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../engine/claude/resolveClaude', () => ({
  readClaudeAliasModelMap: () => ({}),
}));

import type { EngineEventEnvelope, SessionMeta } from '@shared/types';
import type { PendingApproval } from '@shared/remote';
import type { SettingsStore } from '../config/settings';
import { RemoteService, type RemoteServiceDeps } from './remoteService';

const META = {
  id: 'pi-1',
  engine: 'pi',
  modelId: 'anthropic/claude-sonnet-4',
  permissionMode: 'default',
  planMode: false,
  archived: false,
  sidechat: false,
} as unknown as SessionMeta;

function makeService(): { svc: RemoteService; pushed: Array<{ method: string; params: unknown }> } {
  const deps: RemoteServiceDeps = {
    settings: {
      get: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
      set: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
    } as unknown as SettingsStore,
    sessions: {
      list: () => [META],
      remoteRuntimeSnapshot: () => undefined,
      remoteBackgroundCounts: () => ({ alive: 0, pending: 0 }),
      shadowRefusalFor: () => null,
      usageSnapshotFor: () => undefined,
    } as unknown as RemoteServiceDeps['sessions'],
    notifications: {} as RemoteServiceDeps['notifications'],
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
  };
  const svc = new RemoteService(deps, () => undefined);
  (svc as unknown as { enabled: () => boolean }).enabled = () => true;
  const pushed: Array<{ method: string; params: unknown }> = [];
  (svc as unknown as { push: (method: string, params: unknown) => void }).push = (method, params) => {
    pushed.push({ method, params });
  };
  return { svc, pushed };
}

/** Pi `extension_ui_request` 的两种原生形态（input / editor），字段与适配器出口同形。 */
function uiRequest(method: 'input' | 'editor', extra: Record<string, unknown>): EngineEventEnvelope['event'] {
  return {
    type: 'permission.request',
    turnId: 1,
    requestId: `ui-${method}`,
    isQuestion: true,
    title: method === 'input' ? 'Name?' : 'Edit',
    body: '扩展要一段文本',
    options: [],
    origin: 'engine',
    ...extra,
  } as EngineEventEnvelope['event'];
}

const env = (event: EngineEventEnvelope['event']): EngineEventEnvelope => ({ sessionId: 'pi-1', ts: Date.now(), event });

describe('RemoteService Pi 扩展 UI 提问卡 placeholder/prefill 全链', () => {
  it('approval.new 推送原样携带 placeholder / prefill（input + editor 各取己有字段）', () => {
    const { svc, pushed } = makeService();
    svc.ingestEngineEvents([
      env(uiRequest('input', { placeholder: 'type here' })),
      env(uiRequest('editor', { prefill: 'Line 1\nLine 2' })),
    ]);

    const cards = pushed.filter((p) => p.method === 'approval.new').map((p) => p.params as PendingApproval);
    expect(cards).toHaveLength(2);
    expect(cards[0]).toMatchObject({ requestId: 'ui-input', isQuestion: true, placeholder: 'type here' });
    expect(cards[0]).not.toHaveProperty('prefill');
    expect(cards[1]).toMatchObject({ requestId: 'ui-editor', prefill: 'Line 1\nLine 2' });
    expect(cards[1]).not.toHaveProperty('placeholder');
  });

  it('approval.list 快照（重连补拉）同样携带，不因走快照而丢字段', () => {
    const { svc } = makeService();
    svc.ingestEngineEvents([env(uiRequest('editor', { placeholder: 'hint', prefill: 'draft' }))]);

    const snapshot = svc.tracker.list();
    expect(snapshot).toHaveLength(1);
    expect(snapshot[0]).toMatchObject({ requestId: 'ui-editor', placeholder: 'hint', prefill: 'draft' });
  });

  it('旧卡 / 无原生形态的提问（如 claude 审批）不带这两个键', () => {
    const { svc, pushed } = makeService();
    svc.ingestEngineEvents([
      env({
        type: 'permission.request',
        turnId: 1,
        requestId: 'claude-1',
        isQuestion: false,
        title: 'Bash',
        body: 'rm -rf build',
        options: [{ optionId: 'allow', name: '允许', kind: 'allow_once' }],
      } as EngineEventEnvelope['event']),
    ]);

    const card = pushed.find((p) => p.method === 'approval.new')?.params as PendingApproval;
    expect(card.requestId).toBe('claude-1');
    expect(card).not.toHaveProperty('placeholder');
    expect(card).not.toHaveProperty('prefill');
  });
});
