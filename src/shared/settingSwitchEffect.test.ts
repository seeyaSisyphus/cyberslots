import { describe, expect, it } from 'vitest';

import { EFFORT_SWITCH_EFFECT_MAP, effortSwitchEffect } from './effortSwitchEffect';
import { ENGINE_IDS } from './engines';
import { MODEL_SWITCH_EFFECT } from './modelSwitchEffect';
import { permissionSwitchEffect } from './permissionSwitchEffect';
import {
  isSettingEffectBusy,
  resolveSettingEffectDecision,
  resolveStaticSettingEffect,
  withActualEffortSwitchEffect,
  withActualModelSwitchEffect,
} from './settingSwitchEffect';
import type { SessionStatus } from './types';

describe('settingSwitchEffect 统一生效判定门面', () => {
  it('effort 与 EFFORT_SWITCH_EFFECT_MAP 单源严格一致，未知引擎回落 next-turn', () => {
    expect(EFFORT_SWITCH_EFFECT_MAP).toEqual({
      omp: 'hot',
      pi: 'hot',
      opencode: 'hot',
      dsh: 'hot',
      claude: 'hot',
      codex: 'next-turn',
      kimi: 'next-turn',
      antigravity: 'next-turn',
      acp: 'next-turn',
    });
    for (const engine of ENGINE_IDS) {
      expect(resolveStaticSettingEffect({ axis: 'effort', engine }), engine).toEqual({
        axis: 'effort',
        timing: effortSwitchEffect(engine),
      });
    }
    for (const engine of [undefined, 'future-engine']) {
      expect(resolveStaticSettingEffect({ axis: 'effort', engine }), String(engine)).toEqual({
        axis: 'effort',
        timing: 'next-turn',
      });
    }
  });

  it('model 与 MODEL_SWITCH_EFFECT 单源严格一致，未知引擎回落 next-turn', () => {
    for (const engine of ENGINE_IDS) {
      expect(resolveStaticSettingEffect({ axis: 'model', engine }), engine).toEqual({
        axis: 'model',
        timing: MODEL_SWITCH_EFFECT[engine],
      });
    }
    expect(MODEL_SWITCH_EFFECT.kimi).toBe('next-turn');
    expect(resolveStaticSettingEffect({ axis: 'model', engine: undefined })).toEqual({
      axis: 'model',
      timing: 'next-turn',
    });
    expect(resolveStaticSettingEffect({ axis: 'model', engine: 'unknown-engine' })).toEqual({
      axis: 'model',
      timing: 'next-turn',
    });
  });

  it('模型/思考深度写结果可双向覆盖静态默认；缺失回执与非目标轴保持原判定', () => {
    expect(withActualModelSwitchEffect({ axis: 'model', timing: 'next-turn' }, 'hot')).toEqual({ axis: 'model', timing: 'hot' });
    expect(withActualModelSwitchEffect({ axis: 'model', timing: 'hot' }, 'next-turn')).toEqual({ axis: 'model', timing: 'next-turn' });
    expect(withActualModelSwitchEffect({ axis: 'model', timing: 'next-turn' }, undefined)).toEqual({ axis: 'model', timing: 'next-turn' });
    expect(withActualModelSwitchEffect({ axis: 'effort', timing: 'next-turn' }, 'hot')).toEqual({ axis: 'effort', timing: 'next-turn' });

    expect(withActualEffortSwitchEffect({ axis: 'effort', timing: 'next-turn' }, 'hot')).toEqual({ axis: 'effort', timing: 'hot' });
    expect(withActualEffortSwitchEffect({ axis: 'effort', timing: 'hot' }, 'next-turn')).toEqual({ axis: 'effort', timing: 'next-turn' });
    expect(withActualEffortSwitchEffect({ axis: 'effort', timing: 'hot' }, undefined)).toEqual({ axis: 'effort', timing: 'hot' });
    expect(withActualEffortSwitchEffect({ axis: 'model', timing: 'next-turn' }, 'hot')).toEqual({ axis: 'model', timing: 'next-turn' });
  });

  it('permission 与 permissionSwitchEffect(engine, to) 逐档一致（含 opencode/dsh 降 default 与 omp YOLO）', () => {
    for (const engine of ENGINE_IDS) {
      for (const to of ['default', 'auto', 'yolo'] as const) {
        expect(resolveStaticSettingEffect({ axis: 'permission', engine, to }), `${engine}:${to}`).toEqual({
          axis: 'permission',
          timing: permissionSwitchEffect(engine, to),
        });
      }
    }
    expect(resolveStaticSettingEffect({ axis: 'permission', engine: 'opencode', to: 'default' })).toEqual({
      axis: 'permission',
      timing: 'live-pending',
    });
    expect(resolveStaticSettingEffect({ axis: 'permission', engine: 'dsh', to: 'default' })).toEqual({
      axis: 'permission',
      timing: 'live-pending',
    });
    expect(resolveStaticSettingEffect({ axis: 'permission', engine: 'omp', to: 'yolo' })).toEqual({
      axis: 'permission',
      timing: 'omp-yolo',
    });
    expect(resolveStaticSettingEffect({ axis: 'permission', engine: 'omp', to: 'default' })).toEqual({
      axis: 'permission',
      timing: 'turn-end',
    });
  });

  it('resolveSettingEffectDecision 仅在 changed && busy 时要求弹生效说明', () => {
    expect(
      resolveSettingEffectDecision({
        request: { axis: 'effort', engine: 'codex' },
        changed: true,
        busy: true,
      }),
    ).toEqual({
      changed: true,
      busy: true,
      effect: { axis: 'effort', timing: 'next-turn' },
      shouldNotifyEffect: true,
    });

    expect(
      resolveSettingEffectDecision({
        request: { axis: 'effort', engine: 'codex' },
        changed: false,
        busy: true,
      }).shouldNotifyEffect,
    ).toBe(false);

    expect(
      resolveSettingEffectDecision({
        request: { axis: 'model', engine: 'claude' },
        changed: true,
        busy: false,
      }).shouldNotifyEffect,
    ).toBe(false);
  });

  it('isSettingEffectBusy 严格对齐 running || awaiting（starting/idle/closed/error 为 false），支持显式覆盖', () => {
    const expected: Record<SessionStatus, boolean> = {
      idle: false,
      starting: false,
      running: true,
      awaiting: true,
      closed: false,
      error: false,
    };
    for (const [status, busy] of Object.entries(expected) as Array<[SessionStatus, boolean]>) {
      expect(isSettingEffectBusy(status), status).toBe(busy);
    }
    expect(isSettingEffectBusy(undefined)).toBe(false);
    // Sidechat 等显式传入 turnActive 时以显式值为准
    expect(isSettingEffectBusy('idle', true)).toBe(true);
    expect(isSettingEffectBusy('running', false)).toBe(false);
  });
});
