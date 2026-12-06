import type { SessionConfigOption } from '@agentclientprotocol/sdk';

import {
  antigravityCanonicalModelId,
  antigravityEffortFromModelId,
  type AntigravityAccountTierInfo,
  type AntigravityCatalogModelView,
} from '@shared/antigravity';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import { sleep } from '../../util/async';
import { withDeadline } from '../../util/async';
import { parseCliSemverToken } from '../cliVersionProbe';
import { compatAudit } from '../compatAudit';
import {
  createAntigravityAcpProcess,
  type AntigravityAcpProcess,
  type AntigravityAcpProcessOptions,
} from './AntigravityAcpProcess';
import type { AntigravityCredentialSpec as AntigravityAccountEnvironment } from '../../providers/antigravity/ports';
import { configOption, configValues } from '../acp/acpWire';
import {
  antigravityCatalogViews,
  getAntigravityCatalog,
  onAntigravityCatalogForgotten,
  rememberAntigravityCatalog,
  setAntigravityCatalogAuthority,
} from './antigravityCatalog';
import { extractAntigravitySessionTier, isAntigravityAuthRequired, str } from './antigravityProtocol';
import { agyRecord } from './dialect/wireParse';
import {
  antigravityCliIdentity,
  antigravityCliMissingMessage,
  antigravitySpawnEnv,
  probeAntigravityVersion,
  resolveAntigravityCli,
  type AntigravitySpawnSpec,
} from './resolveAntigravity';

export const ANTIGRAVITY_CATALOG_PROBE_TIMEOUT_MS = 20_000;
const FAIL_TTL_MS = 60_000;
const MAX_MODELS = 32;

export interface AntigravityCatalogProbeResult {
  ok: boolean;
  models: number;
  error?: string;
  skipped?: 'cached' | 'cooldown';
  cliIdentity?: string;
}

export interface AntigravityCatalogProbeOptions {
  cliPath?: string;
  account?: AntigravityAccountEnvironment;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  force?: boolean;
  timeoutMs?: number;
  settleMs?: number;
  resolveSpawn?: (args: string[], explicitPath?: string) => AntigravitySpawnSpec;
  createProcess?: (options: AntigravityAcpProcessOptions) => AntigravityAcpProcess;
}

/** 在途探测：**按 catalogKey 分键**。账号槽/CLI 身份不同 = 不同目录，彼此
 *  并发时各自持有自己的在途 promise（旧实现是单个全局槽：第二个槽起探测会
 *  顶掉第一个槽的登记）。 */
const inflight = new Map<string, Promise<AntigravityCatalogProbeResult>>();
const failedAt = new Map<string, number>();
/** 每个 catalogKey 各自的代数：只有**同一目录**的更新探测才能让旧探测的迟到
 *  结果失效；槽 2 的探测绝不能把槽 1 的并发结果当成过期丢弃。 */
const generations = new Map<string, number>();

function invalidateProbeKey(cliIdentity: string): void {
  generations.set(cliIdentity, (generations.get(cliIdentity) ?? 0) + 1);
  failedAt.delete(cliIdentity);
  const inflightPrefix = `${cliIdentity}|`;
  for (const key of [...inflight.keys()]) {
    if (key.startsWith(inflightPrefix)) inflight.delete(key);
  }
}

/** 作废指定目录键（省略则作废全部键）的在途探针与失败冷却，防重登/降级/CLI 升级后旧结果回灌或卡 60s 冷却。 */
export function invalidateAntigravityCatalogProbe(cliIdentity?: string): void {
  if (cliIdentity !== undefined) {
    invalidateProbeKey(cliIdentity);
    return;
  }
  const allKeys = new Set<string>([...generations.keys(), ...failedAt.keys()]);
  for (const key of inflight.keys()) {
    const idx = key.indexOf('|');
    if (idx > 0) allKeys.add(key.slice(0, idx));
  }
  for (const key of allKeys) {
    generations.set(key, (generations.get(key) ?? 0) + 1);
  }
  failedAt.clear();
  inflight.clear();
}

onAntigravityCatalogForgotten(({ cliIdentity, cliPrefix, validSlots }) => {
  if (cliIdentity !== undefined) {
    invalidateProbeKey(cliIdentity);
    return;
  }
  if (cliPrefix && validSlots) {
    const allKeys = new Set<string>([...generations.keys(), ...failedAt.keys()]);
    for (const key of inflight.keys()) {
      const idx = key.indexOf('|');
      if (idx > 0) allKeys.add(key.slice(0, idx));
    }
    for (const key of allKeys) {
      if (!key.startsWith(cliPrefix)) continue;
      const slot = Number(key.slice(cliPrefix.length));
      if (Number.isInteger(slot) && !validSlots.has(slot)) invalidateProbeKey(key);
    }
  }
});

function cached(cliIdentity: string): AntigravityCatalogProbeResult {
  return { ok: true, models: getAntigravityCatalog(cliIdentity)?.models.length ?? 0, skipped: 'cached', cliIdentity };
}

function thinkingOf(options: SessionConfigOption[]): { efforts: string[]; defaultEffort?: string } {
  const option = configOption(options, 'thought_level');
  return {
    efforts: configValues(option),
    ...(typeof option?.currentValue === 'string' ? { defaultEffort: option.currentValue } : {}),
  };
}

/** 模型名去掉尾部思考档——深度由独立选择器承载，不再写进名字。 */
function modelNameWithoutEffort(name: string): string {
  return name.replace(/\s*\((?:low|medium|high|xhigh)\)\s*$/i, '').trim() || name;
}

/** configOptions.model 的 canonical 选项（ACP 权威模型身份）。 */
export function canonicalModelOptions(options: SessionConfigOption[]): Array<{ slug: string; name?: string; description?: string }> {
  const option = configOption(options, 'model');
  if (!option || !('options' in option) || !Array.isArray(option.options)) return [];
  const out: Array<{ slug: string; name?: string; description?: string }> = [];
  const push = (rawItem: unknown): void => {
    const item = agyRecord(rawItem);
    if (!item) return;
    const slug = str(item.value);
    if (!slug) return;
    const name = str(item.name);
    const description = str(item.description);
    out.push({ slug, ...(name ? { name } : {}), ...(description ? { description } : {}) });
  };
  for (const rawItem of option.options) {
    const item = agyRecord(rawItem);
    const nested = item ? (item as { options?: unknown }).options : undefined;
    if (Array.isArray(nested)) {
      for (const child of nested) push(child);
    } else {
      push(item);
    }
  }
  return out;
}

const EFFORT_ORDER: Record<string, number> = {
  low: 0,
  medium: 1,
  high: 2,
  xhigh: 3,
  max: 4,
};

function sortEfforts(efforts: readonly string[]): string[] {
  return [...efforts].sort((a, b) => (EFFORT_ORDER[a] ?? 99) - (EFFORT_ORDER[b] ?? 99));
}

function variantEffortsForModel(
  slug: string,
  advertised: ReadonlyArray<{ modelId: string; name?: string }>,
  sourceIds: readonly string[],
): { efforts: string[]; firstEffort?: string; displayName?: string } {
  const seen = new Set<string>();
  let firstEffort: string | undefined;
  let displayName: string | undefined;
  for (const item of advertised) {
    if (!item || typeof item.modelId !== 'string' || !item.modelId || antigravityCanonicalModelId(item.modelId, sourceIds) !== slug) continue;
    if (!displayName && typeof item.name === 'string' && item.name) displayName = modelNameWithoutEffort(item.name);
    const effort = antigravityEffortFromModelId(item.modelId, sourceIds);
    if (!effort) continue;
    if (!firstEffort) firstEffort = effort;
    seen.add(effort);
  }
  return {
    efforts: sortEfforts([...seen]),
    ...(firstEffort ? { firstEffort } : {}),
    ...(displayName ? { displayName } : {}),
  };
}

/** 没有 model configOptions 时的兜底：把 availableModels 的 variant 矩阵按基名折叠。 */
export function fallbackModelOptions(availableModels: ReadonlyArray<{ modelId: string; name?: string }>): Array<{ slug: string; name?: string }> {
  const ids = availableModels
    .map((model) => (model && typeof model.modelId === 'string' ? model.modelId : ''))
    .filter(Boolean);
  const seen = new Set<string>();
  const out: Array<{ slug: string; name?: string }> = [];
  for (const model of availableModels) {
    if (!model || typeof model.modelId !== 'string' || !model.modelId) continue;
    const slug = antigravityCanonicalModelId(model.modelId, ids);
    if (seen.has(slug)) continue;
    seen.add(slug);
    out.push({ slug, ...(typeof model.name === 'string' && model.name ? { name: model.name } : {}) });
  }
  return out;
}

/** 从 ACP `session/new` 响应中直接提取标准化模型目录与官方 `tier`（供目录探针、预热与适配器共用）。 */
export function extractAntigravityCatalogFromSession(session: {
  configOptions?: SessionConfigOption[] | null;
  models?: { availableModels?: ReadonlyArray<{ modelId: string; name?: string }> | null; currentModelId?: string | null } | null;
  _meta?: unknown;
}): {
  models: AntigravityCatalogModelView[];
  hasVariantMatrix: boolean;
  initialModel: string;
  tier?: AntigravityAccountTierInfo;
} {
  const configOptions = Array.isArray(session?.configOptions) ? session.configOptions : [];
  const configModels = canonicalModelOptions(configOptions);
  const advertised = Array.isArray(session?.models?.availableModels) ? session.models.availableModels : [];
  const sourceModels: Array<{ slug: string; name?: string; description?: string }> =
    configModels.length ? configModels : fallbackModelOptions(advertised);
  const sourceIds = sourceModels.map((model) => model.slug);
  const initialModel = antigravityCanonicalModelId(
    str(configOption(configOptions, 'model')?.currentValue) ?? str(session?.models?.currentModelId) ?? '',
    sourceIds,
  );
  const initialThinking = thinkingOf(configOptions);
  const hasVariantMatrix = advertised.some(
    (item) =>
      Boolean(item && typeof item.modelId === 'string' && item.modelId) &&
      antigravityEffortFromModelId(item.modelId, sourceIds) !== undefined,
  );
  const models: AntigravityCatalogModelView[] = sourceModels.slice(0, MAX_MODELS).map((model) => {
    const variant = hasVariantMatrix ? variantEffortsForModel(model.slug, advertised, sourceIds) : undefined;
    const hasVariantEfforts = Boolean(variant && variant.efforts.length > 0);
    const displayName = model.name ? modelNameWithoutEffort(model.name) : variant?.displayName;
    const initialEfforts = model.slug === initialModel ? initialThinking.efforts : [];
    const efforts = hasVariantEfforts
      ? initialEfforts.length > 0 && variant!.efforts.every((effort) => initialEfforts.includes(effort))
        ? [...initialEfforts]
        : [
            ...variant!.efforts,
            ...initialEfforts.filter((effort) => !variant!.efforts.includes(effort)),
          ]
      : [...initialEfforts];
    const defaultEffort = hasVariantEfforts
      ? variant!.firstEffort
      : model.slug === initialModel
        ? initialThinking.defaultEffort
        : undefined;
    return {
      slug: model.slug,
      ...(displayName ? { displayName } : {}),
      ...(model.description ? { description: model.description } : {}),
      efforts,
      ...(defaultEffort ? { defaultEffort } : {}),
    };
  });
  const tier = extractAntigravitySessionTier(session);
  return { models, hasVariantMatrix, initialModel, ...(tier ? { tier } : {}) };
}

export function warmAntigravityCatalog(options: AntigravityCatalogProbeOptions = {}): Promise<AntigravityCatalogProbeResult> {
  let spec: ReturnType<typeof resolveAntigravityCli>;
  try {
    spec = (options.resolveSpawn ?? resolveAntigravityCli)(options.account?.acpArgs ?? ['acp'], options.cliPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn('engine.antigravity', 'catalog resolve cli failed', { slot: options.account?.slot, error: message });
    return Promise.resolve({ ok: false, models: 0, error: message });
  }
  if (spec.missing) {
    // 未安装：不 spawn（否则 Windows 上是一条无意义的 `spawn EINVAL`）、也不登记目录身份
    // ——那会把「猜的命令」当成一个可探测的目录键缓存下来。
    const message = antigravityCliMissingMessage(options.cliPath);
    log.debug('engine.antigravity', 'catalog probe skipped: agy not found', { slot: options.account?.slot });
    return Promise.resolve({ ok: false, models: 0, error: message });
  }
  const cliIdentity = options.account?.catalogKey ?? spec.entry ?? antigravityCliIdentity(options.cliPath) ?? spec.command;
  const knownVersion = options.resolveSpawn ? undefined : probeAntigravityVersion(options.cliPath);
  const env = options.account?.env ?? options.env;
  // 备用槽探针不得改写全局 authority（默认槽才是「当前账号」的权威目录）。
  if (!options.account || options.account.slot === 1) {
    setAntigravityCatalogAuthority(cliIdentity);
  }
  if (!options.force && (getAntigravityCatalog(cliIdentity, knownVersion)?.models.length ?? 0) > 0) {
    return Promise.resolve(cached(cliIdentity));
  }
  const failed = failedAt.get(cliIdentity);
  if (!options.force && failed && Date.now() - failed < FAIL_TTL_MS) {
    return Promise.resolve({ ok: false, models: 0, error: 'Antigravity catalog probe recently failed', skipped: 'cooldown', cliIdentity });
  }
  const key = `${cliIdentity}|${options.force ? 'force' : 'normal'}|${env?.GEMINI_HOME ?? ''}`;
  const pending = inflight.get(key);
  if (pending) return pending;
  const currentGeneration = (generations.get(cliIdentity) ?? 0) + 1;
  generations.set(cliIdentity, currentGeneration);
  const timeoutMs = options.timeoutMs ?? ANTIGRAVITY_CATALOG_PROBE_TIMEOUT_MS;
  const promise = (async (): Promise<AntigravityCatalogProbeResult> => {
    // spawn 必须落在 try 内：CLI 不可执行时 `spawn()` 可能**同步**抛（Windows 上 .cmd 是 EINVAL），
    // 落到 try 之外就会让本函数返回 rejected promise（旧实现正是如此：`pending` 里无人 catch，
    // 每次 buildCatalog 都往 app.error 甩一条 unhandled rejection），而不是 `{ok:false, error}`。
    let acpProcess: AntigravityAcpProcess | undefined;
    try {
      acpProcess = (options.createProcess ?? createAntigravityAcpProcess)({
        command: spec.command,
        args: spec.args,
        cwd: options.cwd ?? process.cwd(),
        env: antigravitySpawnEnv(spec, env),
        shell: spec.shell === true,
        handlers: {
          sessionUpdate: async () => undefined,
          requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
        },
      });
      const deadline = <T>(promise: Promise<T>, phase: string): Promise<T> => withDeadline(promise, timeoutMs, () => new Error(`Antigravity catalog ${phase} timed out`));
      const initResult = await deadline(acpProcess.connection.initialize({
        protocolVersion: 1,
        clientInfo: { name: 'CyberSlots', version: '0.1.0' },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }), 'initialize');
      const rawAgentVersion = str(initResult?.agentInfo?.version);
      const initVersion =
        knownVersion ??
        (rawAgentVersion ? parseCliSemverToken(rawAgentVersion) ?? rawAgentVersion : undefined);
      const session = await deadline(acpProcess.connection.newSession({ cwd: options.cwd ?? process.cwd(), mcpServers: [] }), 'session/new');
      // 模型身份取 configOptions.model 的 canonical 基名；availableModels 是
      // 「基名 × 深度」矩阵：一旦矩阵已带 variant 后缀（agy 1.5.x 常态），直接从中提取
      // 全部模型的 efforts 与默认档，免去逐模型 set_model + loadSession 的高频空转风暴。
      const { models, hasVariantMatrix, initialModel, tier } = extractAntigravityCatalogFromSession(session);
      if (!hasVariantMatrix) {
        for (const model of models) {
          try {
            await deadline(acpProcess.connection.unstable_setSessionModel({ sessionId: session.sessionId, modelId: model.slug }), 'session/set_model');
            if ((options.settleMs ?? 60) > 0) await sleep(options.settleMs ?? 60);
            let configs: SessionConfigOption[] = session.configOptions ?? [];
            try {
              const loaded = await deadline(acpProcess.connection.loadSession({
                sessionId: session.sessionId,
                cwd: options.cwd ?? process.cwd(),
                mcpServers: [],
              }), 'session/load');
              configs = loaded.configOptions ?? configs;
            } catch {
              const current = configOption(configs, 'thought_level')?.currentValue;
              if (typeof current === 'string') {
                const response = await deadline(acpProcess.connection.setSessionConfigOption({
                  sessionId: session.sessionId,
                  configId: 'thought_level',
                  value: current,
                }), 'session/set_config_option');
                configs = response.configOptions;
              }
            }
            const thinking = thinkingOf(configs);
            model.efforts = thinking.efforts;
            if (thinking.defaultEffort) model.defaultEffort = thinking.defaultEffort;
            else delete model.defaultEffort;
          } catch (error) {
            compatAudit.record('antigravity', 'rejected-method', `catalog model probe failed: ${model.slug}`, error instanceof Error ? error.message : String(error));
          }
        }
        if (initialModel) {
          await acpProcess.connection.unstable_setSessionModel({ sessionId: session.sessionId, modelId: initialModel }).catch((error) => {
            compatAudit.record('antigravity', 'rejected-method', 'catalog restore initial model failed', error instanceof Error ? error.message : String(error));
          });
        }
      }
      await acpProcess.connection.closeSession({ sessionId: session.sessionId }).catch((error) => {
        compatAudit.record('antigravity', 'rejected-method', 'catalog session/close failed', error instanceof Error ? error.message : String(error));
      });
      if (generations.get(cliIdentity) === currentGeneration) {
        if (models.length > 0 || !getAntigravityCatalog(cliIdentity)) {
          rememberAntigravityCatalog(models, cliIdentity, initVersion, tier, { skipIfUnchanged: true });
        }
        failedAt.delete(cliIdentity);
      }
      log.info('engine.antigravity', 'catalog probe ok', { cliIdentity, models: models.length });
      return { ok: true, models: models.length, cliIdentity };
    } catch (error) {
      const auth = isAntigravityAuthRequired(error);
      const message = auth
        ? L(
            'Antigravity CLI 未登录：请先运行 agy acp --login 完成官方登录',
            'Antigravity CLI is not signed in: run `agy acp --login` first to complete sign-in',
          )
        : error instanceof Error ? error.message : String(error);
      if (generations.get(cliIdentity) === currentGeneration) failedAt.set(cliIdentity, Date.now());
      compatAudit.record('antigravity', 'protocol-mismatch', auth ? 'catalog auth required' : 'catalog probe failed', message);
      log.warn('engine.antigravity', 'catalog probe failed', { cliIdentity, error: message });
      return { ok: false, models: 0, error: message, cliIdentity };
    } finally {
      // dispose 也不能把「本函数只 resolve」这条承诺打破：它一抛，finally 会把
      // 返回 promise 重新变成 rejected（调用方只处理 `{ok:false}`）。
      await acpProcess?.dispose().catch(() => undefined);
    }
  })();
  inflight.set(key, promise);
  void promise.catch(() => undefined).finally(() => {
    // `catch` 不是装饰：本函数保证返回 `{ok:false}` 而不 reject，但 dispose/测试注入
    // 仍可能把在建的 promise 弄成 rejected —— `.finally()` 派生链上的 rejection 没人接住
    // 就是一条 unhandled rejection（旧事故形态），所以先吞再清登记。
    if (inflight.get(key) === promise) inflight.delete(key);
  });
  return promise;
}

export function antigravityCatalogSnapshotFromProbe(
  result: AntigravityCatalogProbeResult,
  expectedCliVersion?: string,
): {
  models: ReturnType<typeof antigravityCatalogViews>;
  cliIdentity?: string;
  revision?: number;
  error?: string;
} {
  const cliIdentity = result.cliIdentity;
  const catalog = cliIdentity ? getAntigravityCatalog(cliIdentity, expectedCliVersion) : undefined;
  return {
    // 契约 477：无 cliIdentity 的失败结果严禁回落全局 authority，必须返回空列表。
    models: catalog ? catalog.models : [],
    ...(cliIdentity ? { cliIdentity } : {}),
    ...(catalog ? { revision: catalog.revision } : {}),
    ...(result.ok ? {} : { error: result.error }),
  };
}
