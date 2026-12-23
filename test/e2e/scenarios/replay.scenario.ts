import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { CyberSlotsApi } from '../../../src/shared/ipc';

import { Harness } from '../sdk/harness';

describe('E2E 归一化事件回放', () => {
  it('真实 SessionManager 消费提问回放，作答后完成落盘', async () => {
    const harness = await Harness.attach();
    const session = await harness.createSession('E2E question replay');
    const fixture = resolve('test/snapshots/kimi/question/expected.json');
    await harness.api('sessionPrompt', { sessionId: session.id, text: `REPLAY:${fixture}` });
    let permission: Awaited<ReturnType<CyberSlotsApi['sessionMessagesTail']>>['messages'][number] | undefined;
    for (let attempt = 0; attempt < 40 && !permission; attempt += 1) {
      const pending = await harness.api('sessionMessagesTail', session.id, 2);
      permission = pending.messages.find((message) => message.kind === 'ask_user');
      if (!permission) await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    }
    expect(permission).toBeDefined();
    if (!permission || permission.kind !== 'ask_user') throw new Error('permission card missing');
    await harness.api('sessionAnswerPermission', { sessionId: session.id, requestId: permission.requestId, optionId: 'opt_0_0' });
    expect((await harness.settle(session.id, undefined, { timeoutMs: 30_000 })).settled).toBe(true);
  });
});
