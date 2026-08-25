/**
 * probe-omp-agents-config.mjs — 实测 omp 18.x 接受 `--config <overlay> acp`：
 * 生成 task.agentModelOverrides overlay 后 spawn ACP，观察 5s 内无 stderr
 * 解析错误且进程正常退出（ACP 无 stdin 即退出 0 = CLI 已消费全部参数）。
 * 不发送模型请求。
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const npmDir = join(process.env.APPDATA, 'npm');
const bun = join(npmDir, 'bun.cmd');
const cli = join(npmDir, 'node_modules', '@oh-my-pi', 'pi-coding-agent', 'dist', 'cli.js');
const dir = mkdtempSync(join(tmpdir(), 'omp-agents-'));
const overlay = join(dir, 'subagents.json');
writeFileSync(overlay, JSON.stringify({ task: { agentModelOverrides: { scout: 'anthropic/claude-haiku-4-5' } } }));

const child = spawn(bun, [cli, '--config', overlay, 'acp'], {
  shell: true,
  cwd: process.cwd(),
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
let err = '';
child.stderr.setEncoding('utf8');
child.stderr.on('data', (d) => { err += d; });
const timer = setTimeout(() => { child.kill(); finish(1); }, 8000);
function finish(code) {
  clearTimeout(timer);
  const ok = code === 0 && !/error|unrecognized|unknown/i.test(err);
  console.log(JSON.stringify({ ok, code, stderr: err.slice(0, 400) }, null, 2));
  rmSync(dir, { recursive: true, force: true });
  process.exit(ok ? 0 : 1);
}
child.on('exit', (code) => finish(code ?? 1));
