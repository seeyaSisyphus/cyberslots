/**
 * qoderCatalogProbe — 无活会话时的一次性 Qoder ACP 模型目录探针。
 *
 * 为什么需要它：ACP 的模型目录只在 `session/new` 返回；设置页/赛马/手机端在
 * 没有活会话时也需要默认模型列表。本模块起一个**短命** `qodercli --acp`：
 *   initialize → session/new → 逐模型 `session/set_model` 读 `reasoning_effort`
 *   值域 → 恢复默认模型 → session/delete → kill。
 *
 * 边界：
 *   · 复用 `QoderTransport` / `resolveQoderCli` / `rememberQoderCatalog`，不写第二套
 *     协议客户端；
 *   · 临时会话只读模型目录，不发送 prompt、不跑工具、不注入 MCP；
 *   · 15–25s 上界、单飞、失败短 TTL、dispose/kill 收尾、compatAudit 留痕；
 *   · 只在 renderer 的 Qoder 消费点懒调用（设置页/赛马/模型选择器），不在启动时 spawn。
 */

import { log } from '../../log/logger';
import { sleep } from '../../util/async';
import { compatAudit } from '../compatAudit';
import type { QoderCatalogSnapshot } from '@shared/ipc';
import { isAuthRequiredError, isRecord, str } from './qoderProtocol';
import { createQoderProcessChannel, QoderTransportError, type QoderChannel, type QoderTransportOptions } from './QoderTransport';
import { getQoderCatalog, qoderCatalogViews, rememberQoderCatalog, setQoderCatalogAuthority, type QoderCatalogModel } from './qoderCatalog';
import { qoderCliIdentity, resolveQoderCli, type QoderSpawnSpec } from './resolveQoder';
import { qoderContextWindowFromModelId } from '@shared/qoderModel';

/** 探针硬上界：正常 4–8s（session/new + 15 个模型各 300ms）；超时即收尾。 */
export const QODER_CATALOG_PROBE_TIMEOUT_MS = 15_000;
/** 失败短 TTL：未登录/未安装时避免设置页每次重开都 spawn。 */
export const QODER_CATALOG_PROBE_FAIL_TTL_MS = 60_000;
/** 逐模型 set_model 后等待 config_option_update 的静默窗口。 */
const MODEL_EFFORT_SETTLE_MS = 180;
/** 目录上限。官方 15 + 自定义 provider 各 6–12 个，实测 2026-11-09 已到 33；
 *  32 会把最后一个 provider 的尾部模型静默截掉（`wb/g:glm-5.3` 就是这样丢的）。
 *  只影响探针一次性读取，取 64 留足余量，超出会 warn。 */
const MAX_MODELS = 64;

export interface QoderCatalogProbeResult {
  ok: boolean;
  models: number;
  error?: string;
  skipped?: 'cached' | 'cooldown' | 'timeout';
  cliIdentity?: string;
}

export interface QoderCatalogProbeOptions {
  explicitPath?: string;
  force?: boolean;
  cwd?: string;
  timeoutMs?: number;
  /** 测试注入：替换 CLI 解析（默认 resolveQoderCli）。 */
  resolveSpawn?: (args: string[], explicitPath?: string) => QoderSpawnSpec;
  /** 测试注入：替换子进程通道（默认 createQoderProcessChannel）。 */
  createChannel?: (options: QoderTransportOptions) => QoderChannel;
  /** 测试注入：跳过真实等待。 */
  settleMs?: number;
}

let inflight: { key: string; promise: Promise<QoderCatalogProbeResult> } | null = null;
const failedAt = new Map<string, number>();
let probeGeneration = 0;

function cachedResult(cliIdentity: string): QoderCatalogProbeResult {
  return { ok: true, models: getQoderCatalog(cliIdentity)?.models.length ?? 0, skipped: 'cached', cliIdentity };
}


function configEfforts(options: unknown): { efforts: string[]; defaultEffort?: string } {
  if (!Array.isArray(options)) return { efforts: [] };
  for (const opt of options) {
    if (!isRecord(opt)) continue;
    const id = str(opt.id);
    const name = str(opt.name);
    const category = str(opt.category);
    if (!(id === 'reasoning_effort' || category === 'thought_level' || /reasoning|effort|thought/i.test(id ?? '') || /reasoning|effort|thought/i.test(name ?? ''))) continue;
    const values = Array.isArray(opt.options)
      ? opt.options.map((o) => (isRecord(o) ? str(o.value) : undefined)).filter((v): v is string => !!v)
      : [];
    if (!values.length) return { efforts: [] };
    return { efforts: values, ...(str(opt.currentValue) ? { defaultEffort: str(opt.currentValue) } : {}) };
  }
  return { efforts: [] };
}

/** 一次性探针（单飞 + 失败短 TTL + 代数隔离）。 */
export function warmQoderCatalog(opts: QoderCatalogProbeOptions = {}): Promise<QoderCatalogProbeResult> {
  const timeoutMs = Math.max(1, opts.timeoutMs ?? QODER_CATALOG_PROBE_TIMEOUT_MS);
  const deadline = Date.now() + timeoutMs;
  const remaining = (): number => Math.max(0, deadline - Date.now());
  let cliIdentity: string;
  try {
    const resolveSpawn = opts.resolveSpawn ?? resolveQoderCli;
    const spec = resolveSpawn(['--acp', '--context-window', '1000000'], opts.explicitPath);
    cliIdentity = spec.entry ?? qoderCliIdentity(opts.explicitPath) ?? spec.command;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn('engine.qoder', 'catalog probe identity failed', { error: message });
    return Promise.resolve({ ok: false, models: 0, error: message });
  }
  if (!cliIdentity) return Promise.resolve({ ok: false, models: 0, error: 'Qoder CLI not resolved' });
  setQoderCatalogAuthority(cliIdentity);
  if (!opts.force && getQoderCatalog(cliIdentity)) return Promise.resolve(cachedResult(cliIdentity));
  const failed = failedAt.get(cliIdentity);
  if (!opts.force && failed && Date.now() - failed < QODER_CATALOG_PROBE_FAIL_TTL_MS) {
    return Promise.resolve({ ok: false, models: 0, error: 'Qoder catalog probe recently failed', skipped: 'cooldown', cliIdentity });
  }
  const key = `${cliIdentity}|${opts.force ? 'force' : 'normal'}`;
  if (inflight && inflight.key === key) return inflight.promise;
  const generation = ++probeGeneration;
  const promise = (async (): Promise<QoderCatalogProbeResult> => {
    const resolveSpawn = opts.resolveSpawn ?? resolveQoderCli;
    const spec = resolveSpawn(['--acp', '--context-window', '1000000'], opts.explicitPath);
    const createChannel = opts.createChannel ?? createQoderProcessChannel;
    let lastConfigOptions: unknown;
    const channel = createChannel({
      command: spec.command,
      args: spec.args,
      cwd: opts.cwd ?? process.cwd(),
      env: process.env,
      ...(spec.shell ? { shell: true } : {}),
      onMessage: (msg) => {
        if (!('method' in msg) || msg.method !== 'session/update') return;
        const params = isRecord(msg.params) ? msg.params : {};
        const update = isRecord(params.update) ? params.update : undefined;
        if (update && update.sessionUpdate === 'config_option_update') lastConfigOptions = update.configOptions;
      },
      onExit: () => undefined,
    });
    try {
      const init = await channel.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }, { timeoutMs: Math.max(1, Math.min(15_000, remaining())) });
      if (!isRecord(init) || typeof init.protocolVersion !== 'number') {
        throw new Error('Qoder ACP initialize returned an invalid response');
      }
      const session = await channel.request('session/new', {
        cwd: opts.cwd ?? process.cwd(),
        mcpServers: [],
      }, { timeoutMs: Math.max(1, Math.min(15_000, remaining())) });
      const rec = isRecord(session) ? session : {};
      const sessionId = str(rec.sessionId);
      if (!sessionId) throw new Error('Qoder ACP session/new returned no sessionId');
      const modelsRec = isRecord(rec.models) ? rec.models : undefined;
      const available = Array.isArray(modelsRec?.availableModels) ? modelsRec!.availableModels : [];
      const currentModelId = str(modelsRec?.currentModelId);
      const defaultEfforts = configEfforts(rec.configOptions);
      if (available.length > MAX_MODELS) {
        // 静默截断是最难查的一类「模型消失」：宁可在日志里点名，也不要让用户
        // 以为自己的 provider 没生效。
        log.warn('engine.qoder', 'catalog truncated by MAX_MODELS', {
          advertised: available.length,
          kept: MAX_MODELS,
          dropped: available.slice(MAX_MODELS).map((m) => (isRecord(m) ? str(m.modelId) : undefined)).filter(Boolean),
        });
      }
      const models: QoderCatalogModel[] = [];
      for (const m of available.slice(0, MAX_MODELS)) {
        if (!isRecord(m)) continue;
        const slug = str(m.modelId);
        if (!slug) continue;
        models.push({
          slug,
          ...(str(m.name) ? { displayName: str(m.name) } : {}),
          ...(str(m.description) ? { description: str(m.description) } : {}),
          ...(qoderContextWindowFromModelId(slug) ? { contextWindow: qoderContextWindowFromModelId(slug) } : {}),
          efforts: slug === currentModelId ? [...defaultEfforts.efforts] : [],
          ...(slug === currentModelId && defaultEfforts.defaultEffort ? { defaultEffort: defaultEfforts.defaultEffort } : {}),
        });
      }
      // 逐模型探测 reasoning_effort（ACP 只在切到该模型后把配置项推下来）。
      // 总预算不足时保留已拿到的模型列表，efforts 留空（如实“没读到”）。
      const settleMs = Math.max(0, opts.settleMs ?? MODEL_EFFORT_SETTLE_MS);
      for (const model of models) {
        if (model.slug === currentModelId || remaining() < settleMs + 500) continue;
        lastConfigOptions = undefined;
        try {
          await channel.request('session/set_model', { sessionId, modelId: model.slug }, { timeoutMs: Math.max(1, Math.min(3_000, remaining())) });
          if (settleMs > 0) await sleep(settleMs);
          const eff = configEfforts(lastConfigOptions);
          if (eff.efforts.length) {
            model.efforts = eff.efforts;
            if (eff.defaultEffort) model.defaultEffort = eff.defaultEffort;
          }
        } catch {
          // 单模型探测失败不拖累整个目录。
        }
      }
      if (currentModelId) {
        await channel.request('session/set_model', { sessionId, modelId: currentModelId }, { timeoutMs: Math.max(1, Math.min(3_000, remaining())) }).catch(() => undefined);
      }
      // 清理探针会话（Qoder 自报 delete/close；并行 + 1s 上界，失败也不影响目录）。
      await Promise.allSettled([
        channel.request('session/delete', { sessionId }, { timeoutMs: 1_000 }),
        channel.request('session/close', { sessionId }, { timeoutMs: 1_000 }),
      ]);
      if (generation === probeGeneration) {
        rememberQoderCatalog(models, cliIdentity);
        failedAt.delete(cliIdentity);
      }
      log.info('engine.qoder', 'catalog probe ok', { models: models.length, cliIdentity });
      return { ok: true, models: models.length, cliIdentity };
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      const auth = isAuthRequiredError(e as { code?: number; message?: string });
      const message = auth
        ? 'Qoder CLI 未登录：请先运行 qoder login（或设置 QODER_PERSONAL_ACCESS_TOKEN）'
        : e.message;
      if (generation === probeGeneration) failedAt.set(cliIdentity, Date.now());
      compatAudit.record('qoder', 'protocol-mismatch', auth ? 'catalog probe auth required' : 'catalog probe failed', message);
      log.warn('engine.qoder', 'catalog probe failed', { cliIdentity, error: message });
      return { ok: false, models: 0, error: message, ...(e instanceof QoderTransportError && e.code === -1 ? { skipped: 'timeout' as const } : {}), cliIdentity };
    } finally {
      await channel.dispose().catch(() => undefined);
    }
  })();
  inflight = { key, promise };
  void promise.finally(() => {
    if (inflight?.promise === promise) inflight = null;
  });
  return promise;
}

/** 探针结果 → `qoderCatalogGet` 快照投影（IPC 单一出口）。 */
export function qoderCatalogSnapshotFromProbe(result: QoderCatalogProbeResult): QoderCatalogSnapshot {
  const cliIdentity = result.cliIdentity?.trim();
  if (!cliIdentity) return { models: [], ...(result.ok ? {} : { error: result.error }) };
  const catalog = getQoderCatalog(cliIdentity);
  return {
    models: qoderCatalogViews(cliIdentity),
    cliIdentity,
    ...(catalog ? { revision: catalog.revision } : {}),
    ...(result.ok ? {} : { error: result.error }),
  };
}
