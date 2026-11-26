/**
 * CyberSlots Relay — 半哑 WebSocket 中继（v3，docs/远程控制实施规格.md §2.2）。
 *
 * 无数据库、不解读业务 payload；只做：
 *  - host 注册认证（Authorization: Bearer <RELAY_HOST_SECRET>，timingSafeEqual）
 *  - connId 信封路由：host 帧 conn=undefined 广播 / 已知 id 单播 / 未知 id 丢弃（绝不降级广播）
 *  - 二进制帧直通（screencast 画面，去 base64 税）：magic 0xCB + u16le 头长 + JSON 头
 *    （relay 只读 conn 路由，原 Buffer 零拷贝转发、不压缩）；仅 host 可发，client 发即断
 *  - host 失联宽限（5 分钟）+ 心跳清场 + 连接数流控
 *
 * 部署见规格 §2.4-2.6（Caddy wss 反代 + systemd + /etc/relay.env）。
 * 只记连接/异常摘要日志，不打任何业务 payload、不打 header 与 URL query。
 *
 * 可选内置 TLS：RELAY_TLS_CERT + RELAY_TLS_KEY（PEM 路径）同时提供时监听 wss
 * —— 局域网多归场景自带证书，无需前置 Caddy；缺省保持 ws（由外部反代终结 TLS）。
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { isIP } = require('net');
const { WebSocketServer } = require('ws');
const PORT = parseInt(process.env.RELAY_PORT || '9090', 10);
const HOST = process.env.RELAY_HOST || undefined;
const TRUST_LOCAL_PROXY_IP = process.env.RELAY_TRUST_PROXY_IP === '1';
const HOST_SECRET = process.env.RELAY_HOST_SECRET || '';
// 可选内置 TLS（局域网多归 wss）：两个 PEM 路径同时提供才生效。
const TLS_CERT = process.env.RELAY_TLS_CERT || '';
const TLS_KEY = process.env.RELAY_TLS_KEY || '';
if (!HOST_SECRET || HOST_SECRET.length < 24) {
  console.error('RELAY_HOST_SECRET env is required and must be >= 24 chars');
  process.exit(1);
}

// 父进程看门狗：仅桌面端内置中继（LanRelayService）注入 RELAY_PARENT_PID 时启用。
// 桌面主进程崩溃/被强杀时，Windows 上 spawn 的子进程不会随之退出 —— 孤儿 relay 会
// 长期占住端口，新实例只能 EADDRINUSE 死循环。周期探活，父进程消失立即退出让位。
// （PID 复用的极小窗口漏检由桌面端 EADDRINUSE 回收逻辑兜底。）
const PARENT_PID = Number.parseInt(process.env.RELAY_PARENT_PID || '', 10);
if (Number.isInteger(PARENT_PID) && PARENT_PID > 0) {
  setInterval(() => {
    try {
      process.kill(PARENT_PID, 0);
    } catch (err) {
      // ESRCH = 进程不存在；EPERM 等 = 存在但无权限，视为存活
      if (err && err.code === 'ESRCH') {
        console.log('parent gone, relay exiting');
        process.exit(0);
      }
    }
  }, 5_000).unref();
}

// hostId 由桌面端生成 randomUUID；严格白名单格式，避免 relay Map 被灌任意 key。
const HOST_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// 单帧上限（**解压后**字节数；见下方 PER_MESSAGE_DEFLATE 注释）。
// 2026-09-23：8MiB → 32MiB。为什么敢提：线上升幅**很小** —— permessage-deflate 对 JSON
// 业务帧压缩率 70~90%，一个 14MiB 的未压缩帧在线上只有约 1.4~4.2MiB。这个上限的本意从来
// 不是「限流量」，而是**解压后的内存/防炸保护**（一个恶意或畸形的压缩帧可以解压成任意大，
// 所以必须**在解压后**校验）—— 该语义保持不变，只是把「多少算炸」提到与真实业务体量
// （去截断后的全量历史/子代理转录）相称的量级。
// 与 host 侧必须同口径：src/main/remote/relayLeg.ts 的 `maxPayload`（两处一起改）。
const MAX_PAYLOAD = 32 * 1024 * 1024;
// 软阈值告警（**不拒绝，只留痕**）：单帧解压后超过此值就打一行日志。
// 为什么需要：32MiB 是硬闸，撞上就是断连（用户可见的故障），而在撞上之前体量是**渐进增长**的
// —— 去截断之后没人再压着帧体量，我们需要在真正撞墙前就看见趋势（哪一类帧在长、长了多少）。
// 阈值取硬闸的 1/4：留出一个数量级的观察窗口，同时远高于正常业务帧（几 MB 级）不会刷屏。
const SOFT_PAYLOAD_WARN = 8 * 1024 * 1024;
const MAX_CLIENTS_PER_HOST = 8; // 单 host 最多 8 台手机
const MAX_CONNS_PER_IP = 16; // 单 IP 总连接数上限（含 host/client）
const HOST_GONE_GRACE_MS = Math.max(50, Number.parseInt(process.env.RELAY_HOST_GONE_GRACE_MS || '300000', 10) || 300_000); // host 失联后给存量 client 的宽限期
// 慢消费者清场：ws 待发字节连续两拍（≈30~60s）超阈值，说明下行链路劣化或对端 doze ——
// TCP FIFO 下所有新帧（含 ping/pong 与 ping 回包）都排在陈年老数据后面，RTT 秒级且永不自愈。
// 阈值远低于单帧上限（32MiB），合法大帧的瞬时突发不会连续两拍超限，不误杀。
//（注意：这里的 bufferedAmount 是**压缩后**的待发字节，而 MAX_PAYLOAD 卡的是解压后 ——
// 一个贴着上限的帧线上仍是几 MiB 级，故 2MiB 阈值与 32MiB 硬闸之间不冲突。）
const SLOW_CONSUMER_BYTES = 2 * 1024 * 1024;
const SLOW_CONSUMER_TICKS = 2;
const HEARTBEAT_INTERVAL_MS = Math.max(50, Number.parseInt(process.env.RELAY_HEARTBEAT_MS || '30000', 10) || 30_000);
const HOST_MAX_MISSED_PINGS = 2;
const CLIENT_MAX_MISSED_PINGS = 4;

// perMessageDeflate：JSON 业务帧（历史分页/消息列表）压缩率约 70-90%，手机流量收益大。
// 双端 noContextTakeover：不保留压缩上下文，内存占用低且多帧之间无状态串扰；
// threshold 以下小帧不压（ping/ack 类不亏 CPU）。maxPayload 在解压后校验，防护不削弱。
const RAW_DEFLATE_LEVEL = Number.parseInt(process.env.RELAY_DEFLATE_LEVEL || '6', 10);
// 非法值必须回落：NaN 传进 zlib 会在**首个压缩帧**抛 ERR_OUT_OF_RANGE，而那条路径在
// 消息处理栈里没有 try/catch → 中继进程级崩溃。配置手误不该炸服务。
const DEFLATE_LEVEL =
  Number.isInteger(RAW_DEFLATE_LEVEL) && RAW_DEFLATE_LEVEL >= -1 && RAW_DEFLATE_LEVEL <= 9 ? RAW_DEFLATE_LEVEL : 6;
if (DEFLATE_LEVEL !== RAW_DEFLATE_LEVEL) {
  console.warn('invalid RELAY_DEFLATE_LEVEL, falling back to 6', { raw: process.env.RELAY_DEFLATE_LEVEL });
}
const PER_MESSAGE_DEFLATE = {
  serverNoContextTakeover: true,
  clientNoContextTakeover: true,
  threshold: 1024,
  // 压缩档位（zlib level，缺省 6 = zlib 默认）：压一个大业务帧的 CPU 直接决定中继
  // 事件循环停多久（单线程，期间所有连接的新帧都排队 —— 手机端表现为「延迟突高」）。
  // 用 scripts/probe-relay-forward-bench.mjs 的 tail 指标实测选档，可用
  // RELAY_DEFLATE_LEVEL 覆写做对照。
  zlibDeflateOptions: { level: DEFLATE_LEVEL },
};

// 静态资源根目录：优先环境变量 RELAY_STATIC_DIR，次选同级 mobile 目录，再兜底开发目录 ../../mobile/dist
const STATIC_DIR = (() => {
  if (process.env.RELAY_STATIC_DIR && fs.existsSync(process.env.RELAY_STATIC_DIR)) {
    return process.env.RELAY_STATIC_DIR;
  }
  const sibling = path.join(__dirname, 'mobile');
  if (fs.existsSync(sibling)) return sibling;
  const devDist = path.join(__dirname, '..', '..', 'mobile', 'dist');
  if (fs.existsSync(devDist)) return devDist;
  return null;
})();

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
};

function serveStatic(req, res) {
  if (!STATIC_DIR) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('CyberSlots Relay — No static web directory configured');
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }

  let urlPath;
  try {
    urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('Bad Request');
    return;
  }
  let safePath = path.normalize(urlPath).replace(/^(\.\.[/\\])+/, '');
  if (safePath === '/' || safePath === '\\' || !safePath) safePath = '/index.html';

  let targetFile = path.join(STATIC_DIR, safePath);
  try {
    if (fs.existsSync(targetFile) && fs.statSync(targetFile).isDirectory()) {
      targetFile = path.join(targetFile, 'index.html');
    }
  } catch {}

  const targetExists = (() => {
    try {
      return fs.existsSync(targetFile) && !fs.statSync(targetFile).isDirectory();
    } catch {
      return false;
    }
  })();

  // 缺失的构建产物（带扩展名的静态文件）必须真 404，**绝不**回落 index.html：
  // 回落会把入口 HTML 以 text/html 顶替 JS/CSS 的位置 —— ES module 被 MIME 校验
  // 直接拦下（`Failed to load module script`），整个应用不启动；更糟的是响应会被
  // 打上 immutable 长缓存，浏览器把这份 HTML 缓存一年，用户此后每次打开都是白屏。
  // 2026-09-26「PWA 打开白屏、网页端正常」事故根因：发版窗口期旧 hash 已删、新 hash
  // 未落盘，手机端恰好在这几秒内冷启动（WebAPK 冷启动会重新拉取全部资源）。
  // 只有**无扩展名**的路径才当作 SPA 虚拟路由回落入口页。
  if (!targetExists && path.extname(safePath) !== '') {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('Not Found');
    return;
  }

  let isFallback = false;
  if (!targetExists) {
    targetFile = path.join(STATIC_DIR, 'index.html');
    isFallback = true;
  }

  if (!fs.existsSync(targetFile)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('Not Found');
    return;
  }

  const ext = path.extname(targetFile).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const acceptEnc = req.headers['accept-encoding'] || '';

  const isNoCache =
    isFallback ||
    targetFile.endsWith('index.html') ||
    targetFile.endsWith('sw.js') ||
    targetFile.endsWith('version.json') ||
    targetFile.endsWith('manifest.json');
  const cacheControl = isNoCache ? 'no-cache' : 'public, max-age=31536000, immutable';

  let sendFile = targetFile;
  const headers = {
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
  };

  if (/\bbr\b/.test(acceptEnc) && fs.existsSync(`${targetFile}.br`)) {
    sendFile = `${targetFile}.br`;
    headers['Content-Encoding'] = 'br';
    headers['Vary'] = 'Accept-Encoding';
  } else if (/\bgzip\b/.test(acceptEnc) && fs.existsSync(`${targetFile}.gz`)) {
    sendFile = `${targetFile}.gz`;
    headers['Content-Encoding'] = 'gzip';
    headers['Vary'] = 'Accept-Encoding';
  }

  try {
    const stat = fs.statSync(sendFile);
    headers['Content-Length'] = stat.size;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    // 流错误必须显式收尾（2026-10-01 补）：`pipe(res)` 默认**不传递 error** ——
    // 文件读取中途出错（磁盘 I/O、文件被并发删除/替换，正是发版窗口的场景）时，
    // 连接会**静默挂起不结束**：已写了 200 头 + Content-Length，却永远发不满。
    // 浏览器侧表现为模块加载永久 pending（不报错、不超时），页面 JS 永不执行 ——
    // 与真机观测到的「死在页面 JS 之前」完全吻合。此处改为显式销毁连接，
    // 让浏览器立刻拿到网络错误并自行重试，而不是无限等待。
    const stream = fs.createReadStream(sendFile);
    stream.on('error', () => {
      // 头已发出，无法再改状态码；只能销毁连接让对端立刻感知失败。
      try {
        res.destroy();
      } catch {
        /* ignore */
      }
    });
    res.on('close', () => {
      try {
        stream.destroy();
      } catch {
        /* ignore */
      }
    });
    stream.pipe(res);
  } catch {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Internal Server Error');
  }
}

const wss = (() => {
  const onListening = () => console.log(`relay listening on :${PORT}${TLS_CERT ? ' (tls)' : ''}`);
  if (TLS_CERT && TLS_KEY) {
    const https = require('https');
    const server = https.createServer({ cert: fs.readFileSync(TLS_CERT), key: fs.readFileSync(TLS_KEY) }, serveStatic);
    server.listen(PORT, HOST, onListening);
    return new WebSocketServer({ server, maxPayload: MAX_PAYLOAD, perMessageDeflate: PER_MESSAGE_DEFLATE });
  }
  const http = require('http');
  const server = http.createServer(serveStatic);
  server.listen(PORT, HOST, onListening);
  return new WebSocketServer({ server, maxPayload: MAX_PAYLOAD, perMessageDeflate: PER_MESSAGE_DEFLATE });
})();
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
  if (!ws || ws.readyState !== 1) return;
  // Buffer = 原样转发的业务帧（见下方 host→client 路径）：必须显式 binary:false ——
  // 否则这张帧会以二进制发出，手机端走 screencast 解码分支，业务帧当场丢失。
  if (typeof raw === 'string') ws.send(raw);
  else ws.send(raw, { binary: false });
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
  if (peers.get(hostId) === pair) peers.delete(hostId);
}

function clientIpFromReq(req) {
  const remote = req.socket.remoteAddress || 'unknown';
  if (
    TRUST_LOCAL_PROXY_IP &&
    (remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1')
  ) {
    const xff = req.headers['x-forwarded-for'];
    const first = typeof xff === 'string' ? xff.split(',')[0].trim() : '';
    if (first && isIP(first)) return first;
  }
  return remote;
}

wss.on('connection', (ws, req) => {
  const ip = clientIpFromReq(req);
  if ((ipCount.get(ip) ?? 0) >= MAX_CONNS_PER_IP) {
    ws.close(4029, 'too many connections');
    return;
  }
  ipCount.set(ip, (ipCount.get(ip) ?? 0) + 1);
  ws.ip = ip;

  let url;
  try {
    url = new URL(req.url, 'http://relay.invalid');
  } catch {
    ws.close(4000, 'invalid request url');
    decIp(ip);
    return;
  }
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

  // 软阈值告警的**按连接节流**（60s 一条）：大帧可能每 300ms 就来一个（子代理转录帧体量
  // 随正文线性增长），不限速的话告警本身会把日志刷爆 —— 那反而盖住了我们要看的趋势。
  let softWarnAt = 0;
  ws.on('message', (data, isBinary) => {
    ws.missedPings = 0;
    ws.isAlive = true;
    // 软阈值告警（不拒绝，只留痕）：见 SOFT_PAYLOAD_WARN。`data.length` 是 ws 给出的
    // **解压后**字节数（与 maxPayload 同一口径）—— 这行日志要回答的是「业务帧本身长到
    // 多大了」，那正是硬闸要量的东西；线上实际传输量（压缩后）不在此列。
    if (data.length > SOFT_PAYLOAD_WARN && Date.now() - softWarnAt > 60_000) {
      softWarnAt = Date.now();
      console.warn('large frame (over soft limit; not rejected)', {
        hostId,
        role,
        conn: connId,
        bytes: data.length,
        isBinary: !!isBinary,
        softLimit: SOFT_PAYLOAD_WARN,
        hardLimit: MAX_PAYLOAD,
      });
    }
    // 二进制帧（screencast 画面直通）：[0xCB][ver][u16le 头长][JSON 头][JPEG]。
    // 只解析小头取 conn 路由，载荷零拷贝原样转发；不压缩（JPEG 不可压）。
    if (isBinary) {
      if (role !== 'host') {
        ws.close(4002, 'binary from client');
        return;
      }
      if (data.length < 4 || data[0] !== 0xcb) {
        ws.close(4002, 'bad binary envelope');
        return;
      }
      const hlen = data.readUInt16LE(2);
      if (4 + hlen > data.length) {
        ws.close(4002, 'bad binary envelope');
        return;
      }
      let head;
      try {
        head = JSON.parse(data.subarray(4, 4 + hlen).toString('utf8'));
      } catch {
        ws.close(4002, 'bad binary envelope');
        return;
      }
      const sendBin = (w) => {
        // 纵深背压：下行拥塞超过 512KiB 时直接丢弃最新 JPEG 画面帧，保护控制面 RPC 与避免撞上 2MiB 慢消费强杀。
        if (w && w.readyState === 1 && (w.bufferedAmount || 0) <= 512 * 1024) {
          w.send(data, { binary: true, compress: false });
        }
      };
      if (typeof head.conn === 'string') {
        // 与 JSON 同口径：conn 不认识时丢弃，绝不降级广播。
        const target = pair.clients.get(head.conn);
        if (target) sendBin(target);
        else console.warn('host sent binary to unknown conn, dropped', { hostId, conn: head.conn });
      } else {
        for (const w of pair.clients.values()) sendBin(w);
      }
      return;
    }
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

    // host→client 的业务帧**原样转发**（不重新 JSON.stringify）：帧内容在路由判定后
    // 不变（conn 已在帧里），但整帧重序列化在 4MiB 量级要再花掉一次解析+序列化的 CPU
    // ——中继是单线程事件循环，这段时间所有连接的新帧（ping/ack）都排在后面，就是手机端
    // 看到的「延迟突高」。实测（本机 4MiB 不可压缩载荷）：改前 tail p50≈363ms，
    // 改后见 scripts/probe-relay-forward-bench.mjs。client→host 方向仍需注入 conn，
    // 保持 parse + stringify（那条路上是手机发来的小请求帧）。
    //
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
        if (pair.clients.has(frame.conn)) unicast(frame.conn, data);
        else console.warn('host sent frame to unknown conn, dropped', { hostId, conn: frame.conn });
      } else if (frame.conn === undefined) {
        // 广播帧：走到这里说明帧里本就没有 conn 字段，原样转发与
        // `{ ...frame, conn: undefined }` 等价（stringify 会丢掉 undefined）。
        broadcast(data);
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
    if (!pair.host && pair.clients.size === 0 && peers.get(hostId) === pair) peers.delete(hostId);
  });

  ws.on('error', () => {});
  ws.role = role;
  ws.missedPings = 0;
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.missedPings = 0;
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

// 心跳：host 连续 2 拍（~60s）无响应终止，client 连续 4 拍（~120s）无响应终止（容忍手机切后台短暂挂起）。
// 同一计时器负责 host 失联宽限后的清场与慢消费者清场。
setInterval(() => {
  for (const ws of wss.clients) {
    const maxMissed = ws.role === 'host' ? HOST_MAX_MISSED_PINGS : CLIENT_MAX_MISSED_PINGS;
    if ((ws.missedPings || 0) >= maxMissed) {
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
    ws.missedPings = (ws.missedPings || 0) + 1;
    ws.isAlive = false;
    ws.ping();
  }
  const now = Date.now();
  for (const [hostId, pair] of peers) {
    if (!pair.host && pair.hostGoneAt && now - pair.hostGoneAt > HOST_GONE_GRACE_MS) {
      closePair(hostId, pair);
    }
  }
}, HEARTBEAT_INTERVAL_MS);
