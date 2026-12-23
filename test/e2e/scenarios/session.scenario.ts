import { describe, expect, it } from 'vitest';

import { Harness } from '../sdk/harness';

describe('E2E 会话持久化与静默', () => {
  it('create → prompt → settle → DOM → restart → tail 恢复', async () => {
    const harness = await Harness.attach();
    const session = await harness.createSession('E2E session lifecycle');
    await harness.api('sessionPrompt', { sessionId: session.id, text: 'hello from E2E' });
    expect((await harness.settle(session.id, undefined, { timeoutMs: 30_000 })).settled).toBe(true);
    await harness.act('click-css', `[data-session-id="${session.id}"] > .cursor-pointer`);
    expect((await harness.find('Harness reply: hello from E2E')).matches).toBeGreaterThan(0);
    await harness.restart();
    const tail = await harness.api('sessionMessagesTail', session.id, 2);
    expect(tail.complete).toBe(true);
    expect(tail.messages.some((message) => message.kind === 'text' && message.text === 'Harness reply: hello from E2E')).toBe(true);
    await harness.api('sessionPrompt', { sessionId: session.id, text: 'after restart' });
    const secondSettle = await harness.settle(session.id, 2, { timeoutMs: 30_000 });
    expect(secondSettle.settled, JSON.stringify(secondSettle)).toBe(true);
    const nextTail = await harness.api('sessionMessagesTail', session.id, 4);
    expect(nextTail.messages.some((message) => message.kind === 'turn_end' && message.turnId === 2)).toBe(true);
  });

  it('HANG 不判 settled，取消后才结算', async () => {
    const harness = await Harness.attach();
    const session = await harness.createSession('E2E hang');
    await harness.api('sessionPrompt', { sessionId: session.id, text: 'HANG until cancelled' });
    expect((await harness.settle(session.id)).settled).toBe(false);
    await harness.api('sessionCancel', session.id);
    expect((await harness.settle(session.id)).settled).toBe(true);
  });
});
