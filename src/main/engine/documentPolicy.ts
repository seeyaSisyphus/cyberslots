/**
 * documentPolicy — 文档附件「原生发送 or 本地提取」的统一决策。
 *
 * 决策链：
 *   1. 引擎协议层固定能力（adapter.nativeDocumentExtensions，非原生一律提取）；
 *   2. 用户模型级覆盖（settings.documentAttachments.overrides，通配匹配）；
 *   3. 引擎/通道级默认模式（kimi KAP / opencode PDF）；
 *   4. auto 模式下见模型能力自动识别（adapter.modelDocumentExtensions）；
 *   5. 失败负缓存：同一 engine+model+extension 曾明确报不支持 → 强制提取。
 */

import type { DocumentAttachmentSettings, DocumentModelOverride, EngineId } from '@shared/types';
import { documentFailureCache } from './documentFailureCache';

export const DOCUMENT_NATIVE_EXTENSIONS = ['.pdf', '.doc', '.docx', '.xls', '.xlsx'] as const;

/** `*` 通配匹配（大小写不敏感）。 */
export function matchesModelPattern(modelId: string, pattern: string): boolean {
  const rx = new RegExp(
    `^${pattern
      .split('*')
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*')}$`,
    'i',
  );
  return rx.test(modelId);
}

/** 按 settings.overrides 数组顺序返回第一条命中项；extensions 为空 = 不限扩展名。 */
function findOverride(
  engine: EngineId,
  modelId: string,
  ext: string,
  settings: DocumentAttachmentSettings,
): DocumentModelOverride | undefined {
  return settings.overrides.find(
    (o) =>
      o.engine === engine &&
      matchesModelPattern(modelId, o.modelPattern) &&
      (!o.extensions?.length || o.extensions.includes(ext)),
  );
}

const CHANNEL_DEFAULT_MODE: Record<EngineId, ((s: DocumentAttachmentSettings) => 'native' | 'extract' | 'auto') | undefined> = {
  // kimi 只有一个通道（KAP），文档默认档直接取该通道的设置（原按通道二选一已废弃）。
  kimi: (s) => s.kimiKap,
  opencode: (s) => s.opencodePdf,
  codex: undefined,
  claude: undefined,
  dsh: undefined,
  omp: undefined,
  pi: undefined,
  antigravity: undefined,
  qoder: undefined,
};

function channelDefaultMode(engine: EngineId, settings: DocumentAttachmentSettings): 'native' | 'extract' | 'auto' {
  // 其余引擎当前没有原生文档通道；若未来某 adapter 声明了能力，则走 auto：
  // 有模型元数据就按元数据判定，没有就信任 adapter 声明。
  return CHANNEL_DEFAULT_MODE[engine]?.(settings) ?? 'auto';
}

/**
 * 用户是否**显式**要求该引擎/模型走原生文档通道。
 *
 * 判据与决策链同源：通道默认档 = native，或命中一条 `mode:'native'` 的模型级
 * override（override 在决策链里优先于通道默认）。
 *
 * 交接期用它区分「元数据缺失」的两种情况：auto 档缺元数据时不赌原生（本地提取
 * 保住内容）；用户显式选了 native 则尊重其决定（他知道自己的模型）。
 * 放在本模块是为了守住「文档能力判定单一真源」—— 编排层不得直接读引擎专属设置键。
 */
export function isDocumentNativeForced(
  engine: EngineId,
  modelId: string,
  settings: DocumentAttachmentSettings,
): boolean {
  if (channelDefaultMode(engine, settings) === 'native') return true;
  const id = modelId || 'engine-default';
  return settings.overrides.some(
    (o) => o.engine === engine && o.mode === 'native' && matchesModelPattern(id, o.modelPattern),
  );
}

export interface NativeDocumentDecision {
  engine: EngineId;
  /** 会话 modelId；空 = 引擎默认模型。 */
  modelId: string;
  /** adapter 声明的引擎固定原生文档扩展名。 */
  engineNativeExtensions: ReadonlySet<string>;
  /** adapter 自动识别出的模型文档扩展名；undefined = 无可靠元数据。 */
  modelDocumentExtensions?: ReadonlySet<string>;
  settings: DocumentAttachmentSettings;
}

/**
 * 解析「哪些文档扩展名本次可以直接原生发送」。其余文档扩展名一律本地提取。
 */
export function resolveNativeDocumentExtensions(opts: NativeDocumentDecision): Set<string> {
  const out = new Set<string>();
  const modelId = opts.modelId || 'engine-default';
  for (const ext of opts.engineNativeExtensions) {
    // 失败负缓存优先级最高：真实失败反馈 > 任何元数据/用户默认。
    if (documentFailureCache.shouldExtract(opts.engine, modelId, ext)) continue;

    // 用户模型级覆盖：不限定扩展名 = 整模型全部原生/提取；限定扩展名 = 仅命中项生效。
    const modelOverride = findOverride(opts.engine, modelId, ext, opts.settings);
    if (modelOverride) {
      if (modelOverride.mode === 'native') out.add(ext);
      continue;
    }

    const mode = channelDefaultMode(opts.engine, opts.settings);
    if (mode === 'native') {
      out.add(ext);
      continue;
    }
    if (mode === 'extract') continue;

    // auto：模型元数据明确支持 → 原生；明确不支持 → 提取；未知 → 信任引擎通道。
    if (opts.modelDocumentExtensions !== undefined) {
      if (opts.modelDocumentExtensions.has(ext)) out.add(ext);
    } else {
      out.add(ext);
    }
  }
  return out;
}
