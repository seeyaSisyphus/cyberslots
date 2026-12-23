// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import type { ProviderQuotaInfo } from '@shared/types';

import { QuotaRow } from './UsageQuota';

const roots: Root[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.innerHTML = '';
});

const kimiWithoutWeekly: ProviderQuotaInfo = {
  provider: 'kimi',
  ok: true,
  queriedAt: 1,
  tiers: [
    { name: 'five_hour', utilization: 76.21, resetsAt: Date.now() + 3_600_000 },
    { name: 'monthly', utilization: 88.01, resetsAt: Date.now() + 86_400_000 },
  ],
};

describe('QuotaRow · Kimi 月额度', () => {
  it('紧凑与宽松排版都按剩余显示 5 小时与月额度，且不显示 7 天', async () => {
    for (const roomy of [false, true]) {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      roots.push(root);
      await act(async () => root.render(<QuotaRow q={kimiWithoutWeekly} roomy={roomy} />));

      expect(container.textContent).toContain('5小时');
      expect(container.textContent).toContain('月额度');
      expect(container.textContent).not.toContain('7天');

      // 百分比单元格必须是「剩 X%」（已用 76.21% → 剩 24%，已用 88.01% → 剩 12%），
      // 而不是无标签的已用百分比 —— 同一张卡里混用两种口径会误导。
      const cells = [...container.querySelectorAll('span.font-semibold.tabular-nums')].map((el) => el.textContent);
      expect(cells).toEqual(['剩24%', '剩12%']);
    }
  });
});
