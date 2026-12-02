/**
 * piCatalogProbe — 无活会话时的一次性 Pi 模型目录探针（主进程唯一实现）。
 *
 * 为什么需要它：Pi 的模型目录（contextWindow / reasoning / thinkingLevelMap）
 * 只能由 `pi --mode rpc` 的 `get_available_models` 得到，而 `piCatalog` 缓存此前
 * 只由**活会话**适配器写入 —— 用户第一次进设置页/赛马面板时目录为空，选不了
 * 默认模型。renderer 读不到 `~/.pi`，静态表又会变成第二份模型真源，故由主进程
 * 起一个**一次性、无副作用**的 RPC 进程补这一次读数。
 *
 * 边界（与 tower 裁决一致）：
 *   · 复用现有 `PiProcessTransport` + `resolvePiCli` + `rememberPiCatalog`，不写
 *     第二套协议客户端/模型归一；
 *   · `--no-session --no-extensions --no-skills --no-prompt-templates
 *     --no-context-files --no-mcp --no-tools --no-approve` + 临时 cwd：不落会话
 *     文件、不加载用户项目资源、不连 MCP、不跑工具；
 *   · **不读、不下发 auth**：凭据只由 Pi 子进程自己按 `~/.pi` 读取；本模块只拿
 *     `get_available_models` 的公开元数据；
 *   · 15s 上界、单飞、失败短 TTL、dispose/kill 收尾、compatAudit 留痕；
 *   · 只在 renderer 的 Pi 消费点懒调用（设置 Pi 页 / 赛马选 Pi / Pi 会话选择器），
 *     **不在 app 启动时无脑 spawn**。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { log } from '../../log/logger';
import { compatAudit } from '../compatAudit';
import { compareVersions } from '../npmGlobal';
import type { PiCatalogSnapshot } from '@shared/ipc';
import { getPiCatalog, rememberPiCatalog, setPiCatalogAuthority } from './piCatalog';
import { isAllowedPiModel, type PiModel } from './piProtocol';
import { PiProcessTransport, type PiChannel, type PiTransportOptions } from './PiTransport';
import {
  NodeVersionProbeTimeout,
  PI_MIN_VERSION,
  piVersionGateMessage,
  piCliIdentity,
  piModelViews,
  piSpawnEnv,
  probePiVersionAsync,
  resolvePiCli,
} from './resolvePi';

/** 探针硬上界：控制面命令，正常 1–3s；超时即收尾，绝不悬挂设置页。 */
export const PI_CATALOG_PROBE_TIMEOUT_MS = 15_000;
/** 失败短 TTL：未安装/未配置凭据时避免设置页每次重开都 spawn 一次。 */
export const PI_CATALOG_PROBE_FAIL_TTL_MS = 60_000;

/** 探针启动参数 —— 逐项对应上面的「无副作用」边界。 */
export const PI_CATALOG_PROBE_ARGS = [
  '--mode',
  'rpc',
  '--no-session',
  '--no-extensions',
  '--no-skills',
  '--no-prompt-templates',
  '--no-context-files',
  '--no-mcp',
  '--no-tools',
  '--no-approve',
] as const;

export interface PiCatalogProbeResult {
  ok: boolean;
  /** 本次探针写入/命中的模型数。 */
  models: number;
  error?: string;
  /** 未实际 spawn 的原因（缓存/版本门/失败冷却/总 deadline 超时）。 */
  skipped?: 'cached' | 'version' | 'cooldown' | 'timeout';
  /** 本次探针使用的 CLI 身份键（resolver 产出的实际入口）。 */
  cliIdentity?: string;
}

/** 探针结果 → `piCatalogGet` 快照投影（IPC 单一出口）。
 *
 *  身份未解析（无 `cliIdentity` / 空串）时**必须**返回空目录：无 identity 读取
 *  会落到 authority 的旧模型，拿它冒充「本次请求路径」的结果会让旧 CLI 的目录
 *  随新路径的错误一起回流。已解析同一 CLI 的旧可靠目录可以保留（带 error）。 */
export function piCatalogSnapshotFromProbe(result: PiCatalogProbeResult): PiCatalogSnapshot {
  const cliIdentity = result.cliIdentity?.trim();
  if (!cliIdentity) return { models: [], ...(result.ok ? {} : { error: result.error }) };
  const catalog = getPiCatalog(cliIdentity);
  return {
    models: piModelViews(cliIdentity),
    cliIdentity,
    ...(catalog ? { revision: catalog.revision } : {}),
    ...(result.ok ? {} : { error: result.error }),
  };
}

export interface PiCatalogProbeOptions {
  /** 设置页的 piCliPath（空 = 自动探测 PATH / npm 全局根）。 */
  explicitPath?: string;
  /** 显式刷新：绕过成功缓存与失败 TTL（仍单飞）。 */
  force?: boolean;
  /** 测试注入：版本探测（默认走共享 cliVersionProbe，会 spawn `pi --version`）。 */
  probeVersion?: (explicitPath?: string) => Promise<string | undefined>;
  /** 测试注入：CLI 解析（默认 `resolvePiCli`，会读文件系统与系统 Node）。 */
  resolveSpawn?: (args: string[], explicitPath?: string) => { command: string; args: string[]; entry?: string };
  /** 测试注入：替换真实子进程通道（返回已可 request 的通道）。 */
  createChannel?: (options: PiTransportOptions) => PiChannel;
  /** 测试注入：临时 cwd（默认 mkdtemp；注入时不删除）。 */
  cwd?: string;
  timeoutMs?: number;
}

let inflight: { key: string; promise: Promise<PiCatalogProbeResult> } | null = null;
/** 失败短 TTL 按 CLI 身份键隔离：A 的失败不能挡住 B 的探测。 */
const failedAt = new Map<string, number>();
/** 探针代数：新探针启动后，旧探针的迟到结果不得写回缓存。 */
let probeGeneration = 0;

function cachedResult(cliIdentity: string): PiCatalogProbeResult {
  return { ok: true, models: getPiCatalog(cliIdentity)?.models.length ?? 0, skipped: 'cached', cliIdentity };
}

/** 一次性探针（单飞 + 失败短 TTL + 代数隔离；全部按 CLI 身份键）。 */
export function warmPiCatalog(opts: PiCatalogProbeOptions = {}): Promise<PiCatalogProbeResult> {
  // **deadline 必须在身份解析之前建立**：piCliIdentity → resolvePiCli → assertNodeVersion
  // 的 Node 版本探测也是本次探针的一部分，必须共享同一预算（否则可再叠加 5s）。
  const timeoutMs = Math.max(1, opts.timeoutMs ?? PI_CATALOG_PROBE_TIMEOUT_MS);
  const deadline = Date.now() + timeoutMs;
  const remaining = (): number => Math.max(0, deadline - Date.now());
  let cliIdentity: string;
  try {
    cliIdentity = piCliIdentity(opts.explicitPath, { timeoutMs: remaining() });
    if (remaining() <= 0) {
      throw new NodeVersionProbeTimeout();
    }
  } catch (err) {
    const timedOut = err instanceof NodeVersionProbeTimeout || remaining() <= 0;
    if (timedOut) {
      recordProbeTimeout('identity', err instanceof Error ? err : new Error(String(err)));
      return Promise.resolve({
        ok: false,
        models: 0,
        skipped: 'timeout',
        error: 'Pi catalog probe identity timed out',
      });
    }
    const message = err instanceof Error ? err.message : String(err);
    log.warn('engine.pi', 'catalog probe identity failed', { error: message });
    return Promise.resolve({ ok: false, models: 0, error: message });
  }
  // 无 identity 的消费方以本次请求的 CLI 为权威路径；其它身份的目录仍可共存，
  // 旧活会话的迟到写入不会挤掉本次请求的缓存。
  setPiCatalogAuthority(cliIdentity);
  const cached = getPiCatalog(cliIdentity)?.models.length ?? 0;
  if (cached > 0 && !opts.force) return Promise.resolve(cachedResult(cliIdentity));
  // 同入口的非 force 单飞；force 必须取代在途请求（不能吞掉强制刷新）。
  if (inflight && inflight.key === cliIdentity && !opts.force) return inflight.promise;
  const failed = failedAt.get(cliIdentity) ?? 0;
  if (!opts.force && failed > 0 && Date.now() - failed < PI_CATALOG_PROBE_FAIL_TTL_MS) {
    return Promise.resolve({
      ok: false,
      models: cached,
      skipped: 'cooldown',
      error: 'Pi catalog probe cooling down',
      cliIdentity,
    });
  }
  const generation = ++probeGeneration;
  let run: Promise<PiCatalogProbeResult>;
  run = probeOnce(opts, generation, cliIdentity, deadline)
    .then((result) => {
      if (!result.ok) failedAt.set(cliIdentity, Date.now());
      else failedAt.delete(cliIdentity);
      return result;
    })
    .finally(() => {
      if (inflight?.promise === run) inflight = null;
    });
  inflight = { key: cliIdentity, promise: run };
  return run;
}

/** 测试/CLI 换代用：清空单飞与失败冷却（不动模型缓存本身）。 */
export function resetPiCatalogProbe(): void {
  inflight = null;
  failedAt.clear();
  probeGeneration += 1;
}

/** 总 deadline 超时（phase = version / request / dispose）。 */
class PiCatalogProbeTimeout extends Error {
  constructor(readonly phase: 'identity' | 'version' | 'request' | 'dispose') {
    super(`Pi catalog probe ${phase} timed out`);
  }
}

/** 用统一 deadline 竞速：超时即 reject，且给原 promise 挂 handler（不产生 unhandled）。 */
function raceDeadline<T>(promise: Promise<T>, ms: number, phase: PiCatalogProbeTimeout['phase']): Promise<T> {
  if (ms <= 0) return Promise.reject(new PiCatalogProbeTimeout(phase));
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new PiCatalogProbeTimeout(phase)), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function recordProbeTimeout(phase: PiCatalogProbeTimeout['phase'], err: Error): void {
  // 超时是「本端没有在批准上界内完成」的协议/时序异常：留痕但不含凭据/正文。
  compatAudit.record('pi', 'protocol-mismatch', `catalog probe ${phase} timed out`, { phase });
  log.warn('engine.pi', 'catalog probe timeout', { phase }, err);
}

async function probeOnce(
  opts: PiCatalogProbeOptions,
  generation: number,
  cliIdentity: string,
  deadline: number,
): Promise<PiCatalogProbeResult> {
  const startedAt = Date.now();
  const explicitPath = opts.explicitPath?.trim() || undefined;
  const probeVersion = opts.probeVersion ?? probePiVersionAsync;
  // deadline 由 warmPiCatalog 在身份解析前建立；版本门/RPC/dispose 共用剩余预算。
  const remaining = (): number => Math.max(0, deadline - Date.now());
  let tempCwd: string | undefined;
  let channel: PiChannel | undefined;
  let cleanupTimedOut = false;
  /** 实际入口：初始 identity 未解析（空串）时，以 resolver 产出的入口/命令为准
   *  （与 PiAdapter 同一 fallback）；否则沿用请求侧身份键。 */
  let effectiveIdentity = cliIdentity;

  const core = async (): Promise<PiCatalogProbeResult> => {
    let version: string | undefined;
    try {
      version = await raceDeadline(probeVersion(explicitPath), remaining(), 'version');
    } catch (err) {
      if (err instanceof PiCatalogProbeTimeout) {
        recordProbeTimeout('version', err);
        return { ok: false, models: 0, skipped: 'timeout', error: err.message };
      }
      // 版本探测失败不等于版本旧（PiAdapter.assertPiProtocolVersion 同口径）：
      // 放行到实际 spawn，让协议/CLI 自己报错。
    }
    if (version && compareVersions(version, PI_MIN_VERSION) < 0) {
      log.warn('engine.pi', 'catalog probe skipped: unsupported version', { version, min: PI_MIN_VERSION });
      return {
        ok: false,
        models: 0,
        skipped: 'version',
        // 与适配器同一个文案（含升级命令）：设置页只渲染 `error`，光说「older than」不可执行。
        error: piVersionGateMessage(version),
      };
    }

    tempCwd = opts.cwd ?? mkdtempSync(join(tmpdir(), 'cyberslots-pi-catalog-'));
    const spawn = opts.resolveSpawn
      ? opts.resolveSpawn([...PI_CATALOG_PROBE_ARGS], explicitPath)
      : resolvePiCli([...PI_CATALOG_PROBE_ARGS], explicitPath, { timeoutMs: remaining() });
    if (!effectiveIdentity) {
      // 初始身份未解析但 spawn 已解析：实际入口就是本次 CLI 身份（不得把成功
      // 目录钉在空身份下，也不得让旧 CLI 的迟到写入继续占着权威）。
      effectiveIdentity = spawn.entry ?? spawn.command;
      if (generation === probeGeneration) setPiCatalogAuthority(effectiveIdentity, 'probe');
    }
    // 同步解析（PATH/npm 根扫描）不可中断，但解析完已过 deadline 就不再 spawn。
    if (remaining() <= 0) {
      const err = new PiCatalogProbeTimeout('request');
      recordProbeTimeout('request', err);
      return { ok: false, models: 0, skipped: 'timeout', error: err.message };
    }
    const transportOptions: PiTransportOptions = {
      command: spawn.command,
      args: spawn.args,
      cwd: tempCwd,
      env: piSpawnEnv(),
      onFrame: () => undefined,
      onExit: () => undefined,
    };
    if (opts.createChannel) {
      channel = opts.createChannel(transportOptions);
    } else {
      const transport = new PiProcessTransport(transportOptions);
      transport.start();
      channel = transport;
    }
    // 请求 timeout 传剩余 deadline（不是固定 15s）：PiProcessTransport 在超时会
    // reject 并**删除 pending**；外层 race 只是同一 deadline 的兜底。
    const res = await raceDeadline(
      channel.request({ type: 'get_available_models' }, { timeoutMs: remaining() }),
      remaining(),
      'request',
    );
    if (!res.success) {
      compatAudit.record('pi', 'rejected-method', 'catalog probe: get_available_models failed', res.error);
      return { ok: false, models: 0, error: res.error ?? 'get_available_models failed' };
    }
    const models = (res.data as { models?: PiModel[] } | undefined)?.models;
    if (!Array.isArray(models)) {
      compatAudit.record('pi', 'protocol-mismatch', 'catalog probe: get_available_models malformed');
      return { ok: false, models: 0, error: 'get_available_models returned malformed data' };
    }
    // 与 PiAdapter.refreshModels 同一过滤口径（只认 provider/id 合法且排除 google-antigravity 旁路）。
    const valid = models.filter(isAllowedPiModel);
    if (valid.length === 0) {
      // 未配置凭据时可能合法地返回空目录：不写缓存（否则会把一次空读数钉成
      // 「没有模型」），但按失败计冷却，避免设置页每次重开都白 spawn。
      return { ok: false, models: 0, error: 'Pi returned no models (credentials may not be configured)' };
    }
    // 代数隔离：路径变更/新探针已启动时，旧探针的迟到结果不得覆盖新缓存。
    if (generation === probeGeneration) rememberPiCatalog(valid, effectiveIdentity);
    log.info('engine.pi', 'catalog probe ok', {
      models: valid.length,
      ms: Date.now() - startedAt,
      version,
    });
    return { ok: true, models: valid.length };
  };

  let result: PiCatalogProbeResult;
  try {
    result = await core();
  } catch (err) {
    if (err instanceof PiCatalogProbeTimeout) {
      recordProbeTimeout(err.phase, err);
      result = { ok: false, models: 0, skipped: 'timeout', error: err.message };
    } else {
      const message = err instanceof Error ? err.message : String(err);
      log.warn('engine.pi', 'catalog probe failed', { ms: Date.now() - startedAt }, err);
      result = { ok: false, models: 0, error: message };
    }
  } finally {
    if (channel) {
      const left = remaining();
      if (left <= 0) {
        cleanupTimedOut = true;
        recordProbeTimeout('dispose', new PiCatalogProbeTimeout('dispose'));
        // 已超过总 deadline：dispose 继续在后台 kill，但不再阻塞调用方。
        void channel.dispose().catch(() => undefined);
      } else {
        try {
          await raceDeadline(
            Promise.resolve().then(() => channel!.dispose()),
            left,
            'dispose',
          );
        } catch (err) {
          if (err instanceof PiCatalogProbeTimeout) {
            cleanupTimedOut = true;
            recordProbeTimeout('dispose', err);
          }
        }
      }
    }
    if (!opts.cwd && tempCwd) {
      try {
        rmSync(tempCwd, { recursive: true, force: true });
      } catch {
        /* 临时目录清理尽力而为 */
      }
    }
  }
  // 目录已拿到但进程收尾超出总上界：如实标失败（IPC 仍会带回已缓存的 models，
  // 由设置页显示 error），不把「cleanup 超时」伪装成成功。
  if (cleanupTimedOut && result.ok) {
    result = { ...result, ok: false, skipped: 'timeout', error: 'Pi catalog probe cleanup timed out' };
  }
  return { ...result, cliIdentity: effectiveIdentity };
}
