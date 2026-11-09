import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { runAntigravityHeadless } from './antigravityHeadless';
import { writeHeadlessScript } from './fixtures/fakeAgent';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-headless-'));
  dirs.push(dir);
  return dir;
}

describe('antigravityHeadless · command 透传', () => {
  it('result.command.name/data 原样进入 AntigravityHeadlessResult（/usage 结构化数据不丢层）', async () => {
    const dir = tempDir();
    const script = writeHeadlessScript(
      dir,
      `
        const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
        send({ event: 'command_result', command_result: { name: 'usage', data: { groups: [] } } });
        send({ event: 'init', init: { conversation_id: 'conversation-1' } });
        send({ event: 'result', result: { conversation_id: 'conversation-1', status: 'SUCCESS', response: '', command: { name: 'usage', data: { groups: [{ name: 'Gemini 4 Argon', buckets: [{ window: 'weekly', remaining_fraction: 0.5 }] }] } } } });
      `,
      'headless.cjs',
    );
    const controller = runAntigravityHeadless({ cwd: dir, prompt: '/usage', cliPath: script, env: process.env });
    const result = await controller.result;
    expect(result.command).toEqual({
      name: 'usage',
      data: { groups: [{ name: 'Gemini 4 Argon', buckets: [{ window: 'weekly', remaining_fraction: 0.5 }] }] },
    });
  });

  it('command 只有 name 时不伪造 data 字段', async () => {
    const dir = tempDir();
    const script = writeHeadlessScript(
      dir,
      `
        const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
        send({ event: 'result', result: { status: 'SUCCESS', response: '', command: { name: 'usage' } } });
      `,
      'headless-no-data.cjs',
    );
    const controller = runAntigravityHeadless({ cwd: dir, prompt: '/usage', cliPath: script, env: process.env });
    const result = await controller.result;
    expect(result.command).toEqual({ name: 'usage' });
    expect(result.command && 'data' in result.command).toBe(false);
  });
});
