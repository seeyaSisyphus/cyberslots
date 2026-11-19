/**
 * buildPiUiCard 单测 —— pi 扩展 UI 请求 → 提问卡载荷（P3 第八刀的验收锚点）。
 *
 * 每条都是历史形态：
 *   · confirm 的布尔语义必须落成「确认 / 取消」两项；
 *   · select 第一项 allow_once、其余 reject_once；
 *   · input/editor **不得**合成「提交」按钮（空输入会把字面量 submit 回喂引擎）；
 *   · placeholder/prefill 只在引擎给值时下行；title 缺省用 method 名（不许空标题）。
 */
import { describe, expect, it } from 'vitest';

import { buildPiUiCard } from './piUiCard';
import type { PiExtensionUIRequest } from './piProtocol';

const req = (over: Partial<PiExtensionUIRequest>): PiExtensionUIRequest =>
  ({ type: 'extension_ui_request', id: 'ui-1', method: 'select', ...over }) as PiExtensionUIRequest;

describe('buildPiUiCard', () => {
  it('confirm → 确认/取消两项（allow_once + reject_once，allowFreeText=false）', () => {
    const card = buildPiUiCard(req({ method: 'confirm', title: '要执行吗' }), 7)!;
    expect(card.options).toEqual([
      { optionId: 'confirm', name: '确认', kind: 'allow_once' },
      { optionId: 'cancel', name: '取消', kind: 'reject_once' },
    ]);
    expect(card.event).toMatchObject({
      type: 'permission.request',
      turnId: 7,
      requestId: 'ui-1',
      isQuestion: true,
      allowFreeText: false,
      title: '要执行吗',
      origin: 'engine',
    });
  });

  it('select → 选项原序，第一项 allow_once 其余 reject_once（allowFreeText=true）', () => {
    const card = buildPiUiCard(req({ method: 'select', options: ['a', 'b', 'c'] }), 1)!;
    expect(card.options.map((o) => `${o.optionId}:${o.kind}`)).toEqual(['a:allow_once', 'b:reject_once', 'c:reject_once']);
    expect(card.event.allowFreeText).toBe(true);
    // 无 options 的 select → 空选项（不猜）
    expect(buildPiUiCard(req({ method: 'select' }), 1)!.options).toEqual([]);
  });

  it('★ input/editor 不合成选项（空输入不得把 submit 回喂引擎，allowFreeText=true）', () => {
    for (const method of ['input', 'editor'] as const) {
      const card = buildPiUiCard(req({ method, placeholder: '说点什么', prefill: '预填' }), 2)!;
      expect(card.options, `${method} 不得合成选项`).toEqual([]);
      expect(card.event).toMatchObject({ placeholder: '说点什么', prefill: '预填', allowFreeText: true });
    }
  });

  it('★ title 缺省用 method 名；placeholder/prefill 未给不写键', () => {
    const card = buildPiUiCard(req({ method: 'editor' }), 3)!;
    expect(card.event.title).toBe('editor');
    expect('placeholder' in card.event).toBe(false);
    expect('prefill' in card.event).toBe(false);
  });

  it('非提问型 method → undefined（notify/终端展示面由适配器各自分支处理）', () => {
    for (const method of ['notify', 'setStatus', 'setWidget', 'setTitle', 'set_editor_text'] as const) {
      expect(buildPiUiCard(req({ method }), 1)).toBeUndefined();
    }
  });
});
