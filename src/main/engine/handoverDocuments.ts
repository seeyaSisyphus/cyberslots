/**
 * handoverDocuments — fork / 切引擎 / 重播种子里的**文档附件**兜底。
 *
 * 背景（2026-10-29 真机实证）：交接链过去只把非图片附件渲染成
 * `（附件: /path.pdf）` 文本（`historySeed` 与五个 codec 同口径），文件本身
 * **不进引擎**。于是「从 omp 会话 fork/切到 opencode」后，历史里那份简历 PDF
 * 只剩一个路径，opencode 的模型只能回答「我无法读取 PDF」——源会话里明明读过。
 *
 * 本模块把文档在交接期就地兑现，与发送侧（`SessionManager.prompt` →
 * `documents.enrichTextWithDocuments`）**同一提取实现**：
 *   1. 目标引擎能原生收该扩展名（`adapter.nativeDocumentExtensions`）且文件
 *      不超过内联上限 → 读成 base64 交给 codec 内联（opencode 的 import 文件块）；
 *   2. 其余一律本地提取文本，按发送侧同格式追加到该条 user 消息正文
 *      （`【附件 N（name，已自动提取文本）】…`），提取失败也保留「路径 + 原因」。
 *
 * 调用方（`SessionManager`）负责能力闸门（`documentPlan`）与把结果接到
 * codec / 文本种子上；本模块只做「读盘 + 提取」这一件重活，纯输入输出。
 */

import { readFileSync, statSync } from 'node:fs';
import { basename, extname } from 'node:path';

import type { UnifiedMessage } from '@shared/types';
import { log } from '../log/logger';
import type { HandoverDocumentAttachment } from './codec/types';
import { enrichTextWithDocuments, isDocumentPath } from './documents';

/** 可原生内联的文档 MIME。当前只有 PDF —— opencode v2 是唯一带文档文件块的交接目标。 */
const NATIVE_DOCUMENT_MIME: Record<string, string> = {
  '.pdf': 'application/pdf',
};

/** 单份文档内联上限（8MB）：更大的改本地提取，绝不把整份扫描件 base64 塞进
 *  import 请求体（live 发送走 file URI，引擎上限 20MB；交接是**内联字节**，
 *  要额外扛 JSON/base64 膨胀，故取更保守的值）。 */
export const MAX_INLINE_HANDOVER_DOCUMENT_BYTES = 8 * 1024 * 1024;

/** 单次交接的内联总字节上限（多份文档合计，防 import body 失控）。 */
export const MAX_INLINE_HANDOVER_TOTAL_BYTES = 12 * 1024 * 1024;

/** 单次交接最多内联几份文档（整份 import body 的第三个闸门）。 */
export const MAX_INLINE_HANDOVER_DOCUMENTS = 2;

export interface HandoverDocumentsResult {
  /** 原顺序的消息数组；**没有任何改写时原样返回入参数组**（调用方可按引用判等）。 */
  messages: UnifiedMessage[];
  /** 目标引擎可原生内联的文档（附件路径 → 载荷）；未命中的已提取进正文。 */
  inline: Map<string, HandoverDocumentAttachment>;
  /** 成功提取进正文的文档数。 */
  extracted: number;
  /** 提取失败（含不支持的老格式 / 读盘失败）的文档数。 */
  failed: number;
  /** 因超单份大小 / 本次总字节 / 份数上限而改走提取的文档数（只用于日志口径）。 */
  tooLarge: number;
  /** 实际写进正文的文档分段字符数（供调用方披露/预算口径）。 */
  documentChars: number;
  /** 因提取总预算用尽而未解析的文档数。 */
  skipped: number;
  /** `collectDocumentText` 模式下收集到的文档正文分段（否则空串）。 */
  documentText: string;
}

/** 交接期文档提取的体积限制（缺省 = 发送侧口径：每份 120k，无总额）。 */
export interface HandoverDocumentOptions {
  /** 单份文档正文上限（字符）。 */
  maxCharsPerDocument?: number;
  /** 本次交接所有文档正文合计上限（字符）；用尽后剩余文档只留说明。 */
  maxTotalChars?: number;
  /** true = 只收集文档分段文本，**不改写消息**（压缩摘要附录用：摘要正文不能被
   *  fitter 的整轮省略带走，必须独立落位）。 */
  collectDocumentText?: boolean;
}

/**
 * 就地准备交接用的文档附件。
 *
 * @param messages 待交接的 IR 历史（不会被修改）
 * @param nativeExtensions 目标引擎**本次**可原生接收的文档扩展名（已过用户策略 /
 *   模型能力 / 失败负缓存；空集 = 全部走本地提取）
 */
export async function prepareHandoverDocuments(
  messages: UnifiedMessage[],
  nativeExtensions: ReadonlySet<string>,
  options?: HandoverDocumentOptions,
): Promise<HandoverDocumentsResult> {
  const inline = new Map<string, HandoverDocumentAttachment>();
  const out: UnifiedMessage[] = [];
  let inlineBytes = 0;
  /** 有没有任何一条消息被改写：没有就原样返回入参数组（调用方按引用比较的
   *  路径不受影响，也免掉一次整份历史的内存拷贝）。 */
  let changed = false;
  let extracted = 0;
  let failed = 0;
  let tooLarge = 0;
  let documentChars = 0;
  let skipped = 0;
  const documentSections: string[] = [];

  for (const message of messages) {
    if (message.kind !== 'user' || !message.attachments?.length) {
      out.push(message);
      continue;
    }
    const toExtract: string[] = [];
    for (const path of message.attachments) {
      if (!isDocumentPath(path)) continue;
      const ext = extname(path).toLowerCase();
      const mime = NATIVE_DOCUMENT_MIME[ext];
      if (!nativeExtensions.has(ext)) {
        toExtract.push(path);
        continue;
      }
      if (!mime) {
        // 能力面声明了原生扩展名，但这里没有内联 MIME 映射 → 不静默：记一条并走提取。
        // （将来 adapter 扩集合时必须同步本表；否则内容仍能送达，只是不走原生。）
        log.warn('documents', 'handover native document has no inline mime; extracting instead', { ext });
        toExtract.push(path);
        continue;
      }
      if (inline.size >= MAX_INLINE_HANDOVER_DOCUMENTS) {
        tooLarge++;
        toExtract.push(path);
        continue;
      }
      let size: number;
      try {
        size = statSync(path).size;
      } catch {
        // 文件不在/无权限：交回提取路径（提取会给出「失败 + 原因 + 路径」的注记）。
        toExtract.push(path);
        continue;
      }
      if (size > MAX_INLINE_HANDOVER_DOCUMENT_BYTES || inlineBytes + size > MAX_INLINE_HANDOVER_TOTAL_BYTES) {
        tooLarge++;
        toExtract.push(path);
        continue;
      }
      try {
        inline.set(path, {
          mime,
          data: readFileSync(path).toString('base64'),
          name: basename(path),
        });
        inlineBytes += size;
      } catch {
        toExtract.push(path);
      }
    }
    if (!toExtract.length) {
      out.push(message);
      continue;
    }
    // 提取走发送侧**同一实现**（格式 / 截断 / 失败注记口径全部同源）。总预算按
    // 本次调用剩多少传下去：`documentChars` 含失败/截断说明，与真实正文占位同口径。
    const remaining = options?.maxTotalChars === undefined ? undefined : Math.max(0, options.maxTotalChars - documentChars);
    const enriched = await enrichTextWithDocuments(message.text, toExtract, undefined, undefined, undefined, {
      ...(options?.maxCharsPerDocument !== undefined ? { maxCharsPerDocument: options.maxCharsPerDocument } : {}),
      ...(remaining !== undefined ? { maxTotalChars: remaining } : {}),
    });
    extracted += enriched.parsed;
    failed += enriched.failed;
    documentChars += enriched.documentChars;
    skipped += enriched.skipped;
    if (options?.collectDocumentText) {
      // 收集模式：消息保持原样（摘要正文只拿文档附录，不把正文塞进老 user 消息
      // —— 那条消息可能正是 fitter 要整轮省略的最早一轮）。
      documentSections.push(...enriched.sections);
      out.push(message);
      continue;
    }
    if (enriched.text === message.text) out.push(message);
    else {
      changed = true;
      out.push({ ...message, text: enriched.text });
    }
  }

  if (inline.size || extracted || failed || tooLarge || skipped) {
    log.info('documents', 'handover documents prepared', {
      inlined: inline.size,
      extracted,
      failed,
      tooLarge,
      skipped,
      documentChars,
    });
  }
  return {
    messages: changed ? out : messages,
    inline,
    extracted,
    failed,
    tooLarge,
    documentChars,
    skipped,
    documentText: documentSections.join('\n\n'),
  };
}
