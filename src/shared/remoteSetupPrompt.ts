/**
 * remoteSetupPrompt — 远程通道配置/排障 AI 提示词单一真源（纯函数，零平台依赖）。
 *
 * 硬性红线：
 *  - 严禁拼入真实 Host Secret、hostId、设备令牌、公网 IP 或 SSH 凭据；
 *  - 端口与载荷上限直接引用 @shared/remote 常量，防止与 relay.js / relayLeg 漂移；
 *  - en 分支保持 100% 纯英文，zh/en 共享一致的安全护栏与协议契约。
 */

import {
  RELAY_MAX_PAYLOAD_MIB,
  TAILSCALE_RELAY_PORT,
  VPS_RELAY_DEFAULT_PORT,
  type TailscaleRelayState,
} from './remote';
import { cutText } from './text';

export type RemotePromptLang = 'zh' | 'en';
export type RemotePromptPlatform = 'win32' | 'darwin' | 'linux' | 'unknown';

export type RemoteSetupPromptSpec =
  | {
      channel: 'vps';
      lang: RemotePromptLang;
      platform?: RemotePromptPlatform;
    }
  | {
      channel: 'tailscale';
      lang: RemotePromptLang;
      platform?: RemotePromptPlatform;
      state?: TailscaleRelayState;
      errorSummary?: string;
    };

const PLATFORM_LABELS: Record<RemotePromptLang, Record<RemotePromptPlatform, string>> = {
  zh: { win32: 'Windows', darwin: 'macOS', linux: 'Linux', unknown: '未知系统' },
  en: { win32: 'Windows', darwin: 'macOS', linux: 'Linux', unknown: 'Unknown OS' },
};

/** 对带入排障提示词的界面错误文本做脱敏（剥离控制符、Bearer/环境变量密钥与长令牌）。 */
export function sanitizePromptContextLine(raw?: string): string | undefined {
  if (!raw) return undefined;
  const collapsed = raw.replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!collapsed) return undefined;
  const redacted = collapsed
    .replace(/\b(Bearer\s+)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(/(\b(?:RELAY_HOST_SECRET|hostSecretEncrypted|hostSecret|secret|token|password|passwd|api[_-]?key)\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(/([?&](?:token|secret|key|code|auth|password)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '[REDACTED]')
    .replace(/\b[0-9a-f]{24,}\b/gi, '[REDACTED]')
    .replace(/\b(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{28,}\b/g, '[REDACTED]');
  return cutText(redacted, 160);
}

function buildVpsPrompt(lang: RemotePromptLang, platform: RemotePromptPlatform): string {
  const osLabel = PLATFORM_LABELS[lang][platform];
  if (lang === 'en') {
    return [
      '# Task: Deploy and Verify a Self-Hosted CyberSlots Relay (VPS + Mobile PWA)',
      '',
      '## 1. Confirm Execution Mode First',
      '- Before modifying anything, confirm whether you can directly access my local files and SSH into my VPS; if not, output step-by-step commands for me to run.',
      `- Desktop OS: ${osLabel}. Ask for: VPS Linux distro/arch, domain (<YOUR_DOMAIN> pointing to <YOUR_VPS_IP>), whether Nginx/Caddy/panel already uses 80/443, and whether a local proxy (Clash/FlClash/mihomo/sing-box TUN or fake-ip) runs on my PC.`,
      '',
      '## 2. Hard Security & Anti-Footgun Rules',
      '- NEVER ask me to paste my real Host Secret, SSH password, or private key into chat. NEVER pass secrets in shell history (`echo "RELAY_HOST_SECRET=..."`) or print `cat /etc/relay.env`.',
      '- NEVER expose plaintext `ws://` publicly or open port `' + VPS_RELAY_DEFAULT_PORT + '` on the firewall; bind `RELAY_HOST=127.0.0.1` behind TLS reverse proxy (TCP 80/443; UDP 443 recommended for HTTP/3).',
      '- NEVER overwrite existing Nginx/Caddy sites (back up first, add an isolated server block, run `caddy validate` or `nginx -t` before reload).',
      '- NEVER skip TLS verification (`curl -k` / `--insecure`).',
      '- NEVER execute legacy `deploy-standalone.sh` or `install.sh`, and NEVER rewrite a stripped-down `relay.js` from memory.',
      '- If diagnosing local proxy timeouts, NEVER hard-kill Clash/FlClash/mihomo/sing-box while TUN is active, and do not force-enable DNS override.',
      '',
      '## 3. Authoritative Artifacts & Deployment Contract',
      '- Copy the real artifacts from my CyberSlots installation (or repo) `resources/relay-server/`: `relay.js`, `package.json` (`ws`), and `mobile/` (or `mobile/dist/`).',
      '- Deploy to `/opt/relay/` (static PWA in `/opt/relay/mobile/`, swapped atomically via temp dir). Install production deps with `npm install --omit=dev` (Node.js >= 18).',
      '- Run `relay.js` as a dedicated non-login user (e.g. `caddy-relay`) via hardened systemd (`NoNewPrivileges=true`, `ProtectSystem=strict`, `ProtectHome=true`, `PrivateTmp=true`) with:',
      '  - `RELAY_HOST=127.0.0.1`',
      `  - \`RELAY_PORT=${VPS_RELAY_DEFAULT_PORT}\``,
      '  - `RELAY_TRUST_PROXY_IP=1`',
      '  - `RELAY_STATIC_DIR=/opt/relay/mobile`',
      '  - `EnvironmentFile=/etc/relay.env` (`root:root`, `chmod 600`, holding `RELAY_HOST_SECRET=<YOUR_HOST_SECRET>`)',
      `- Reverse proxy \`wss://<YOUR_DOMAIN>/ws\` -> \`http://127.0.0.1:${VPS_RELAY_DEFAULT_PORT}\`: forward \`Upgrade\`, \`Connection\`, \`Authorization\` (never log it), and \`X-Forwarded-For\`; support ${RELAY_MAX_PAYLOAD_MIB}MiB WebSocket frames and long read timeout (e.g. Nginx \`proxy_read_timeout 3600s\`, \`proxy_buffering off\`).`,
      '- Anti-white-screen PWA cache rules: missing `/assets/*` MUST return real `404` (NEVER fall back to `index.html`); 4xx/5xx MUST set `Cache-Control: no-store`; `/assets/*` hits use `immutable` + precompressed `.br`/`.gz`; `/`, `/index.html`, `/manifest.json`, `/sw.js`, `/version.json` use `no-cache`; only extensionless SPA routes fall back to `/index.html`.',
      '',
      '## 4. Offline Host Secret Sync (Desktop Is the Sole Source)',
      '- Desktop Settings → Remote Access generates a read-only Host Secret (desktop cannot import a VPS-generated secret).',
      '- Create empty `/etc/relay.env` (`chmod 600`), then give me a no-history interactive command (e.g. `IFS= read -rs`) so I paste Host Secret myself from CyberSlots and run `sudo systemctl restart relay`.',
      '',
      '## 5. Verification & Local Proxy Coexistence',
      `1. Confirm \`systemctl is-active relay\` and port ${VPS_RELAY_DEFAULT_PORT} listens only on 127.0.0.1.`,
      '2. Verify `curl -sI https://<YOUR_DOMAIN>/assets/missing.js` returns `404` with `no-store`, and the JS bundle referenced in `/` returns `200` JavaScript.',
      '3. Have me enter `wss://<YOUR_DOMAIN>/ws` in CyberSlots Settings → Remote Access (if `4003` appears, re-sync `/etc/relay.env`).',
      '4. If desktop hits 10s handshake timeout or fake-ip (`198.18.x.x`), add OS `hosts` (`<YOUR_VPS_IP> <YOUR_DOMAIN>`) + proxy rule `IP-CIDR,<YOUR_VPS_IP>/32,DIRECT,no-resolve` before `MATCH`.',
    ].join('\n');
  }

  return [
    '# 任务：为 CyberSlots 部署并验收自建 VPS 中继与移动端 PWA',
    '',
    '## 1. 动手前先确认执行模式',
    '- 先说明你能否直接访问我本机文件并 SSH 操作 VPS；如不能，请仅输出分步命令引导我操作。',
    `- 桌面端系统：${osLabel}。请向我确认：VPS 发行版与架构、已解析域名（<YOUR_DOMAIN> → <YOUR_VPS_IP>）、80/443 是否已有 Nginx/Caddy/面板在跑，以及电脑是否开着代理软件（FlClash/Clash/mihomo/sing-box）。`,
    '',
    '## 2. 安全与防破坏红线',
    '- 严禁向我索要真实 Host Secret、SSH 密码或私钥；严禁把密钥写进会进命令历史的 `echo "RELAY_HOST_SECRET=..."` 或打印 `cat /etc/relay.env`。',
    `- 严禁公网明文 \`ws://\` 或防火墙开放 \`${VPS_RELAY_DEFAULT_PORT}\`；\`relay.js\` 必须设 \`RELAY_HOST=127.0.0.1\`，仅经 TLS 反代开放 TCP 80/443（建议同时放行 UDP 443 支持 HTTP/3）。`,
    '- 若 VPS 已有 Nginx/Caddy，先备份再增量加独立站点配置并跑 `caddy validate` / `nginx -t` 后重载，严禁整份覆盖。',
    '- 严禁使用 `curl -k` / `--insecure` 跳过 TLS 校验。',
    '- 严禁直接执行旧脚本 `deploy-standalone.sh` / `install.sh`，严禁凭记忆手写精简版 `relay.js`。',
    '- 涉及本机代理排查时，严禁在代理 TUN 开启状态下强杀代理内核（会导致断网黑洞），不要擅自开启「覆写 DNS」。',
    '',
    '## 3. 正源产物与部署契约',
    '- 正源在本机 CyberSlots 安装目录（或仓库）`resources/relay-server/`：`relay.js`、`package.json`（依赖 `ws`）与 `mobile/`（或 `mobile/dist/`）全部静态产物。',
    '- 部署至 `/opt/relay/`（PWA 静态页放 `/opt/relay/mobile/`，更新走临时目录原子切换），运行 `npm install --omit=dev`（Node.js >= 18）。',
    '- 使用无登录专用用户（如 `caddy-relay`）配合加固 systemd（`NoNewPrivileges=true`、`ProtectSystem=strict`、`ProtectHome=true`、`PrivateTmp=true`）拉起 `relay.js`：',
    '  - `RELAY_HOST=127.0.0.1`',
    `  - \`RELAY_PORT=${VPS_RELAY_DEFAULT_PORT}\``,
    '  - `RELAY_TRUST_PROXY_IP=1`',
    '  - `RELAY_STATIC_DIR=/opt/relay/mobile`',
    '  - `EnvironmentFile=/etc/relay.env`（`root:root`、`chmod 600`，内含 `RELAY_HOST_SECRET=<YOUR_HOST_SECRET>`）',
    `- 反向代理 \`wss://<YOUR_DOMAIN>/ws\` → \`http://127.0.0.1:${VPS_RELAY_DEFAULT_PORT}\`：透传 \`Upgrade\`、\`Connection\`、\`Authorization\`（日志禁打）与 \`X-Forwarded-For\`；放行 ${RELAY_MAX_PAYLOAD_MIB}MiB 单帧并设长超时（如 Nginx \`proxy_read_timeout 3600s\`、\`proxy_buffering off\`）。`,
    '- PWA 防白屏缓存规则：缺失 `/assets/*` 必须真 `404`（绝不回落 `index.html`）；4xx/5xx 设 `Cache-Control: no-store`；`/assets/*` 命中设 `immutable` 并开启 `.br`/`.gz` 预压缩；`/`、`/index.html`、`/manifest.json`、`/sw.js`、`/version.json` 设 `no-cache`；仅无扩展名路由回落 `/index.html`。',
    '',
    '## 4. Host Secret 离线写入（桌面为唯一真源）',
    '- CyberSlots 桌面端 Host Secret 为只读生成，不支持导入服务器密钥。',
    '- 请先建空文件 `/etc/relay.env`（`chmod 600`），再给我一条不留历史记录的交互式读取命令（`IFS= read -rs`），由我亲自从 CyberSlots「设置 → 远程连接」复制 Host Secret 写入后执行 `sudo systemctl restart relay`。',
    '',
    '## 5. 端到端验收与本机代理共存',
    `1. 验证 \`systemctl is-active relay\` 活跃且 \`${VPS_RELAY_DEFAULT_PORT}\` 仅监听 \`127.0.0.1\`。`,
    '2. 验证 `curl -sI https://<YOUR_DOMAIN>/assets/missing.js` 返回 `404` + `no-store`，首页引用的 JS 资产返回 `200` 且 MIME 为 JavaScript。',
    '3. 提醒我在 CyberSlots 填入 `wss://<YOUR_DOMAIN>/ws` 并观察状态变绿（若报 `4003` 说明 `/etc/relay.env` 密钥未对齐）。',
    '4. 若遇 10s 握手超时或 `fake-ip (198.18.x.x)`，指导配置 OS `hosts`（`<YOUR_VPS_IP> <YOUR_DOMAIN>`）+ 代理规则 `IP-CIDR,<YOUR_VPS_IP>/32,DIRECT,no-resolve`（置于 `MATCH` 之前）。',
  ].join('\n');
}

function buildTailscalePrompt(
  lang: RemotePromptLang,
  platform: RemotePromptPlatform,
  state?: TailscaleRelayState,
  errorSummary?: string,
): string {
  const osLabel = PLATFORM_LABELS[lang][platform];
  const stateLabel = state ?? 'error';
  const cleanErr = sanitizePromptContextLine(errorSummary);

  if (lang === 'en') {
    return [
      '# Task: Troubleshoot CyberSlots Tailscale Serve Remote Channel',
      '',
      '## 1. Built-In Behavior (Already Managed by CyberSlots)',
      '- CyberSlots runs `tailscale status --json` to check login & MagicDNS (`Self.DNSName`).',
      `- It spawns a local loopback relay at \`127.0.0.1:${TAILSCALE_RELAY_PORT}\` (\`RELAY_HOST=127.0.0.1\`, \`RELAY_TRUST_PROXY_IP=1\`, auto-injected Host Secret & mobile PWA).`,
      `- It runs \`tailscale serve --bg --https=${TAILSCALE_RELAY_PORT} http://127.0.0.1:${TAILSCALE_RELAY_PORT}\` and cleans up only port ${TAILSCALE_RELAY_PORT} on disable.`,
      '',
      '## 2. Sanitized Diagnostic Context (No Secrets)',
      `- Desktop OS: ${osLabel}`,
      `- CyberSlots state: ${stateLabel}`,
      ...(cleanErr ? [`- Reported summary: ${cleanErr}`] : []),
      '',
      '## 3. Hard Guardrails',
      '- NEVER run `tailscale serve reset` (can wipe other Tailscale Serve/Funnel mappings).',
      '- NEVER run `tailscale funnel` (must stay private inside tailnet).',
      `- NEVER start another persistent \`relay.js\` listening on \`127.0.0.1:${TAILSCALE_RELAY_PORT}\`.`,
      '- NEVER hard-kill Clash/FlClash/mihomo/sing-box while TUN is active (causes network blackhole).',
      '- NEVER ask for Host Secret or manually edit encrypted credentials in `remote-identity.json` / `settings.json`.',
      '',
      '## 4. Diagnostic Order & Minimal Fix',
      '1. Check `tailscale version` and `tailscale status` (on Linux also `systemctl status tailscaled`; ensure signed in to the same Tailscale account).',
      '2. If `permission_denied`: on Linux instruct `sudo tailscale set --operator=$USER`; on Windows/macOS check user session permissions.',
      '3. If `magicdns_disabled` or `serve_disabled`: remind me to enable MagicDNS & HTTPS Certificates at `https://login.tailscale.com/admin/dns` (or open the approval link shown in CyberSlots).',
      `4. Check whether another process holds \`127.0.0.1:${TAILSCALE_RELAY_PORT}\` or \`tailscale serve status\` has a conflicting entry on port ${TAILSCALE_RELAY_PORT}.`,
      '5. If desktop is green but phone cannot open `https://<dnsName>:' + TAILSCALE_RELAY_PORT + '`: check if desktop proxy TUN intercepts `100.64.0.0/10`, `100.100.100.100`, or resolves `*.ts.net` to `198.18.x.x` fake-ip; verify phone Tailscale VPN is on without another conflicting VPN.',
      '6. Once fixed, tell me to return to CyberSlots Settings → Remote Access and click Retry.',
    ].join('\n');
  }

  return [
    '# 任务：排查 CyberSlots Tailscale Serve 远程通道故障',
    '',
    '## 1. 背景机制（CyberSlots 已内置自动化）',
    '- CyberSlots 会自动调用 `tailscale status --json` 检查登录态与 MagicDNS（`Self.DNSName`）。',
    `- 自动拉起内置回环中继监听 \`127.0.0.1:${TAILSCALE_RELAY_PORT}\`（已设 \`RELAY_HOST=127.0.0.1\`、\`RELAY_TRUST_PROXY_IP=1\`，自动注入加密密钥与手机端 PWA）。`,
    `- 自动配置 \`tailscale serve --bg --https=${TAILSCALE_RELAY_PORT} http://127.0.0.1:${TAILSCALE_RELAY_PORT}\`，停用时只清理 ${TAILSCALE_RELAY_PORT} 端口映射。`,
    '',
    '## 2. 当前脱敏状态（不含任何密钥）',
    `- 桌面端系统：${osLabel}`,
    `- 检测状态：${stateLabel}`,
    ...(cleanErr ? [`- 界面报错摘要：${cleanErr}`] : []),
    '',
    '## 3. 严禁触碰的红线',
    '- 严禁运行 `tailscale serve reset`（会清掉本机其他 Tailscale Serve/Funnel 映射）。',
    '- 严禁运行 `tailscale funnel`（不可将中继暴露给公网）。',
    `- 严禁另起常驻 \`relay.js\` 抢占 \`127.0.0.1:${TAILSCALE_RELAY_PORT}\`。`,
    '- 严禁在 Clash/FlClash/mihomo/sing-box 开启 TUN 时强杀代理内核（会导致断网黑洞）。',
    '- 严禁索要 Host Secret 或手工改写 `remote-identity.json` / `settings.json` 中的加密凭据。',
    '',
    '## 4. 请按以下顺序只读排查并给出最小修复步骤',
    '1. 检查 `tailscale version` 与 `tailscale status`（Linux 检查 `systemctl status tailscaled`；确认桌面客户端已登录）。',
    '2. 若为 `permission_denied`：Linux 引导执行 `sudo tailscale set --operator=$USER`；Windows/macOS 核对当前登录用户权限。',
    '3. 若为 `magicdns_disabled` / `serve_disabled`：提醒我本人到 `https://login.tailscale.com/admin/dns` 开启 MagicDNS 与 HTTPS Certificates，或打开 CyberSlots 提示的控制台授权链接。',
    `4. 检查 \`127.0.0.1:${TAILSCALE_RELAY_PORT}\` 是否被第三方进程占用，以及 \`tailscale serve status\` 中 ${TAILSCALE_RELAY_PORT} 端口是否有冲突映射。`,
    `5. 若电脑绿灯但手机打不开 \`https://<dnsName>:${TAILSCALE_RELAY_PORT}\`：检查本机代理 TUN 是否拦截 \`100.64.0.0/10\`、\`100.100.100.100\` 或把 \`*.ts.net\` 解析成 \`198.18.x.x\` fake-ip；提醒核对手机端 Tailscale 已开启且未与其他 VPN 冲突。`,
    '6. 修复后让我回到 CyberSlots「设置 → 远程连接」点击「重新检测」验证即可。',
  ].join('\n');
}

/** 构造已脱敏的远程配置/排障 AI 提示词（纯函数）。 */
export function buildRemoteSetupPrompt(spec: RemoteSetupPromptSpec): string {
  const platform = spec.platform ?? 'unknown';
  if (spec.channel === 'vps') {
    return buildVpsPrompt(spec.lang, platform);
  }
  return buildTailscalePrompt(spec.lang, platform, spec.state, spec.errorSummary);
}
