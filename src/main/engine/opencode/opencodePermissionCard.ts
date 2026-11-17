/**
 * opencodePermissionCard — 权限请求 → 审批卡载荷（P3 第十四刀）。
 *
 * 从 `handlePermissionAsked` 搬出：v2 把「动作」与「资源」分开下发 —— `action` 作标题
 * （缺省「权限请求」），`resources[]` 逐行作正文（给用户判断要放行什么），选项固定三档
 * （允许一次 / 本会话总是允许 / 拒绝）。缺 resources 时正文必须是 `undefined` 而不是空串
 * （空 body 会被渲染层当成「有正文但为空」而撑行）。
 */
import type { PermissionOptionView } from '@shared/types';
import type { CanonicalFrame } from '../ir';

import { L } from '../../i18n';

export function opencodePermissionOptions(): PermissionOptionView[] {
  return [
    { optionId: 'once', name: L('允许一次', 'Allow once'), kind: 'allow_once' },
    { optionId: 'always', name: L('本会话总是允许', 'Always allow in this session'), kind: 'allow_always' },
    { optionId: 'reject', name: L('拒绝', 'Reject'), kind: 'reject_once' },
  ];
}

export function buildPermissionAskedFrame(
  d: Record<string, unknown>,
  id: string,
  turnId: number,
): Extract<CanonicalFrame, { kind: 'permission.request' }> {
  const resources = Array.isArray(d.resources) ? (d.resources as unknown[]).map((r) => String(r)) : [];
  return {
    kind: 'permission.request',
    turnId,
    requestId: id,
    isQuestion: false,
    title: String(d.action ?? L('权限请求', 'Permission request')),
    // v2 把动作与资源分开（resources 数组）——正文列出供用户判断。
    body: resources.length ? resources.join('\n') : undefined,
    options: opencodePermissionOptions(),
  };
}

export function buildPermissionAskedFrameFromDecoded(
  permission: { id: string; title: string; body?: string },
  turnId: number,
): Extract<CanonicalFrame, { kind: 'permission.request' }> {
  return {
    kind: 'permission.request',
    turnId,
    requestId: permission.id,
    isQuestion: false,
    title: permission.title,
    ...(permission.body !== undefined ? { body: permission.body } : {}),
    options: opencodePermissionOptions(),
  };
}
