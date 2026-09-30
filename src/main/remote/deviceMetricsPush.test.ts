/**
 * 硬件指标推送门契约（契约 203：每条断言都要能红）。
 *
 * 该门承载全部用户可见语义：
 *  - 上升沿必须推（否则手机端永远不知道主机进了高负载）；
 *  - 超载期间每拍都推（手机端展示实时读数与持续时长）；
 *  - 下降沿必须补推一帧（否则手机端停在告警态，直到断连才被清理）；
 *  - 正常期间不推（2s 一拍全量外发是无谓流量与耗电）。
 *
 * 删掉/改坏下降沿分支 → 本用例转红；把正常态也改成恒推 → 本用例转红。
 */
import { describe, expect, it } from 'vitest';
import { shouldPushDeviceMetrics } from './remoteService';

describe('shouldPushDeviceMetrics', () => {
  it('上升沿：正常 → 超载必须推，并记下已在超载', () => {
    expect(shouldPushDeviceMetrics(true, false)).toEqual({ push: true, nextOverloadPushed: true });
  });

  it('超载期间：每拍都推（手机端实时读数）', () => {
    expect(shouldPushDeviceMetrics(true, true)).toEqual({ push: true, nextOverloadPushed: true });
  });

  it('下降沿：超载 → 正常必须补推一帧收口，且标志复位', () => {
    expect(shouldPushDeviceMetrics(false, true)).toEqual({ push: true, nextOverloadPushed: false });
  });

  it('正常期间：不推（省流量），标志保持复位', () => {
    expect(shouldPushDeviceMetrics(false, false)).toEqual({ push: false, nextOverloadPushed: false });
  });

  it('完整周期：推、推、推、收口、静默 —— 帧数与顺序都被锚定', () => {
    let flag = false;
    const frames: boolean[] = [];
    const feed = (overloaded: boolean): void => {
      const d = shouldPushDeviceMetrics(overloaded, flag);
      flag = d.nextOverloadPushed;
      if (d.push) frames.push(overloaded);
    };

    feed(false); // 正常：不推
    feed(true); // 上升沿：推（超载帧）
    feed(true); // 超载中：推
    feed(false); // 下降沿：推（恢复帧）
    feed(false); // 正常：不推

    expect(frames).toEqual([true, true, false]);
  });
});
