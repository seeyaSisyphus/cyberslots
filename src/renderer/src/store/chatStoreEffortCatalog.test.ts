/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it } from 'vitest';
import type { EngineId, SessionMeta } from '@shared/types';
import { createFakeSettingsStore } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
import { resolveSessionEffortCatalog } from './chatStoreEffortCatalog';
import { useChatStore, type SessionUiState } from './chatStore';
import { resetEngineConfigsSnapshotForTest } from './engineConfigsSnapshot';

function stateFor(engine: EngineId) {
  const meta: SessionMeta = {
    id: 's1', engine, title: 'test', cwd: '', chatMode: 'chat', modelId: '',
    permissionMode: 'default', planMode: false, status: 'idle', createdAt: 0, updatedAt: 0, pinned: false,
  };
  const ui: SessionUiState = {
    messages: [], models: { current: '', available: [] },
    modes: { current: 'default', available: [], planMode: false }, commands: [],
  };
  return {
    ...useChatStore.getState(),
    sessions: [meta],
    ui: { s1: ui },
    settings: createFakeSettingsStore({ language: 'zh', codexHiddenModels: ['gpt-hidden'] }).get(),
    codexDefaultModel: 'gpt-hidden',
    codexCatalog: [{ slug: 'gpt-hidden' }, { slug: 'gpt-visible', isDefault: true }],
    codexProviderCatalogs: {},
    piModels: [{ slug: 'pi/default', provider: 'pi', modelID: 'default', efforts: ['low', 'max'], defaultEffort: 'max' }],
    antigravityModels: [],
  };
}

describe('resolveSessionEffortCatalog', () => {
  beforeEach(() => resetEngineConfigsSnapshotForTest());

  it('does not apply the Codex default model to another engine', () => {
    expect(resolveSessionEffortCatalog(stateFor('pi'), 's1').defaultActiveModel).toBe('pi/default');
  });

  it('uses the same visible Codex default as the model picker', () => {
    expect(resolveSessionEffortCatalog(stateFor('codex'), 's1').defaultActiveModel).toBe('gpt-visible');
  });
});
