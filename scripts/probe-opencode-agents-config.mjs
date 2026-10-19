/**
 * probe-opencode-agents-config.mjs — 实测 OPENCODE_CONFIG_CONTENT 注入自定义
 * subagent：spawn 本机 `opencode serve` → GET /config → 断言 agent['cs-explorer']
 * 存在。不发送模型请求，零 API 成本。
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';

const port = await new Promise((resolve, reject) => {
  const srv = createServer();
  srv.listen(0, '127.0.0.1', () => {
    const p = srv.address().port;
    srv.close((e) => (e ? reject(e) : resolve(p)));
  });
});
const password = 'probe-pass';
const content = JSON.stringify({
  agents: {
    'cs-explorer': {
      description: 'Probe role',
      mode: 'subagent',
      model: 'anthropic/claude-haiku-4-5',
      system: 'You are a probe subagent.',
      permissions: [
        { action: '*', resource: '*', effect: 'deny' },
        { action: 'read', resource: '*', effect: 'allow' },
        { action: 'read', resource: '*.env', effect: 'ask' },
        { action: 'read', resource: '*.env.*', effect: 'ask' },
        { action: 'read', resource: '*.env.example', effect: 'allow' },
      ],
    },
  },
});
const child = spawn('opencode', ['serve', '--hostname', '127.0.0.1', '--port', String(port)], {
  shell: true,
  env: {
    ...process.env,
    OPENCODE_SERVER_PASSWORD: password,
    OPENCODE_PASSWORD: password,
    OPENCODE_CONFIG_CONTENT: content,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
let out = '';
let ready = false;
const finish = (code) => { try { child.kill(); } catch {} setTimeout(() => process.exit(code), 200); };
child.stdout.setEncoding('utf8');
child.stdout.on('data', async (d) => {
  out += d;
  if (ready || !out.includes('listening')) return;
  ready = true;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/agent`, {
      headers: { Authorization: 'Basic ' + Buffer.from(`opencode:${password}`).toString('base64') },
    });
    const body = await res.json();
    const agents = Array.isArray(body.data) ? body.data : [];
    const hit = agents.find((agent) => agent?.id === 'cs-explorer');
    console.log(JSON.stringify({ ok: res.status === 200 && !!hit, status: res.status, agentIds: agents.map((agent) => agent?.id) }, null, 2));
    finish(res.status === 200 && !!hit ? 0 : 1);
  } catch (e) {
    console.error(e);
    finish(1);
  }
});
child.stderr.setEncoding('utf8');
child.stderr.on('data', (d) => process.stderr.write(String(d).slice(0, 300)));
setTimeout(() => { console.log('[timeout]', out.slice(-200)); finish(1); }, 15000);
