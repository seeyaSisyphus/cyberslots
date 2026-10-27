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

# 第二台中继实例（第二台电脑专用；Caddy 经 /ws2 反代到 :9091）。
# 与 relay.service 完全独立 —— 每台电脑的中继各自重启 / 换 secret 互不影响。
# 注意：**不能整份照抄 /etc/relay.env** —— 它带着 `RELAY_PORT=9090`，而 systemd 的
# EnvironmentFile 优先级高于 unit 里的 `Environment=RELAY_PORT=9091`，relay2 会去抢
# 9090 并以 EADDRINUSE 崩溃、被 Restart=always 拉成无限重启循环（2026-10-26 实测：
# 新机 relay2 一直 activating）。端口只由 unit 声明，env 文件只留 secret。
if [ ! -f /etc/relay2.env ]; then
  install -o root -g root -m 600 /dev/null /etc/relay2.env
  grep -E '^RELAY_HOST_SECRET=' /etc/relay.env > /etc/relay2.env
fi
cat > /etc/systemd/system/relay2.service <<'UNIT2'
[Unit]
Description=CyberSlots Relay (2nd instance, /ws2 -> 9091)
After=network.target

[Service]
ExecStart=/usr/bin/node /opt/relay/relay.js
WorkingDirectory=/opt/relay
Restart=always
RestartSec=3
User=caddy-relay
Group=caddy-relay
Environment=RELAY_PORT=9091
EnvironmentFile=/etc/relay2.env

[Install]
WantedBy=multi-user.target
UNIT2
systemctl daemon-reload
systemctl enable --now relay2

PUB_IP=$(curl -s4 --connect-timeout 3 ifconfig.me || curl -s4 --connect-timeout 3 icanhazip.com || echo "127.0.0.1")

cat > /etc/caddy/Caddyfile <<CADDY
# 仅允许 HTTPS / WSS 加密域名访问
${PUB_IP}.sslip.io {
    encode zstd gzip

    handle /ws {
        reverse_proxy localhost:9090
    }

    # 第二台中继实例（第二台电脑专用；独立进程 / 独立 secret，互不影响）：
    handle /ws2 {
        reverse_proxy localhost:9091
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

# 第二台电脑专用域名（新 sslip.io 名）：独立入口 → 第二台中继实例（:9091），
# 并托管同一份移动端站点 —— 手机可按此网址安装第二份 PWA，与旧网址完全互不影响。
cs2.${PUB_IP}.sslip.io {
    encode zstd gzip

    handle /ws {
        reverse_proxy localhost:9091
    }

    handle {
        root * /opt/relay/mobile

        # 带内容 hash 的构建产物：缺失必须真 404，绝不回落 index.html（与主站同策）。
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
            @entry path / /index.html /manifest.json /sw.js /version.json
            header @entry Cache-Control "no-cache"
            @icons path *.png
            header @icons Cache-Control "public, max-age=604800"
            header Strict-Transport-Security "max-age=31536000"
            try_files {path} /index.html
            file_server {
                precompressed br gzip
            }
        }
    }

    handle_errors {
        header Cache-Control "no-store"
        respond "{err.status_code} {err.status_text}" {err.status_code}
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
