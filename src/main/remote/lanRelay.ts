/**
 * LanRelayService — 应用内置局域网中继（multi-homing 的本机腿）。
 *
 * 开关 settings.remote.providers.lan.enabled（兼容 lanRelayEnabled）打开后：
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

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';

import { app } from 'electron';
import selfsigned from 'selfsigned';

import { isRemoteProviderEnabled, LAN_RELAY_PORT as DEFAULT_LAN_RELAY_PORT, type LanRelayEndpoint, type LanRelayView, type RemoteRelayProviderView } from '@shared/remote';
import { harnessEnabled, resolveHarnessRemotePort } from '../devHarness';
import { L } from '../i18n';
import { log } from '../log/logger';
import { writeFileAtomicSync } from '../util/atomicFile';
import { reclaimOrphanedRelay } from './lanRelayReclaim';
import { ManagedRelayProcess } from './managedRelayProcess';
import type { RelayLegSpec, RelayTransportContext, RelayTransportProvider } from './relayProvider';
import { decryptSecret, isSecretStorageAvailable } from './secretStore';

const SCOPE = 'remote.lanrelay';
const LAN_RELAY_PORT = resolveHarnessRemotePort('lan', DEFAULT_LAN_RELAY_PORT);
/** 自签证书有效期上限（iOS 对 825 天以上的服务器证书直接拒信）。 */
const CERT_DAYS = 825;
/** 子进程意外退出的重启上限/间隔（端口占用等持续错误不会无限锤）。 */
// 只留兜底：relay 是局域网核心功能，不再因重启次数放弃，改指数退避自愈。
const MAX_RESTARTS = Number.POSITIVE_INFINITY;

type LanRelayDeps = RelayTransportContext;

export class LanRelayService implements RelayTransportProvider {
  readonly id = 'lan';
  readonly kind = 'lan' as const;
  readonly priority = 20;

  private readonly proc = new ManagedRelayProcess();
  private disposed = false;
  /** 地址就绪（子进程已拉起）后的 wss URL；null = 未运行/无局域网 IPv4。 */
  private url: string | null = null;
  private lastError?: string;
  /** 当前证书覆盖的 IP 集合（按优先度排序；比对集合时归一化排序）。 */
  private certIps: string[] = [];
  private endpoints: LanRelayEndpoint[] = [];
  private certPem?: string;
  private starting = false;
  private activeSecret?: string;
  /** EADDRINUSE 回收节流：退避重试循环会反复撞占用，探测+杀进程每分钟最多一次。 */
  private lastReclaimAt = 0;

  constructor(private readonly deps: LanRelayDeps) {}

  // ------------------------------------------------------------ public API

  legSpecs(): RelayLegSpec[] {
    if (!this.url) return [];
    return [{ url: this.url, kind: this.kind, ...(this.certPem ? { ca: this.certPem } : {}) }];
  }

  advertisedUrls(): string[] {
    return this.phoneUrls();
  }

  /** RemoteService 生效中继列表注入点：桌面腿地址（环回，不落盘、不受 IP 变化影响）。 */
  activeUrl(): string | null {
    return this.url;
  }

  /** 手机端候选地址：本机中继的全部 LAN IPv4 地址（物理网卡优先，证书 SAN 已覆盖）。 */
  phoneUrls(): string[] {
    if (this.url === null) return [];
    if (this.endpoints.length > 0) return this.endpoints.map((e) => e.url);
    return this.certIps.map((ip) => `wss://${ip}:${LAN_RELAY_PORT}`);
  }

  /** RelayLeg TLS 信任源：本机腿地址返回自签证书 PEM（自签 = 自身即 CA）。 */
  caFor(url: string): string | undefined {
    return this.url !== null && url === this.url ? this.certPem : undefined;
  }

  view(): LanRelayView {
    const running = this.url !== null && !this.lastError;
    const primary = running ? this.endpoints[0] : undefined;
    const phoneUrl = running ? (primary?.url ?? this.phoneUrls()[0] ?? null) : null;
    const pwaUrl = running ? (primary?.pwaUrl ?? (phoneUrl ? phoneUrl.replace(/^wss:/, 'https:') : null)) : undefined;
    return {
      enabled: this.enabled(),
      running,
      url: phoneUrl,
      ...(pwaUrl ? { pwaUrl } : {}),
      ...(running && this.endpoints.length > 0 ? { endpoints: this.endpoints } : {}),
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }

  statusView(): LanRelayView {
    return this.view();
  }

  statusSummary(): RemoteRelayProviderView {
    const v = this.view();
    return {
      id: this.id,
      kind: this.kind,
      enabled: v.enabled,
      running: v.running,
      url: v.url,
      ...(v.pwaUrl ? { pwaUrl: v.pwaUrl } : {}),
      ...(v.error ? { error: v.error } : {}),
    };
  }

  exportCertificatePem(): string {
    return this.exportCertPem();
  }

  /** 导出手机端安装用证书（cert.pem 内容）；证书未生成（未启用过）时抛错。 */
  exportCertPem(): string {
    const pem = this.certPem ?? (existsSync(this.certPath) ? readFileSync(this.certPath, 'utf8') : undefined);
    if (!pem) throw new Error('lan relay cert unavailable');
    return pem;
  }

  /** 设置变更/启动时调用：按远程总开关、Provider 开关与当前密钥对账；密钥轮换必须重启子进程。 */
  sync(): void {
    if (this.disposed) return;
    if (!this.enabled()) {
      this.stop();
      return;
    }
    if (this.starting) return;
    const detected = lanEndpoints();
    const endpoints = detected.length === 0 && harnessEnabled()
      ? [{
          ip: '127.0.0.1',
          iface: 'loopback',
          url: `wss://127.0.0.1:${LAN_RELAY_PORT}`,
          pwaUrl: `https://127.0.0.1:${LAN_RELAY_PORT}`,
        }]
      : detected;
    const ips = endpoints.map((e) => e.ip);
    if (this.proc.isRunning()) {
      let currentSecret: string;
      try {
        currentSecret = decryptSecret(this.deps.settings.get().remote!.hostSecretEncrypted);
      } catch (err) {
        this.stop();
        this.setError('host secret unavailable');
        log.warn(SCOPE, 'host secret decrypt failed; lan relay stopped', undefined, err);
        return;
      }
      if (currentSecret === this.activeSecret && arraysEqual([...this.certIps].sort(), [...ips].sort())) {
        this.endpoints = endpoints;
        this.certIps = ips;
        return;
      }
      this.stop();
    }
    if (ips.length === 0) {
      this.endpoints = [];
      this.setError('no LAN IPv4 address');
      return;
    }
    this.endpoints = endpoints;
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
    return !!r?.enabled && isRemoteProviderEnabled(r, this.id) && !!r.hostSecretEncrypted && isSecretStorageAvailable();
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
      this.certIps = [...ips];
      this.certPem = readFileSync(this.certPath, 'utf8');
      return;
    }
    log.info(SCOPE, 'generating self-signed cert', { ips: sorted });
    mkdirSync(this.dir, { recursive: true });
    const pems = await generateCert(sorted);
    writeFileAtomicSync(this.certPath, pems.cert);
    writeFileAtomicSync(this.keyPath, pems.private);
    writeFileAtomicSync(this.metaPath, JSON.stringify({ ips: sorted, createdAt: Date.now() }));
    this.certIps = [...ips];
    this.certPem = pems.cert;
    // 重签后证书内容变了：运行中的子进程必须重启才能加载新证书。
    if (this.proc.isRunning()) this.stop();
  }

  private readMeta(): string[] | undefined {
    try {
      const meta = JSON.parse(readFileSync(this.metaPath, 'utf8')) as { ips?: unknown };
      return Array.isArray(meta.ips) ? (meta.ips as string[]).map(String).sort() : undefined;
    } catch {
      return undefined;
    }
  }

  private spawnRelay(isRestart = false): void {
    if (this.disposed || !this.enabled()) return;
    let secret: string;
    try {
      secret = decryptSecret(this.deps.settings.get().remote!.hostSecretEncrypted);
    } catch (err) {
      this.setError('host secret unavailable');
      log.warn(SCOPE, 'host secret decrypt failed; lan relay stays offline', undefined, err);
      return;
    }
    this.activeSecret = secret;
    const launchOpts = {
      port: LAN_RELAY_PORT,
      secret,
      maxRestarts: MAX_RESTARTS,
      extraEnv: {
        RELAY_TLS_CERT: this.certPath,
        RELAY_TLS_KEY: this.keyPath,
        // 父死自杀看门狗：主进程崩溃/强杀时 relay 子进程探活失败自行退出，不留孤儿占端口。
        RELAY_PARENT_PID: String(process.pid),
      },
      shouldRestart: () => !this.disposed && this.enabled(),
      onSpawned: () => {
        this.url = `wss://127.0.0.1:${LAN_RELAY_PORT}`; // 桌面腿走环回；手机腿用 LAN IP（同证书 SAN 覆盖）
        this.lastError = undefined;
        log.info(SCOPE, 'lan relay spawned', { port: LAN_RELAY_PORT, ips: this.certIps });
        this.deps.onStateChange();
      },
      onSpawnError: (err: Error) => {
        this.setError(`spawn failed: ${err.message}`);
      },
      onExit: ({ code, signal, detail, stderrTail, delayMs, exhausted }: {
        code: number | null;
        signal: NodeJS.Signals | null;
        detail?: string;
        stderrTail: string;
        delayMs?: number;
        exhausted: boolean;
      }) => {
        this.url = null;
        log.warn(SCOPE, 'lan relay exited', { code, signal, detail });
        if (this.disposed || !this.enabled()) {
          this.deps.onStateChange();
          return;
        }
        if (exhausted) {
          this.setError(`relay exited (code ${code})${detail ? ` — ${detail}` : ''}`);
          return;
        }
        // 端口被崩溃残留的孤儿/僵尸 relay 占用：触发异步回收（节流），随后正常退避重试。
        if (stderrTail.includes('EADDRINUSE')) this.maybeReclaimPort();
        if (delayMs !== undefined) {
          this.lastError = L(
            'relay 已退出（' + code + '），' + Math.round(delayMs / 1000) + 's 后自动重试',
            'relay exited (code ' + code + '); retrying in ' + Math.round(delayMs / 1000) + 's',
          ); // 成功 spawn 时清空
        }
        this.deps.onStateChange();
      },
      onRestartTick: () => this.spawnRelay(true),
    };
    if (isRestart) this.proc.restart(launchOpts);
    else this.proc.start(launchOpts);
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
    const hadUrl = this.url !== null;
    this.url = null;
    this.proc.stop();
    this.activeSecret = undefined;
    this.lastError = undefined;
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

const VIRTUAL_IFACE_PREFIX_RE = /^(docker\d*|br-[0-9a-f]+|veth|virbr\d*|vmnet\d*|vboxnet\d*|wsl|tailscale\d*|utun\d*|tun\d*|tap\d*|wg\d*|zt|lo\b)/i;
const VIRTUAL_IFACE_NAME_RE = /(vethernet|wsl|hyper-v|docker|vmware|virtualbox|tailscale|zerotier|loopback|bluetooth|clash|mihomo|sing-box)/i;

function isVirtualInterfaceName(iface: string): boolean {
  const name = iface.trim();
  return VIRTUAL_IFACE_PREFIX_RE.test(name) || VIRTUAL_IFACE_NAME_RE.test(name);
}

function subnetPriority(ip: string): number {
  if (ip.startsWith('192.168.')) return 0;
  if (ip.startsWith('10.')) return 1;
  return 2;
}

function lanEndpoints(): LanRelayEndpoint[] {
  const byIp = new Map<string, LanRelayEndpoint>();
  for (const [iface, list] of Object.entries(networkInterfaces())) {
    const virtual = isVirtualInterfaceName(iface);
    for (const ni of list ?? []) {
      if (ni.family !== 'IPv4' || ni.internal || !isPrivateLanIp(ni.address)) continue;
      const existing = byIp.get(ni.address);
      if (existing && !existing.virtual) continue;
      byIp.set(ni.address, {
        ip: ni.address,
        iface,
        url: `wss://${ni.address}:${LAN_RELAY_PORT}`,
        pwaUrl: `https://${ni.address}:${LAN_RELAY_PORT}`,
        ...(virtual ? { virtual: true } : {}),
      });
    }
  }
  return [...byIp.values()].sort((a, b) => {
    const av = a.virtual ? 1 : 0;
    const bv = b.virtual ? 1 : 0;
    if (av !== bv) return av - bv;
    const as = subnetPriority(a.ip);
    const bs = subnetPriority(b.ip);
    if (as !== bs) return as - bs;
    return a.ip.localeCompare(b.ip);
  });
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
