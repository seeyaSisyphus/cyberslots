import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { DirectUsageRecorder } from './directUsage';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeRecorder(): { recorder: DirectUsageRecorder; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'direct-usage-'));
  dirs.push(dir);
  return { recorder: new DirectUsageRecorder(join(dir, 'usage-direct-ledger.json')), file: join(dir, 'usage-direct-ledger.json') };
}

describe('DirectUsageRecorder', () => {
  it('同源多次记录：单条目多行、turnId 单调、questions=0、calls=1', async () => {
    const { recorder } = makeRecorder();
    await recorder.record('titlegen', 'glm-4v', { prompt_tokens: 100, completion_tokens: 20 });
    await recorder.record('titlegen', 'glm-4v', { prompt_tokens: 50, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 30 } });
    const entries = recorder.entries();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.sessionId).toBe('__titlegen__');
    expect(entries[0]!.engine).toBe('titlegen');
    expect(entries[0]!.rows).toHaveLength(2);
    const [first, second] = entries[0]!.rows;
    expect(first!.turnId).toBeLessThan(second!.turnId!);
    for (const r of entries[0]!.rows) {
      expect(r.calls).toBe(1);
      expect(r.questions).toBe(0);
    }
    expect(second!.input).toBe(50);
    expect(second!.output).toBe(8);
    expect(second!.cached).toBe(30);
  });

  it('历史台账：早期视觉转写写入的 engine:vision 行仍可读取（只读兼容，不再产生新行）', () => {
    const { recorder, file } = makeRecorder();
    writeFileSync(
      file,
      JSON.stringify([
        {
          sessionId: '__vision__',
          engine: 'vision',
          rows: [{ ts: 1, turnId: 1, calls: 1, input: 10, output: 2, cached: 0, model: 'glm-4v' }],
        },
      ]),
    );
    const entries = recorder.entries();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.engine).toBe('vision');
    expect(entries[0]!.rows[0]!.input).toBe(10);
  });

  it('重启模拟：新实例从持久化最大 turnId 之后续计（防撞号丢行）', async () => {
    const { recorder, file } = makeRecorder();
    await recorder.record('titlegen', 'glm-4v', { prompt_tokens: 1 });
    await recorder.record('titlegen', 'glm-4v', { prompt_tokens: 2 });
    const reborn = new DirectUsageRecorder(file);
    await reborn.record('titlegen', 'glm-4v', { prompt_tokens: 3 });
    expect(reborn.entries()[0]!.rows).toHaveLength(3);
    const ids = reborn.entries()[0]!.rows.map((r) => r.turnId);
    expect(new Set(ids).size).toBe(3);
  });

  it('usage 缺省：token 记 0 且仍产出行', async () => {
    const { recorder } = makeRecorder();
    await recorder.record('titlegen', 'kimi-k2');
    const r = recorder.entries()[0]!.rows[0]!;
    expect(r.input).toBe(0);
    expect(r.output).toBe(0);
    expect(r.cached).toBe(0);
    expect(r.model).toBe('kimi-k2');
  });
});
