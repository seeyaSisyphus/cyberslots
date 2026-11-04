/**
 * 引擎+模型 → 上下文窗口大小（token）的主进程解析器。
 *
 * 用途：切模型瞬间即时同步 ContextRing/手机端占用卡的窗口值（SessionManager
 * 在 models.update 后调用）。真值始终以引擎回合上报为准（usage.update /
 * claude result.modelUsage），这里只提供「不用等下个回合」的桥接值：
 *  - codex：用户 model_catalog_json（含 directExposure 补丁副本的同源窗口）；
 *  - kimi：~/.kimi-code config.toml 的 max_context_size；
 *  - omp / opencode / dsh：各目录服务的缓存目录；
 *  - claude：习得窗口表（modelWindows，引擎回合真实上报值，跨会话共享）。
 * 目录未就绪/未声明一律返回 undefined（保持原值，等引擎回推），绝不猜值。
 */

import { readCodexConfigAsync, readKimiConfigAsync } from '../config/engineConfigs';
import { log } from '../log/logger';
import type { EngineId } from '@shared/types';
import type { DshCatalogService } from './dsh/DshCatalog';
import { getPiCatalog } from './pi/piCatalog';
import type { OpencodeServerHost } from './opencode/OpencodeServerHost';
import { resolveClaudeActualModelId, resolveClaudeCustomModelId } from './claude/resolveClaude';
import { claudeModelWindows } from './claude/modelWindows';
import { fetchOmpCatalogCached } from './ompShared/resolveOmp';

export interface ModelContextWindowDeps {
  opencodeHost?: OpencodeServerHost;
  dshCatalog?: DshCatalogService;
}

/** 目录里按 slug 找窗口，**精确优先、唯一后缀兜底**。
 *
 *  为什么要后缀兜底：目录 slug 与用户实际选定的 model 值常不同形 —— 实测 cc-switch
 *  生成的 codex 目录 9 条全是 `wb:global:deepseek-v4.1-flash` 这类带供应商前缀的形态，
 *  而 `settings.engineDefaults.codex.modelId` 存的是 `deepseek-flash`。精确匹配落空会让
 *  窗口变 undefined，而窗口是切引擎预检的**分母**（tier 判定、「正文全留」档的预算）——
 *  分母没了，整条出路就静默消失。
 *
 *  **只在唯一命中时采纳**：多个候选（如同时有 `a:x` 与 `b:x`）说明短名有歧义，宁可
 *  维持 undefined（契约：不猜值），由引擎回合上报补齐。
 *
 *  `onHit`（可选）把**命中方式**交回调用方留痕：精确命中与「唯一残段兜底」在返回值上
 *  无法区分，而后者可能选到语义不同的同尾模型（`a:x` vs `x`）—— 窗口取错，预检的 tier
 *  与「正文全留」的预算跟着错，排障时必须能回溯到是哪条 slug 给的。 */
/** 取 slug 的最后一段：codex/omp 用 `:` 分隔 provider，opencode/dsh 用 `/` ——
 *  两族共用同一兜底规则，否则 `deepseek-official/deepseek-flash` 的短名永远
 *  命中不了 `deepseek-flash`（这正是 opencode/dsh 窗口解析静默落空的成因之一）。 */
function shortSlug(slug: string): string {
  return slug.split(/[:/]/).filter(Boolean).pop() ?? slug;
}

export function catalogEntryBySlug<T>(
  models: readonly T[],
  modelId: string,
  slugOf: (m: T) => string,
): { entry: T; how: 'exact' | 'suffix' } | undefined {
  const exact = models.find((m) => slugOf(m) === modelId);
  if (exact) return { entry: exact, how: 'exact' };
  const short = shortSlug(modelId);
  if (!short) return undefined;
  const hits = models.filter((m) => shortSlug(slugOf(m)) === short);
  return hits.length === 1 ? { entry: hits[0]!, how: 'suffix' } : undefined;
}

export function windowByCatalogSlug<T>(
  models: readonly T[],
  modelId: string,
  slugOf: (m: T) => string,
  windowOf: (m: T) => number | undefined,
  onHit?: (info: { how: 'exact' | 'suffix'; slug: string }) => void,
): number | undefined {
  const hit = catalogEntryBySlug(models, modelId, slugOf);
  if (!hit) return undefined;
  onHit?.({ how: hit.how, slug: slugOf(hit.entry) });
  return windowOf(hit.entry);
}

/** 窗口未命中时留痕（方案 §6-6②）。
 *
 *  窗口是切引擎预检的 tier 判据与「正文全留」档预算的**分母** —— 分母缺失会让整条出路
 *  静默消失（回落 40k 地板），而「为什么没有窗口」有四种完全不同的成因：目录服务拿不到
 *  （未注入 / 服务未起 / 拉取失败 → `catalog.error`）、目录拿到了但是空的、模型不在目录里
 *  （用户选的模型目录没收录）、模型在目录里但**那条没声明窗口**。不区分就没法排查
 *  「为何落 40k」，更没法区分「换个模型」与「等目录就绪」两种处置。
 *
 *  走 debug 级：解析在每次 models.update 与 fork 时都跑，miss 属常态（目录尚未就绪）。 */
function logWindowMiss(
  engine: EngineId,
  modelId: string,
  catalog: { models: readonly unknown[]; error?: string } | undefined,
  /** 目录里是否**认得**这个模型（slug 命中，只是没给出窗口值）。 */
  modelFound = false,
): void {
  log.debug('session', 'context window miss', {
    engine,
    modelId,
    reason: !catalog
      ? 'catalog-unavailable'
      : catalog.models.length === 0
        ? 'catalog-empty'
        : modelFound
          ? 'window-not-declared'
          : 'model-not-in-catalog',
    catalogModels: catalog?.models.length ?? 0,
    ...(catalog?.error ? { catalogError: catalog.error } : {}),
  });
}

/** 目录里是否**认得**这个模型（精确或唯一后缀命中，只是没给出窗口值）。
 *  匹配语义与 `windowByCatalogSlug` 同源（`split(':').pop()` 的同尾规则），本函数只服务
 *  日志归因 —— 它区分「模型不在目录里（换个模型）」与「在目录里但没声明窗口（等目录/换口径）」。 */
function slugKnown(models: readonly { slug: string }[], modelId: string): boolean {
  const short = shortSlug(modelId);
  return models.some((m) => m.slug === modelId || (!!short && shortSlug(m.slug) === short));
}

/** 后缀兜底命中时留痕：返回值上看不出窗口是「这条 slug 精确给的」还是「同尾唯一一条兜的」，
 *  而后者可能语义不同（`a:x` vs `x`）——窗口一旦取错，预检 tier 与 keep-prose 预算都错。 */
function logSuffixHit(engine: EngineId, modelId: string, hit: { how: 'exact' | 'suffix'; slug: string }): void {
  if (hit.how !== 'suffix') return;
  log.debug('session', 'context window resolved by unique suffix fallback', { engine, modelId, slug: hit.slug });
}

export async function resolveModelContextWindow(
  engine: EngineId | undefined,
  modelId: string,
  deps: ModelContextWindowDeps,
): Promise<number | undefined> {
  if (!engine || !modelId) return undefined;
  try {
    switch (engine) {
      case 'kimi': {
        const snap = await readKimiConfigAsync();
        const all = snap.providers.flatMap((p) => p.models);
        for (const p of snap.providers) {
          const hit = p.models.find((m) => m.alias === modelId);
          if (hit?.maxContextSize) return hit.maxContextSize;
        }
        logWindowMiss('kimi', modelId, { models: all }, all.some((m) => m.alias === modelId));
        return undefined;
      }
      case 'codex': {
        const snap = await readCodexConfigAsync();
        const models = snap.catalogModels ?? [];
        // 目录 slug 与「用户实际选定的 model 值」未必逐字相同：cc-switch 生成的目录把
        // 供应商前缀写进 slug（实测本机 9 条全是 `wb:global:…` / `deepseek:…` 形态），
        // 而 settings.engineDefaults 里存的是不带前缀的短名（`deepseek-flash`）——
        // 精确匹配落空 ⇒ 窗口 undefined ⇒ 切引擎预检的 tier 判据与「正文全留」档的
        // 预算（都以窗口为分母）全部失效。故精确未命中时按**冒号分段后缀**兜一次：
        // 只在唯一命中时采纳（多义即不猜，维持 undefined 的既有契约）。
        const window = windowByCatalogSlug(models, modelId, (m) => m.slug, (m) => m.contextWindow, (hit) =>
          logSuffixHit('codex', modelId, hit),
        );
        if (window === undefined) logWindowMiss('codex', modelId, { models }, slugKnown(models, modelId));
        return window;
      }
      case 'omp': {
        // omp 的模型目录来自 `fetchOmpCatalogCached`（进程级缓存），窗口读数
        // 与目录同源。
        const catalog = await fetchOmpCatalogCached(false);
        // 同 codex：omp 目录 slug 也可能带 `workbuddy/` 之类前缀，而会话 meta 里存短名。
        const window = windowByCatalogSlug(catalog.models, modelId, (m) => m.slug, (m) => m.contextWindow, (hit) =>
          logSuffixHit(engine, modelId, hit),
        );
        if (window === undefined) logWindowMiss(engine, modelId, catalog, slugKnown(catalog.models, modelId));
        return window;
      }
      case 'opencode': {
        const catalog = await deps.opencodeHost?.getCatalog(false);
        const window = catalog
          ? windowByCatalogSlug(catalog.models, modelId, (m) => m.slug, (m) => m.contextWindow, (hit) =>
              logSuffixHit('opencode', modelId, hit),
            )
          : undefined;
        if (window === undefined) {
          logWindowMiss('opencode', modelId, catalog, !!catalog && slugKnown(catalog.models, modelId));
        }
        return window;
      }
      case 'dsh': {
        const catalog = await deps.dshCatalog?.get(false);
        const window = catalog
          ? windowByCatalogSlug(catalog.models, modelId, (m) => m.slug, (m) => m.contextWindow, (hit) =>
              logSuffixHit('dsh', modelId, hit),
            )
          : undefined;
        // dsh 目录**不声明** contextWindow（窗口由会话内 request/context 学得），
        // 所以这里不把「命中条目但无窗口」当异常；调用方会回退已学窗口。
        if (window === undefined && catalog) {
          logWindowMiss('dsh', modelId, catalog, slugKnown(catalog.models, modelId));
        }
        return window;
      }
      case 'pi': {
        // Pi 目录只能从活会话的 `get_available_models` 得到（无独立 CLI 目录命令），
        // 故读进程级缓存（适配器启动/切模型时写入）。缓存空 = 尚无会话拉过目录 →
        // 如实 miss（调用方回退已学窗口/静态地板，不编造）。
        const catalog = getPiCatalog();
        const window = catalog
          ? windowByCatalogSlug(catalog.models, modelId, (m) => m.slug, (m) => m.contextWindow, (hit) =>
              logSuffixHit('pi', modelId, hit),
            )
          : undefined;
        if (window === undefined) logWindowMiss('pi', modelId, catalog, !!catalog && slugKnown(catalog.models, modelId));
        return window;
      }
      case 'qoder': {
        // Qoder 的上下文窗口由 ACP `usage_update.size` 在回合内自报；ACP 的
        // ModelInfo 不带窗口元数据，故静态查询如实 miss（调用方回退已学窗口 /
        // 引擎自报值，绝不落 codex 目录编造）。
        return undefined;
      }
      case 'claude': {
        // modelId 是别名槽位；习得表按实际模型 id 登记（custom 槽位取
        // ANTHROPIC_CUSTOM_MODEL_OPTION 原值），lookup 内部兜变体后缀。
        const actual = modelId === 'custom' ? resolveClaudeCustomModelId() : resolveClaudeActualModelId(modelId);
        return actual ? claudeModelWindows().lookup(actual) : undefined;
      }
      default:
        // 其余引擎无目录源。
        return undefined;
    }
  } catch (err) {
    log.warn('session', 'model context window resolve failed', { engine, modelId }, err instanceof Error ? err : undefined);
    return undefined;
  }
}
