/**
 * appUpdate — 桌面端「应用自身新版本」的共享纯逻辑（零依赖，主进程与渲染层都可 import）。
 *
 * 范围：版本号比较、GitHub release 载荷校验、资产按平台 / 架构归类、更新说明清洗、
 * 状态派生与落盘快照消毒。主进程 `AppUpdateService` 是唯一权威（网络 / 定时 / 落盘），
 * 渲染层只消费 `AppUpdateState`；但「有没有新版」「该推荐哪个包」「公告卡该不该弹」
 * 是纯判据，两端各写一份必然漂移，所以全部收在这里。
 *
 * 安全口径：release 载荷来自 GitHub API（仓库所有者可控），一律按不可信输入处理 ——
 * URL 必须 https + GitHub 域；原始 HTML 永不解析（见 `cleanReleaseNotes`）。
 */

/** 公告卡「稍后提醒」的静默时长。 */
export const APP_UPDATE_SNOOZE_MS = 24 * 60 * 60 * 1000;
/** 更新说明落盘 / 推送的长度上限（GitHub body 偶有超长的自动生成内容）。 */
export const APP_UPDATE_NOTES_MAX = 64 * 1024;

/** 单个可下载资产（只保留展示与校验需要的字段）。 */
export interface AppUpdateAsset {
  name: string;
  /** 资产下载地址（已过 `isTrustedReleaseUrl`）。 */
  url: string;
  size: number;
  /** `sha256:<64 hex>`；上游未提供时为 null。 */
  digest: string | null;
}

/** 一个已发布版本（裁剪后的 release 快照）。 */
export interface AppUpdateRelease {
  /** 去 `v` 前缀后的版本号。 */
  version: string;
  /** 原始 tag。 */
  tag: string;
  /** 发布页地址（已过 `isTrustedReleaseUrl`）。 */
  htmlUrl: string;
  publishedAt: string | null;
  /** 更新说明原文（未清洗；渲染前必须经 `cleanReleaseNotes`）。 */
  body: string;
  assets: AppUpdateAsset[];
}

/** 检查失败的结构化原因（文案由渲染层 i18n 决定，主进程不回传任何用户可见字符串）。 */
export type AppUpdateErrorCode = 'offline' | 'rateLimited' | 'http' | 'invalidResponse' | 'unknown';

export type AppUpdateStatus = 'idle' | 'checking' | 'available' | 'upToDate' | 'error';

export type AppUpdateAssetKind = 'exe' | 'zip' | 'dmg' | 'appimage' | 'deb' | 'targz';

/** 宿主平台信息（资产归类用）。 */
export interface AppUpdateHost {
  /** `process.platform`（win32 / darwin / linux / 其它）。 */
  platform: string;
  /** `process.arch`。 */
  arch: string;
  /** Apple Silicon 上经 Rosetta 2 转译运行（此时 `arch` 报 x64，真架构是 arm64）。 */
  translated: boolean;
}

/** 渲染层消费的完整状态（主进程每次变更全量推送）。 */
export interface AppUpdateState {
  status: AppUpdateStatus;
  currentVersion: string;
  /** 最近一次成功取得的 release；从未取得为 null。 */
  release: AppUpdateRelease | null;
  /** release 来自 302 回退（只有版本号，无说明与资产）。 */
  degraded: boolean;
  /** 公告卡是否应展示。 */
  cardVisible: boolean;
  autoCheck: boolean;
  lastCheckedAt: number | null;
  /** 最近一次检查是否手动触发。 */
  manual: boolean;
  /** 最近一次**手动**检查的失败原因；后台失败恒为 null（静默）。 */
  error: AppUpdateErrorCode | null;
  skippedVersion: string | null;
  snoozedUntil: number | null;
  host: AppUpdateHost;
}

// ---------------------------------------------------------------- 版本号

/** 去首尾空白与 `v` 前缀。 */
export function normalizeVersion(raw: string): string {
  return raw.trim().replace(/^v/i, '');
}

interface ParsedSemver {
  core: [number, number, number];
  pre: string | null;
}

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function parseSemver(raw: string): ParsedSemver | null {
  const m = SEMVER_RE.exec(normalizeVersion(raw));
  if (!m) return null;
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ?? null };
}

/** 预发布段比较（semver 2.0）：数字标识 < 字母标识；字段少者更小；无预发布 > 有预发布。 */
function comparePrerelease(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const as = a.split('.');
  const bs = b.split('.');
  const n = Math.max(as.length, bs.length);
  for (let i = 0; i < n; i++) {
    const x = as[i];
    const y = bs[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d > 0 ? 1 : -1;
      continue;
    }
    if (xn !== yn) return xn ? -1 : 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * semver 比较：a > b → 1，a < b → -1，相等 → 0；任一侧不可解析 → null。
 * 调用方对 null 一律按「不构成更新」处理（宁可漏报，不可谎报）。
 */
export function compareVersions(a: string, b: string): number | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  const [aMajor, aMinor, aPatch] = pa.core;
  const [bMajor, bMinor, bPatch] = pb.core;
  if (aMajor !== bMajor) return aMajor > bMajor ? 1 : -1;
  if (aMinor !== bMinor) return aMinor > bMinor ? 1 : -1;
  if (aPatch !== bPatch) return aPatch > bPatch ? 1 : -1;
  return comparePrerelease(pa.pre, pb.pre);
}

/** 远端版本是否严格新于本地版本（只看版本号，不看时间戳 —— 用户机器时钟不可信）。 */
export function isNewerVersion(remote: string, local: string): boolean {
  const c = compareVersions(remote, local);
  return c !== null && c > 0;
}

// ---------------------------------------------------------------- URL 信任

/**
 * 只认 GitHub 的 https 域（防元数据被篡改成任意下载源 / 任意 scheme）。
 * 与主进程引擎下载器的 `isTrustedAssetUrl` 同口径（该模块带 electron 依赖，进不了 shared）。
 */
export function isTrustedReleaseUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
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

/** 某个 tag 的发布页地址（构造值，恒可信）。 */
export function releasePageUrl(repo: string, tag: string): string {
  return `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`;
}

// ---------------------------------------------------------------- release 载荷

function sanitizeAsset(raw: unknown): AppUpdateAsset | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const name = typeof r.name === 'string' ? r.name.trim() : '';
  if (!name || name.length > 200) return null;
  if (!isTrustedReleaseUrl(r.url)) return null;
  const size = typeof r.size === 'number' && Number.isFinite(r.size) && r.size >= 0 ? r.size : 0;
  const digest = typeof r.digest === 'string' && /^sha256:[0-9a-f]{64}$/i.test(r.digest) ? r.digest : null;
  return { name, url: r.url, size, digest };
}

/** 消毒已落盘 / 已解析的 release 快照（字段缺失或不可信即降级，不抛）。 */
export function sanitizeAppUpdateRelease(raw: unknown): AppUpdateRelease | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const version = typeof r.version === 'string' ? normalizeVersion(r.version) : '';
  if (!version || version.length > 64) return null;
  const tag = typeof r.tag === 'string' && r.tag.trim() ? r.tag.trim() : `v${version}`;
  const htmlUrl = isTrustedReleaseUrl(r.htmlUrl) ? r.htmlUrl : '';
  const body = typeof r.body === 'string' ? r.body.slice(0, APP_UPDATE_NOTES_MAX) : '';
  const publishedAt = typeof r.publishedAt === 'string' ? r.publishedAt : null;
  const assets: AppUpdateAsset[] = [];
  if (Array.isArray(r.assets)) {
    for (const item of r.assets) {
      const asset = sanitizeAsset(item);
      if (asset) assets.push(asset);
    }
  }
  return { version, tag, htmlUrl, publishedAt, body, assets };
}

/**
 * 解析 GitHub `releases/latest` 响应。草稿 / 预发布 / 无合法 tag 一律返回 null
 * （`releases/latest` 本就不含这两类，这里是纵深防御）。
 */
export function parseGitHubRelease(json: unknown, repo: string): AppUpdateRelease | null {
  if (!json || typeof json !== 'object') return null;
  const r = json as Record<string, unknown>;
  if (r.draft === true || r.prerelease === true) return null;
  const tag = typeof r.tag_name === 'string' ? r.tag_name.trim() : '';
  const version = normalizeVersion(tag);
  if (!version || version.length > 64) return null;
  const release = sanitizeAppUpdateRelease({
    version,
    tag,
    htmlUrl: isTrustedReleaseUrl(r.html_url) ? r.html_url : releasePageUrl(repo, tag),
    publishedAt: r.published_at,
    body: r.body,
    assets: Array.isArray(r.assets)
      ? r.assets.map((item) => {
          const a = (item ?? {}) as Record<string, unknown>;
          return { name: a.name, url: a.browser_download_url, size: a.size, digest: a.digest };
        })
      : [],
  });
  return release;
}

/** 302 回退拿到的「只有版本号」的降级快照（无更新说明、无资产）。 */
export function degradedRelease(repo: string, tag: string): AppUpdateRelease {
  const version = normalizeVersion(tag);
  return { version, tag, htmlUrl: releasePageUrl(repo, tag), publishedAt: null, body: '', assets: [] };
}

/**
 * 从 `github.com/<repo>/releases/latest` 的最终 URL 里取 tag。
 * 没有正式版时该地址会落到 `/releases`（无 `/tag/` 段）→ null，按失败处理。
 */
export function parseLatestTagRedirect(finalUrl: unknown): string | null {
  if (!isTrustedReleaseUrl(finalUrl)) return null;
  const m = /\/releases\/tag\/([^/?#]+)/.exec(finalUrl);
  if (!m?.[1]) return null;
  try {
    return decodeURIComponent(m[1]) || null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- 资产归类

export interface AppUpdateAssetEntry {
  asset: AppUpdateAsset;
  kind: AppUpdateAssetKind;
}

export interface AppUpdateAssetGroups {
  /** 当前平台 + 架构的安装包（按推荐度排序）。 */
  recommended: AppUpdateAssetEntry[];
  /** 其余安装包（其他平台 / 架构 / 无法解析的命名）。 */
  others: AppUpdateAssetEntry[];
}

/** 安装包后缀白名单：`.blockmap` / `latest*.yml` 等元数据与未知类型一律不展示。 */
function assetKind(name: string): AppUpdateAssetKind | null {
  if (/\.exe$/i.test(name)) return 'exe';
  if (/\.zip$/i.test(name)) return 'zip';
  if (/\.dmg$/i.test(name)) return 'dmg';
  if (/\.appimage$/i.test(name)) return 'appimage';
  if (/\.deb$/i.test(name)) return 'deb';
  if (/\.tar\.gz$/i.test(name)) return 'targz';
  return null;
}

/** 剥掉安装包后缀后的基名（资产命名解析只认基名，扩展名由 `assetKind` 单独判定）。 */
function assetBaseName(name: string): string {
  return name.replace(/\.(?:exe|zip|dmg|AppImage|deb|tar\.gz)$/i, '');
}

/** 解析 `<前缀>-(win|linux|mac)-<arch>[-<变体>]` 命名；命名不匹配返回 null。 */
function assetTarget(name: string): { os: string; arch: string } | null {
  const m = /-(win|linux|mac)-([A-Za-z0-9_]+)(?:-[A-Za-z0-9_]+)?$/.exec(assetBaseName(name));
  if (!m) return null;
  const token = m[1];
  const os = token === 'win' ? 'win32' : token === 'mac' ? 'darwin' : 'linux';
  return { os, arch: (m[2] ?? '').toLowerCase() };
}

/** 同一架构在不同打包器下的别名（electron-builder：deb=amd64 / AppImage=x86_64 / tar.gz=x64）。 */
const ARCH_ALIASES: Record<string, readonly string[]> = {
  x64: ['x64', 'x86_64', 'amd64'],
  arm64: ['arm64', 'aarch64'],
  ia32: ['ia32', 'x86', 'i386', 'i686'],
};

const KIND_RANK: Record<string, Partial<Record<AppUpdateAssetKind, number>>> = {
  win32: { exe: 0, zip: 1 },
  linux: { appimage: 0, deb: 1, targz: 2 },
  darwin: { dmg: 0, zip: 1 },
};

/**
 * 按宿主平台与架构把资产分成「推荐」与「其他」。
 * Rosetta 转译运行时以 arm64 为真架构（否则 Apple Silicon 会被锁在转译版）。
 */
export function classifyAssets(assets: readonly AppUpdateAsset[], host: AppUpdateHost): AppUpdateAssetGroups {
  // Rosetta 转译只改变 macOS 的推荐架构；Windows ARM64 上跑 x64 包时仍应推荐 x64
  // （本仓 Windows 当前只发布 x64，不能因 translated 把推荐列表清空）。
  const arch = host.platform === 'darwin' && host.translated ? 'arm64' : host.arch;
  const aliases = ARCH_ALIASES[arch] ?? [arch];
  const rank = KIND_RANK[host.platform] ?? {};
  const recommended: AppUpdateAssetEntry[] = [];
  const others: AppUpdateAssetEntry[] = [];
  for (const asset of assets) {
    const kind = assetKind(asset.name);
    if (!kind) continue;
    const entry: AppUpdateAssetEntry = { asset, kind };
    const target = assetTarget(asset.name);
    if (target && target.os === host.platform && aliases.includes(target.arch)) recommended.push(entry);
    else others.push(entry);
  }
  recommended.sort((a, b) => (rank[a.kind] ?? 9) - (rank[b.kind] ?? 9));
  return { recommended, others };
}

// ---------------------------------------------------------------- 更新说明清洗

const SCRIPT_STYLE_RE = /<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
/** `<br>` 换成换行（其余排版标签直接剥掉）。 */
const BR_RE = /<br\s*\/?>/gi;
/** 只剥已知的排版标签：`<https://…>` 这类尖括号自动链接不在名单内，不会被误删。 */
const PRESENTATION_TAG_RE =
  /<\/?(?:br|div|img|p|span|a|details|summary|hr|table|thead|tbody|tr|td|th|strong|em|b|i|u|code|pre|blockquote|ul|ol|li|h[1-6]|kbd|sub|sup|small|font|center|picture|source)\b[^>\n]*>/gi;
/** shields 徽章（嵌套的图片链接）整块删除：纯装饰，且是外图。 */
const BADGE_LINK_RE = /\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g;
const HEADING_RE = /^#{1,6}\s/;
const DOWNLOAD_SECTION_RE = /^#{1,6}\s*download based on your os\b/i;

/**
 * 把 GitHub release body 洗成可安全交给默认 Markdown 管线（不解析原始 HTML）的文本：
 * 去掉脚本 / 注释 / 排版标签、shields 徽章与「Download based on your OS」小节
 * （本程序自带按平台下载列表，重复且含外图）。
 */
export function cleanReleaseNotes(body: string): string {
  if (!body) return '';
  const text = body.replace(/\r\n?/g, '\n');
  // 代码围栏里的 `<br>` / `<div>` / `<script>` 是代码正文，不是 HTML：只在围栏外清洗。
  // 默认 Markdown 管线不解析原始 HTML，保留这些字面量不会引入执行面。
  let inFence = false;
  const sanitized = text
    .split(/(^\s{0,3}(?:```|~~~).*$)/m)
    .map((part) => {
      if (/^\s{0,3}(?:```|~~~)/.test(part)) {
        inFence = !inFence;
        return part;
      }
      if (inFence) return part;
      return part
        .replace(SCRIPT_STYLE_RE, '')
        .replace(HTML_COMMENT_RE, '')
        .replace(BR_RE, '\n')
        .replace(PRESENTATION_TAG_RE, '')
        .replace(BADGE_LINK_RE, '');
    })
    .join('');
  const out: string[] = [];
  let skipping = false;
  for (const line of sanitized.split('\n')) {
    if (HEADING_RE.test(line)) {
      skipping = DOWNLOAD_SECTION_RE.test(line);
      if (!skipping) out.push(line);
      continue;
    }
    if (skipping) {
      // 小节内只跳空行与表格行；遇到其它内容（如其后的 ChangeLog 链接）即结束跳过，避免误删。
      const trimmed = line.trim();
      if (trimmed === '' || trimmed.startsWith('|')) continue;
      skipping = false;
    }
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ---------------------------------------------------------------- 状态派生

/** 落盘在 `userData/app-update.json` 的持久态（用户偏好 + 检查缓存）。 */
export interface AppUpdatePersisted {
  autoCheck: boolean;
  /** 与 `snapshot` 同源的 ETag；快照被替换而无新 ETag 时必须置 null。 */
  etag: string | null;
  lastCheckedAt: number | null;
  skippedVersion: string | null;
  snoozedUntil: number | null;
  /** 公告卡已为该版本收起过（30 秒自动收起 / 手动关闭）；更高版本出现时自然失效。 */
  cardHiddenVersion: string | null;
  degraded: boolean;
  snapshot: AppUpdateRelease | null;
}

/** 只存在于内存的瞬态（不落盘）。 */
export interface AppUpdateTransient {
  checking: boolean;
  /** 最近一次检查是否手动触发。 */
  manual: boolean;
  /** 最近一次检查的失败原因（仅手动检查时对外可见）。 */
  error: AppUpdateErrorCode | null;
}

export function defaultAppUpdatePersisted(): AppUpdatePersisted {
  return {
    autoCheck: true,
    etag: null,
    lastCheckedAt: null,
    skippedVersion: null,
    snoozedUntil: null,
    cardHiddenVersion: null,
    degraded: false,
    snapshot: null,
  };
}

function finiteNumber(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : null;
}

function versionString(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = normalizeVersion(raw);
  return v && v.length <= 64 ? v : null;
}

/** 读盘消毒：任何字段缺失 / 类型不对都回落到默认，绝不抛（损坏文件由调用方留证）。 */
export function sanitizeAppUpdatePersisted(raw: unknown, now = Date.now()): AppUpdatePersisted {
  const d = defaultAppUpdatePersisted();
  if (!raw || typeof raw !== 'object') return d;
  const r = raw as Record<string, unknown>;
  const snoozedUntil = finiteNumber(r.snoozedUntil);
  return {
    autoCheck: typeof r.autoCheck === 'boolean' ? r.autoCheck : d.autoCheck,
    etag: typeof r.etag === 'string' && r.etag.length > 0 && r.etag.length <= 200 ? r.etag : null,
    lastCheckedAt: finiteNumber(r.lastCheckedAt),
    skippedVersion: versionString(r.skippedVersion),
    // 「稍后提醒」最长 24 小时：异常旧文件或时钟曾超前时，重启后最多再静默 24 小时，
    // 不能被一个畸大时间戳永久屏蔽（包括更高版本）。
    snoozedUntil: snoozedUntil === null ? null : Math.min(snoozedUntil, now + APP_UPDATE_SNOOZE_MS),
    cardHiddenVersion: versionString(r.cardHiddenVersion),
    degraded: r.degraded === true,
    snapshot: sanitizeAppUpdateRelease(r.snapshot),
  };
}

/**
 * 「当前是否有值得提示的新版本」的唯一判据（徽标 / 公告卡 / 关于页 / 详情弹窗共用）。
 * 跳过版本、版本号不可解析一律视为无更新。
 */
export function isAppUpdateAvailable(
  state: Pick<AppUpdateState, 'release' | 'currentVersion' | 'skippedVersion'>,
): boolean {
  const release = state.release;
  if (!release) return false;
  return isNewerVersion(release.version, state.currentVersion) && release.version !== state.skippedVersion;
}

/**
 * 由持久态 + 瞬态派生渲染层状态。优先级：检查中 > 有新版 > 手动失败 > 已检查 > 未检查。
 * 公告卡只在「自动检查发现新版」时弹：手动检查必然发生在关于页（那里已就地显示结果），
 * 详情弹窗打开时也不弹（避免叠在弹窗上）。
 */
export function deriveAppUpdateState(
  persisted: AppUpdatePersisted,
  transient: AppUpdateTransient,
  currentVersion: string,
  host: AppUpdateHost,
  now: number,
): AppUpdateState {
  const release = persisted.snapshot;
  const available = isAppUpdateAvailable({ release, currentVersion, skippedVersion: persisted.skippedVersion });
  const manualError = transient.manual ? transient.error : null;
  const status: AppUpdateStatus = transient.checking
    ? 'checking'
    : available
      ? 'available'
      : manualError
        ? 'error'
        : persisted.lastCheckedAt !== null
          ? 'upToDate'
          : 'idle';
  const snoozed = persisted.snoozedUntil !== null && now < persisted.snoozedUntil;
  const cardVisible =
    available &&
    !transient.checking &&
    !transient.manual &&
    !snoozed &&
    release !== null &&
    release.version !== persisted.cardHiddenVersion;
  return {
    status,
    currentVersion,
    release,
    degraded: persisted.degraded,
    cardVisible,
    autoCheck: persisted.autoCheck,
    lastCheckedAt: persisted.lastCheckedAt,
    manual: transient.manual,
    error: manualError,
    skippedVersion: persisted.skippedVersion,
    snoozedUntil: persisted.snoozedUntil,
    host,
  };
}
