/**
 * CyberSlots — 本地局域网部署脚本 (deploy-lan.mjs)
 *
 * 1. 构建 mobile/dist（或复用最新产物）
 * 2. 同步 mobile/dist 至:
 *    - resources/relay-server/mobile
 *    - dist/win-unpacked/resources/relay-server/mobile（若存在）
 * 3. 同步 resources/relay-server/relay.js 至 dist/win-unpacked
 * 5. 校验本地局域网 HTTPS Web 访问与版本对账
 */

import { execSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOBILE_DIST = path.join(ROOT, 'mobile', 'dist');
const RELAY_MOBILE_SRC = path.join(ROOT, 'resources', 'relay-server', 'mobile');
const RELAY_JS_SRC = path.join(ROOT, 'resources', 'relay-server', 'relay.js');
const RELAY_PORT = 9190;

const UNPACKED_DIRS = [
  path.join(ROOT, 'dist', 'win-unpacked'),
  path.join(ROOT, 'dist', 'linux-unpacked'),
];

console.log('== [1/5] 检查/构建移动端产物 ==');
if (!existsSync(path.join(MOBILE_DIST, 'index.html')) || !existsSync(path.join(MOBILE_DIST, 'version.json'))) {
  console.log('执行 mobile 构建...');
  execSync('npm --prefix mobile run build', { cwd: ROOT, stdio: 'inherit' });
} else {
  console.log('复用现有 mobile/dist 最新构建产物。');
}

const versionJson = JSON.parse(readFileSync(path.join(MOBILE_DIST, 'version.json'), 'utf8'));
console.log('当前构建时间戳:', versionJson.buildAt);

console.log('\n== [2/5] 同步静态资源至本地局域网中继目录 ==');
// 同步到 resources/relay-server/mobile
rmSync(RELAY_MOBILE_SRC, { recursive: true, force: true });
mkdirSync(RELAY_MOBILE_SRC, { recursive: true });
cpSync(MOBILE_DIST, RELAY_MOBILE_SRC, { recursive: true });
console.log('✓ 已同步至 resources/relay-server/mobile');

// 同步到各平台 unpacked 目录 (若存在)
for (const unpacked of UNPACKED_DIRS) {
  const relayDir = path.join(unpacked, 'resources', 'relay-server');
  if (existsSync(relayDir)) {
    const relayMobile = path.join(relayDir, 'mobile');
    const relayJs = path.join(relayDir, 'relay.js');
    rmSync(relayMobile, { recursive: true, force: true });
    mkdirSync(relayMobile, { recursive: true });
    cpSync(MOBILE_DIST, relayMobile, { recursive: true });
    cpSync(RELAY_JS_SRC, relayJs);
    console.log(`✓ 已同步至 ${path.relative(ROOT, relayDir)}/`);
  }
}

console.log('\n== [3/5] 局域网静态资源即时生效检测 ==');
const needRestart = process.argv.includes('--restart');
if (needRestart) {
  try {
    if (process.platform === 'win32') {
      const output = execSync('wmic process where "Name=\'CyberSlots.exe\' or Name=\'node.exe\'" get ProcessId,CommandLine', {
        encoding: 'utf8',
      });
      const lines = output.split('\n');
      for (const line of lines) {
        if (/relay(-server)?[\\/]relay\.js/i.test(line)) {
          const match = line.trim().match(/(\d+)$/);
          if (match) {
            const pid = match[1];
            console.log(`发现正在运行的局域网中继进程 (PID: ${pid})，正在终止重启...`);
            try { process.kill(parseInt(pid, 10), 'SIGTERM'); } catch {}
          }
        }
      }
    } else {
      const pids = execSync('pgrep -f "relay\\.js" || true', { encoding: 'utf8' }).trim().split(/\s+/).filter(Boolean);
      for (const pid of pids) {
        console.log(`发现正在运行的局域网中继进程 (PID: ${pid})，正在终止重启...`);
        try { process.kill(parseInt(pid, 10), 'SIGTERM'); } catch {}
      }
    }
    console.log('等待局域网中继重新拉起...');
    await new Promise((r) => setTimeout(r, 3000));
  } catch (e) {
    console.log('未发现运行中的中继进程或重启跳过:', e.message);
  }
} else {
  console.log('✓ 静态资源采用动态磁盘按需读取，已即时热生效（无需中断中继连接）。');
}
console.log('\n== [4/5] 验证本地局域网服务响应 ==');
const configDir = process.env.APPDATA || (process.env.HOME ? path.join(process.env.HOME, '.config') : '');
const certPath = path.join(configDir, 'CyberSlots', 'remote-lan', 'cert.pem');
const ca = existsSync(certPath) ? readFileSync(certPath) : undefined;

function testGet(urlStr) {
  return new Promise((resolve) => {
    const req = https.get(
      urlStr,
      {
        rejectUnauthorized: false,
        ca,
        headers: { 'Accept-Encoding': 'br, gzip' },
        timeout: 4000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          let body = '';
          const enc = res.headers['content-encoding'];
          try {
            if (enc === 'br') {
              body = zlib.brotliDecompressSync(raw).toString('utf8');
            } else if (enc === 'gzip') {
              body = zlib.gunzipSync(raw).toString('utf8');
            } else {
              body = raw.toString('utf8');
            }
          } catch {
            body = raw.toString('utf8');
          }
          resolve({ ok: true, status: res.statusCode, headers: res.headers, body });
        });
      }
    );
    req.on('error', (err) => resolve({ ok: false, error: err.message }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, error: 'timeout' });
    });
  });
}

/** RFC1918 私网地址判定 —— 与主进程 `src/main/remote/lanRelay.ts` 的证书 SAN 口径一致：
 *  只认 10/8、172.16-31/12、192.168/16。剔除：
 *  - 169.254/16 APIPA 链路本地（未接线的网卡/蓝牙 PAN/虚拟口，每次协商随机跳变）；
 *  - 198.18/15 基准保留段（代理软件 TUN 虚拟网卡）、CGNAT 100.64/10 等手机不可达地址。
 *  只有落在这一集合里的地址才会被签进自签证书 SAN，打印出去才能被手机真正信任。 */
function isPrivateLanIp(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const a = parts[0];
  const b = parts[1];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** 本机全部私网 IPv4（排序去重）。写死某个网段的历史地址会在换网络/换网卡后
 *  变成一条打不开的链接，必须运行时探测。 */
function lanIps() {
  const out = new Set();
  for (const list of Object.values(networkInterfaces())) {
    for (const ni of list ?? []) {
      const isV4 = ni.family === 'IPv4' || ni.family === 4;
      if (isV4 && !ni.internal && isPrivateLanIp(ni.address)) out.add(ni.address);
    }
  }
  return [...out].sort();
}


// 测试 index.html
const homeRes = await testGet(`https://127.0.0.1:${RELAY_PORT}/`);
if (homeRes.ok && homeRes.status === 200) {
  const entry = homeRes.body.match(/index-[^"]*\.js/)?.[0] || 'unknown';
  console.log(`✓ 局域网 HTTPS Web 根路径访问成功！HTTP 200，入口脚本: ${entry}`);

  // 入口引用的 hash 产物必须真的取得到：`cpSync` 重建期存在「新 index.html 已落盘、
  // 其引用的 assets 尚未拷完」的窗口，此时手机冷启动会拿到 HTML 顶替 JS（MIME 拦下、
  // 应用不启动）并被 immutable 缓存一年。这里就地核验，把这个窗口暴露在部署日志里。
  if (entry !== 'unknown') {
    const assetRes = await testGet(`https://127.0.0.1:${RELAY_PORT}/assets/${entry}`);
    const ct = String(assetRes.headers?.['content-type'] || '');
    if (assetRes.ok && assetRes.status === 200 && /javascript|ecmascript/i.test(ct)) {
      console.log(`✓ 入口脚本可取且 MIME 正确（${ct}）`);
    } else {
      console.log(
        `❌ 入口脚本核验失败：status=${assetRes.status ?? assetRes.error} content-type=${ct || '(空)'}` +
          `\n   期望 200 + javascript。若拿到 text/html 说明回落到了 index.html（静态产物不一致或未同步）。`,
      );
      process.exitCode = 1;
    }
  }
} else {
  console.log(`⚠️ 根路径访问未就绪或未启用局域网中继:`, homeRes);
}

// 测试 version.json
const verRes = await testGet(`https://127.0.0.1:${RELAY_PORT}/version.json`);
if (verRes.ok && verRes.status === 200) {
  console.log(`✓ 局域网版本对账接口正常！返回:`, verRes.body.trim());
} else {
  console.log(`⚠️ 版本接口访问未就绪:`, verRes);
}

console.log('\n== [5/5] 本地局域网部署完成 ==');
const lanCandidates = lanIps();
if (lanCandidates.length === 0) {
  console.log('⚠️ 未探测到本机私网 IPv4 地址，无法给出手机访问地址。');
  console.log('   请确认已连上路由器/Wi-Fi，并查看本机局域网 IP 后访问 https://<本机IP>:9190/');
} else {
  // 实测每个候选地址：只有真正能握手并回 200 的才当作可用地址打印，
  // 免得把「探测到但路由不通/被防火墙拦」的地址当成可用的交出去。
  const reachable = [];
  for (const ip of lanCandidates) {
    const res = await testGet(`https://${ip}:${RELAY_PORT}/`);
    if (res.ok && res.status === 200) reachable.push(ip);
  }
  const shown = reachable.length > 0 ? reachable : lanCandidates;
  for (const ip of shown) {
    console.log(`手机同一 WiFi 访问: https://${ip}:${RELAY_PORT}/`);
    console.log(`局域网 WSS 中继: wss://${ip}:${RELAY_PORT}`);
  }
  if (reachable.length === 0) {
    console.log('   （以上地址本机自测未通过；若手机打不开，请检查防火墙与是否同一网段）');
  }
}
process.exit(0);
