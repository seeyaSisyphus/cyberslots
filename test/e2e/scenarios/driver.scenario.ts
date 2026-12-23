import { describe, expect, it } from 'vitest';

import { Harness } from '../sdk/harness';

describe('E2E AX uid 驱动', () => {
  it('uid click/fill 使用真实 backendNodeId，并支持文本输入', async () => {
    const harness = await Harness.attach();
    await harness.createSession('E2E uid driver');
    let sessionLine: string | undefined;
    for (let attempt = 0; attempt < 40 && !sessionLine; attempt += 1) {
      const snapshot = await harness.snap({ maxChars: 60_000 }) as { text: string };
      sessionLine = snapshot.text.split('\n').find((line) => line.includes('E2E uid driver') && line.includes('uid='));
      if (!sessionLine) await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    }
    expect(sessionLine).toBeDefined();
    const sessionUid = Number(/uid=(\d+)/.exec(sessionLine!)?.[1]);
    expect(Number.isSafeInteger(sessionUid)).toBe(true);
    await harness.act('click', sessionUid);

    const composerSnapshot = await harness.snap() as { text: string };
    const composerLine = composerSnapshot.text.split('\n').find((line) => line.includes('textbox') && line.includes('uid='));
    expect(composerLine).toBeDefined();
    const composerUid = Number(/uid=(\d+)/.exec(composerLine!)?.[1]);
    expect(Number.isSafeInteger(composerUid)).toBe(true);
    const marker = 'uid-driven-text';
    await harness.act('fill', composerUid, marker);
    const value = await harness.act('evaluate', 'document.activeElement ? (document.activeElement.value || document.activeElement.textContent || "") : ""');
    expect(String(value)).toContain(marker);
  });
});
