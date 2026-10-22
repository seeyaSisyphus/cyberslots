/**
 * skillProposalStatus 共享件单测：消息级校验、indexes 归一、unsupported 短路、
 * expectedHash 边界。桌面 IPC 与远程 RPC 都只做会话可见性/消息读取后调用这里。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import type { SkillProposalStatusResult } from '@shared/ipc';
import type { UnifiedMessage } from '@shared/types';

import type { SkillProposalStatusInput, SkillService } from './skillService';
import {
  normalizeExpectedHash,
  normalizeStatusIndexes,
  skillProposalStatuses,
  type SkillProposalStatusContext,
} from './skillProposalStatus';

const proposal = {
  name: 'review-loop',
  kind: 'new' as const,
  description: 'Iterate',
  skillMd: '---\nname: review-loop\ndescription: Iterate\n---\n\nBODY\n',
};

function toolMessage(overrides: Partial<Extract<UnifiedMessage, { kind: 'tool_call' }>> = {}): UnifiedMessage {
  return {
    kind: 'tool_call',
    id: 'msg-1',
    turnId: 1,
    title: 'propose_skills',
    toolKind: 'skill_proposal',
    status: 'completed',
    createdAt: 1,
    content: { text: 'Shown 1 skill proposal(s)', skillProposals: { items: [proposal] } },
    ...overrides,
  } as UnifiedMessage;
}

function context(overrides: Partial<SkillProposalStatusContext> = {}): SkillProposalStatusContext {
  return {
    sessionId: 's-1',
    messageId: 'msg-1',
    msg: toolMessage(),
    cwd: '/tmp/project',
    engine: 'claude',
    extraRoots: ['/tmp/extra'],
    skillManager: true,
    ...overrides,
  };
}

function fakeService(): { service: SkillService; batch: ReturnType<typeof vi.fn> } {
  const batch = vi.fn(async (inputs: SkillProposalStatusInput[]) =>
    inputs.map((input) => ({
      index: input.index,
      state: 'ready' as const,
      target: { kind: 'managed' as const, name: 'review-loop' },
      currentHash: 'a'.repeat(64),
    })),
  );
  return { service: { proposalStatusBatch: batch } as unknown as SkillService, batch };
}

describe('normalizeStatusIndexes', () => {
  it('缺省 = 全部；空数组 = 空；非法/越界 = undefined', () => {
    expect(normalizeStatusIndexes(undefined, 3)).toEqual([0, 1, 2]);
    expect(normalizeStatusIndexes([], 3)).toEqual([]);
    expect(normalizeStatusIndexes([0, 2, 2], 3)).toEqual([0, 2]);
    expect(normalizeStatusIndexes([3], 3)).toBeUndefined();
    expect(normalizeStatusIndexes('x', 3)).toBeUndefined();
  });
});

describe('normalizeExpectedHash', () => {
  it('只接受 64 位小写 sha256 hex', () => {
    expect(normalizeExpectedHash('a'.repeat(64))).toBe('a'.repeat(64));
    expect(normalizeExpectedHash('A'.repeat(64))).toBeUndefined();
    expect(normalizeExpectedHash('short')).toBeUndefined();
    expect(normalizeExpectedHash(undefined)).toBeUndefined();
  });
});

describe('skillProposalStatuses', () => {
  it('消息缺失/非提案 → 顶层结构化失败', async () => {
    const { service, batch } = fakeService();
    await expect(skillProposalStatuses(service, context({ msg: undefined }), undefined)).resolves.toMatchObject({
      ok: false,
      code: 'message-not-found',
    });
    await expect(
      skillProposalStatuses(service, context({ msg: toolMessage({ toolKind: 'other' }) }), undefined),
    ).resolves.toMatchObject({ ok: false, code: 'not-proposal' });
    expect(batch).not.toHaveBeenCalled();
  });

  it('未完成/工具失败/manager-off → 逐条 unsupported，不调用 service', async () => {
    const { service, batch } = fakeService();
    const notCompleted = await skillProposalStatuses(
      service,
      context({ msg: toolMessage({ status: 'in_progress' }) }),
      [0],
    );
    expect(notCompleted).toMatchObject({
      ok: true,
      items: [{ index: 0, state: 'unsupported', reason: 'not-completed' }],
    });

    const failed = await skillProposalStatuses(
      service,
      context({ msg: toolMessage({ content: { text: 'Error: boom', skillProposals: { items: [proposal] } } }) }),
      [0],
    );
    expect(failed).toMatchObject({
      ok: true,
      items: [{ index: 0, state: 'unsupported', reason: 'tool-failed' }],
    });

    const managerOff = await skillProposalStatuses(service, context({ skillManager: false }), [0]);
    expect(managerOff).toMatchObject({
      ok: true,
      items: [{ index: 0, state: 'unsupported', reason: 'manager-off' }],
    });
    expect(batch).not.toHaveBeenCalled();
  });

  it('indexes 越界 → index-out-of-range', async () => {
    const { service, batch } = fakeService();
    const res = await skillProposalStatuses(service, context(), [3]);
    expect(res).toMatchObject({ ok: false, code: 'index-out-of-range' });
    expect(batch).not.toHaveBeenCalled();
  });

  it('成功：批量输入带会话定位与权威提案，返回 service 状态', async () => {
    const { service, batch } = fakeService();
    const res = (await skillProposalStatuses(service, context(), [0])) as Extract<
      SkillProposalStatusResult,
      { ok: true }
    >;
    expect(res.ok).toBe(true);
    expect(res.items[0]).toMatchObject({ index: 0, state: 'ready' });
    expect(batch).toHaveBeenCalledTimes(1);
    const inputs = batch.mock.calls[0]![0] as SkillProposalStatusInput[];
    expect(inputs[0]).toMatchObject({
      sessionId: 's-1',
      messageId: 'msg-1',
      index: 0,
      cwd: '/tmp/project',
      engine: 'claude',
      extraRoots: ['/tmp/extra'],
    });
    expect(inputs[0]!.proposal).toEqual(proposal);
  });
});
