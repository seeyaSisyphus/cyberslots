// @vitest-environment jsdom
// 需要 jsdom：chatStore 依赖链（logger.ts 等）模块级访问 window。

/**
 * `steerLive` 的保真契约 —— 注入路径不得丢内容、不得污染权威消息库。
 *
 * 两条 S1 回归锚点（2026-10-16 对抗审核发现）：
 *   1. 空闲降级分支只发正文 → 附件与选区被静默丢弃（Composer 已清空本地草稿，
 *      用户找不回）；必须与 steerQueued 的空闲分支同口径全量直发。
 *   2. sessionSteer 不传 displayText → SessionManager 的回显（echoText =
 *      displayText ?? text）用整段选区信封正文落库，信封永久留在权威消息库
 *      且加载期重序列化判据命中不了（见 steerQueued 同参注释）。
 */

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import type { SessionMeta } from '@shared/types';

import { OutboxIpcTestDouble } from '../../../../test/helpers/outboxIpcTestDouble';
import { resetQueueDispatchForTest, useChatStore } from './chatStore';
import { bindOutboxSnapshotListener } from './outboxBridge';

const SID = 's-steer-live';

const session = (status: SessionMeta['status']): SessionMeta => ({
  id: SID,
  engine: 'kimi',
  title: SID,
  cwd: '/ws',
  chatMode: 'work',
  modelId: 'kimi/k3',
  permissionMode: 'default',
  planMode: false,
  status,
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
});

let dbl: OutboxIpcTestDouble;
let steerMock: Mock;
let promptMock: Mock;

beforeEach(() => {
  resetQueueDispatchForTest();
  steerMock = vi.fn().mockResolvedValue(true);
  promptMock = vi.fn().mockResolvedValue(undefined);
  dbl = new OutboxIpcTestDouble({
    readSessionGate: (sessionId) => {
      const m = useChatStore.getState().sessions.find((s) => s.id === sessionId);
      return m ? { exists: true, status: m.status, archived: m.archived === true } : { exists: false };
    },
  });
  dbl.installOnWindow({
    sessionSteer: steerMock,
    sessionPrompt: promptMock,
    sessionMarkRead: vi.fn().mockResolvedValue(undefined),
    sessionMessagesGet: vi.fn().mockResolvedValue([]),
    sessionModelSet: vi.fn().mockResolvedValue(undefined),
    sessionModeSet: vi.fn().mockResolvedValue(undefined),
  });
  bindOutboxSnapshotListener(useChatStore.setState);
  useChatStore.setState({
    sessions: [session('running')],
    ui: {},
    queues: {},
    sending: {},
    efforts: {},
    kimiModels: [],
    codexCatalog: [],
    opencodeCatalog: null,
    ompCatalog: null,
    dshCatalog: null,
    activeSessionId: SID,
    settings: { language: 'zh' } as never,
  } as never);
});

afterEach(() => {
  dbl.dispose();
  resetQueueDispatchForTest();
  vi.clearAllMocks();
});

describe('steerLive · 内容保真', () => {
  it('空闲降级：附件随直发全量下发（不得只发正文）', async () => {
    useChatStore.setState({ sessions: [session('idle')] } as never);
    const attachments = ['/ws/a.png', '/ws/b.txt'];

    const r = await useChatStore.getState().steerLive(SID, '看这两份文件', attachments);

    expect(r).toBe('sent');
    expect(promptMock).toHaveBeenCalledTimes(1);
    // 第 3 参 attachments 必须原样透传（S1-1：只发正文会静默丢附件，
    // Composer 已清空本地草稿，用户找不回）。
    expect(promptMock.mock.calls[0]![0].attachments).toBe(attachments);
  });

  it('注入：displayText 传用户原文，信封只随请求下发（不落库）', async () => {
    const selections = [
      {
        id: 'sel-1',
        kind: 'code',
        path: '/ws/src/a.ts',
        fileName: 'a.ts',
        ext: 'ts',
        startLine: 1,
        endLine: 5,
        text: 'const a = 1;',
      },
    ] as never;

    await useChatStore.getState().steerLive(SID, '改这段', undefined, selections);

    expect(steerMock).toHaveBeenCalledTimes(1);
    const call = steerMock.mock.calls[0]!;
    // 请求正文 = 信封 + 原文（引擎要上下文）。
    expect(String(call[1])).not.toBe('改这段');
    expect(String(call[1])).toContain('改这段');
    // 回显/落库文本 = 用户真正打的那段（第 5 参，S1-2）。
    expect(call[4]).toBe('改这段');
  });

  it('引擎拒绝注入：降级入队连附件与选区一并带走', async () => {
    steerMock.mockResolvedValue(false);
    const attachments = ['/ws/a.png'];

    const r = await useChatStore.getState().steerLive(SID, '重试这条', attachments);

    expect(r).toBe('queued');
    expect(dbl.api.outboxEnqueue).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: SID, text: '重试这条', attachments }),
    );
    const q = useChatStore.getState().queues[SID]!;
    expect(q).toHaveLength(1);
    expect(q[0]!.text).toBe('重试这条');
    expect(q[0]!.attachments).toEqual(attachments);
  });

  it('非在途投递失败返回 failed，注入降级入队遭拒也等待回执并返回 failed（K4）', async () => {
    // 1. 非在途时 sessionPrompt 抛错 -> deliverOrQueuePrompt 返回 'failed' -> steerLive 如实透传 'failed'
    useChatStore.setState({ sessions: [session('idle')] } as never);
    promptMock.mockRejectedValueOnce(new Error('spawn failed'));
    const rIdleFail = await useChatStore.getState().steerLive(SID, '空闲失败');
    expect(rIdleFail).toBe('failed');

    // 2. 在途时 steer 返回 false 且降级 outboxEnqueue 失败 -> 等待 enqueueTo 结果返回 'failed'
    useChatStore.setState({ sessions: [session('running')] } as never);
    steerMock.mockResolvedValueOnce(false);
    (dbl.api.outboxEnqueue as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('outbox full'));
    const rQueueFail = await useChatStore.getState().steerLive(SID, '注入转排队失败');
    expect(rQueueFail).toBe('failed');
  });
});
