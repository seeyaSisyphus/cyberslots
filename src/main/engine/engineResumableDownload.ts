/**
 * engineResumableDownload — 原生单 exe 引擎的「可续传直连下载 → 校验 → 替换」。
 *
 * ## 为什么需要它（而不是继续委托厂商更新器）
 * omp 原生安装的升级通道是 `omp update`，但它自己把**整条下载**包在
 * `AbortSignal.timeout(15 * 60_000)` 里（18.2.8 / 18.8.7 / 18.12.6 实测同一常量），
 * 且开下前先 `unlink` 临时文件、请求不带 `Range` —— 既没有断点续传，也没有可配置的
 * 超时。214 MiB 的 Windows 包在 248 KB/s 下需要 15 分 03 秒，于是**每次都在
 * 99.7% 被同一个上限杀掉**，重试又从 0 开始。
 *
 * 本模块只在「原生单 exe + 更新器必然超时（或已有续传分片）」时接管下载：
 *   · 资产 URL / 大小 / SHA-256 全部来自 GitHub release 元数据（与厂商更新器同源）；
 *   · 下载写 `<target>.<version>.part`，`Range: bytes=N-` 续传，跨多次尝试/重启保留；
 *   · 完成后校验大小 + digest，再备份旧文件、原子替换、跑一次 `--version` 验证，
 *     失败自动回滚；
 *   · 默认路径仍是厂商更新器（契约 437），这里只是「更新器能力不足时的兜底通道」。
 *
 * ## 边界
 * 只处理「单个普通可执行文件」形态（Windows 的 `omp.exe`）。npm/bun shim、
 * `.cmd`/`.ps1` 启动器、脚本源码树一律不接管 —— 那些形态的替换语义由厂商更新器
 * 自己负责，客户端硬替换会造出第二个安装点或留下不一致的 launcher。
 */

import { createHash, type Hash } from 'node:crypto';
import { chmodSync, constants as fsConstants, copyFileSync, createReadStream, createWriteStream, existsSync, linkSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { once } from 'node:events';
import { basename, dirname, join } from 'node:path';

import { log } from '../log/logger';

// ---------------------------------------------------------------- 类型

/** 一次 release 里的可下载资产（URL / 字节数 / sha256 均已确定）。 */
export interface ReleaseAsset {
  /** 最终下载 URL（GitHub release asset）。 */
  url: string;
  /** 资产字节数（用于进度百分比与大小校验）。 */
  size: number;
  /** `sha256:<hex>` 归一后的 hex。 */
  digest: string;
  /** 资产对应的版本（去掉 tag 的 `v` 前缀）。 */
  version: string;
  /** 资产文件名（日志/诊断用）。 */
  name: string;
}

export interface DownloadProgress {
  receivedBytes: number;
  totalBytes: number;
  /** 最近窗口的平均速度（字节/秒）；样本不足时为 0。 */
  bytesPerSec: number;
  /** 本次尝试开始时的续传起点（0 = 从零开始）。 */
  resumedFrom: number;
}

export interface DownloadOptions {
  asset: ReleaseAsset;
  /** 续传分片路径（稳定命名，跨尝试复用）。 */
  partPath: string;
  signal?: AbortSignal;
  onProgress?: (p: DownloadProgress) => void;
  fetchImpl?: typeof fetch;
  /** 停滞超时：连续这么久没有新字节就中止（分片保留）。默认 90s。 */
  stallTimeoutMs?: number;
  /** 内部：坏 206 已经重启过一次（防止无限递归）。 */
  _retried?: boolean;
  /** 内部：416 已按新分片重试过一次。 */
  _retried416?: boolean;
}

export interface DownloadResult {
  receivedBytes: number;
  totalBytes: number;
  resumedFrom: number;
}

/** 可注入的 fetch（单测用本地 HTTP 服务；生产默认 Electron net.fetch）。 */
type FetchImpl = typeof fetch;

/**
 * 生产默认 fetch：优先 `electron.net.fetch`（走系统代理 / WinINET 设置），
 * 单测（无 Electron 运行时）回退全局 fetch。Node 的 undici fetch **不读**
 * HTTPS_PROXY，代理用户会解析不到 release 元数据，续传兜底直接失效。
 */
let cachedDefaultFetch: FetchImpl | undefined;
async function defaultFetch(): Promise<FetchImpl> {
  if (cachedDefaultFetch) return cachedDefaultFetch;
  if (process.versions.electron) {
    try {
      const electron = await import('electron');
      const net = (electron as { net?: { fetch?: FetchImpl } }).net;
      if (typeof net?.fetch === 'function') {
        cachedDefaultFetch = net.fetch.bind(net) as FetchImpl;
        return cachedDefaultFetch;
      }
    } catch {
      /* 回退全局 fetch */
    }
  }
  cachedDefaultFetch = fetch;
  return cachedDefaultFetch;
}

const GITHUB_API = 'https://api.github.com';
const METADATA_TIMEOUT_MS = 12_000;
const PROGRESS_THROTTLE_MS = 200;
/** 测速样本：512 KiB 足够抵消 TTFB 抖动，又不会在慢网下等太久。 */
const SPEED_PROBE_BYTES = 512 * 1024;

function githubHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'user-agent': 'CyberSlots-engine-updater',
  };
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

/** 只认 GitHub 的资产域（防元数据被篡改成任意下载源）。 */
export function isTrustedAssetUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  return (
    host === 'github.com' ||
    host.endsWith('.github.com') ||
    host === 'githubusercontent.com' ||
    host.endsWith('.githubusercontent.com')
  );
}

function parseDigest(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const m = /^sha256:([0-9a-f]{64})$/i.exec(raw.trim());
  return m?.[1]?.toLowerCase();
}

// ------------------------------------------------------- release 元数据

interface ReleaseAssetCacheEntry {
  value?: ReleaseAsset;
  at?: number;
}
const assetCache = new Map<string, ReleaseAssetCacheEntry>();
const assetInFlight = new Map<string, Promise<ReleaseAsset>>();
const ASSET_TTL_MS = 10 * 60_000;
/** 代数：作废缓存后，作废前发出的请求不得再写回（与 selfCheckGeneration 同构）。 */
let assetGeneration = 0;

/** 测试/诊断：清空 release 元数据缓存。 */
export function resetReleaseAssetCache(): void {
  assetGeneration++;
  assetCache.clear();
  assetInFlight.clear();
}

export interface ResolveAssetOptions {
  repo: string;
  /** `v18.12.6`，或 `latest`（更新器没有 check 目标时用）。 */
  tag: string;
  assetName: string;
  fetchImpl?: FetchImpl;
  /** 测试用：跳过缓存。 */
  noCache?: boolean;
}

interface GithubRelease {
  tag_name?: unknown;
  assets?: Array<{ name?: unknown; size?: unknown; digest?: unknown; browser_download_url?: unknown }>;
}

async function fetchRelease(repo: string, tag: string, fetchImpl: FetchImpl): Promise<GithubRelease> {
  const path = tag === 'latest' ? 'latest' : `tags/${encodeURIComponent(tag)}`;
  const res = await fetchImpl(`${GITHUB_API}/repos/${repo}/releases/${path}`, {
    headers: githubHeaders(),
    signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`GitHub release metadata HTTP ${res.status}`);
  return (await res.json()) as GithubRelease;
}

/** digest 缺失时的兜底：读同 release 的 SHA256SUMS.txt（官方资产，逐行 `<hex>  <name>`）。 */
async function digestFromSums(
  release: GithubRelease,
  assetName: string,
  fetchImpl: FetchImpl,
): Promise<string | undefined> {
  const sums = release.assets?.find((a) => a.name === 'SHA256SUMS.txt');
  if (!sums || typeof sums.browser_download_url !== 'string') return undefined;
  if (!isTrustedAssetUrl(sums.browser_download_url)) return undefined;
  const res = await fetchImpl(sums.browser_download_url, {
    headers: { 'user-agent': 'CyberSlots-engine-updater' },
    signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
  });
  if (!res.ok) return undefined;
  const text = await res.text();
  for (const line of text.split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
    const hex = m?.[1];
    if (hex && m?.[2] === assetName) return hex.toLowerCase();
  }
  return undefined;
}

/**
 * 不依赖 api.github.com 的资产解析（备用通道）。
 *
 * 为什么需要：release 资产 URL 是**确定性**的
 * （`https://github.com/<repo>/releases/download/<tag>/<asset>`），而 api.github.com
 * 在部分网络下会被限流/阻断 —— 一旦元数据拿不到，整个续传兜底就失效，用户又回到
 * 「15 分钟必被杀」的老路。这里只用 github.com 本体：
 *   · `Range: bytes=0-0` 读 `content-range` 拿总字节数；
 *   · 同 release 的 `SHA256SUMS.txt` 拿 digest（官方发布的校验清单）。
 * 拿不到 digest 仍然拒绝下载（完整性校验不能省）。
 */
async function resolveAssetWithoutApi(
  repo: string,
  tag: string,
  assetName: string,
  fetchImpl: FetchImpl,
): Promise<ReleaseAsset> {
  let tagName = tag;
  if (tag === 'latest') {
    const latestRes = await fetchImpl(`https://github.com/${repo}/releases/latest`, {
      method: 'HEAD',
      redirect: 'follow',
      signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
    });
    const m = /\/releases\/tag\/([^/?#]+)/.exec(latestRes.url);
    if (!m?.[1]) throw new Error('cannot resolve the latest release tag');
    tagName = decodeURIComponent(m[1]);
  }
  const base = `https://github.com/${repo}/releases/download/${encodeURIComponent(tagName)}`;
  const url = `${base}/${encodeURIComponent(assetName)}`;

  const head = await fetchImpl(url, {
    headers: { range: 'bytes=0-0', 'user-agent': 'CyberSlots-engine-updater' },
    redirect: 'follow',
    signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
  });
  if (!head.ok) throw new Error(`release asset probe HTTP ${head.status}`);
  const contentRange = head.headers.get('content-range');
  const totalFromRange = Number(/\/(\d+)\s*$/.exec(contentRange ?? '')?.[1] ?? 0);
  // 206 的 content-length 是**区间长度**，不能当总大小；只有 200 才能用。
  const total =
    totalFromRange || (head.status === 200 ? Number(head.headers.get('content-length') ?? 0) : 0);
  try {
    await head.body?.cancel();
  } catch {
    /* 已关闭 */
  }
  if (!Number.isSafeInteger(total) || total <= 0) throw new Error('release asset has an invalid size');

  const sumsRes = await fetchImpl(`${base}/SHA256SUMS.txt`, {
    headers: { 'user-agent': 'CyberSlots-engine-updater' },
    redirect: 'follow',
    signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
  });
  if (!sumsRes.ok) throw new Error('release asset has no sha256 digest');
  const sums = await sumsRes.text();
  let digest: string | undefined;
  for (const line of sums.split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
    const hex = m?.[1];
    if (hex && m?.[2] === assetName) {
      digest = hex.toLowerCase();
      break;
    }
  }
  if (!digest) throw new Error('release asset has no sha256 digest');
  return { url, size: total, digest, version: tagName.replace(/^v/i, ''), name: assetName };
}

/**
 * 解析 release 资产：优先用 GitHub 元数据里的 `digest`（与厂商更新器同一真源），
 * 缺失时回退 `SHA256SUMS.txt`。两者都拿不到就**拒绝下载** —— 没有 digest 的
 * 「可执行文件直连下载」等于放弃完整性校验，不能做。
 */
export async function resolveReleaseAsset(opts: ResolveAssetOptions): Promise<ReleaseAsset> {
  const fetchImpl = opts.fetchImpl ?? (await defaultFetch());
  const key = `${opts.repo}|${opts.tag}|${opts.assetName}`;
  if (!opts.noCache) {
    const cached = assetCache.get(key);
    if (cached?.value && cached.at && Date.now() - cached.at < ASSET_TTL_MS) {
      return Promise.resolve(cached.value);
    }
    const running = assetInFlight.get(key);
    if (running) return running;
  }
  const generation = assetGeneration;
  const p = (async (): Promise<ReleaseAsset> => {
    let release: GithubRelease;
    try {
      release = await fetchRelease(opts.repo, opts.tag, fetchImpl);
    } catch (err) {
      // api.github.com 限流/被阻断：退回 github.com 本体的确定性 URL + SHA256SUMS。
      log.warn('engine.update', 'GitHub release metadata unavailable; using direct asset lookup', { repo: opts.repo }, err);
      return resolveAssetWithoutApi(opts.repo, opts.tag, opts.assetName, fetchImpl);
    }
    const asset = release.assets?.find((a) => a.name === opts.assetName);
    if (!asset) throw new Error(`release ${opts.tag} has no asset ${opts.assetName}`);
    const url = typeof asset.browser_download_url === 'string' ? asset.browser_download_url : '';
    if (!isTrustedAssetUrl(url)) throw new Error('release asset URL is not a trusted GitHub host');
    const size = typeof asset.size === 'number' ? asset.size : 0;
    if (!Number.isSafeInteger(size) || size <= 0) throw new Error('release asset has an invalid size');
    const digest = parseDigest(asset.digest) ?? (await digestFromSums(release, opts.assetName, fetchImpl));
    if (!digest) throw new Error('release asset has no sha256 digest');
    const tagName = typeof release.tag_name === 'string' ? release.tag_name : opts.tag;
    const value: ReleaseAsset = {
      url,
      size,
      digest,
      version: tagName.replace(/^v/i, ''),
      name: opts.assetName,
    };
    if (!opts.noCache && generation === assetGeneration) {
      assetCache.set(key, { value, at: Date.now() });
    }
    return value;
  })().finally(() => {
    if (assetInFlight.get(key) === p) assetInFlight.delete(key);
  });
  if (!opts.noCache) assetInFlight.set(key, p);
  return p;
}

// ------------------------------------------------------------- 测速

export interface SpeedProbeResult {
  bytesPerSec: number;
  sampleBytes: number;
}

/**
 * 小样本测速：只取 512 KiB，测「首字节之后」的吞吐（排除 TTFB），用于判断
 * 「更新器自带的 15 分钟上限是否来得及」。失败返回 undefined（调用方回退更新器）。
 *
 * 为什么要测：慢网下先跑一遍更新器 = 白等 15 分钟再回退；测速只花 1~3 秒。
 */
export async function probeDownloadSpeed(
  asset: ReleaseAsset,
  opts: { fetchImpl?: FetchImpl; timeoutMs?: number } = {},
): Promise<SpeedProbeResult | undefined> {
  const fetchImpl = opts.fetchImpl ?? (await defaultFetch());
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 10_000);
  timer.unref?.();
  // 样本变量放在 try 外：超时/中断时已收到的字节仍然是**有效下界**，
  // 不能因为「没测满 512KiB」就丢掉 —— 极慢链路（<52KB/s）恰恰最需要直连。
  let got = 0;
  let firstByteAt = 0;
  const sampled = (): SpeedProbeResult | undefined => {
    if (got <= 0 || !firstByteAt) return undefined;
    const elapsedSec = Math.max((Date.now() - firstByteAt) / 1000, 0.25);
    return { bytesPerSec: got / elapsedSec, sampleBytes: got };
  };
  try {
    const res = await fetchImpl(asset.url, {
      headers: { range: `bytes=0-${SPEED_PROBE_BYTES - 1}`, 'user-agent': 'CyberSlots-engine-updater' },
      redirect: 'follow',
      signal: ctrl.signal,
    });
    if (!res.ok || !res.body) return undefined;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      if (!firstByteAt) firstByteAt = Date.now();
      got += value.byteLength;
      if (got >= SPEED_PROBE_BYTES) break;
    }
    // 提前结束剩余 body（不把整包下完）。
    try {
      await reader.cancel();
    } catch {
      /* 已关闭 */
    }
    return sampled();
  } catch {
    // 超时/连接中断：用已收字节算速度（下界），让调用方仍能判断「更新器来不及」。
    return sampled();
  } finally {
    clearTimeout(timer);
    ctrl.abort();
  }
}

// ----------------------------------------------------------- 续传下载

export function partPathFor(targetPath: string, version: string): string {
  const safe = version.replace(/[^\w.-]+/g, '_') || 'latest';
  return `${targetPath}.${safe}.part`;
}

export function backupPathFor(targetPath: string, fromVersion: string | undefined): string {
  const safe = (fromVersion ?? 'previous').replace(/[^\w.-]+/g, '_');
  return `${targetPath}.${safe}.bak`;
}

/** 接受裸 hex 或 `sha256:<hex>`；比较前统一成小写裸 hex。 */
function normalizeDigest(raw: string): string {
  return raw.trim().replace(/^sha256:/i, '').toLowerCase();
}

function abortError(): Error {
  const err = new Error('download aborted');
  err.name = 'AbortError';
  return err;
}

/** 把已落盘的前缀喂进一个 SHA-256 上下文（续传时不能只算 hex 字符串）。 */
async function seedHashWithPrefix(path: string, bytes: number): Promise<Hash> {
  const hash = createHash('sha256');
  if (bytes <= 0) return hash;
  const rs = createReadStream(path, { start: 0, end: bytes - 1 });
  try {
    for await (const chunk of rs) hash.update(chunk as Buffer);
  } finally {
    rs.destroy();
  }
  return hash;
}

function removeQuietly(path: string): boolean {
  try {
    rmSync(path, { force: true });
    return !existsSync(path);
  } catch {
    return false;
  }
}

/**
 * 下载（或续传）资产到 `partPath`，完成后校验字节数与 SHA-256。
 *
 * 续传语义：
 *   · 分片已存在 → `Range: bytes=<have>-`，并把已有前缀先喂进哈希；
 *   · 服务端忽略 Range（200）→ 清空分片从头写；
 *   · 分片比资产还大 / 416 → 清空重来；
 *   · 用户取消 → **保留分片**（下次接着下）；
 *   · digest 不匹配 → 删除分片并报错（坏分片不能留着反复失败）。
 */
export async function downloadWithResume(opts: DownloadOptions): Promise<DownloadResult> {
  const fetchImpl = opts.fetchImpl ?? (await defaultFetch());
  const { asset, partPath, signal } = opts;

  let have = 0;
  try {
    if (existsSync(partPath)) have = statSync(partPath).size;
  } catch {
    have = 0;
  }
  if (have > asset.size) {
    removeQuietly(partPath);
    have = 0;
  }
  let resumedFrom = have;
  const expectedDigest = normalizeDigest(asset.digest);

  // 分片已完整：只做校验（上次下载成功但替换失败时走这里）。
  if (have === asset.size) {
    const digest = (await seedHashWithPrefix(partPath, have)).digest('hex');
    if (digest !== expectedDigest) {
      removeQuietly(partPath);
      throw new Error('downloaded file digest mismatch');
    }
    opts.onProgress?.({ receivedBytes: have, totalBytes: asset.size, bytesPerSec: 0, resumedFrom });
    return { receivedBytes: have, totalBytes: asset.size, resumedFrom };
  }

  let hash = have > 0 ? await seedHashWithPrefix(partPath, have) : createHash('sha256');

  if (signal?.aborted) throw abortError();

  // 双看门狗：用户取消 / 停滞 / 60 分钟硬上限，全部汇到一个 AbortController。
  // 停滞看门狗按「收到新字节」续命 —— 慢网下每块之间可能隔好几秒，不能用固定超时。
  const ctrl = new AbortController();
  const stallMs = opts.stallTimeoutMs ?? 90_000;
  let stalled = false;
  let stallTimer: NodeJS.Timeout | undefined;
  const bumpStall = (): void => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      stalled = true;
      ctrl.abort();
    }, stallMs);
    stallTimer.unref?.();
  };
  const onUserAbort = (): void => ctrl.abort();
  signal?.addEventListener('abort', onUserAbort, { once: true });
  let hardFired = false;
  const hardTimer = setTimeout(() => {
    hardFired = true;
    ctrl.abort();
  }, 60 * 60_000);
  hardTimer.unref?.();
  bumpStall();

  try {
    const res = await fetchImpl(asset.url, {
      headers: {
        ...(have > 0 ? { range: `bytes=${have}-` } : {}),
        'user-agent': 'CyberSlots-engine-updater',
      },
      redirect: 'follow',
      signal: ctrl.signal,
    });

    // 跟随重定向后必须仍在 GitHub 域内（防止 release 资产被改写成任意下载源）。
    // 本地/自建源（单测、镜像）不做这条约束 —— 它们的资产 URL 本来就不在 GitHub 域。
    if (isTrustedAssetUrl(asset.url) && res.url && !isTrustedAssetUrl(res.url)) {
      try {
        await res.body?.cancel();
      } catch {
        /* 已关闭 */
      }
      throw new Error('download redirected to an untrusted host');
    }
    if (res.status === 416 && opts._retried416) {
      throw new Error('download failed: HTTP 416 persisted after one full retry');
    }
    if (res.status === 416 && have > 0) {
      // 分片与服务端不一致（例如资产被重新发布）：确认清掉后只重来一次。
      try {
        await res.body?.cancel();
      } catch {
        /* 已关闭 */
      }
      if (opts._retried416) throw new Error('download failed: HTTP 416 persisted after one full retry');
      if (!removeQuietly(partPath)) throw new Error('download failed: cannot remove stale partial file before retrying HTTP 416');
      return downloadWithResume({ ...opts, signal, _retried416: true });
    }
    if (!res.ok || !res.body) {
      try {
        await res.body?.cancel();
      } catch {
        /* 已关闭 */
      }
      throw new Error(`download failed: HTTP ${res.status} ${res.statusText}`);
    }

    // 206 必须落在请求的起点、总长必须等于资产：错位 206 会污染分片
    // （旧前缀 + 从 0 开始的片段），digest 失败后还要再全量下一轮。
    if (have > 0 && res.status === 206) {
      const contentRange = (res.headers.get('content-range') ?? '').trim();
      const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(contentRange);
      const start = m ? Number(m[1]) : Number.NaN;
      const total = m && m[3] !== '*' ? Number(m[3]) : undefined;
      if (!m || start !== have || (total !== undefined && total !== asset.size)) {
        try {
          await res.body.cancel();
        } catch {
          /* 已关闭 */
        }
        removeQuietly(partPath);
        if (!opts._retried) return downloadWithResume({ ...opts, _retried: true });
        throw new Error('download resumed at an unexpected offset; partial file discarded');
      }
    }

    // 服务端忽略 Range：返回 200 + 整包，必须从头写（否则会把整包追加到旧分片后面）。
    if (have > 0 && res.status === 200) {
      have = 0;
      resumedFrom = 0;
      hash = createHash('sha256');
    }

    let received = have;
    const startedAt = Date.now();
    const samples: Array<{ t: number; bytes: number }> = [{ t: startedAt, bytes: received }];
    let lastEmit = 0;

    const currentBps = (now: number): number => {
      samples.push({ t: now, bytes: received });
      const head = samples[0] ?? { t: now, bytes: received };
      while (samples.length > 2 && now - head.t > 3_000) samples.shift();
      const first = samples[0] ?? { t: now, bytes: received };
      const dt = (now - first.t) / 1000;
      return dt > 0.2 ? Math.max(0, (received - first.bytes) / dt) : 0;
    };
    const emit = (force: boolean): void => {
      const now = Date.now();
      if (!force && now - lastEmit < PROGRESS_THROTTLE_MS) return;
      lastEmit = now;
      opts.onProgress?.({
        receivedBytes: received,
        totalBytes: asset.size,
        bytesPerSec: currentBps(now),
        resumedFrom,
      });
    };
    emit(true);

    const ws = createWriteStream(partPath, { flags: have > 0 ? 'a' : 'w', mode: 0o600 });
    // 必须挂 error 监听：abort 时 destroy 与在途 write 竞争，Node 会把
    // `Cannot call write after a stream was destroyed` 抛成未捕获异常。
    let wsError: Error | undefined;
    ws.on('error', (err) => {
      wsError = err;
    });
    try {
      // 用 reader 而不是 `for await`：electron.net.fetch 的 body 是 Web ReadableStream，
      // 显式 reader 在 Node/Electron 两种运行时都稳。
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value?.byteLength) continue;
        if (signal?.aborted) throw abortError();
        const buf = Buffer.from(value);
        hash.update(buf);
        received += buf.length;
        if (received > asset.size) throw new Error('downloaded binary exceeds the expected size');
        if (!ws.write(buf)) await once(ws, 'drain');
        bumpStall();
        emit(false);
      }
      ws.end();
      await once(ws, 'close');
      if (wsError) throw wsError;
    } catch (err) {
      ws.destroy();
      // 用户取消/网络中断：分片保留，供下次续传 —— 已落盘的字节仍然有效，
      // 重试时从断点继续比从零开始好。
      throw err;
    }

    if (received !== asset.size) {
      throw new Error(`downloaded binary size mismatch: expected ${asset.size}, received ${received}`);
    }
    const digest = hash.digest('hex');
    if (digest !== expectedDigest) {
      removeQuietly(partPath);
      throw new Error(`downloaded binary digest mismatch: expected ${asset.digest}, received ${digest}`);
    }
    emit(true);
    log.info('engine.update', 'resumable download verified', {
      bytes: received,
      resumedFrom,
      asset: asset.name,
    });
    return { receivedBytes: received, totalBytes: asset.size, resumedFrom };
  } catch (err) {
    if (signal?.aborted) throw abortError();
    if (stalled) throw new Error(`download stalled (no data for ${Math.round(stallMs / 1000)}s)`);
    if (hardFired) throw new Error('download exceeded the 60-minute hard limit');
    throw err;
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    clearTimeout(hardTimer);
    signal?.removeEventListener('abort', onUserAbort);
    // 释放可能仍在读的响应体（错误早退时尤其重要）。
    ctrl.abort();
  }
}

// ------------------------------------------------------------- 安装

export interface InstallBinaryOptions {
  targetPath: string;
  partPath: string;
  backupPath: string;
  /** 替换后自检（跑 `--version` 等）；返回 false 触发回滚。 */
  verify?: (targetPath: string) => Promise<boolean>;
}

export async function moveFileWithRetry(from: string, to: string, attempts = 12): Promise<void> {
  const retryable = /^(EBUSY|EPERM|EACCES|EAGAIN)$/;
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (code === 'EXDEV') {
        const staged = join(dirname(to), `.${basename(to)}.exdev-${process.pid}-${Date.now()}.tmp`);
        try {
          try {
            copyFileSync(from, staged, fsConstants.COPYFILE_FICLONE);
          } catch {
            copyFileSync(from, staged);
          }
          renameSync(staged, to);
          removeQuietly(from);
          return;
        } catch (exdevErr) {
          removeQuietly(staged);
          lastErr = exdevErr;
          break;
        }
      }
      // 只重试「句柄被短暂占用」；ENOENT/EXDEV 之类重试也不会变好。
      if (!retryable.test(code) || i === attempts - 1) break;
      // Windows 上杀毒/索引器会短暂持有刚写盘的 exe：退避重试（最长约 16s，
      // 覆盖「设置页检查更新」等并发探测短暂占用 exe 的窗口）。
      await new Promise((r) => setTimeout(r, 300 * (i + 1)));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

function createBackupCloneOrLink(targetPath: string, backupPath: string): void {
  if (process.platform === 'darwin') {
    try {
      // COPYFILE_FICLONE_FORCE performs O(1) zero-copy clone on APFS and immediately throws
      // ENOTSUP on non-APFS volumes so we fall back to O(1) hard link instead of blocking on a full copy.
      copyFileSync(targetPath, backupPath, fsConstants.COPYFILE_FICLONE_FORCE);
      return;
    } catch {
      /* fall back to hard link / plain copy */
    }
  }
  try {
    linkSync(targetPath, backupPath);
  } catch (linkErr) {
    try {
      copyFileSync(targetPath, backupPath);
    } catch (copyErr) {
      throw new Error(
        `failed to back up the current binary (${backupPath}): ${
          copyErr instanceof Error ? copyErr.message : String(copyErr)
        } (hard link failed: ${linkErr instanceof Error ? linkErr.message : String(linkErr)})`,
      );
    }
  }
}

/**
 * 用已校验的分片替换目标二进制：旧文件先改名备份 → 分片改名就位 → 自检。
 * 任一步失败都回滚到旧文件，绝不留下「装了一半」的 exe。
 * 返回实际落盘的备份路径（含时间戳防碰撞后缀），供调用方持久化回退记录。
 */
export async function installDownloadedBinary(opts: InstallBinaryOptions): Promise<{ backupPath?: string }> {
  const { targetPath, partPath } = opts;
  const hadTarget = existsSync(targetPath);
  // 备份名已被占用（例如用户手动留的 `omp.exe.18.2.8.bak`）时换一个带时间戳的名字，
  // **绝不覆盖**既有备份 —— 那是用户/上一次升级的回滚依据。
  const backupPath = existsSync(opts.backupPath) ? `${opts.backupPath}.${Date.now()}` : opts.backupPath;
  if (hadTarget) {
    createBackupCloneOrLink(targetPath, backupPath);
  }
  // 关键状态：rename 是否真的把新文件换到了 target 上。
  // 没有它就无法区分「替换失败（part 仍是新文件）」与「替换成功但自检失败」，
  // 会把 214MB 已校验分片误删。
  let replaced = false;
  try {
    // 目标仍存在时 rename 是原子替换（POSIX rename / Windows MOVEFILE_REPLACE_EXISTING）。
    await moveFileWithRetry(partPath, targetPath);
    replaced = true;
    if (process.platform !== 'win32') {
      try {
        chmodSync(targetPath, 0o755);
      } catch {
        /* 权限位失败不阻断（多数文件系统默认即可执行） */
      }
    }
    if (opts.verify && !(await opts.verify(targetPath))) {
      throw new Error('installed binary failed verification');
    }
    log.info('engine.update', 'binary replaced from verified download', { targetPath, backupPath });
    pruneTimestampedBackups(targetPath, 2);
    return { ...(hadTarget ? { backupPath } : {}) };
  } catch (err) {
    if (!replaced) {
      // 替换根本没发生：target 还是旧 exe、part 还是**已校验的新文件**。
      // 只清掉冗余备份，绝不能动 part —— 那是下次「继续下载」的 214MB 起点。
      removeQuietly(backupPath);
      throw err;
    }
    // 把已校验的新文件退回分片而不是删掉：一次环境性失败（杀毒占用、自检超时）
    // 不该让用户重下 214MB —— 下次点「继续下载」可直接重装。
    let partRestoreError: unknown;
    if (existsSync(targetPath)) {
      try {
        // 分片名若还在（理论上不会），先清掉再退回，避免 rename 目标已存在。
        if (existsSync(partPath)) removeQuietly(partPath);
        await moveFileWithRetry(targetPath, partPath);
      } catch (restorePartErr) {
        partRestoreError = restorePartErr;
        removeQuietly(targetPath);
      }
    }
    if (hadTarget && existsSync(backupPath)) {
      try {
        await moveFileWithRetry(backupPath, targetPath);
      } catch (restoreErr) {
        // 回滚失败必须让用户知道旧文件在哪 —— 只落日志等于「CLI 可能已经没了」。
        log.error('engine.update', 'binary rollback failed', { targetPath, backupPath }, restoreErr);
        throw new Error(
          `failed to roll back ${targetPath}; the previous binary is at ${backupPath}: ${
            restoreErr instanceof Error ? restoreErr.message : String(restoreErr)
          }`,
        );
      }
    }
    if (partRestoreError) {
      throw new Error(
        `failed to keep the downloaded file for retry (${partPath}): ${
          partRestoreError instanceof Error ? partRestoreError.message : String(partRestoreError)
        }`,
      );
    }
    throw err;
  }
}

/** 只清理**本模块创建的**带时间戳备份（`<target>.<ver>.bak.<ts>`），保留最新 N 个。
 *  用户手工保留的 `<target>.<ver>.bak`（无时间戳）一律不动。 */
export function pruneTimestampedBackups(targetPath: string, keep: number): void {
  const dir = dirname(targetPath);
  const name = basename(targetPath);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  const ours = entries
    .filter((entry) => entry.startsWith(`${name}.`) && /\.bak\.\d+$/.test(entry))
    .map((entry) => {
      const path = join(dir, entry);
      try {
        return { path, at: statSync(path).mtimeMs };
      } catch {
        return undefined;
      }
    })
    .filter((x): x is { path: string; at: number } => x !== undefined)
    .sort((a, b) => b.at - a.at);
  for (const old of ours.slice(keep)) removeQuietly(old.path);
}

// --------------------------------------------------------- 残留清理

/**
 * 列出升级器/本模块可能留下的临时文件：`<target>.*.new`（厂商更新器）、
 * `<target>.new`（旧版固定名）、`<target>.*.part`（本模块）。
 *
 * 只按「目标文件名 + 后缀」匹配，不碰同目录的其它文件。
 */
export function listUpdateArtifacts(targetPath: string): string[] {
  const dir = dirname(targetPath);
  const name = basename(targetPath);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries
    .filter((entry) => {
      // legacy 固定名：<target>.new
      if (entry === `${name}.new`) return true;
      if (!entry.startsWith(`${name}.`)) return false;
      const suffix = entry.endsWith('.part') ? '.part' : entry.endsWith('.new') ? '.new' : '';
      if (!suffix) return false;
      // 中间段必须是「版本号 / 时间戳」形状（以数字开头）：避免误删用户自己命名的
      // `<target>.backup.new` 之类文件。
      const middle = entry.slice(name.length + 1, entry.length - suffix.length);
      return /^\d[\w.-]*$/.test(middle);
    })
    .map((entry) => join(dir, entry));
}

/** 删除指定残留（不存在则忽略）。 */
export function removeUpdateArtifacts(paths: readonly string[]): void {
  for (const p of paths) removeQuietly(p);
}

/**
 * 从厂商更新器遗留的临时文件里挑一个可接管的续传起点。
 *
 * 只在「更新器被杀/退出、文件仍在」时调用：取最大的 `.new`，且必须是本次升级
 * 窗口内写过的（避免把上个月某个失败尝试的残片当成有效前缀）。真正的正确性
 * 仍由最终 SHA-256 兜底 —— 接错了只会多下一次，不会装错。
 */
export function adoptVendorTemp(
  targetPath: string,
  sinceMs: number,
  maxBytes?: number,
): string | undefined {
  let best: { path: string; at: number } | undefined;
  for (const p of listUpdateArtifacts(targetPath)) {
    if (!p.endsWith('.new')) continue;
    try {
      const st = statSync(p);
      if (!st.isFile() || st.size <= 0) continue;
      // 只接管本次窗口内写过的文件；跨版本的陈旧残片由 24h stale 清理兜底。
      if (st.mtimeMs < sinceMs - 1_000) continue;
      if (maxBytes !== undefined && st.size > maxBytes) continue;
      // 取**最新**而不是最大：同一窗口内若有多个，最新那个才是正在写的。
      if (!best || st.mtimeMs > best.at) best = { path: p, at: st.mtimeMs };
    } catch {
      /* 并发删除 */
    }
  }
  return best?.path;
}
