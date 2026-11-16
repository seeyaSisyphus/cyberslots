/**
 * opencodePermissionCard 单测 —— 审批卡载荷（P3 第十四刀）。
 * 钉住：action→标题（缺省「权限请求」）、resources 逐行进正文、缺省 body 为 undefined（不是空串）、
 * 固定三档选项（允许一次 / 总是允许 / 拒绝）。
 */
import { describe, expect, it } from 'vitest';

import { buildPermissionAskedFrame, opencodePermissionOptions } from './opencodePermissionCard';

describe('buildPermissionAskedFrame', () => {
  it('action 作标题；resources 逐行拼正文', () => {
    const frame = buildPermissionAskedFrame(
      { action: 'bash', resources: ['/repo/a.ts', 'rm -rf build'] },
      'perm-1',
      7,
    );
    expect(frame).toMatchObject({
      kind: 'permission.request',
      turnId: 7,
      requestId: 'perm-1',
      isQuestion: false,
      title: 'bash',
      body: '/repo/a.ts\nrm -rf build',
    });
  });

  it('★ 缺 resources → body 为 undefined（不是空串，避免渲染层撑行）', () => {
    const frame = buildPermissionAskedFrame({ action: 'edit' }, 'perm-2', 1);
    expect(frame.body).toBeUndefined();
    expect(buildPermissionAskedFrame({ action: 'edit', resources: [] }, 'perm-2', 1).body).toBeUndefined();
  });

  it('缺 action → 用「权限请求」兜底标题', () => {
    expect(buildPermissionAskedFrame({}, 'perm-3', 1).title).toBe('权限请求');
  });

  it('options 恒三档，kind 决定渲染分流（allow_once / allow_always / reject_once）', () => {
    const options = opencodePermissionOptions();
    expect(options.map((o) => [o.optionId, o.kind])).toEqual([
      ['once', 'allow_once'],
      ['always', 'allow_always'],
      ['reject', 'reject_once'],
    ]);
    expect(buildPermissionAskedFrame({}, 'perm-4', 1).options).toEqual(options);
  });
});
