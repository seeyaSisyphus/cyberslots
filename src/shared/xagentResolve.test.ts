import { describe, expect, it } from 'vitest';
import {
  isCallerEngineSupportedForXAgent,
  resolveXAgentTarget,
  type XAgentEngineSnapshot,
} from './xagentResolve';
import { sanitizeXAgentSettings } from './xagent';

const catalog: XAgentEngineSnapshot[] = [
  {
    id: 'codex',
    available: true,
    defaultModelId: 'gpt-5',
    models: [{ id: 'gpt-5', label: 'GPT-5' }, { id: 'o3', alias: 'reasoning' }],
  },
  {
    id: 'claude',
    available: true,
    defaultModelId: 'sonnet',
    models: [{ id: 'claude-sonnet-4-6', alias: 'sonnet' }],
  },
  { id: 'kimi', available: true, defaultModelId: 'k2' },
  { id: 'omp', available: false },
];

describe('xagentResolve & settings', () => {
  it('enforces caller support from MCP_TOOL_SUPPORT and depth cap', () => {
    expect(isCallerEngineSupportedForXAgent('claude', 0)).toBe(true);
    expect(isCallerEngineSupportedForXAgent('codex', 0)).toBe(true);
    expect(isCallerEngineSupportedForXAgent('kimi', 0)).toBe(false);
    expect(isCallerEngineSupportedForXAgent('claude', 1)).toBe(false);
  });

  it('defaults to parent engine, matches catalog alias/label, and caps permissions <= parent', () => {
    const r1 = resolveXAgentTarget({
      parentEngine: 'codex',
      parentPermissionMode: 'default',
      requestedModel: 'reasoning',
      catalog,
    });
    expect(r1).toEqual({
      ok: true,
      engine: 'codex',
      modelId: 'o3',
      permissionMode: 'default',
      access: 'shared',
    });

    // Even if parent is pi (no permission axis), never escalates to yolo/auto
    const r2 = resolveXAgentTarget({
      parentEngine: 'pi',
      parentPermissionMode: 'default',
      requestedEngine: 'claude',
      requestedAccess: 'worktree',
      catalog,
    });
    expect(r2).toMatchObject({
      ok: true,
      engine: 'claude',
      modelId: 'sonnet',
      permissionMode: 'default',
      access: 'worktree',
    });

    // Parent auto inherits auto
    const r3 = resolveXAgentTarget({
      parentEngine: 'codex',
      parentPermissionMode: 'auto',
      requestedEngine: 'kimi',
      catalog,
    });
    expect(r3).toMatchObject({ ok: true, engine: 'kimi', permissionMode: 'auto' });
  });

  it('rejects unknown or unavailable engines and bad access modes', () => {
    expect(
      resolveXAgentTarget({
        parentEngine: 'codex',
        parentPermissionMode: 'default',
        requestedEngine: 'bogus',
        catalog,
      }),
    ).toMatchObject({ ok: false, code: 'unknown_engine' });

    expect(
      resolveXAgentTarget({
        parentEngine: 'codex',
        parentPermissionMode: 'default',
        requestedEngine: 'omp',
        catalog,
      }),
    ).toMatchObject({ ok: false, code: 'engine_unavailable' });

    expect(
      resolveXAgentTarget({
        parentEngine: 'codex',
        parentPermissionMode: 'default',
        requestedAccess: 'write',
        catalog,
      }),
    ).toMatchObject({ ok: false, code: 'invalid_access' });
  });

  it('sanitizes xagent settings with sensible clamps', () => {
    expect(sanitizeXAgentSettings({ enabled: false, defaultReturnMode: 'ask', taskTimeoutMin: 99999, waitTimeoutSec: -5 })).toEqual({
      enabled: false,
      defaultReturnMode: 'ask',
      taskTimeoutMin: 1440,
      waitTimeoutSec: 600,
    });
  });

  it('clamps unsupported effort to target model supported efforts and inherits defaultEffort', () => {
    const richCatalog: XAgentEngineSnapshot[] = [
      {
        id: 'kimi',
        available: true,
        defaultModelId: 'kimi/k3.1-pro',
        defaultEffort: 'max',
        models: [
          { id: 'kimi/k3.1-pro', efforts: ['off', 'low', 'high', 'max'] },
          { id: 'kimi/k3.1-pro-highspeed', efforts: ['off', 'low', 'high', 'max'] },
          { id: 'kimi/k3', efforts: [] },
        ],
      },
    ];

    // 1. Unsupported 'medium' on ['off', 'low', 'high', 'max'] clamps to 'low' (non-off <= medium)
    expect(
      resolveXAgentTarget({
        parentEngine: 'antigravity',
        parentPermissionMode: 'yolo',
        requestedEngine: 'kimi',
        requestedModel: 'kimi/k3.1-pro-highspeed',
        requestedEffort: 'medium',
        catalog: richCatalog,
      }),
    ).toMatchObject({ ok: true, engine: 'kimi', modelId: 'kimi/k3.1-pro-highspeed', effort: 'low' });

    // 2. 'ultra' clamps down to 'max'; 'minimal' clamps to 'low' (not 'off')
    expect(
      resolveXAgentTarget({
        parentEngine: 'antigravity',
        parentPermissionMode: 'yolo',
        requestedEngine: 'kimi',
        requestedEffort: 'ultra',
        catalog: richCatalog,
      }),
    ).toMatchObject({ ok: true, modelId: 'kimi/k3.1-pro', effort: 'max' });
    expect(
      resolveXAgentTarget({
        parentEngine: 'antigravity',
        parentPermissionMode: 'yolo',
        requestedEngine: 'kimi',
        requestedEffort: 'minimal',
        catalog: richCatalog,
      }),
    ).toMatchObject({ ok: true, modelId: 'kimi/k3.1-pro', effort: 'low' });

    // 3. Explicit 'off' stays 'off'; unrecognized effort falls back to defaultEffort; empty engineDefaults falls back to catalog default
    expect(
      resolveXAgentTarget({
        parentEngine: 'antigravity',
        parentPermissionMode: 'yolo',
        requestedEngine: 'kimi',
        requestedEffort: 'off',
        catalog: richCatalog,
      }),
    ).toMatchObject({ ok: true, effort: 'off' });
    expect(
      resolveXAgentTarget({
        parentEngine: 'antigravity',
        parentPermissionMode: 'yolo',
        requestedEngine: 'kimi',
        requestedEffort: 'bogus',
        catalog: richCatalog,
      }),
    ).toMatchObject({ ok: true, effort: 'max' });
    expect(
      resolveXAgentTarget({
        parentEngine: 'antigravity',
        parentPermissionMode: 'yolo',
        requestedEngine: 'kimi',
        catalog: richCatalog,
        engineDefaults: { kimi: { modelId: '  ', effort: 'high' } },
      }),
    ).toMatchObject({ ok: true, modelId: 'kimi/k3.1-pro', effort: 'high' });

    // 4. Per-model defaultEffort overrides engine defaultEffort when requested/engineDefaults are unset
    const perModelCatalog: XAgentEngineSnapshot[] = [
      {
        id: 'codex',
        available: true,
        defaultModelId: 'gpt-5',
        defaultEffort: 'high',
        models: [
          { id: 'gpt-5', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
          { id: 'o3', efforts: ['low', 'high'] },
        ],
      },
    ];
    expect(
      resolveXAgentTarget({
        parentEngine: 'claude',
        parentPermissionMode: 'default',
        requestedEngine: 'codex',
        catalog: perModelCatalog,
      }),
    ).toMatchObject({ ok: true, modelId: 'gpt-5', effort: 'medium' });

    // 5. Known non-reasoning model (efforts: []) never inherits engineDefaults.effort or entry.defaultEffort, and clears invalid requestedEffort
    const noThinkNoReq = resolveXAgentTarget({
      parentEngine: 'antigravity',
      parentPermissionMode: 'yolo',
      requestedEngine: 'kimi',
      requestedModel: 'kimi/k3',
      catalog: richCatalog,
      engineDefaults: { kimi: { modelId: 'kimi/k3.1-pro', effort: 'high' } },
    });
    expect(noThinkNoReq).toMatchObject({ ok: true, engine: 'kimi', modelId: 'kimi/k3' });
    expect(noThinkNoReq.ok && noThinkNoReq.effort).toBeUndefined();

    const noThinkWithReq = resolveXAgentTarget({
      parentEngine: 'antigravity',
      parentPermissionMode: 'yolo',
      requestedEngine: 'kimi',
      requestedModel: 'kimi/k3',
      requestedEffort: 'high',
      catalog: richCatalog,
    });
    expect(noThinkWithReq).toMatchObject({ ok: true, engine: 'kimi', modelId: 'kimi/k3' });
    expect(noThinkWithReq.ok && noThinkWithReq.effort).toBeUndefined();

    // 6. Unlisted custom model keeps explicit requestedEffort when capabilities are unknown
    expect(
      resolveXAgentTarget({
        parentEngine: 'antigravity',
        parentPermissionMode: 'yolo',
        requestedEngine: 'kimi',
        requestedModel: 'kimi/custom-unlisted',
        requestedEffort: 'high',
        catalog: richCatalog,
      }),
    ).toMatchObject({ ok: true, engine: 'kimi', modelId: 'kimi/custom-unlisted', effort: 'high' });
  });
});
