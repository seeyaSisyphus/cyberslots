/**
 * HTML 预览安全管道（桌面主进程）。
 *
 * 背景：渲染层 CSP（`default-src 'self'`）会随 `srcdoc` / `blob:` 文档继承，
 * 内联 <script> 一律被挡；因此交互型 HTML 预览必须让文档从一个**自带响应头
 * CSP** 的 URL 加载 —— 本模块注册 `cs-preview://` 自定义协议充当这个载体。
 *
 * 信任边界（强制）：
 * - 渲染层给的一切都是不可信输入：kind **必须**由主进程用共享判定器重新
 *   算一遍（不采信渲染层的分类结论），`eval` 恒 false（不可由渲染层打开）。
 * - 预览文档不回传任何主进程能力，只用响应头 CSP 钉死：`default-src 'none'`
 *   + 网络资源默认全禁，只有作者显式点「允许外部资源」才叠加 `https:`。
 * - 条目按 LRU + TTL + 总量三重封顶，避免渲染层刷爆内存。
 *
 * 契约：`resolvePreviewResponse()` / `createPreviewStore()` 是纯逻辑（单测在
 * node 环境直接跑，不启 Electron）；只有 `installPreviewProtocol()` 与
 * open/save 出口碰 Electron API。
 */

import { app, dialog, protocol, shell } from 'electron';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { log } from '../log/logger';
import {
  HTML_PREVIEW_LIMITS,
  buildHtmlExport,
  buildPreviewDocument,
  classifyHtmlFence,
  suggestHtmlFilename,
} from '@shared/htmlPreview';
import type {
  HtmlFenceInfo,
  HtmlPreviewMode,
  HtmlPreviewPolicy,
  HtmlScriptPolicy,
} from '@shared/htmlPreview';

/** 自定义 scheme 名（渲染层 iframe 的 src 前缀，CSP frame-src 同步放行）。 */
export const PREVIEW_SCHEME = 'cs-preview';
/** URL 形状：cs-preview://doc/<id>?r=<revision>。 */
export const PREVIEW_HOST = 'doc';

/** 单条数据上限（同 shared 判定器：2MB）。 */
const MAX_ENTRY_BYTES = HTML_PREVIEW_LIMITS.maxBytes;
/** 条目数上限（LRU 淘汰）。 */
const MAX_ENTRIES = 32;
/** 全量内存上限（所有条目 html 字符串字节和）。 */
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
/** 条目存活时间；渲染层卸载预览卡会 release，这里是防泄漏兜底。 */
const ENTRY_TTL_MS = 30 * 60_000;
/** 懒 + 定时清扫间隔。 */
const SWEEP_INTERVAL_MS = 60_000;

/** id 白名单（渲染层用 crypto.randomUUID 风格生成，这里只放行 URL 安全字符）。 */
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export interface HtmlPreviewRecord {
  html: string;
  csp: string;
  raw: string;
  info: HtmlFenceInfo;
  policy: HtmlPreviewPolicy;
  mode: HtmlPreviewMode;
  revision: number;
  bytes: number;
  updatedAt: number;
}

export interface HtmlPreviewResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** 渲染层传入的发布请求（与 @shared/ipc 的 HtmlPreviewPublishRequest 同形状）。 */
export interface PreviewPublishInput {
  id: string;
  raw: string;
  lang: string;
  streaming: boolean;
  revision: number;
  policy: { scripts: HtmlScriptPolicy; external: 'allow' | 'block' };
  theme?: { mode: 'dark' | 'light'; background?: string; foreground?: string };
}

export type PreviewPublishOutcome =
  | { ok: true; url: string; mode: HtmlPreviewMode; kind: 'document' | 'fragment' }
  | { ok: false; error: string };

interface StoreOptions {
  maxEntries?: number;
  maxTotalBytes?: number;
  ttlMs?: number;
  now?: () => number;
}

export interface PreviewStore {
  /** 条目数（单测断言 LRU 用）。 */
  size(): number;
  /** 当前总字节（单测断言总量淘汰用）。 */
  totalBytes(): number;
  put(input: PreviewPublishInput): PreviewPublishOutcome;
  get(id: string): HtmlPreviewRecord | undefined;
  release(id: string): boolean;
  /** 惰性清扫（TTL + 总量），返回被淘汰条数。 */
  sweep(): number;
  clear(): void;
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

export function isValidPreviewId(id: unknown): id is string {
  return typeof id === 'string' && ID_RE.test(id);
}

/**
 * 解析 cs-preview URL → id。形状非法返回 null（协议层据此 404）。
 * 只接受 `cs-preview://doc/<id>`（host 必须是 doc，禁 query/hash 之外的游荡）。
 */
export function parsePreviewUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== `${PREVIEW_SCHEME}:`) return null;
  if (parsed.hostname !== PREVIEW_HOST) return null;
  const id = parsed.pathname.replace(/^\/+/, '');
  if (!isValidPreviewId(id)) return null;
  return id;
}

/**
 * 子帧导航闸判定：只允许预览协议自身与 about:blank。
 * 返回 false 表示放行（主帧由 `will-frame-navigate` 的 isMainFrame 分支另行过滤）。
 */
export function isAllowedPreviewFrameUrl(url: string): boolean {
  if (url === 'about:blank' || url.startsWith('about:blank#')) return true;
  try {
    return new URL(url).protocol === `${PREVIEW_SCHEME}:`;
  } catch {
    return false;
  }
}

/**
 * referrer 校验：预览文档只允许被主窗口自己嵌入。主窗口地址随 dev/prod
 * 变化（dev http://localhost:7777、prod file://…/renderer/index.html），由
 * 调用方传入白名单。无 referrer 视为放行（Chromium 可能因 referrer-policy
 * 或直接地址栏访问省略；此时 CSP 仍钉死全部能力，风险不升级）。
 */
export function isPreviewReferrerAllowed(referrer: string | undefined, allowed: string[]): boolean {
  if (!referrer) return true;
  return allowed.some((base) => base.length > 0 && referrer.startsWith(base));
}

function response(status: number, headers: Record<string, string>, body: string): HtmlPreviewResponse {
  return { status, headers, body };
}

function plain(status: number, body: string): HtmlPreviewResponse {
  return response(status, { 'content-type': 'text/plain; charset=utf-8' }, body);
}

/**
 * 纯逻辑响应解析：协议 handler 只负责把结果转成 Electron 的 Response。
 * `mainWindowUrls` 为空数组时跳过 referrer 校验（未接线场景下不误伤）。
 */
export function resolvePreviewResponse(
  store: PreviewStore,
  request: { method: string; url: string; referrer?: string },
  mainWindowUrls: string[],
): HtmlPreviewResponse {
  if (request.method.toUpperCase() !== 'GET') return plain(405, 'method not allowed');
  const id = parsePreviewUrl(request.url);
  if (!id) return plain(404, 'not found');
  if (mainWindowUrls.length > 0 && !isPreviewReferrerAllowed(request.referrer, mainWindowUrls)) {
    return plain(403, 'forbidden');
  }
  const record = store.get(id);
  if (!record) return plain(404, 'not found');
  return response(
    200,
    {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': record.csp,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    },
    record.html,
  );
}

export function createPreviewStore(opts: StoreOptions = {}): PreviewStore {
  const maxEntries = opts.maxEntries ?? MAX_ENTRIES;
  const maxTotalBytes = opts.maxTotalBytes ?? MAX_TOTAL_BYTES;
  const ttlMs = opts.ttlMs ?? ENTRY_TTL_MS;
  const now = opts.now ?? (() => Date.now());
  /** Map 的插入序即 LRU 序：命中的条目重新插入到尾部。 */
  const records = new Map<string, HtmlPreviewRecord>();
  let bytes = 0;

  const drop = (id: string): void => {
    const rec = records.get(id);
    if (!rec) return;
    records.delete(id);
    bytes -= rec.bytes;
  };

  const touch = (id: string): void => {
    const rec = records.get(id);
    if (!rec) return;
    records.delete(id);
    records.set(id, rec);
  };

  const evictExpired = (at: number): number => {
    let removed = 0;
    for (const [id, rec] of records) {
      if (at - rec.updatedAt > ttlMs) {
        drop(id);
        removed += 1;
      }
    }
    return removed;
  };

  const evictOverflow = (): void => {
    while (records.size > maxEntries || bytes > maxTotalBytes) {
      const oldest = records.keys().next();
      if (oldest.done) break;
      drop(oldest.value);
    }
  };

  return {
    size: () => records.size,
    totalBytes: () => bytes,
    put(input) {
      const at = now();
      evictExpired(at);
      if (!isValidPreviewId(input.id)) return { ok: false, error: 'bad-id' };
      if (typeof input.raw !== 'string' || input.raw.length === 0) {
        return { ok: false, error: 'empty' };
      }
      const info = classifyHtmlFence(input.raw, input.lang, input.streaming === true);
      if (info.kind === 'none') return { ok: false, error: 'not-html' };
      const size = utf8Bytes(input.raw);
      if (size > MAX_ENTRY_BYTES) return { ok: false, error: 'too-large' };
      const mode: HtmlPreviewMode = input.streaming === true ? 'streaming' : 'final';
      if (mode === 'streaming' && size > HTML_PREVIEW_LIMITS.liveMaxBytes) {
        return { ok: false, error: 'too-large' };
      }
      const policy: HtmlPreviewPolicy = {
        scripts: input.policy?.scripts === 'run' ? 'run' : 'block',
        external: input.policy?.external === 'allow' ? 'allow' : 'block',
        // 安全红线：eval 永远不可由渲染层打开。
        eval: false,
      };
      const built = buildPreviewDocument({ raw: input.raw, info, mode, policy, theme: input.theme });
      drop(input.id);
      records.set(input.id, {
        html: built.html,
        csp: built.csp,
        raw: input.raw,
        info,
        policy,
        mode,
        revision: Number.isFinite(input.revision) ? input.revision : 0,
        bytes: size,
        updatedAt: at,
      });
      bytes += size;
      evictOverflow();
      return { ok: true, url: `${PREVIEW_SCHEME}://${PREVIEW_HOST}/${input.id}?r=${input.revision}`, mode, kind: info.kind };
    },
    get(id) {
      const rec = records.get(id);
      if (!rec) return undefined;
      if (now() - rec.updatedAt > ttlMs) {
        drop(id);
        return undefined;
      }
      touch(id);
      return rec;
    },
    release(id) {
      const had = records.has(id);
      drop(id);
      return had;
    },
    sweep() {
      const removed = evictExpired(now());
      evictOverflow();
      return removed;
    },
    clear() {
      records.clear();
      bytes = 0;
    },
  };
}

/** 全局唯一 store（主进程单例；IPC publish 与协议 handler 共用）。 */
const store = createPreviewStore();
let sweepTimer: NodeJS.Timeout | undefined;

function emptyResult(error: string): { ok: false; error: string } {
  return { ok: false, error };
}

/**
 * 发布/更新一条预览条目（IPC 入口）。绝不 throw：一切失败结构化返回，
 * 渲染层据 error 展示降级文案。
 */
export function publishPreview(req: PreviewPublishInput): PreviewPublishOutcome {
  try {
    const outcome = store.put(req);
    if (!outcome.ok) {
      log.warn('preview.publish', 'publish rejected', { id: req.id, error: outcome.error });
      return outcome;
    }
    log.debug('preview.publish', 'published', { id: req.id, kind: outcome.kind, mode: outcome.mode });
    return outcome;
  } catch (err) {
    log.warn('preview.publish', 'publish failed', { id: req.id }, err);
    return emptyResult('internal');
  }
}

export function releasePreview(id: unknown): void {
  if (!isValidPreviewId(id)) return;
  store.release(id);
}

/** 预览文档允许的来源（主窗 dev URL / 打包 file:// 前缀）。 */
export function previewSourceUrls(env: NodeJS.ProcessEnv = process.env): string[] {
  const urls: string[] = [];
  const devUrl = env.ELECTRON_RENDERER_URL;
  if (devUrl) urls.push(devUrl);
  try {
    // 打包态走 loadFile(renderer/index.html)：referrer 是它的 file:// 地址。
    urls.push(pathToFileURL(join(app.getAppPath(), 'out', 'renderer')).href + '/');
    urls.push(pathToFileURL(join(import.meta.dirname, '../../renderer')).href + '/');
  } catch {
    /* app 未就绪时忽略 */
  }
  return urls;
}

/**
 * 注册自定义 scheme 权限 —— **必须在 app ready 之前调用**。
 * `standard` 让 URL 具备正常的 host/path 语义；`secure` 使其被视为安全上下文
 * （同源策略、secure context 语义正常）。
 */
export function registerPreviewScheme(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: PREVIEW_SCHEME, privileges: { standard: true, secure: true } },
  ]);
}

/** 仅 GET；其余一律 405。响应头由共享 CSP 生成器决定，逐字来自记录。 */
export function installPreviewProtocol(): void {
  protocol.handle(PREVIEW_SCHEME, async (request) => {
    try {
      const result = resolvePreviewResponse(
        store,
        { method: request.method, url: request.url, referrer: request.referrer },
        previewSourceUrls(),
      );
      if (result.status === 403) {
        log.warn('preview.protocol', 'preview request blocked (bad referrer)', {
          url: sanitizePreviewUrl(request.url),
        });
      }
      return new Response(result.body, { status: result.status, headers: result.headers });
    } catch (err) {
      // 协议 handler 抛错会让请求悬挂（渲染层 iframe 白屏无提示）：兜底 500。
      log.warn('preview.protocol', 'preview response failed', { url: sanitizePreviewUrl(request.url) }, err);
      return new Response('preview failed', {
        status: 500,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
      });
    }
  });
  if (!sweepTimer) {
    sweepTimer = setInterval(() => store.sweep(), SWEEP_INTERVAL_MS);
    // 不阻塞进程退出（预览缓存是纯内存易失数据，随进程消亡）。
    sweepTimer.unref?.();
  }
  log.info('preview.protocol', 'preview protocol installed', { scheme: PREVIEW_SCHEME });
}

/** 预览条目落盘目录：userData/html-preview（导出/另存共用）。 */
export function previewExportDir(): string {
  return join(app.getPath('userData'), 'html-preview');
}

function ensureDir(dir: string): boolean {
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    return true;
  } catch (err) {
    log.warn('preview', 'preview dir unavailable', undefined, err);
    return false;
  }
}

/** 导出目录只保留最近 50 份（mtime 淘汰最旧；best-effort 不阻塞）。 */
function pruneExportDir(dir: string): void {
  try {
    const files = readdirSync(dir)
      .filter((f) => f.toLowerCase().endsWith('.html'))
      .map((f) => ({ f, mtime: statSync(join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const old of files.slice(50)) rmSync(join(dir, old.f), { force: true });
  } catch {
    /* best-effort 清理，不阻塞预览出口 */
  }
}

function exportRecord(id: string): { path: string } | { error: string } {
  const record = store.get(id);
  if (!record) return { error: 'not-found' };
  const dir = previewExportDir();
  if (!ensureDir(dir)) return { error: 'mkdir-failed' };
  const html = buildHtmlExport(record.raw, record.info);
  const slug = suggestHtmlFilename(record.raw, record.info).replace(/\.html$/i, '');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  // wx 独占创建：同名（同毫秒）时递增后缀，绝不覆盖用户已有文件。
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const suffix = attempt === 0 ? '' : `-${attempt}`;
    const file = join(dir, `${slug}-${stamp}${suffix}.html`);
    try {
      writeFileSync(file, html, { encoding: 'utf8', flag: 'wx' });
      pruneExportDir(dir);
      return { path: file };
    } catch (err) {
      const code = (err as { code?: string } | undefined)?.code;
      if (code === 'EEXIST') continue;
      log.warn('preview.export', 'export write failed', undefined, err);
      return { error: 'write-failed' };
    }
  }
  return { error: 'write-failed' };
}

/** 「在浏览器打开」：导出到 userData/html-preview 后交给系统默认浏览器。 */
export async function openPreviewExternal(id: unknown): Promise<{ ok: boolean; path?: string; error?: string }> {
  if (!isValidPreviewId(id)) return { ok: false, error: 'bad-id' };
  const exported = exportRecord(id);
  if ('error' in exported) return { ok: false, error: exported.error };
  const err = await shell.openPath(exported.path);
  if (err) {
    log.warn('preview.export', 'openPath failed', { error: err });
    return { ok: false, path: exported.path, error: 'open-failed' };
  }
  return { ok: true, path: exported.path };
}

/** 「保存为 .html」：系统另存对话框 + 原样导出（导出格式与浏览器打开一致）。 */
export async function savePreviewAs(
  id: unknown,
  parent?: Electron.BrowserWindow | null,
): Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }> {
  if (!isValidPreviewId(id)) return { ok: false, error: 'bad-id' };
  const record = store.get(id);
  if (!record) return { ok: false, error: 'not-found' };
  const dir = previewExportDir();
  ensureDir(dir);
  const suggested = suggestHtmlFilename(record.raw, record.info);
  const picked = parent
    ? await dialog.showSaveDialog(parent, { defaultPath: join(dir, suggested) })
    : await dialog.showSaveDialog({ defaultPath: join(dir, suggested) });
  if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };
  try {
    writeFileSync(picked.filePath, buildHtmlExport(record.raw, record.info), 'utf8');
    return { ok: true, path: picked.filePath };
  } catch (err) {
    log.warn('preview.export', 'save-as failed', undefined, err);
    return { ok: false, error: 'write-failed' };
  }
}

/** 日志脱敏：URL 只留 scheme/host/路径，去掉 query（revision 也无需入日志）。 */
export function sanitizePreviewUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return '<invalid-url>';
  }
}
