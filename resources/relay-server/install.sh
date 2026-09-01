#!/usr/bin/env bash
# CyberSlots Relay 一键部署（Ubuntu 22.04/24.04，GCP e2-micro 实测）
# 用法：gcloud compute ssh <vm> --command "sudo bash /tmp/install.sh"
set -euo pipefail

echo "== [1/7] apt packages =="
export DEBIAN_FRONTEND=noninteractive
apt-get update -y -qq
apt-get install -y -qq nodejs npm debian-keyring debian-archive-keyring apt-transport-https curl openssl

echo "== [2/7] caddy =="
# 清理早期失败的 cloudsmith 残留
rm -f /etc/apt/sources.list.d/caddy-stable.list /usr/share/keyrings/caddy-stable-archive-keyring.gpg
if ! command -v caddy >/dev/null 2>&1; then
  curl -fsSL -o /tmp/caddy.deb "https://github.com/caddyserver/caddy/releases/download/v2.11.4/caddy_2.11.4_linux_amd64.deb"
  apt-get install -y -qq /tmp/caddy.deb
  rm -f /tmp/caddy.deb
fi

echo "== [3/7] users & dirs =="
id -u caddy-relay >/dev/null 2>&1 || useradd -r --no-create-home -s /usr/sbin/nologin caddy-relay
mkdir -p /opt/relay/mobile
if [ -f /tmp/relay-upload/relay.js ]; then mv /tmp/relay-upload/relay.js /tmp/relay-upload/package.json /opt/relay/; fi
chown -R caddy-relay:caddy-relay /opt/relay
chown -R caddy:caddy /opt/relay/mobile

echo "== [4/7] npm install (root + chown; 系统用户无 home 不能直接 sudo -u 跑 npm) =="
cd /opt/relay
npm install --omit=dev --cache /opt/relay/.npm-cache
rm -rf /opt/relay/.npm-cache
chown -R caddy-relay:caddy-relay /opt/relay

echo "== [5/7] host secret =="
if [ ! -f /etc/relay.env ]; then
  echo "RELAY_HOST_SECRET=$(openssl rand -hex 24)" > /etc/relay.env
fi
chmod 600 /etc/relay.env

echo "== [6/7] systemd units =="
cat > /etc/systemd/system/relay.service <<'UNIT'
[Unit]
Description=CyberSlots Relay
After=network.target

[Service]
ExecStart=/usr/bin/node /opt/relay/relay.js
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
systemctl daemon-reload
systemctl enable --now relay

PUB_IP=$(curl -s4 --connect-timeout 3 ifconfig.me || curl -s4 --connect-timeout 3 icanhazip.com || echo "127.0.0.1")

cat > /etc/caddy/Caddyfile <<CADDY
# 仅允许 HTTPS / WSS 加密域名访问
${PUB_IP}.sslip.io {
    encode zstd gzip

    handle /ws {
        reverse_proxy localhost:9090
    }

    handle {
        root * /opt/relay/mobile

        # 带内容 hash 的构建产物：长缓存 + immutable（内容变则文件名变）
        @hashed path /assets/*
        header @hashed Cache-Control "public, max-age=31536000, immutable"

        # 入口/manifest/SW：每次回源校验（ETag 命中走 304），保证发版即生效
        @entry path / /index.html /manifest.json /sw.js
        header @entry Cache-Control "no-cache"

        # 图标/启动图：内容基本不变，一周缓存
        @icons path *.png
        header @icons Cache-Control "public, max-age=604800"

        # HSTS：省掉 HTTP→HTTPS 重定向的一次 RTT
        header Strict-Transport-Security "max-age=31536000"

        try_files {path} /index.html
        # 静态预压缩：mobile 构建期已生成 .br/.gz 副本，VPS 零运行时 CPU
        file_server {
            precompressed br gzip
        }
    }
}
CADDY
systemctl enable caddy
systemctl restart caddy

echo "== [7/7] placeholder page =="
cat > /opt/relay/mobile/index.html <<'HTML'
<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CyberSlots Relay</title></head>
<body style="font-family:sans-serif;background:#1a1a1a;color:#d4a853;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">
<div style="text-align:center"><h1>CyberSlots Relay</h1><p>Relay is running. PWA coming soon.</p></div>
</body></html>
HTML
chown caddy:caddy /opt/relay/mobile/index.html

echo "== STATUS =="
systemctl is-active relay caddy
ss -tlnp | grep -E ':(80|9090)\s' || true
echo "== HOST SECRET (填入桌面端设置页「远程连接」；勿外泄) =="
cat /etc/relay.env
