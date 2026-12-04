/**
 * CodexAdapter 官方订阅模型回填回归：
 *  无 config.toml 且探测失败/未预置 modelId 时，`thread/start` / `thread/resume` / `thread/fork`
 *  应答顶层的 `res.model` 必须回填至 `models.update` 的 `current` 与 `available`；
 *  若调用方已显式传入 modelId，则不得被应答覆盖。
 */

import { describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { createFakeCodexSession } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

function lastModelsUpdate(events: EngineEvent[]): Extract<EngineEvent, { type: 'models.update' }> | undefined {
  return events.filter((e): e is Extract<EngineEvent, { type: 'models.update' }> => e.type === 'models.update').at(-1);
}

describe('CodexAdapter — thread 应答 res.model 回填（官方订阅无 config.toml）', () => {
  it('thread/start 缺省 modelId 时回填 res.model 至 current 与 available', async () => {
    const session = createFakeCodexSession({
      modelId: '',
      availableModels: [],
      onRpcRequest: (method) => {
        if (method === 'thread/start') {
          return { thread: { id: 'thread-official-1' }, model: 'gpt-5.4' };
        }
        return undefined;
      },
    });
    await session.start();
    expect(lastModelsUpdate(session.events)).toMatchObject({
      type: 'models.update',
      current: 'gpt-5.4',
      available: ['gpt-5.4'],
    });
    await session.dispose();
  });

  it('thread/resume 缺省 modelId 时回填 res.model，且不重复插入已存在的 available 项', async () => {
    const session = createFakeCodexSession({
      modelId: '',
      resumeThreadId: 'thread-prev',
      availableModels: ['gpt-5.3-codex', 'gpt-5.4'],
      onRpcRequest: (method) => {
        if (method === 'thread/resume') {
          return { thread: { id: 'thread-prev' }, model: 'gpt-5.3-codex' };
        }
        return undefined;
      },
    });
    await session.start();
    expect(lastModelsUpdate(session.events)).toMatchObject({
      type: 'models.update',
      current: 'gpt-5.3-codex',
      available: ['gpt-5.3-codex', 'gpt-5.4'],
    });
    await session.dispose();
  });

  it('thread/fork 缺省 modelId 时经 forkThreadWithRecovery 回调回填 res.model', async () => {
    const session = createFakeCodexSession({
      modelId: '',
      forkFromThreadId: 'thread-parent',
      forkFromLastTurnId: 'turn-1',
      availableModels: [],
      onRpcRequest: (method) => {
        if (method === 'thread/fork') {
          return { thread: { id: 'thread-forked' }, model: 'gpt-5.4' };
        }
        return undefined;
      },
    });
    await session.start();
    expect(lastModelsUpdate(session.events)).toMatchObject({
      type: 'models.update',
      current: 'gpt-5.4',
      available: ['gpt-5.4'],
    });
    await session.dispose();
  });

  it('调用方已显式指定 modelId 时，thread/start 的 res.model 不覆盖原选择', async () => {
    const session = createFakeCodexSession({
      modelId: 'o3',
      availableModels: ['o3', 'gpt-5.4'],
      onRpcRequest: (method) => {
        if (method === 'thread/start') {
          return { thread: { id: 'thread-explicit' }, model: 'gpt-5.4' };
        }
        return undefined;
      },
    });
    await session.start();
    expect(lastModelsUpdate(session.events)).toMatchObject({
      type: 'models.update',
      current: 'o3',
      available: ['o3', 'gpt-5.4'],
    });
    await session.dispose();
  });
});
