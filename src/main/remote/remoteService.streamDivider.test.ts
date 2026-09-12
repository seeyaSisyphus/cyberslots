import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => 'C:/cyberslots-test-data' },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { EngineEventEnvelope } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { RemoteService, type RemoteServiceDeps } from './remoteService';

interface StreamPush {
  turnId: number;
  append: string;
}

function makeService(): RemoteService {
  const deps: RemoteServiceDeps = {
    settings: {
      get: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
      set: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
    } as unknown as SettingsStore,
    // metaOf 只走 list()；可见性 = 非 archived/sidechat/raceId。
    sessions: { list: () => [{ id: 's1', archived: false, sidechat: false }] } as unknown as RemoteServiceDeps['sessions'],
    notifications: {} as RemoteServiceDeps['notifications'],
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
  };
  const svc = new RemoteService(deps, () => undefined);
  // enabled() 依赖 safeStorage（测试环境无）——测试仅覆盖流缓冲管线，直接置真。
  (svc as unknown as { enabled: () => boolean }).enabled = () => true;
  return svc;
}

/** 捕获 session.stream 广播（push 为 private，测试边界处一次具名替换）。 */
function captureStreams(svc: RemoteService): StreamPush[] {
  const streams: StreamPush[] = [];
  (svc as unknown as { push: (method: string, params: unknown) => void }).push = (method, params) => {
    if (method === 'session.stream') streams.push(params as StreamPush);
  };
  return streams;
}

const env = (event: EngineEventEnvelope['event']): EngineEventEnvelope => ({ sessionId: 's1', ts: Date.now(), event });

describe('RemoteService stream 段边界（手机端流式气泡分段）', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('thinking/新工具行/审批卡切段补 \\n\\n，同 id 工具刷新与换回合不切', () => {
    vi.useFakeTimers();
    const svc = makeService();
    const streams = captureStreams(svc);

    svc.ingestEngineEvents([
      env({ type: 'text.delta', turnId: 1, text: '第一段' }),
      env({ type: 'thinking.delta', turnId: 1, text: '想' }),
      env({ type: 'text.delta', turnId: 1, text: '第二段' }),
      env({ type: 'tool.upsert', turnId: 1, toolCallId: 't1', status: 'in_progress' }),
      env({ type: 'text.delta', turnId: 1, text: '第三段' }),
      // kimi 式同 id 就地刷新：不切段
      env({ type: 'tool.upsert', turnId: 1, toolCallId: 't1', status: 'completed' }),
      env({ type: 'text.delta', turnId: 1, text: '仍第三段' }),
      // 审批卡打断 → 应答后续写是新段
      env({ type: 'permission.request', turnId: 1, requestId: 'q1', isQuestion: false, title: '批准？', options: [] }),
      env({ type: 'text.delta', turnId: 1, text: '第四段' }),
      // 换回合：新缓冲，不补分隔
      env({ type: 'text.delta', turnId: 2, text: '新回合' }),
    ]);

    vi.advanceTimersByTime(700);
    const append = streams.map((s) => s.append).join('');
    expect(append).toBe('第一段\n\n第二段\n\n第三段仍第三段\n\n第四段新回合');
    // 换回合必须以新缓冲起始（手机端按 turnId 清零重建，不得带上一回合分隔）
    expect(streams.some((s) => s.append.startsWith('\n\n'))).toBe(false);
  });

  it('段边界先于任何正文（chunks 空）时不预留分隔', () => {
    vi.useFakeTimers();
    const svc = makeService();
    const streams = captureStreams(svc);

    svc.ingestEngineEvents([
      env({ type: 'thinking.delta', turnId: 1, text: '开局即思考' }),
      env({ type: 'tool.upsert', turnId: 1, toolCallId: 't0', status: 'in_progress' }),
      env({ type: 'text.delta', turnId: 1, text: '正文' }),
    ]);

    vi.advanceTimersByTime(700);
    expect(streams.map((s) => s.append).join('')).toBe('正文');
  });

  it('边界落在 600ms 冲刷后的空窗（chunks 已清空）仍切段', () => {
    vi.useFakeTimers();
    const svc = makeService();
    const streams = captureStreams(svc);

    svc.ingestEngineEvents([env({ type: 'text.delta', turnId: 1, text: 'A段' })]);
    vi.advanceTimersByTime(700); // 第一批已冲刷，chunks 空
    svc.ingestEngineEvents([
      env({ type: 'thinking.delta', turnId: 1, text: '想' }),
      env({ type: 'text.delta', turnId: 1, text: 'B段' }),
    ]);
    vi.advanceTimersByTime(700);

    expect(streams.map((s) => s.append)).toEqual(['A段', '\n\nB段']);
  });

    it('裸围栏 text.delta 原样进流（与落盘段逐字节一致；空块渲染由手机端过滤）', () => {
      vi.useFakeTimers();
      const svc = makeService();
      const streams = captureStreams(svc);

      svc.ingestEngineEvents([
        env({ type: 'text.delta', turnId: 1, text: '```' }),
        env({ type: 'tool.upsert', turnId: 1, toolCallId: 't1', status: 'in_progress' }),
        env({ type: 'text.delta', turnId: 1, text: '正文' }),
      ]);

      vi.advanceTimersByTime(700);
      // 丢弃围栏碎片会让手机端 mergeStreamEcho 前缀对齐永久分叉（段序错位），
      // 必须保留；空代码块渲染顾虑由 buildStream 围栏过滤 + MdFenceScope 兜底。
      expect(streams.map((s) => s.append).join('')).toBe('```\n\n正文');
    });

});
