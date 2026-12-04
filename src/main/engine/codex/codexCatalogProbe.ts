/**
 * codexCatalogProbe — 无 `model_catalog_json` 或凭据在系统 Keyring 时，
 * 通过一次性只读 `codex app-server` 探针调用 `model/list` + 纯本地 `getAuthStatus`
 * （不支持时才降级 `account/read`）获取官方订阅用户的模型目录与登录态，
 * 并用可选 `~/.codex/models_cache.json` 补齐各模型上下文窗口。
 *
 * 边界：
 *  - 优先纯本地 `getAuthStatus({ includeToken: false, refreshToken: false })`，零外网请求、永不刷写 token；
 *  - 8s 硬超时（账号探测独立短预算，超时绝不丢弃已取得的 `model/list`）、按探针后指纹缓存
 *    （成功 5min / 失败 60s）、单飞合流与严格代数推进防迟到覆写；
 *  - 探针结束立即关闭 RPC 并杀进程树，不留孤儿进程。
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { CodexCatalogModel } from '@shared/types';
import { normalizeCodexMultiAgentVersion } from '@shared/codexMultiAgent';

import { log } from '../../log/logger';
import { withTimeout } from '../../util/async';
import { killEngineTree } from '../killTree';
import { codexHomeDir } from './codexHome';
import { spawnCodexProcess } from './codexSpawnError';
import { parseCodexDirectCatalogDoc } from './dialect/wireParse';
import { resolveCodexCli } from './resolveCodex';
import { errorMessage, NdjsonRpc, readNextCursor } from './rpc';

export const CODEX_PROBE_TIMEOUT_MS = 8_000;
const CODEX_AUTH_SUB_TIMEOUT_MS = 2_500;
const CODEX_PROBE_SUCCESS_TTL_MS = 5 * 60_000;
const CODEX_PROBE_FAIL_TTL_MS = 60_000;
const MAX_MODEL_LIST_PAGES = 10;
/** `getAuthStatus` 在上游已标 DEPRECATED，探针仅作纯本地优先尝试，不支持时自动降级 `account/read`，不记 compatAudit 误报。 */
const PROBE_SKIP_REJECTED_METHOD_AUDIT: ReadonlySet<string> = new Set(['getAuthStatus']);

export type CodexAuthMode = 'chatgpt' | 'apikey' | 'none';

/** 归一化上游 `AuthMode` / `auth.json` `auth_mode` / `account.type`（兼容 camelCase 与 snake_case）。 */
export function normalizeCodexAuthMode(raw: unknown): CodexAuthMode {
  const compact = optStr(raw)?.toLowerCase().replace(/[_-]/g, '');
  if (!compact) return 'none';
  if (compact === 'chatgpt' || compact === 'chatgptauthtokens') return 'chatgpt';
  if (
    compact === 'apikey' ||
    compact === 'headers' ||
    compact === 'agentidentity' ||
    compact === 'personalaccesstoken' ||
    compact === 'bedrockapikey' ||
    compact === 'bedrockaccesskeys' ||
    compact === 'amazonbedrock' ||
    compact === 'gcp'
  ) {
    return 'apikey';
  }
  return 'none';
}

export interface CodexRuntimeProbeResult {
  models: CodexCatalogModel[];
  authMode: CodexAuthMode;
  requiresOpenaiAuth?: boolean;
  /** 账号子探测因预算耗尽/超时/异常降级：保留已取得的 `models`，但缩短缓存 TTL 为 60s 防止长期锁死未登录态。 */
  authDegraded?: boolean;
  error?: string;
}

export interface CodexRuntimeProbeOptions {
  home?: string;
  version?: string;
  force?: boolean;
  timeoutMs?: number;
  /** 测试注入：替代真实 `codex app-server` JSON-RPC 通道。 */
  requestRpc?: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** 测试开关：配合 `requestRpc` 启用完整缓存/单飞/代数竞态路径（默认带 `requestRpc` 时跳过缓存以保用例隔离）。 */
  useCache?: boolean;
}

interface CacheEntry {
  home: string;
  version: string | undefined;
  fingerprint: string;
  at: number;
  result: CodexRuntimeProbeResult;
}

const cachedEntries = new Map<string, CacheEntry>();
const inflights = new Map<string, { inputFingerprint: string; promise: Promise<CodexRuntimeProbeResult> }>();
const probeGenerations = new Map<string, number>();

function currentProbeGeneration(home: string): number {
  return probeGenerations.get(home) ?? 0;
}

function nextProbeGeneration(home: string): number {
  const next = currentProbeGeneration(home) + 1;
  probeGenerations.set(home, next);
  return next;
}

function cacheTtlMs(result: CodexRuntimeProbeResult): number {
  return result.error || result.authDegraded ? CODEX_PROBE_FAIL_TTL_MS : CODEX_PROBE_SUCCESS_TTL_MS;
}

function optStr(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t ? t : undefined;
}

function optPositiveNum(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : undefined;
}

function fileStatTag(path: string): string {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '0';
  }
}

/** 仅含外部用户可控输入的指纹（不含探针自身会刷新的 `models_cache.json`）。 */
function inputFingerprint(home: string, version: string | undefined): string {
  return [
    home,
    version ?? '',
    fileStatTag(join(home, 'config.toml')),
    fileStatTag(join(home, 'auth.json')),
    process.env.CODEX_ACCESS_TOKEN?.trim() ? '1' : '0',
  ].join('|');
}

function probeFingerprint(home: string, version: string | undefined): string {
  return `${inputFingerprint(home, version)}|${fileStatTag(join(home, 'models_cache.json'))}`;
}

/** 从 `~/.codex/models_cache.json` 只读提取 `slug → context_window` 映射（不存在或损坏静默返回空表）。 */
export function readCodexModelsCacheWindows(home: string): Map<string, number> {
  const windows = new Map<string, number>();
  const cachePath = join(home, 'models_cache.json');
  if (!existsSync(cachePath)) return windows;
  try {
    const doc = parseCodexDirectCatalogDoc(readFileSync(cachePath, 'utf8'));
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return windows;
    const rawModels = (doc as { models?: unknown }).models;
    if (!Array.isArray(rawModels)) return windows;
    for (const entry of rawModels) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      const slug = optStr(rec.slug);
      const cw = optPositiveNum(rec.context_window);
      if (slug && cw !== undefined) windows.set(slug, cw);
    }
  } catch {
    /* models_cache.json unreadable — ignore */
  }
  return windows;
}

/** 解析 `codex app-server` `model/list` 返回的 `data` 数组为 `CodexCatalogModel[]`。 */
export function parseCodexModelListItems(
  items: readonly unknown[],
  windows?: ReadonlyMap<string, number>,
): CodexCatalogModel[] {
  const out: CodexCatalogModel[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    if (rec.hidden === true) continue;
    const slug = optStr(rec.model) ?? optStr(rec.id);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);

    const efforts: string[] = [];
    if (Array.isArray(rec.supportedReasoningEfforts)) {
      for (const opt of rec.supportedReasoningEfforts) {
        if (!opt || typeof opt !== 'object' || Array.isArray(opt)) continue;
        const level = optStr((opt as Record<string, unknown>).reasoningEffort);
        if (level && !efforts.includes(level)) efforts.push(level);
      }
    }

    const inputModalities = Array.isArray(rec.inputModalities)
      ? rec.inputModalities.map((m) => String(m).trim().toLowerCase()).filter(Boolean)
      : undefined;

    const contextWindow = windows?.get(slug);
    const multiAgentVersion = normalizeCodexMultiAgentVersion(rec.multiAgentVersion);

    out.push({
      slug,
      ...(optStr(rec.displayName) ? { displayName: optStr(rec.displayName) } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(inputModalities?.length ? { inputModalities } : {}),
      ...(efforts.length ? { efforts } : {}),
      ...(optStr(rec.defaultReasoningEffort) ? { defaultEffort: optStr(rec.defaultReasoningEffort) } : {}),
      ...(multiAgentVersion ? { multiAgentVersion } : {}),
      ...(rec.isDefault === true ? { isDefault: true } : {}),
    });
  }
  return out;
}

/** 解析 `codex app-server` 纯本地 `getAuthStatus` 响应（零网络请求、零 token 刷写）。 */
export function parseCodexAuthStatusResponse(raw: unknown): {
  authMode: CodexAuthMode;
  requiresOpenaiAuth?: boolean;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { authMode: 'none' };
  }
  const rec = raw as Record<string, unknown>;
  const requiresOpenaiAuth = typeof rec.requiresOpenaiAuth === 'boolean' ? rec.requiresOpenaiAuth : undefined;
  const authMode = normalizeCodexAuthMode(rec.authMethod);
  return { authMode, ...(requiresOpenaiAuth !== undefined ? { requiresOpenaiAuth } : {}) };
}

/** 解析 `codex app-server` `account/read` 响应（`codex-rs/app-server-protocol/src/protocol/v2/account.rs`）。 */
export function parseCodexAccountReadResponse(raw: unknown): {
  authMode: CodexAuthMode;
  requiresOpenaiAuth?: boolean;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { authMode: 'none' };
  }
  const rec = raw as Record<string, unknown>;
  const requiresOpenaiAuth = typeof rec.requiresOpenaiAuth === 'boolean' ? rec.requiresOpenaiAuth : undefined;
  const account = rec.account;
  if (!account || typeof account !== 'object' || Array.isArray(account)) {
    return { authMode: 'none', ...(requiresOpenaiAuth !== undefined ? { requiresOpenaiAuth } : {}) };
  }
  const authMode = normalizeCodexAuthMode((account as Record<string, unknown>).type);
  return { authMode, ...(requiresOpenaiAuth !== undefined ? { requiresOpenaiAuth } : {}) };
}

async function queryViaRpc(
  request: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>,
  home: string,
  deadline: number,
): Promise<CodexRuntimeProbeResult> {
  const rawModels: unknown[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_MODEL_LIST_PAGES; page += 1) {
    const res = await request('model/list', {
      includeHidden: false,
      ...(cursor ? { cursor } : {}),
    });
    const data = Array.isArray(res.data) ? res.data : [];
    rawModels.push(...data);
    const next = readNextCursor(res);
    if (!next || next === cursor) break;
    cursor = next;
  }

  // 账号探测独立短预算并隔离异常：优先走纯本地 getAuthStatus（零外网请求/零 401 刷写），
  // 仅旧版不支持时降级 account/read，且任何超时/异常绝不连带丢弃已拿到的 model/list 目录。
  let accountInfo: { authMode: CodexAuthMode; requiresOpenaiAuth?: boolean } = { authMode: 'none' };
  let authAborted = false;
  let authDegraded = false;
  const remainingMs = deadline - Date.now();
  if (remainingMs > 0) {
    const authBudgetMs = Math.min(CODEX_AUTH_SUB_TIMEOUT_MS, remainingMs);
    try {
      accountInfo = await withTimeout(
        (async () => {
          try {
            const status = await request('getAuthStatus', { includeToken: false, refreshToken: false });
            return parseCodexAuthStatusResponse(status);
          } catch {
            if (authAborted) {
              authDegraded = true;
              return { authMode: 'none' as const };
            }
            const acct = await request('account/read', { refreshToken: false });
            return parseCodexAccountReadResponse(acct);
          }
        })(),
        authBudgetMs,
        `codex auth probe timed out (${authBudgetMs}ms)`,
      );
    } catch {
      authAborted = true;
      authDegraded = true;
      /* auth probe unsupported / timed out — keep model/list result */
    }
  } else {
    authDegraded = true;
  }

  const windows = readCodexModelsCacheWindows(home);
  const models = parseCodexModelListItems(rawModels, windows);
  return {
    models,
    authMode: accountInfo.authMode,
    ...(accountInfo.requiresOpenaiAuth !== undefined ? { requiresOpenaiAuth: accountInfo.requiresOpenaiAuth } : {}),
    ...(authDegraded ? { authDegraded: true } : {}),
  };
}

async function runLiveCodexProbe(home: string, timeoutMs: number): Promise<CodexRuntimeProbeResult> {
  const spec = resolveCodexCli(['app-server']);
  const cwd = existsSync(home) ? home : tmpdir();
  const child = spawnCodexProcess(spec, cwd, { CODEX_HOME: home });
  let spawnErr: Error | undefined;
  child.stderr.resume();
  child.stdin.on('error', () => undefined);
  const rpc = new NdjsonRpc(
    child.stdin,
    child.stdout,
    () => undefined,
    async () => ({}),
    { skipRejectedMethodAudit: PROBE_SKIP_REJECTED_METHOD_AUDIT },
  );
  child.on('error', (err) => {
    spawnErr = err;
    rpc.close(`spawn error: ${err.message}`);
  });
  child.on('exit', (code, signal) => {
    rpc.close(`exited (${code ?? signal ?? 'unknown'})`);
  });

  const deadline = Date.now() + timeoutMs;
  try {
    return await withTimeout(
      (async () => {
        if (spawnErr) throw spawnErr;
        await rpc.request('initialize', {
          clientInfo: { name: 'cyberslots', title: 'CyberSlots', version: '0.1.0' },
          capabilities: { experimentalApi: true },
        });
        rpc.notify('initialized');
        return await queryViaRpc((method, params) => rpc.request(method, params), home, deadline);
      })(),
      timeoutMs,
      `codex runtime probe timed out (${timeoutMs}ms)`,
    );
  } finally {
    rpc.close('probe-done');
    killEngineTree(child);
  }
}

/** 读取进程级缓存的最近一次成功探针结果（供同步 `readCodexConfig()` 零阻塞复用）。 */
export function getCachedCodexRuntime(home = codexHomeDir(), version?: string): CodexRuntimeProbeResult | undefined {
  const entry = cachedEntries.get(home);
  if (!entry || entry.result.error) return undefined;
  if (Date.now() - entry.at >= cacheTtlMs(entry.result)) return undefined;
  const effectiveVersion = version !== undefined ? version : entry.version;
  if (entry.fingerprint !== probeFingerprint(home, effectiveVersion)) return undefined;
  return entry.result;
}

/** 作废缓存与在途写回代数（升级或测试重置时调用；可按 home 定向作废或全量清空）。 */
export function invalidateCodexRuntimeProbe(home?: string): void {
  if (home !== undefined) {
    nextProbeGeneration(home);
    cachedEntries.delete(home);
    inflights.delete(home);
    return;
  }
  const homes = new Set<string>([...probeGenerations.keys(), ...cachedEntries.keys(), ...inflights.keys()]);
  for (const h of homes) nextProbeGeneration(h);
  cachedEntries.clear();
  inflights.clear();
}

/** 异步执行 Codex 运行时探测（按 home 隔离的单飞 + 探针后指纹缓存 + 严格代数防迟到覆写 + 失败/降级短冷却）。 */
export function probeCodexRuntimeAsync(opts: CodexRuntimeProbeOptions = {}): Promise<CodexRuntimeProbeResult> {
  const home = opts.home ?? codexHomeDir();
  const timeoutMs = Math.max(1, opts.timeoutMs ?? CODEX_PROBE_TIMEOUT_MS);
  const useCache = opts.requestRpc ? opts.useCache === true : true;
  const inputFp = inputFingerprint(home, opts.version);
  const fp = probeFingerprint(home, opts.version);
  const now = Date.now();

  const cached = cachedEntries.get(home);
  if (!opts.force && useCache && cached && cached.fingerprint === fp) {
    if (now - cached.at < cacheTtlMs(cached.result)) return Promise.resolve(cached.result);
  }
  const existingInflight = inflights.get(home);
  if (!opts.force && useCache && existingInflight && existingInflight.inputFingerprint === inputFp) {
    return existingInflight.promise;
  }

  // 每次实际启动新探针都推进该 home 的代数（特别是 force: true 超越在途旧探针时），防止旧结果迟到覆写新缓存。
  const gen = useCache ? nextProbeGeneration(home) : currentProbeGeneration(home);
  const deadline = Date.now() + timeoutMs;
  const run = (async (): Promise<CodexRuntimeProbeResult> => {
    try {
      const result = opts.requestRpc
        ? await withTimeout(
            queryViaRpc(opts.requestRpc, home, deadline),
            timeoutMs,
            `codex runtime probe timed out (${timeoutMs}ms)`,
          )
        : await runLiveCodexProbe(home, timeoutMs);
      // 上游 model/list 可能在探针期间刷新 models_cache.json；只要外部输入（config.toml/auth.json/env）
      // 未变化，就以探针后的最新指纹落缓存，避免紧接着下一次读取因 mtime 变化立刻 miss 二次 spawn。
      if (useCache && gen === currentProbeGeneration(home) && inputFingerprint(home, opts.version) === inputFp) {
        cachedEntries.set(home, {
          home,
          version: opts.version,
          fingerprint: probeFingerprint(home, opts.version),
          at: Date.now(),
          result,
        });
      }
      return result;
    } catch (err) {
      const message = errorMessage(err);
      log.warn('engine.codex', 'codex runtime catalog/auth probe failed', { home, error: message });
      const failed: CodexRuntimeProbeResult = { models: [], authMode: 'none', error: message };
      if (useCache && gen === currentProbeGeneration(home) && inputFingerprint(home, opts.version) === inputFp) {
        cachedEntries.set(home, {
          home,
          version: opts.version,
          fingerprint: probeFingerprint(home, opts.version),
          at: Date.now(),
          result: failed,
        });
      }
      return failed;
    }
  })().finally(() => {
    if (inflights.get(home)?.promise === run) inflights.delete(home);
  });

  if (useCache) {
    inflights.set(home, { inputFingerprint: inputFp, promise: run });
  }
  return run;
}
