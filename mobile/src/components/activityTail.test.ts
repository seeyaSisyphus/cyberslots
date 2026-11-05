/**
 * activityTail — 流尾临时行准入的纯函数锚点。
 *
 * 关键回归：活动组驻留期间，`sending` / `enqueuing` / 普通 Working 三个分支
 * 都不得再挂第二份进行态。可失败性自检（契约 203）：删掉
 * `turnActive && hasTailOpenActivityGroup(...)` 互斥行，前两条用例转红。
 */

import { describe, expect, it } from 'vitest';

import type { StreamMsg } from '@shared/turnFold';
import { shouldShowTailIndicator, turnActiveOf } from './activityTail';

const user = (): StreamMsg => ({ kind: 'user', id: 'u1', turnId: 1, text: 'q', createdAt: 1 });
const readTool = (status: 'completed' | 'in_progress'): StreamMsg =>
  ({
    kind: 'tool_call',
    id: 't1',
    turnId: 1,
    title: 'read /p/a.ts',
    toolKind: 'read',
    toolName: 'read',
    status,
    createdAt: 2,
  }) as StreamMsg;
const editTool = (): StreamMsg =>
  ({
    kind: 'tool_call',
    id: 'e1',
    turnId: 1,
    title: 'edit /p/a.ts',
    toolKind: 'edit',
    toolName: 'edit',
    status: 'completed',
    createdAt: 2,
  }) as StreamMsg;

const base = {
  status: 'running',
  turnBusy: true,
  sending: false,
  enqueuing: false,
  tailLoaded: true,
  itemCount: 2,
};

describe('shouldShowTailIndicator', () => {
  it('sending 与驻留活动组并存 → 不挂派发中（避免第二份进行态）', () => {
    expect(shouldShowTailIndicator([user(), readTool('completed')], { ...base, sending: true })).toBe(false);
  });

  it('enqueuing 与驻留活动组并存 → 不挂排队中', () => {
    expect(shouldShowTailIndicator([user(), readTool('completed')], { ...base, enqueuing: true })).toBe(false);
  });

  it('独立产物卡在流尾且回合在途 → 正常补位 Working', () => {
    expect(shouldShowTailIndicator([user(), editTool()], base)).toBe(true);
    // 在途工具自带进行态 → 仍静默（不改变 hasVisibleActivity 语义）。
    expect(shouldShowTailIndicator([user(), readTool('in_progress')], base)).toBe(false);
  });

  it('turnActiveOf 排除 starting / idle / error / dispatching 瞬态', () => {
    expect(turnActiveOf('running')).toBe(true);
    expect(turnActiveOf('awaiting')).toBe(true);
    expect(turnActiveOf('starting')).toBe(false);
    expect(turnActiveOf('idle')).toBe(false);
    expect(turnActiveOf('error')).toBe(false);
    expect(turnActiveOf(undefined)).toBe(false);
  });

  it('历史缺 turn_end 但会话已 idle → 不得驻留', () => {
    expect(shouldShowTailIndicator([user(), readTool('completed')], { ...base, status: 'idle', turnBusy: false })).toBe(false);
  });
});
