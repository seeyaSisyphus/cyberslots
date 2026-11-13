/**
 * 真实 Node 假登录 CLI：打印 Google 授权 URL、从 stdin 读授权码并落盘，
 * 供 accountLogin / accountPool 的登录生命周期测试使用。
 *
 * 不接触任何真实凭据：URL 里的 client_id / state 与测试提交的 code 全是假值。
 */

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface FakeLoginCliOptions {
  /** 打印的授权 URL（必须落在 accounts.google.com 才会被生产解析）。 */
  url?: string;
  /** 额外 spawn 一个孙进程并写 pidsFile，用于验证 cancel 清树。 */
  spawnGrandchild?: boolean;
  /** 收到第一行 stdin 后 exit(0)（模拟登录成功）；false 则继续存活。 */
  exitAfterCode?: boolean;
  /** 收到授权码后写入 stderr 并 exit(1)，模拟 CLI 拒绝授权。 */
  failAfterCode?: string;
  /** 已登录形态：不输出 URL，立即以 0 退出。 */
  silentSuccess?: boolean;
}

export interface FakeLoginCli {
  dir: string;
  cliPath: string;
  codeFile: string;
  argsFile: string;
  pidsFile: string;
  cleanup: () => void;
}

const DEFAULT_URL =
  'https://accounts.google.com/o/oauth2/v2/auth?client_id=FAKE_CLIENT_ID&redirect_uri=http%3A%2F%2Flocalhost%3A1456%2Foauth-callback&response_type=code&scope=FAKE_SCOPE&state=FAKE_STATE';

export function createFakeLoginCli(options: FakeLoginCliOptions = {}): FakeLoginCli {
  const dir = mkdtempSync(join(tmpdir(), 'agy-login-cli-'));
  const cliPath = join(dir, 'agy-login.cjs');
  const codeFile = join(dir, 'received-code.txt');
  const argsFile = join(dir, 'args.jsonl');
  const pidsFile = join(dir, 'pids.json');
  const url = options.url ?? DEFAULT_URL;
  const spawnGrandchild = options.spawnGrandchild === true;
  const exitAfterCode = options.exitAfterCode === true;
  const source = `#!/usr/bin/env node
const fs = require('node:fs');
const { spawn } = require('node:child_process');
fs.appendFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');
${options.silentSuccess ? 'process.exit(0);' : ''}
process.stdout.write(${JSON.stringify(url)} + '\\n');
process.stdout.write('Please enter the authorization code:\\n');
${spawnGrandchild
    ? `const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify({ self: process.pid, grandchild: grandchild.pid }));`
    : ''}
let buffer = '';
let handled = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  if (handled) return;
  buffer += chunk;
  const index = buffer.indexOf('\\n');
  if (index < 0) return;
  handled = true;
  fs.appendFileSync(${JSON.stringify(codeFile)}, buffer.slice(0, index));
  ${options.failAfterCode ? `process.stderr.write(${JSON.stringify(options.failAfterCode)} + '\\n'); process.exit(1);` : exitAfterCode ? 'process.exit(0);' : ''}
});
process.stdin.resume();
setInterval(() => {}, 1000);
`;
  writeFileSync(cliPath, source);
  chmodSync(cliPath, 0o755);
  return {
    dir,
    cliPath,
    codeFile,
    argsFile,
    pidsFile,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
