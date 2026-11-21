/**
 * LanRelayService — 应用内置局域网中继（multi-homing 的本机腿）。
 *
 * 开关 settings.remote.lanRelayEnabled 打开后：
 *  1. userData/remote-lan/ 下生成自签证书（SAN = 当前全部 LAN IPv4 + 127.0.0.1 + localhost，
 *     basicConstraints cA:true 便于手机按「CA 证书」安装；IP 集合变化自动重签 —— 手机端
 *     需重新安装证书，UI 有提示；建议路由器 DHCP 保留固定 IP）。
 *  2. ELECTRON_RUN_AS_NODE spawn resources/relay-server/relay.js（RELAY_TLS_* 内置 TLS），
 *     RELAY_HOST_SECRET 复用远程控制的 hostSecret（与 VPS relay 同一密钥语义）；
 *     RELAY_PARENT_PID 让 relay 带父死自杀看门狗（主进程崩溃不留孤儿占住端口），
 *     spawn 撞 EADDRINUSE 时经 lanRelayReclaim 回收崩溃残留的孤儿/僵尸实例 relay。
 *  3. RemoteService 把 activeUrl 并入生效中继列表（不占 relayExtraUrls 配额、不落盘，
 *     关停/IP 变化自动消失），桌面腿经 resolveCa 信任这张自签证书（CA 即证书本体，
 *     无需系统/Node 证书库、无需 NODE_EXTRA_CA_CERTS）。
 *
 * 手机端安装同一个 cert.pem 即可信任 wss 地址（Android：设置 → 安全 → 安装证书；
 * iOS：描述文件安装后还需在「关于本机 → 证书信任设置」启用）。
 *
 * 日志 scope remote.lanrelay：只记生命周期/退出码/错误摘要；证书与密钥内容不落日志。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { L } from '../i18n';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';

import { app } from 'electron';
import selfsigned from 'selfsigned';

import type { LanRelayView } from '@shared/remote';
import type { SettingsStore } from '../config/settings';
import { log } from '../log/logger';
import { writeFileAtomicSync } from '../util/atomicFile';
import { reclaimOrphanedRelay } from './lanRelayReclaim';
import { decryptSecret, isSecretStorageAvailable } from './secretStore';

const SCOPE = 'remote.lanrelay';
/** 固定端口：避开手动部署 relay 常用的 9090。 */
const LAN_RELAY_PORT = 9190;
/** 自签证书有效期上限（iOS 对 825 天以上的服务器证书直接拒信）。 */
const CERT_DAYS = 825;
/** 子进程意外退出的重启上限/间隔（端口占用等持续错误不会无限锤）。 */
// 只留兜底：relay 是局域网核心功能，不再因重启次数放弃，改指数退避自愈。
const MAX_RESTARTS = Number.POSITIVE_INFINITY;
const RESTART_DELAY_MS = 3_000;
const RESTART_BACKOFF_MAX_MS = 60_000;
const HEALTHY_RUN_MS = 60_000;

interface LanRelayDeps {
  settings: SettingsStore;
  /** 运行态变化（启动/退出/地址就绪）→ RemoteService.syncLegs + pushStatus。 */
  onStateChange: () => void;
}

export class LanRelayService {
  private child?: ChildProcess;
  private restarts = 0;
  private childStartedAt = 0;
  private restartTimer?: NodeJS.Timeout;
  private disposed = false;
  /** 地址就绪（子进程已拉起）后的 wss URL；null = 未运行/无局域网 IPv4。 */
  private url: string | null = null;
  private lastError?: string;
  /** 当前证书覆盖的 IP 集合（排序后比较，变化即重签）。 */
  private certIps: string[] = [];
  private certPem?: string;
  private starting = false;
  /** EADDRINUSE 回收节流：退避重试循环会反复撞占用，探测+杀进程每分钟最多一次。 */
  private lastReclaimAt = 0;

  constructor(private readonly deps: LanRelayDeps) {}

  // ------------------------------------------------------------ public API

  /** RemoteService 生效中继列表注入点：桌面腿地址（环回，不落盘、不受 IP 变化影响）。 */
  activeUrl(): string | null {
    return this.url;
  }

  /** 手机端候选地址：本机中继的全部 LAN IPv4 地址（运行中才有；证书 SAN 已覆盖）。 */
  phoneUrls(): string[] {
    if (this.url === null) return [];
    return this.certIps.map((ip) => `wss://${ip}:${LAN_RELAY_PORT}`);
  }

  /** RelayLeg TLS 信任源：本机腿地址返回自签证书 PEM（自签 = 自身即 CA）。 */
  caFor(url: string): string | undefined {
    return this.url !== null && url === this.url ? this.certPem : undefined;
  }

  view(): LanRelayView {
    const phoneUrl = this.phoneUrls()[0] ?? null;
    return {
      enabled: this.enabled(),
      running: this.url !== null && !this.lastError,
      // 展示手机应填的 LAN 地址（桌面腿走环回是内部细节，不展示）。
      url: phoneUrl,
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }

  /** 导出手机端安装用证书（cert.pem 内容）；证书未生成（未启用过）时抛错。 */
  exportCertPem(): string {
    const pem = this.certPem ?? (existsSync(this.certPath) ? readFileSync(this.certPath, 'utf8') : undefined);
    if (!pem) throw new Error('lan relay cert unavailable');
    return pem;
  }

  /** 设置变更/启动时调用：按「远程已启用 + lanRelayEnabled + secret 可用」对账。 */
  sync(): void {
    if (this.disposed) return;
    if (!this.enabled()) {
      this.stop();
      return;
    }
    if (this.child || this.starting) return; // 已在运行/启动中
    const ips = lanIps();
    if (ips.length === 0) {
      this.setError('no LAN IPv4 address');
      return;
    }
    this.starting = true;
    void this.ensureCert(ips)
      .then(() => this.spawnRelay())
      .catch((err) => {
        this.setError(`cert generation failed: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        this.starting = false;
      });
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
  }

  // ------------------------------------------------------------ internals

  private enabled(): boolean {
    const r = this.deps.settings.get().remote;
    return !!r?.enabled && r.lanRelayEnabled === true && !!r.hostSecretEncrypted && isSecretStorageAvailable();
  }

  private get dir(): string {
    return join(app.getPath('userData'), 'remote-lan');
  }

  private get certPath(): string {
    return join(this.dir, 'cert.pem');
  }

  private get keyPath(): string {
    return join(this.dir, 'key.pem');
  }

  private get metaPath(): string {
    return join(this.dir, 'meta.json');
  }

  /** 证书齐备且 SAN 覆盖当前 IP 集合 → 复用；否则重签（手机需重装证书，UI 已提示）。 */
  private async ensureCert(ips: string[]): Promise<void> {
    const sorted = [...ips].sort();
    const cached = this.readMeta();
    if (cached && arraysEqual(cached, sorted) && existsSync(this.certPath) && existsSync(this.keyPath)) {
      this.certIps = sorted;
      this.certPem = readFileSync(this.certPath, 'utf8');
      return;
    }
    log.info(SCOPE, 'generating self-signed cert', { ips: sorted });
    mkdirSync(this.dir, { recursive: true });
    const pems = await generateCert(sorted);
    writeFileAtomicSync(this.certPath, pems.cert);
    writeFileAtomicSync(this.keyPath, pems.private);
    writeFileAtomicSync(this.metaPath, JSON.stringify({ ips: sorted, createdAt: Date.now() }));
    this.certIps = sorted;
    this.certPem = pems.cert;
    // 重签后证书内容变了：运行中的子进程必须重启才能加载新证书。
    if (this.child) this.stop();
  }

  private readMeta(): string[] | undefined {
    try {
      const meta = JSON.parse(readFileSync(this.metaPath, 'utf8')) as { ips?: unknown };
      return Array.isArray(meta.ips) ? (meta.ips as string[]).map(String).sort() : undefined;
    } catch {
      return undefined;
    }
  }

  private spawnRelay(): void {
    if (this.disposed || !this.enabled()) return;
    let secret: string;
    try {
      secret = decryptSecret(this.deps.settings.get().remote!.hostSecretEncrypted);
    } catch (err) {
      this.setError('host secret unavailable');
      log.warn(SCOPE, 'host secret decrypt failed; lan relay stays offline', undefined, err);
      return;
    }
    const script = app.isPackaged
      ? join(process.resourcesPath, 'relay-server', 'relay.js')
      : join(app.getAppPath(), 'resources', 'relay-server', 'relay.js');
    const staticDir = app.isPackaged
      ? join(process.resourcesPath, 'relay-server', 'mobile')
      : join(app.getAppPath(), 'mobile', 'dist');
    const child = spawn(process.execPath, [script], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        RELAY_HOST_SECRET: secret,
        RELAY_PORT: String(LAN_RELAY_PORT),
        RELAY_TLS_CERT: this.certPath,
        RELAY_TLS_KEY: this.keyPath,
        RELAY_STATIC_DIR: staticDir,
        // 父死自杀看门狗：主进程崩溃/强杀时 relay 子进程探活失败自行退出，不留孤儿占端口。
        RELAY_PARENT_PID: String(process.pid),
      },
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    this.childStartedAt = Date.now();
    this.url = `wss://127.0.0.1:${LAN_RELAY_PORT}`; // 桌面腿走环回；手机腿用 LAN IP（同证书 SAN 覆盖）
    this.lastError = undefined;
    let stderrTail = '';
    child.stderr?.on('data', (d: Buffer) => {
      stderrTail = (stderrTail + d.toString('utf8')).slice(-2048); // 只留尾部摘要
    });
    child.on('error', (err) => {
      this.setError(`spawn failed: ${err.message}`);
    });
    child.on('exit', (code, signal) => {
      if (this.child !== child) return; // 旧实例（主动 stop 后）
      this.child = undefined;
      this.url = null;
      // Node 崩溃转储的尾行只是版本号（"Node.js vX.Y.Z"）；优先取首个 Error 行
      // 作为真实原因（如 Cannot find module / EADDRINUSE）——转储首行的
      // "node:events:NNN" 只是 throw 位置，不是原因；兜底尾行。
      const lines = stderrTail
        .trim()
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      const detail = (
        lines.find((l) => l.startsWith('Error')) ??
        lines.find((l) => l.startsWith('node:')) ??
        lines[lines.length - 1]
      )?.slice(0, 120);
      log.warn(SCOPE, 'lan relay exited', { code, signal, detail });
      if (this.disposed || !this.enabled()) {
        this.deps.onStateChange();
        return;
      }
      if (this.restarts >= MAX_RESTARTS) {
        this.setError(`relay exited (code ${code})${detail ? ` — ${detail}` : ''}`);
        return;
      }
      if (Date.now() - this.childStartedAt > HEALTHY_RUN_MS) this.restarts = 0;
      // 端口被崩溃残留的孤儿/僵尸 relay 占用：触发异步回收（节流），随后正常退避重试。
      if (stderrTail.includes('EADDRINUSE')) this.maybeReclaimPort();
      const backoff = Math.min(RESTART_BACKOFF_MAX_MS, RESTART_DELAY_MS * 2 ** Math.min(this.restarts, 5));
      const delayMs = Math.round(backoff * (0.8 + Math.random() * 0.4));
      this.lastError = L(
        'relay 已退出（' + code + '），' + Math.round(delayMs / 1000) + 's 后自动重试',
        'relay exited (code ' + code + '); retrying in ' + Math.round(delayMs / 1000) + 's',
      ); // 成功 spawn 时清空
      this.restarts += 1;
      this.restartTimer = setTimeout(() => {
        this.restartTimer = undefined;
        if (!this.disposed && this.enabled()) this.spawnRelay();
      }, delayMs);
      this.deps.onStateChange();
    });
    log.info(SCOPE, 'lan relay spawned', { port: LAN_RELAY_PORT, ips: this.certIps });
    this.deps.onStateChange();
  }

  /** EADDRINUSE 自愈：回收崩溃残留的孤儿/僵尸 relay（节流、异步；随后退避重试自然接管）。 */
  private maybeReclaimPort(): void {
    const now = Date.now();
    if (now - this.lastReclaimAt < 60_000) return;
    this.lastReclaimAt = now;
    void reclaimOrphanedRelay(LAN_RELAY_PORT).catch((err) => {
      log.warn(SCOPE, 'lan relay reclaim failed', { port: LAN_RELAY_PORT }, err);
    });
  }

  private stop(): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    const child = this.child;
    this.child = undefined;
    const hadUrl = this.url !== null;
    this.url = null;
    if (child) {
      child.removeAllListeners();
      child.stderr?.removeAllListeners();
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    }
    this.lastError = undefined;
    this.restarts = 0;
    if (hadUrl) this.deps.onStateChange();
  }

  private setError(msg: string): void {
    this.lastError = msg;
    this.url = null;
    log.warn(SCOPE, 'lan relay error', { error: msg });
    this.deps.onStateChange();
  }
}

/** 本机 LAN IPv4（排序去重）。只保留 RFC1918 私网地址 —— 剔除：
 *  - 169.254/16 APIPA 链路本地：未接线的网卡/蓝牙 PAN/WSL 虚拟口都有，且每次
 *    协商随机跳变 —— 不剔除会导致证书 IP 集合频繁漂移、反复重签（手机被迫重装证书）；
 *  - 198.18/15 基准保留段（Clash 等代理 TUN 虚拟网卡）、CGNAT 100.64/10 等
 *    手机不可达的地址。 */
function isPrivateLanIp(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const a = parts[0]!;
  const b = parts[1]!;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function lanIps(): string[] {
  const out = new Set<string>();
  for (const list of Object.values(networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.family === 'IPv4' && !ni.internal && isPrivateLanIp(ni.address)) out.add(ni.address);
    }
  }
  return [...out].sort();
}

function arraysEqual(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** 自签证书（自身即 CA）：SAN = localhost + 127.0.0.1 + 全部 LAN IPv4。
 *  selfsigned v5（@peculiar/x509）：仅 async、无 days（用 notAfterDate）、
 *  扩展开关名为 extKeyUsage；sha1 已被现代浏览器/手机拒信，显式 sha256。 */
async function generateCert(ips: string[]): Promise<{ cert: string; private: string }> {
  const pems = await selfsigned.generate([{ name: 'commonName', value: 'CyberSlots LAN Relay' }], {
    algorithm: 'sha256',
    keySize: 2048,
    notAfterDate: new Date(Date.now() + CERT_DAYS * 86_400_000),
    extensions: [
      { name: 'basicConstraints', cA: true },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, keyCertSign: true },
      { name: 'extKeyUsage', serverAuth: true },
      {
        name: 'subjectAltName',
        altNames: [{ type: 2, value: 'localhost' }, { type: 7, ip: '127.0.0.1' }, ...ips.map((ip) => ({ type: 7 as const, ip }))],
      },
    ],
  });
  return { cert: pems.cert, private: pems.private };
}
