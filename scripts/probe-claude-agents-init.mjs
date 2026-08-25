/**
 * probe-claude-agents-init.mjs — 实测本机 Claude Code 的 initialize.agents wire：
 *   1) spawn 后、首条 user 前发 control_request{request:{subtype:'initialize', agents}}
 *   2) 观察 control_response(subtype=success) 与首个 system/init 的 agents 清单
 *   3) 对照组不发 initialize，确认自定义 agent 不出现（零回归）
 *
 * 本机 CLI 2.1.197 不支持 --forward-subagent-text，因此探针不传该 flag；
 * 本机未登录，user prompt 只用于驱动 init 到达，不会产生模型调用费用。
 * 用法：node scripts/probe-claude-agents-init.mjs [--with-prompt]
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const CLI = 'claude';
const CWD = process.cwd();
const COMMON = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages', '--verbose', '--permission-prompt-tool', 'stdio', '--permission-mode', 'bypassPermissions'];
const ROLE = {
  explorer: {
    description: 'Probe role: read-only codebase questions',
    prompt: 'You are a probe subagent. Answer concisely.',
    tools: ['Read', 'Grep', 'Glob'],
    model: 'haiku',
  },
};

function runCase(withAgents) {
  return new Promise((resolve, reject) => {
    const child = spawn(CLI, COMMON, { cwd: CWD, shell: true, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const seen = { control: [], initAgents: [], results: 0 };
    let buf = '';
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      try { child.stdin.end(); } catch {}
      setTimeout(() => { try { child.kill(); } catch {}; resolve({ code, seen }); }, 300);
    };
    const timer = setTimeout(() => finish(124), 30_000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev.type === 'control_response') seen.control.push(ev.response?.subtype);
        if (ev.type === 'system' && ev.subtype === 'init') seen.initAgents = Array.isArray(ev.agents) ? ev.agents : [];
        if (ev.type === 'result') {
          seen.results += 1;
          clearTimeout(timer);
          finish(0);
        }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => {
      const text = String(d).trim();
      if (text) console.log(`[${withAgents ? 'agents' : 'control'}] stderr: ${text.slice(0, 240)}`);
    });
    child.on('error', (err) => { clearTimeout(timer); finish(1); console.error(err); reject(err); });
    child.on('exit', (code) => finish(code ?? 1));
    setTimeout(() => {
      if (withAgents) {
        const init = { type: 'control_request', request_id: `agents-init-${randomUUID().slice(0, 8)}`, request: { subtype: 'initialize', agents: ROLE } };
        child.stdin.write(JSON.stringify(init) + '\n');
      }
      setTimeout(() => {
        child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Reply OK' }] } }) + '\n');
      }, 400);
    }, 500);
  });
}

const agents = await runCase(true);
const control = await runCase(false);

const ok =
  agents.seen.control.includes('success') &&
  agents.seen.initAgents.includes('explorer') &&
  !control.seen.initAgents.includes('explorer');

console.log(JSON.stringify({ ok, agents, control }, null, 2));
process.exit(ok ? 0 : 1);
