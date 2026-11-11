import { describe, expect, it } from 'vitest';

import { planAcpPermission, type AcpPermissionInput } from './acpPermission';

const options = [
  { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
];

function input(overrides: Partial<AcpPermissionInput> = {}): AcpPermissionInput {
  return {
    requestId: 'req-1',
    options,
    title: '需要授权',
    turnActive: true,
    autoApprove: false,
    ...overrides,
  };
}

describe('acpPermission：审批决策骨架', () => {
  it('回合外：先取消（不弹卡、不自动放行）', () => {
    expect(planAcpPermission(input({ turnActive: false, autoApprove: true }))).toEqual({
      action: 'cancel',
      reason: 'outside-turn',
    });
  });

  it('自动放行：优先 allow*；无 allow 时退到第一个选项', () => {
    expect(planAcpPermission(input({ autoApprove: true }))).toEqual({
      action: 'auto',
      optionId: 'allow',
      picked: 'allow',
    });
    expect(
      planAcpPermission(input({ autoApprove: true, options: [{ optionId: 'deny', name: 'Deny', kind: 'reject_once' }] })),
    ).toEqual({ action: 'auto', optionId: 'deny', picked: 'first' });
  });

  it('自动放行但没有任何选项：auto-no-allow（不返回 ask）', () => {
    expect(planAcpPermission(input({ autoApprove: true, options: [] }))).toEqual({
      action: 'cancel',
      reason: 'auto-no-allow',
    });
  });

  it('非自动放行且无选项：no-options（调用方负责 notice + cancelled）', () => {
    expect(planAcpPermission(input({ options: [] }))).toEqual({ action: 'cancel', reason: 'no-options' });
  });

  it('ask：原样带回 requestId/options/title，body 与 planText 可选', () => {
    expect(planAcpPermission(input({ body: '命令', planText: '计划', toolCallId: 't1' }))).toEqual({
      action: 'ask',
      requestId: 'req-1',
      options,
      title: '需要授权',
      body: '命令',
      planText: '计划',
      toolCallId: 't1',
    });
    expect(planAcpPermission(input())).toEqual({
      action: 'ask',
      requestId: 'req-1',
      options,
      title: '需要授权',
    });
  });
});
