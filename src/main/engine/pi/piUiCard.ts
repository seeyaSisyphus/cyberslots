/**
 * piUiCard — pi 扩展 UI 请求 → 提问卡载荷（纯函数，P3 第八刀）。
 *
 * 从 `PiAdapter.handleUiRequest` 搬出「选项合成 + permission.request 载荷」这一段：
 *   · `confirm` → 固定「确认 / 取消」两项（引擎侧只有布尔语义）；
 *   · `select` → 第一项 `allow_once`、其余 `reject_once`（与迁移前逐字一致）；
 *   · `input` / `editor` **不合成选项** —— 合成「提交」按钮会在空输入时把字面量
 *     `submit` 回喂引擎；作答只走自由文本（note / prefill）；
 *   · `placeholder` / `prefill` 只在引擎给值时下行（渲染层据此显示/预填）。
 * 计时器、pending 表与看门狗暂停仍留在适配器（有状态）。
 */
import type { EngineEvent, PermissionOptionView } from '@shared/types';
import { canonicalFrameToEngineEvent, type CanonicalFrame } from '../ir';

import { L } from '../../i18n';
import type { PiExtensionUIRequest } from './piProtocol';

export interface PiUiCard {
  options: PermissionOptionView[];
  frame: Extract<CanonicalFrame, { kind: 'permission.request' }>;
  event: Extract<EngineEvent, { type: 'permission.request' }>;
}

/**
 * 只处理四种提问型扩展请求；其它 method 返回 `undefined`（由调用方走各自分支）。
 */
export function buildPiUiCard(req: PiExtensionUIRequest, turnId: number): PiUiCard | undefined {
  switch (req.method) {
    case 'select':
    case 'confirm':
    case 'input':
    case 'editor':
      break;
    default:
      return undefined;
  }
  const options: PermissionOptionView[] =
    req.method === 'confirm'
      ? [
          { optionId: 'confirm', name: L('确认', 'Confirm'), kind: 'allow_once' },
          { optionId: 'cancel', name: L('取消', 'Cancel'), kind: 'reject_once' },
        ]
      : req.method === 'select'
        ? (req.options ?? []).map((option, index) => ({
            optionId: option,
            name: option,
            kind: index === 0 ? ('allow_once' as const) : ('reject_once' as const),
          }))
        : [];
  const frame: Extract<CanonicalFrame, { kind: 'permission.request' }> = {
    kind: 'permission.request',
    turnId,
    requestId: req.id,
    isQuestion: true,
    allowFreeText: req.method !== 'confirm',
    title: req.title ?? req.method,
    body: req.message,
    ...(req.placeholder ? { placeholder: req.placeholder } : {}),
    ...(req.prefill ? { prefill: req.prefill } : {}),
    options,
    origin: 'engine',
  };
  return {
    options,
    frame,
    event: canonicalFrameToEngineEvent(frame) as Extract<EngineEvent, { type: 'permission.request' }>,
  };
}
