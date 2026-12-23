import { afterEach, describe, expect, it } from 'vitest';

import { Harness } from '../sdk/harness';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const CRON_INPUT = 'textarea[placeholder*="触发时发送给引擎的任务指令"],textarea[placeholder*="The instruction sent to the engine"]';
const SIDECHAT_INPUT = 'textarea[placeholder*="在分支里提问"],textarea[placeholder*="Ask in the branch"]';
const RACE_INPUT = 'textarea[placeholder*="描述要赛马的任务"],textarea[placeholder*="Describe the task to race"]';

async function clickWhenPresent(harness: Harness, selector: string): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const present = await harness.act('evaluate', `(() => {
      const elements = [...document.querySelectorAll(${JSON.stringify(selector)})];
      const target = elements.at(-1);
      if (!target) return false;
      target.click();
      return true;
    })()`);
    if (present) return;
    await sleep(100);
  }
  throw new Error(`Element did not become clickable: ${selector}`);
}

async function clickButtonText(harness: Harness, pattern: string): Promise<void> {
  await harness.act('evaluate', `(() => {
    const re = ${pattern};
    const button = [...document.querySelectorAll('button')].find((el) => re.test(el.innerText));
    if (!button) throw new Error('Button not found: ' + re);
    button.click();
    return true;
  })()`);
}

async function insertPrompt(harness: Harness, marker: string, content: string, targetSelector: string): Promise<void> {
  await harness.api('promptsSave', { title: marker, content, tags: ['e2e'] });
  await clickWhenPresent(harness, '[data-testid="prompt-picker-trigger"]');
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if ((await harness.find(marker)).matches > 0) break;
    await sleep(50);
  }
  let clicked = false;
  for (let attempt = 0; attempt < 40 && !clicked; attempt += 1) {
    clicked = Boolean(await harness.act('evaluate', `(() => {
      const rows = [...document.querySelectorAll('[data-testid="prompt-picker-row"]')];
      const row = rows.find((el) => el.innerText.includes(${JSON.stringify(marker)}));
      if (!row) return false;
      row.click();
      return true;
    })()`));
    if (!clicked) await sleep(100);
  }
  if (!clicked) throw new Error(`Prompt row not found: ${marker}`);
  let inserted = false;
  for (let attempt = 0; attempt < 60 && !inserted; attempt += 1) {
    const value = await harness.act('evaluate', `document.querySelector(${JSON.stringify(targetSelector)})?.value ?? ''`);
    inserted = String(value).includes(content);
    if (!inserted) await sleep(100);
  }
  expect(inserted).toBe(true);
}

async function settlePendingSidechat(harness: Harness): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const pending = await harness.act('evaluate', `[...document.querySelectorAll('button.tab-in,button.tab-out')]
      .filter((button) => /^Sidechat(?:\\s|$)/.test(button.textContent?.trim() ?? '') && !button.querySelector('svg.lucide-x'))
      .map((button) => button.outerHTML.slice(0, 600))`) as string[];
    if (pending.length === 0) return;
    await sleep(100);
  }
  throw new Error('SideChat fork did not settle before cleanup');
}

async function closeSidechatTabs(harness: Harness): Promise<void> {
  await settlePendingSidechat(harness);
  const branchIds = (await harness.api('sessionList')).filter((meta) => meta.sidechat).map((meta) => meta.id);
  const diagnostic = await harness.act('evaluate', `(() => {
    const closeButtons = [...document.querySelectorAll('button')].flatMap((button) => {
      if (!/^Sidechat(?:\\s|$)/.test(button.textContent?.trim() ?? '')) return [];
      return [...button.querySelectorAll('svg.lucide-x')].map((icon) => icon.parentElement).filter(Boolean);
    });
    for (const button of closeButtons) button.click();
    return {
      closeCount: closeButtons.length,
      tabs: [...document.querySelectorAll('button')]
        .filter((button) => /^Sidechat(?:\\s|$)/.test(button.textContent?.trim() ?? ''))
        .map((button) => button.outerHTML.slice(0, 1200)),
    };
  })()`) as { closeCount: number; tabs: string[] };
  const closeRequestedAt = diagnostic.closeCount > 0 ? Date.now() : 0;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const panelRemaining = await harness.act('evaluate', `Boolean(document.querySelector(${JSON.stringify(SIDECHAT_INPUT)}))`);
    const closeState = await harness.act('evaluate', `(() => {
      const tabs = [...document.querySelectorAll('button.tab-in,button.tab-out')]
        .filter((button) => /^Sidechat(?:\\s|$)/.test(button.textContent?.trim() ?? '') && button.querySelector('svg.lucide-x'));
      return { closeCount: tabs.length, leavingCount: tabs.filter((button) => button.classList.contains('tab-out')).length };
    })()`) as { closeCount: number; leavingCount: number };
    const sessions = await harness.api('sessionList');
    const branchRemaining = sessions.some((meta) => branchIds.includes(meta.id));
    if (!panelRemaining && !branchRemaining) return;
    const closeSettled = closeRequestedAt === 0 || (Date.now() - closeRequestedAt >= 2000 && closeState.leavingCount === 0);
    if (!panelRemaining && branchRemaining && closeState.closeCount === 0 && closeSettled) {
      for (const meta of sessions.filter((item) => branchIds.includes(item.id))) {
        await harness.api('sessionDelete', meta.id);
      }
    }
    await sleep(100);
  }
  throw new Error(`SideChat tab or branch session did not close: ${JSON.stringify({ diagnostic, branchIds })}`);
}

describe('E2E 三类桌面表单提示词插入', () => {
  afterEach(async () => {
    const harness = await Harness.attach();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await harness.act('press', 'Escape');
      await sleep(50);
      const transientOpen = await harness.act('evaluate', `Boolean(
        document.querySelector(${JSON.stringify(CRON_INPUT)}) ||
        document.querySelector(${JSON.stringify(RACE_INPUT)}) ||
        document.querySelector('[data-testid="prompt-picker-popover"]')
      )`);
      if (!transientOpen) break;
    }
    await closeSidechatTabs(harness);
    const remaining = await harness.act('evaluate', `Boolean(
      document.querySelector(${JSON.stringify(CRON_INPUT)}) ||
      document.querySelector(${JSON.stringify(RACE_INPUT)}) ||
      document.querySelector('[data-testid="prompt-picker-popover"]')
    )`);
    expect(remaining).toBe(false);
  });

  it('定时任务表单插入', async () => {
    const harness = await Harness.attach();
    const content = `Cron prompt ${crypto.randomUUID()}`;
    await clickButtonText(harness, '/Automations|自动任务/');
    await clickButtonText(harness, '/新建定时任务|新建自动任务|New automation|New Task/');
    await insertPrompt(harness, `Cron form prompt ${crypto.randomUUID()}`, content, CRON_INPUT);
  });

  it('SideChat 表单插入', async () => {
    const harness = await Harness.attach();
    const session = await harness.createSession('E2E sidechat prompt');
    await harness.act('evaluate', `document.querySelector('[data-session-id="${session.id}"] > .cursor-pointer').click()`);
    await clickWhenPresent(harness, 'button[aria-label*="Sidechat" i],button[aria-label*="分支"]');
    await insertPrompt(harness, `Sidechat prompt ${crypto.randomUUID()}`, `Sidechat body ${crypto.randomUUID()}`, SIDECHAT_INPUT);
    await clickWhenPresent(harness, 'button.flex.h-6.w-6.items-center.justify-center.rounded-md:has(svg.lucide-plus)');
    await clickButtonText(harness, '/New sidechat branch|新 Sidechat 分支/');
    let established = false;
    for (let attempt = 0; attempt < 100 && !established; attempt += 1) {
      const branchCount = (await harness.api('sessionList')).filter((meta) => meta.sidechat).length;
      const labels = await harness.act('evaluate', `[...document.querySelectorAll('button.tab-in')]
        .map((button) => button.textContent?.trim() ?? '')
        .filter((text) => /^Sidechat \\d+$/.test(text))`) as string[];
      established = branchCount === 2 && labels.includes('Sidechat 1') && labels.includes('Sidechat 2');
      if (!established) await sleep(100);
    }
    expect(established).toBe(true);
    await harness.api('sessionFork', session.id, { sidechat: true });
  });

  it('赛马发令表单插入', async () => {
    const harness = await Harness.attach();
    const session = await harness.createSession('E2E race prompt');
    await harness.act('evaluate', `document.querySelector('[data-session-id="${session.id}"] > .cursor-pointer').click()`);
    await clickWhenPresent(harness, '[data-testid="race-setup-trigger"]');
    await insertPrompt(harness, `Race form prompt ${crypto.randomUUID()}`, `Race body ${crypto.randomUUID()}`, RACE_INPUT);
  });
});
