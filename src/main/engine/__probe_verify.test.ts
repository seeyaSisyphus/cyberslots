import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import type { UnifiedMessage } from '@shared/types';
import { replaySeedBudget, serializeHistoryFitted, serializeHistoryWithStats } from './historySeed';

describe('复核 opus 的两条核心断言', () => {
  it('断言A：600k 下 keep-prose 比现行档强多少', () => {
    const msgs: UnifiedMessage[] = JSON.parse(readFileSync(join(process.env.APPDATA + '/CyberSlots/messages', '58df2e87-ba21-40b0-8fb9-b58a70f5dc3a.json'), 'utf8'));
    const users = msgs.filter((m) => m.kind === 'user');
    const inSeed = (t: string, probe: string) => t.includes(probe.replace(/\s+/g, ' ').slice(0, 12));
    for (const [label, fn] of [
      ['现行档 @600k', (b: number) => serializeHistoryWithStats(msgs, undefined, { budget: b })],
      ['keep-prose @600k', (b: number) => serializeHistoryFitted(msgs, undefined, b)],
      ['keep-prose @750k', (b: number) => serializeHistoryFitted(msgs, undefined, b)],
    ] as const) {
      const s = fn(label.includes('750') ? 750_000 : 600_000);
      const hit = users.filter((u) => inSeed(s.text, u.text)).length;
      console.log(`${label}: ${s.text.length} 字符 | 丢轮 ${s.droppedTurns} | 截断 ${s.truncated} | 用户提问命中 ${hit}/${users.length} | 省略行在场 ${s.text.includes('已省略')}`);
    }
  });
});
