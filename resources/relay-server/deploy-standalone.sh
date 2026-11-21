#!/usr/bin/env bash
# CyberSlots Relay — 跨平台全自动自包含部署脚本（适用于阿里云 ECS / GCP / 腾讯云等）
# 支持系统：Ubuntu 20.04/22.04/24.04, Debian 11/12, Alibaba Cloud Linux 3, CentOS 7/8/9, Rocky/AlmaLinux
set -euo pipefail

echo "=================================================="
echo "  CyberSlots Relay Server — 一键部署脚本"
echo "=================================================="

# 1. 检查 root 权限
if [ "$(id -u)" -ne 0 ]; then
  echo "错误: 请使用 root 用户或 sudo 执行本脚本！"
  exit 1
fi

# 2. 包管理器检测与基础依赖
echo "== [1/7] 安装基础依赖 =="
if command -v apt-get >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -y -qq
  apt-get install -y -qq curl openssl tar gzip procps ca-certificates
elif command -v dnf >/dev/null 2>&1; then
  dnf install -y curl openssl tar gzip procps ca-certificates
elif command -v yum >/dev/null 2>&1; then
  yum install -y curl openssl tar gzip procps ca-certificates
fi

# 3. Node.js 环境准备 (要求 >= 18, 推荐 20)
echo "== [2/7] 检查/安装 Node.js =="
NODE_INSTALLED=false
if command -v node >/dev/null 2>&1; then
  NODE_VER=$(node -v | sed 's/v//' | cut -d. -f1)
  if [ "$NODE_VER" -ge 18 ]; then
    echo "已检测到 Node.js $(node -v)"
    NODE_INSTALLED=true
  fi
fi

if [ "$NODE_INSTALLED" = false ]; then
  echo "正在安装 Node.js LTS (v20)..."
  NODE_TAR="node-v20.18.0-linux-x64.tar.xz"
  NODE_URL="https://nodejs.org/dist/v20.18.0/node-v20.18.0-linux-x64.tar.xz"
  NODE_MIRROR_URL="https://npmmirror.com/mirrors/node/v20.18.0/node-v20.18.0-linux-x64.tar.xz"
  
  TMP_NODE_DIR=$(mktemp -d)
  if ! curl -fsSL -o "$TMP_NODE_DIR/$NODE_TAR" "$NODE_MIRROR_URL"; then
    curl -fsSL -o "$TMP_NODE_DIR/$NODE_TAR" "$NODE_URL"
  fi
  tar -xJf "$TMP_NODE_DIR/$NODE_TAR" -C "$TMP_NODE_DIR"
  cp -rf "$TMP_NODE_DIR"/node-v20.18.0-linux-x64/* /usr/local/
  rm -rf "$TMP_NODE_DIR"
  echo "Node.js 安装完成: $(node -v)"
fi

# 4. Caddy 安装
echo "== [3/7] 检查/安装 Caddy Web 服务器 =="
if ! command -v caddy >/dev/null 2>&1; then
  echo "安装 Caddy..."
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update -y -qq && apt-get install -y -qq caddy || true
  fi
  if ! command -v caddy >/dev/null 2>&1; then
    echo "下载 Caddy 二进制..."
    CADDY_URL="https://github.com/caddyserver/caddy/releases/download/v2.11.4/caddy_2.11.4_linux_amd64.tar.gz"
    TMP_CADDY=$(mktemp -d)
    curl -fsSLk -o "$TMP_CADDY/caddy.tar.gz" "$CADDY_URL" || true
    if [ -f "$TMP_CADDY/caddy.tar.gz" ]; then
      tar -xzf "$TMP_CADDY/caddy.tar.gz" -C "$TMP_CADDY"
      mv "$TMP_CADDY/caddy" /usr/local/bin/caddy
      chmod +x /usr/local/bin/caddy
    fi
    rm -rf "$TMP_CADDY"
  fi
fi
echo "Caddy 就绪: $(caddy version)"

# 5. 创建运行用户与目录
echo "== [4/7] 配置工作目录与权限 =="
id -u caddy-relay >/dev/null 2>&1 || useradd -r --no-create-home -s /usr/sbin/nologin caddy-relay
mkdir -p /opt/relay/mobile /etc/caddy
chown -R caddy-relay:caddy-relay /opt/relay

# 6. 写入 package.json 与 relay.js
echo "== [5/7] 写入 Relay 服务代码 =="
cat > /opt/relay/package.json <<'EOF'
{
  "name": "cyberslots-relay",
  "version": "1.0.0",
  "private": true,
  "dependencies": {
    "ws": "^8.18.0"
  }
}
EOF

cat > /opt/relay/relay.js <<'EOF'
/**
 * CyberSlots Relay — 半哑 WebSocket 中继（v3，docs/远程控制实施规格.md §2.2）。
 */
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = parseInt(process.env.RELAY_PORT || '9090', 10);
const HOST_SECRET = process.env.RELAY_HOST_SECRET || '';
if (!HOST_SECRET || HOST_SECRET.length < 24) {
  console.error('RELAY_HOST_SECRET env is required and must be >= 24 chars');
  process.exit(1);
}

const HOST_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PAYLOAD = 32 * 1024 * 1024;
const SOFT_PAYLOAD_WARN = 8 * 1024 * 1024;
const MAX_CLIENTS_PER_HOST = 8;
const MAX_CONNS_PER_IP = 16;
const HOST_GONE_GRACE_MS = 5 * 60 * 1000;
// 慢消费者清场：待发字节连续两拍超阈值（≈30~60s 积压）判定烂连接，terminate 逼对端重连换路径。
const SLOW_CONSUMER_BYTES = 2 * 1024 * 1024;
const SLOW_CONSUMER_TICKS = 2;

const PER_MESSAGE_DEFLATE = {
  serverNoContextTakeover: true,
  clientNoContextTakeover: true,
  threshold: 1024,
};

const wss = new WebSocketServer({ port: PORT, maxPayload: MAX_PAYLOAD, perMessageDeflate: PER_MESSAGE_DEFLATE });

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
    relay: true,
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
    const auth = req.headers['authorization'] || '';
    const bearer = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!safeEqual(bearer, HOST_SECRET)) {
      ws.close(4003, 'bad host secret');
      decIp(ip);
      return;
    }
  } else {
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

  let softWarnAt = 0;
  ws.on('message', (data) => {
    if (data.length > SOFT_PAYLOAD_WARN && Date.now() - softWarnAt > 60_000) {
      softWarnAt = Date.now();
      console.warn('large frame (over soft limit; not rejected)', {
        hostId,
        role,
        conn: connId,
        bytes: data.length,
        softLimit: SOFT_PAYLOAD_WARN,
        hardLimit: MAX_PAYLOAD,
      });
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
    }

    if (role === 'host') {
      if (typeof frame.conn === 'string') {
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
    toHost(relayFrame('relay.peerSnapshot', { clients: [...pair.clients.keys()] }));
  } else {
    toHost(relayFrame('relay.peerConnected', { role: 'client', conn: connId }));
  }
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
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
EOF

# 7. 安装 npm 依赖
echo "== 安装 npm 依赖 =="
cd /opt/relay
npm install --omit=dev --registry=https://registry.npmmirror.com
chown -R caddy-relay:caddy-relay /opt/relay

# 8. 生成/保持 host secret
if [ ! -f /etc/relay.env ]; then
  echo "RELAY_HOST_SECRET=$(openssl rand -hex 24)" > /etc/relay.env
fi
chmod 600 /etc/relay.env

# 9. 配置 systemd
echo "== [6/7] 配置 Systemd 服务 =="
NODE_BIN=$(command -v node)
cat > /etc/systemd/system/relay.service <<UNIT
[Unit]
Description=CyberSlots Relay
After=network.target

[Service]
ExecStart=${NODE_BIN} /opt/relay/relay.js
WorkingDirectory=/opt/relay
Restart=always
RestartSec=3
User=caddy-relay
Group=caddy-relay
Environment=RELAY_PORT=9090
EnvironmentFile=/etc/relay.env

[Install]
WantedBy=multi-user.target
UNIT

cat > /etc/systemd/system/caddy.service <<'UNIT'
[Unit]
Description=Caddy Web Server
After=network.target

[Service]
Type=notify
ExecStart=/usr/local/bin/caddy run --environ --config /etc/caddy/Caddyfile
ExecReload=/usr/local/bin/caddy reload --config /etc/caddy/Caddyfile
TimeoutStopSec=5s
LimitNOFILE=1048576
LimitNPROC=512
PrivateTmp=true
ProtectSystem=full
AmbientCapabilities=CAP_NET_BIND_SERVICE

[Install]
WantedBy=multi-user.target
UNIT

PUB_IP=$(curl -s4 --connect-timeout 3 ifconfig.me || curl -s4 --connect-timeout 3 icanhazip.com || echo "127.0.0.1")

cat > /etc/caddy/Caddyfile <<CADDY
${PUB_IP}.sslip.io {
    encode zstd gzip

    handle /ws {
        reverse_proxy localhost:9090
    }

    handle {
        root * /opt/relay/mobile

        # 带内容 hash 的构建产物：缺失必须真 404，绝不回落 index.html。
        # 回落会把入口 HTML 以 text/html 顶替 JS/CSS 的位置 —— ES module 被 MIME
        # 校验直接拦下（Failed to load module script），整个应用不启动；且该响应会
        # 被浏览器按 immutable 缓存一年，白屏此后无法自愈。
        # （2026-09-26「PWA 打开白屏、网页端正常」事故根因：发版窗口期旧 hash 已删、
        #  新 hash 未落盘，手机端恰好在这几秒内冷启动。）
        # 必须与下面的 SPA 回落**同级并列**：try_files 在 Caddy 指令序中先于 handle，
        # 若把本块嵌进含 try_files 的 handle 内，外层回落会先命中，=404 永不生效。
        handle /assets/* {
            route {
                try_files {path} =404
                header Cache-Control "public, max-age=31536000, immutable"
                file_server {
                    precompressed br gzip
                }
            }
        }

        handle {
            # 入口/manifest/SW/version：每次回源校验（ETag 命中走 304），保证发版即生效
            @entry path / /index.html /manifest.json /sw.js /version.json
            header @entry Cache-Control "no-cache"

            # 图标/启动图：内容基本不变，一周缓存
            @icons path *.png
            header @icons Cache-Control "public, max-age=604800"

            # HSTS：省掉 HTTP→HTTPS 重定向的一次 RTT
            header Strict-Transport-Security "max-age=31536000"

            # SPA 虚拟路由（无扩展名的路径）才回落入口页
            try_files {path} /index.html
            # 静态预压缩：mobile 构建期已生成 .br/.gz 副本，VPS 零运行时 CPU
            file_server {
                precompressed br gzip
            }
        }
    }

    # 缺失产物与其它错误一律不可缓存：否则发版窗口期落下的 404 会被浏览器存住，
    # 等产物补齐后仍拿旧 404 顶替，白屏无法自愈。（须置于站点级，Caddy 不允许嵌套在 handle 内。）
    handle_errors {
        header Cache-Control "no-store"
        respond "{err.status_code} {err.status_text}" {err.status_code}
    }
}
CADDY

cat > /opt/relay/mobile/index.html <<'HTML'
<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CyberSlots Relay</title></head>
<body style="font-family:sans-serif;background:#1a1a1a;color:#d4a853;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">
<div style="text-align:center"><h1>CyberSlots Relay</h1><p>Relay is running. PWA coming soon.</p></div>
</body></html>
HTML

systemctl daemon-reload
systemctl enable --now relay
systemctl enable --now caddy
systemctl restart relay caddy

PUB_IP=$(curl -s4 --connect-timeout 3 ifconfig.me || curl -s4 --connect-timeout 3 icanhazip.com || echo "你的ECS公网IP")

echo "=================================================="
echo "  ✅ CyberSlots Relay 部署成功！"
echo "=================================================="
echo "服务状态:"
systemctl is-active relay caddy
echo "--------------------------------------------------"
echo "中继连接地址 (WSS): wss://${PUB_IP}.sslip.io/ws"
echo "手机 Web App 地址 (HTTPS): https://${PUB_IP}.sslip.io"
echo "Host Secret (请保管好，填入客户端设置):"
cat /etc/relay.env
echo "=================================================="
echo "⚠️ 提醒: 请确保云服务器安全组已开放 80、443 端口 (TCP)！"
echo "⚠️ 另请放行 UDP 443：Caddy 默认启用 HTTP/3 (QUIC)，移动端弱网/WiFi↔蜂窝切换收益明显。"
echo "=================================================="
