/**
 * CyberSlots Relay — 半哑 WebSocket 中继（v3，docs/远程控制实施规格.md §2.2）。
 *
 * 无数据库、不解读业务 payload；只做：
 *  - host 注册认证（Authorization: Bearer <RELAY_HOST_SECRET>，timingSafeEqual）
 *  - connId 信封路由：host 帧 conn=undefined 广播 / 已知 id 单播 / 未知 id 丢弃（绝不降级广播）
 *  - host 失联宽限（5 分钟）+ 心跳清场 + 连接数流控
 *
 * 部署见规格 §2.4-2.6（Caddy wss 反代 + systemd + /etc/relay.env）。
 * 只记连接/异常摘要日志，不打任何业务 payload、不打 header 与 URL query。
 */

const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = parseInt(process.env.RELAY_PORT || '9090', 10);
const HOST_SECRET = process.env.RELAY_HOST_SECRET || '';
if (!HOST_SECRET || HOST_SECRET.length < 24) {
  console.error('RELAY_HOST_SECRET env is required and must be >= 24 chars');
  process.exit(1);
}

// hostId 由桌面端生成 randomUUID；严格白名单格式，避免 relay Map 被灌任意 key。
const HOST_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PAYLOAD = 8 * 1024 * 1024; // 单帧 8MB：50 条长消息分页 + 审批截图 dataURL 的余量
const MAX_CLIENTS_PER_HOST = 8; // 单 host 最多 8 台手机
const MAX_CONNS_PER_IP = 16; // 单 IP 总连接数上限（含 host/client）
const HOST_GONE_GRACE_MS = 5 * 60 * 1000; // host 失联后给存量 client 的宽限期
// 慢消费者清场：ws 待发字节连续两拍（≈30~60s）超阈值，说明下行链路劣化或对端 doze ——
// TCP FIFO 下所有新帧（含 ping/pong 与 ping 回包）都排在陈年老数据后面，RTT 秒级且永不自愈。
// 阈值远低于单帧上限（8MB），合法大帧的瞬时突发不会连续两拍超限，不误杀。
const SLOW_CONSUMER_BYTES = 2 * 1024 * 1024;
const SLOW_CONSUMER_TICKS = 2;

// perMessageDeflate：JSON 业务帧（历史分页/消息列表）压缩率约 70-90%，手机流量收益大。
// 双端 noContextTakeover：不保留压缩上下文，内存占用低且多帧之间无状态串扰；
// threshold 以下小帧不压（ping/ack 类不亏 CPU）。maxPayload 在解压后校验，防护不削弱。
const PER_MESSAGE_DEFLATE = {
  serverNoContextTakeover: true,
  clientNoContextTakeover: true,
  threshold: 1024,
};

const wss = new WebSocketServer({ port: PORT, maxPayload: MAX_PAYLOAD, perMessageDeflate: PER_MESSAGE_DEFLATE });

// hostId → { host, clients: Map<connId, ws>, hostGoneAt? }
const peers = new Map();
const ipCount = new Map();

const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest();
function safeEqual(a, b) {
  const ha = sha256(a);
  const hb = sha256(b);
  return crypto.timingSafeEqual(ha, hb);
}
function relayFrame(method, params = {}) {
  return JSON.stringify({
    v: 1,
    relay: true, // relay 控制帧标记：desktop/mobile 必须与业务帧区分
    rpc: { jsonrpc: '2.0', method, params },
  });
}
function sendRaw(ws, raw) {
  if (ws && ws.readyState === 1) ws.send(raw);
}
function decIp(ip) {
  const n = (ipCount.get(ip) ?? 0) - 1;
  if (n <= 0) ipCount.delete(ip);
  else ipCount.set(ip, n);
}
function closePair(hostId, pair) {
  for (const w of pair.clients.values()) {
    if (w.readyState === 1) w.close(4001, 'host gone');
  }
  peers.delete(hostId);
}

wss.on('connection', (ws, req) => {
  const ip = req.socket.remoteAddress || 'unknown';
  if ((ipCount.get(ip) ?? 0) >= MAX_CONNS_PER_IP) {
    ws.close(4029, 'too many connections');
    return;
  }
  ipCount.set(ip, (ipCount.get(ip) ?? 0) + 1);
  ws.ip = ip;

  const url = new URL(req.url, 'http://relay.invalid');
  const role = url.searchParams.get('role');
  const hostId = (url.searchParams.get('id') || '').toLowerCase();

  if ((role !== 'host' && role !== 'client') || !HOST_ID_RE.test(hostId)) {
    ws.close(4000, 'missing or invalid params');
    decIp(ip);
    return;
  }

  if (role === 'host') {
    // 注册密钥只走 Authorization: Bearer；手机 client 永不接触。
    const auth = req.headers['authorization'] || '';
    const bearer = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!safeEqual(bearer, HOST_SECRET)) {
      ws.close(4003, 'bad host secret');
      decIp(ip);
      return;
    }
  } else {
    // client 无需在 relay 层认证；业务认证由桌面端执行。但 host 不在线时直接拒绝新 client。
    const pair = peers.get(hostId);
    if (!pair?.host || pair.host.readyState !== 1) {
      ws.close(4004, 'host not found or offline');
      decIp(ip);
      return;
    }
    if (pair.clients.size >= MAX_CLIENTS_PER_HOST) {
      ws.close(4029, 'too many clients for host');
      decIp(ip);
      return;
    }
  }

  let pair = peers.get(hostId);
  if (!pair) {
    pair = { host: null, clients: new Map() };
    peers.set(hostId, pair);
  }

  let connId = null;
  if (role === 'host') {
    if (pair.host && pair.host.readyState <= 1) pair.host.close(4001, 'replaced');
    pair.host = ws;
    pair.hostGoneAt = undefined;
  } else {
    connId = crypto.randomUUID();
    pair.clients.set(connId, ws);
  }

  const toHost = (raw) => sendRaw(pair.host, raw);
  const unicast = (c, raw) => sendRaw(pair.clients.get(c), raw);
  const broadcast = (raw) => {
    for (const w of pair.clients.values()) sendRaw(w, raw);
  };

  ws.on('message', (data) => {
    let frame;
    try {
      frame = JSON.parse(data.toString());
    } catch {
      ws.close(4002, 'bad envelope');
      return;
    }
    if (!frame || frame.v !== 1 || !frame.rpc || typeof frame.rpc !== 'object') {
      ws.close(4002, 'bad envelope');
      return;
    }

    // host 专用管理帧：desktop 用来关闭未认证/应替换的 client 连接（relay 不代答业务）
    if (frame.relay === true && role === 'host') {
      const p = frame.rpc.params;
      if (frame.rpc.method === 'relay.closeClient' && p && typeof p.conn === 'string') {
        const target = pair.clients.get(p.conn);
        if (target?.readyState === 1) target.close(4001, 'closed by host');
        else console.warn('host requested close of unknown client, dropped', { hostId, conn: p.conn });
        return;
      }
      ws.close(4002, 'bad relay control');
      return;
    }
    if (frame.relay === true) {
      ws.close(4002, 'bad envelope');
      return;
    } // client 不允许管理帧

    if (role === 'host') {
      if (typeof frame.conn === 'string') {
        // 关键修复：conn 不认识时丢弃，绝不允许降级成广播。
        if (pair.clients.has(frame.conn)) unicast(frame.conn, JSON.stringify(frame));
        else console.warn('host sent frame to unknown conn, dropped', { hostId, conn: frame.conn });
      } else if (frame.conn === undefined) {
        broadcast(JSON.stringify({ ...frame, conn: undefined }));
      } else {
        ws.close(4002, 'bad conn field');
        return;
      }
    } else {
      if (!pair.host || pair.host.readyState !== 1) {
        ws.close(4004, 'host offline');
        return;
      }
      toHost(JSON.stringify({ ...frame, conn: connId }));
    }
  });

  ws.on('close', () => {
    decIp(ip);
    if (role === 'host') {
      if (pair.host === ws) {
        pair.host = null;
        pair.hostGoneAt = Date.now();
        broadcast(relayFrame('relay.peerGone', { role: 'host' }));
      }
    } else {
      pair.clients.delete(connId);
      toHost(relayFrame('relay.peerGone', { role: 'client', conn: connId }));
    }
    if (!pair.host && pair.clients.size === 0) peers.delete(hostId);
  });

  ws.on('error', () => {});
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  if (role === 'host') {
    broadcast(relayFrame('relay.peerConnected', { role: 'host' }));
    // 新 host 需要存量 client 的 connId 列表：移动端会因 peerConnected 重新 auth；
    // 即使个别 client 不 auth，host 也能按 snapshot 启动 15s 未认证定时器并关闭它。
    toHost(relayFrame('relay.peerSnapshot', { clients: [...pair.clients.keys()] }));
  } else {
    toHost(relayFrame('relay.peerConnected', { role: 'client', conn: connId }));
  }
});

// 心跳：30s 无 pong 终止。同一计时器负责 host 失联宽限后的清场与慢消费者清场。
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    // 慢消费者：积压持续超限直接 terminate（close 帧也会排在积压后面，对端可能永远收不到）；
    // 对端按 1006 异常断开走各自统一重连，换一条干净路径。
    if ((ws.bufferedAmount || 0) > SLOW_CONSUMER_BYTES) {
      ws.slowTicks = (ws.slowTicks || 0) + 1;
      if (ws.slowTicks >= SLOW_CONSUMER_TICKS) {
        console.warn('slow consumer terminated', { ip: ws.ip, buffered: ws.bufferedAmount });
        ws.terminate();
        continue;
      }
    } else {
      ws.slowTicks = 0;
    }
    ws.isAlive = false;
    ws.ping();
  }
  const now = Date.now();
  for (const [hostId, pair] of peers) {
    if (!pair.host && pair.hostGoneAt && now - pair.hostGoneAt > HOST_GONE_GRACE_MS) {
      closePair(hostId, pair);
    }
  }
}, 30_000);

console.log(`relay listening on :${PORT}`);
