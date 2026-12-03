import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

describe('antigravityHeadless · 未登录快速收手', () => {
  /** agy 未登录时会拉起浏览器等 60s 授权（实测 xdg-open 授权 URL）。
   *  后台额度探测必须在看到 stderr 首行时就杀掉进程，而不是等满超时。 */
  it('stderr 报 authentication required → 立刻中止并返回 auth 错误', async () => {
    const dir = tempDir();
    const script = writeHeadlessScript(
      dir,
      `
        process.stderr.write('Authentication required. Please visit the URL to log in:\\n  https://accounts.google.com/o/oauth2/auth?state=FAKE\\n');
        process.stderr.write('Waiting for authentication (timeout 60s)...\\n');
        setInterval(() => {}, 1000);
      `,
      'headless-auth.cjs',
    );
    const startedAt = Date.now();
    const controller = runAntigravityHeadless({ cwd: dir, prompt: '/usage', cliPath: script, env: process.env });
    const result = await controller.result;
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(result).toMatchObject({ status: 'ERROR', error: 'authentication required' });
  });

  it('普通失败（无 auth 字样）仍按超时/退出码报错，不被误判成未登录', async () => {
    const dir = tempDir();
    const script = writeHeadlessScript(
      dir,
      `
        process.stderr.write('boom: something else failed\\n');
        process.exit(2);
      `,
      'headless-fail.cjs',
    );
    const controller = runAntigravityHeadless({ cwd: dir, prompt: '/usage', cliPath: script, env: process.env });
    await expect(controller.result).rejects.toThrow(/without result|code=2/);
  });

  it('stderr 报 Please sign in（agy usage 未登录）→ 立刻中止并返回 auth 错误', async () => {
    const dir = tempDir();
    const logPath = join(dir, 'argv.jsonl');
    const script = writeHeadlessScript(
      dir,
      `
        process.stderr.write('Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\\n');
        process.exit(1);
      `,
      'headless-usage-signout.cjs',
      logPath,
    );
    const controller = runAntigravityHeadless({
      cwd: dir,
      prompt: '/usage',
      subcommand: 'usage',
      cliPath: script,
      env: process.env,
    });
    const result = await controller.result;
    expect(result).toMatchObject({ status: 'ERROR', error: 'authentication required' });
    const argv = JSON.parse(readFileSync(logPath, 'utf8').trim()) as string[];
    expect(argv).toEqual(['usage', '--output-format', 'stream-json']);
  });
});
