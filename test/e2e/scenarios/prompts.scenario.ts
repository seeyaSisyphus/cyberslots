import { describe, expect, it } from 'vitest';

import { Harness } from '../sdk/harness';

describe('E2E 提示词库真实 UI', () => {
  it('保存提示词后经浮层插入 composer，并校验真实使用计数', async () => {
    const harness = await Harness.attach();
    const marker = `E2E prompt ${crypto.randomUUID()}`;
    const content = `E2E prompt body ${crypto.randomUUID()}`;
    const saved = await harness.api('promptsSave', {
      title: marker,
      content,
      tags: ['e2e'],
    });
    expect(saved.id).toBeTruthy();
    const session = await harness.createSession('E2E prompt picker');
    await harness.act('click-css', `[data-session-id="${session.id}"] > .cursor-pointer`);
    await harness.act('evaluate', `document.querySelector('[data-testid="prompt-picker-trigger"]').click()`);
    let found = false;
    for (let attempt = 0; attempt < 40 && !found; attempt += 1) {
      found = (await harness.find(marker)).matches > 0;
      if (!found) await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    }
    expect(found).toBe(true);
    await harness.act('evaluate', `(() => {
      const rows = [...document.querySelectorAll('[data-testid="prompt-picker-row"]')];
      const row = rows.find((el) => el.innerText.includes(${JSON.stringify(marker)}));
      if (!row) throw new Error('Prompt row not found: ' + ${JSON.stringify(marker)});
      row.click();
    })()`);
    let inserted = false;
    for (let attempt = 0; attempt < 60 && !inserted; attempt += 1) {
      const value = await harness.act('evaluate', `(document.querySelector('[data-composer-input]') ?? document.querySelector('[role="textbox"]'))?.textContent ?? ''`);
      inserted = String(value).includes(content);
      if (!inserted) await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
    expect(inserted).toBe(true);
    let usageCount = 0;
    for (let attempt = 0; attempt < 60 && usageCount < 1; attempt += 1) {
      const items = await harness.api('promptsList');
      usageCount = items.find((item) => item.id === saved.id)?.usageCount ?? 0;
      if (usageCount < 1) await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
    expect(usageCount).toBeGreaterThanOrEqual(1);
  });
});
