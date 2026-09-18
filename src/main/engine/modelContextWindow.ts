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
import type { OpencodeServerHost } from './opencode/OpencodeServerHost';
import { resolveClaudeActualModelId, resolveClaudeCustomModelId } from './claude/resolveClaude';
import { claudeModelWindows } from './claude/modelWindows';
import { fetchOmpCatalogCached } from './omp/resolveOmp';

export interface ModelContextWindowDeps {
  opencodeHost?: OpencodeServerHost;
  dshCatalog?: DshCatalogService;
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
        for (const p of snap.providers) {
          const hit = p.models.find((m) => m.alias === modelId);
          if (hit?.maxContextSize) return hit.maxContextSize;
        }
        return undefined;
      }
      case 'codex': {
        const snap = await readCodexConfigAsync();
        return snap.catalogModels?.find((m) => m.slug === modelId)?.contextWindow;
      }
      case 'omp': {
        const catalog = await fetchOmpCatalogCached(false);
        return catalog.models.find((m) => m.slug === modelId)?.contextWindow;
      }
      case 'opencode': {
        const catalog = await deps.opencodeHost?.getCatalog(false);
        return catalog?.models.find((m) => m.slug === modelId)?.contextWindow;
      }
      case 'dsh': {
        const catalog = await deps.dshCatalog?.get(false);
        return catalog?.models.find((m) => m.slug === modelId)?.contextWindow;
      }
      case 'claude': {
        // modelId 是别名槽位；习得表按实际模型 id 登记（custom 槽位取
        // ANTHROPIC_CUSTOM_MODEL_OPTION 原值），lookup 内部兜变体后缀。
        const actual = modelId === 'custom' ? resolveClaudeCustomModelId() : resolveClaudeActualModelId(modelId);
        return actual ? claudeModelWindows().lookup(actual) : undefined;
      }
      default:
        // antigravity 冻结不在此覆盖（保持现状）；其余引擎无目录源。
        return undefined;
    }
  } catch (err) {
    log.warn('session', 'model context window resolve failed', { engine, modelId }, err instanceof Error ? err : undefined);
    return undefined;
  }
}
