/**
 * relay.js 大帧转发尾延迟基准（本地真进程，可 A/B 对照）。
 *
 * 量什么：中继是单线程事件循环 —— 转发一个业务大帧要 JSON.parse + 重 stringify +
 * 压缩，这段时间里**所有**连接的新帧都排在后面。线上 VPS 是 e2-micro（0.25 vCPU），
 * 手机端按 ~4MiB 目标体量分页（见 mobile 自适应页大小），每个大页都会在 VPS 上掀起
 * 一次停顿：停顿时长就是手机侧那类「延迟突高」（ping/ack 全被排在大帧后面）。
 *
 * 三个指标：
 *  1. 空闲小帧 RTT（host→relay→client→relay→host）—— 基线；
 *  2. 大帧之后的第一个小帧延迟（tail）—— 大帧在中继身上花掉的时间近似就是这一项；
 *  3. 推 N 个大帧的总耗时。
 *
 * 探针端**不解析大帧**（否则「手机解析大帧」的耗时会被算进中继头上）：只按长度跳过。
 *
 * 用法：node scripts/probe-relay-forward-bench.mjs [--size=4194304] [--count=8]
 * 环境：RELAY_BENCH_LEVEL=<zlib level|off> 透传为 RELAY_DEFLATE_LEVEL（缺省走中继默认）
 */
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import WebSocket from 'ws';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RELAY = process.argv.find((a) => a.startsWith('--js='))?.split('=')[1] ?? join(ROOT, 'resources', 'relay-server', 'relay.js');
const PORT = 19490;
const SECRET = 'bench-secret-0123456789abcdef';
const BIG = 1_000_000; // 超过这个字节数一律不解析（只量中继）

const arg = (name, dflt) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? Number(hit.split('=')[1]) : dflt;
};
const SIZE = arg('size', 4 * 1024 * 1024);
const COUNT = arg('count', 8);
/** 载荷口径：text=高度可压缩（压缩成本下界）/ random=不可压缩（上界）。
 *  真实业务帧（JSON 历史/转录）落在两者之间（线上实测压缩率 70~90%）。 */
const KIND = process.argv.find((a) => a.startsWith('--kind='))?.split('=')[1] ?? 'text';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const child = spawn(process.execPath, [RELAY], {
  cwd: dirname(RELAY),
  env: {
    ...process.env,
    RELAY_HOST_SECRET: SECRET,
    RELAY_PORT: String(PORT),
    ...(process.env.RELAY_BENCH_LEVEL ? { RELAY_DEFLATE_LEVEL: process.env.RELAY_BENCH_LEVEL } : {}),
  },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
let stderr = '';
child.stderr.on('data', (d) => (stderr += d));

const connect = (role, id, onMessage) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?role=${role}&id=${id}`, {
      ...(role === 'host' ? { headers: { Authorization: `Bearer ${SECRET}` } } : {}),
      perMessageDeflate: { serverNoContextTakeover: true, clientNoContextTakeover: true, threshold: 1024 },
      maxPayload: 64 * 1024 * 1024,
    });
    // 先挂监听再等 open：ws 可能在与握手响应同一个宏任务里就把 peerConnected 派发了，
    // await 之后再挂会漏收（探针踩过：connId 永远等不到）。
    if (onMessage) ws.on('message', onMessage);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });

try {
  await sleep(700);
  const hostId = randomUUID();
  let clientConn = null;
  const pongWaiters = new Map();

  const host = await connect('host', hostId, (data) => {
    if (data.length > BIG) return;
    let f;
    try {
      f = JSON.parse(data.toString());
    } catch {
      return;
    }
    // connId 是发给 **host** 的（手机端不感知 connId，见 mobile/src/rpc/client.ts 头注）
    if (f.relay === true) {
      if (f.rpc?.method === 'relay.peerConnected' && f.rpc.params?.role === 'client') clientConn = f.rpc.params.conn;
      return;
    }
    const w = pongWaiters.get(f.rpc?.id);
    if (w) {
      pongWaiters.delete(f.rpc.id);
      w(Date.now());
    }
  });
  const client = await connect('client', hostId, (data, isBinary) => {
    if (isBinary || data.length > BIG) return; // 大帧只跳过：不把解析成本算到中继头上
    let f;
    try {
      f = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (f.relay === true) return;
    // 回声必须走 client→host 方向（中继的 client 帧自动补 conn 送达 host）：
    // 走 host.send 会再发一次 host→client，ping 就在两端之间空转（探针踩过）。
    if (typeof f.rpc?.id === 'number') {
      client.send(JSON.stringify({ v: 1, rpc: { jsonrpc: '2.0', id: f.rpc.id, result: 'pong' } }));
    }
  });

  for (let i = 0; i < 50 && !clientConn; i += 1) await sleep(50);
  if (!clientConn) {
    console.error('中继未下发 connId；relay stderr:', stderr);
    throw new Error('relay 未下发 connId');
  }

  /** 打一个「ping」，等它的回声回到 host；返回耗时（ms），超时返回 null。 */
  const ping = async (id, timeoutMs = 15_000) => {
    const done = new Promise((resolve) => pongWaiters.set(id, resolve));
    const t = Date.now();
    host.send(JSON.stringify({ v: 1, conn: clientConn, rpc: { jsonrpc: '2.0', id, method: 'ping' } }));
    const at = await Promise.race([done, sleep(timeoutMs).then(() => null)]);
    return at === null ? null : at - t;
  };

  // 中继自身事件循环的停顿探针：**另开一条连接**（另一个 hostId，不干扰业务对），
  // 用协议级 ping/pong 直接量「中继多久才回我一个 pong」。业务帧路上量到的 tail 混着
  // 主机侧压缩与接收端 inflate 的开销，只有这一项是中继自己的账。
  const probe = await connect('host', randomUUID());
  const relayPong = (timeoutMs = 15_000) =>
    new Promise((resolve) => {
      const t = Date.now();
      const onPong = () => {
        clearTimeout(timer);
        resolve(Date.now() - t);
      };
      const timer = setTimeout(() => {
        probe.off('pong', onPong);
        resolve(null);
      }, timeoutMs);
      probe.once('pong', onPong);
      probe.ping();
    });

  const idle = [];
  const idleRelay = [];
  for (let i = 0; i < 12; i += 1) {
    const rtt = await ping(1000 + i);
    if (rtt !== null) idle.push(rtt);
    const rp = await relayPong();
    if (rp !== null) idleRelay.push(rp);
    await sleep(30);
  }

  const payload = JSON.stringify({
    v: 1,
    conn: clientConn,
    rpc: { jsonrpc: '2.0', id: 0, result: { big: KIND === 'random' ? randomBytes(SIZE).toString('base64') : 'x'.repeat(SIZE) } },
  });
  const t0 = Date.now();
  const tails = [];
  const relayTails = [];
  for (let i = 0; i < COUNT; i += 1) {
    host.send(payload);
    // 等大帧真正离开主机（主机侧压缩是异步线程池的）再打中继 pong —— 否则 pong
    // 会在大帧到达之前就返回，量到的「0ms 停顿」是假的（探针踩过）。
    await sleep(120);
    const rp = await relayPong(); // 中继侧停顿
    if (rp !== null) relayTails.push(rp);
    const rtt = await ping(2000 + i); // 业务往返（含两端处理）
    if (rtt !== null) tails.push(rtt);
    await sleep(200);
  }
  const total = Date.now() - t0;

  const pct = (a, p) => (a.length ? [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))] : NaN);
  console.log(`中继大帧转发基准：payload=${(SIZE / 1048576).toFixed(1)}MiB × ${COUNT} kind=${KIND}${process.env.RELAY_BENCH_LEVEL ? `（deflate level=${process.env.RELAY_BENCH_LEVEL}）` : ''}`);
  console.log(`  空闲业务 RTT   p50=${pct(idle, 0.5)}ms  p90=${pct(idle, 0.9)}ms  (n=${idle.length})`);
  console.log(`  中继 pong 空闲 p50=${pct(idleRelay, 0.5)}ms  p90=${pct(idleRelay, 0.9)}ms  (n=${idleRelay.length})`);
  console.log(`  中继 pong 大帧后  p50=${pct(relayTails, 0.5)}ms  max=${Math.max(...relayTails)}ms  (n=${relayTails.length})  ← 中继自己的停顿`);
  console.log(`  业务 tail 大帧后  p50=${pct(tails, 0.5)}ms  max=${Math.max(...tails)}ms  (n=${tails.length})  ← 含主机压缩与接收端 inflate`);
  console.log(`  总耗时         ${(total / 1000).toFixed(1)}s（含 ${COUNT}×(大帧 + 200ms 间隔)）`);
} finally {
  child.kill();
}
