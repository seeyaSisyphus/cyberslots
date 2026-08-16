/**
 * visionBridge — 自动转写桥：SessionManager.prompt/steer 在把用户消息交给
 * 引擎前，对「引擎 + 模型命中用户配置」的会话把图片附件逐张经视觉模型
 * （VisionService）转写为文字描述。
 *
 * 规则（全按用户配置执行）：
 *  - 引擎未在 vision.targets 或模型未命中名单 → 原样透传，不做任何改写；
 *  - 命中且 attachments 含白名单图片 → 转写并把描述注入消息文本，图片路径
 *    从发给引擎的附件中移除（纯文本模型收到图片块会拒绝/污染会话历史）；
 *  - 非图片附件（文本文件等）原样保留；
 *  - 失败策略 per-target：note = 图片退化为路径附注并提示；block = 抛错
 *    阻止该条消息发送。
 */

import type { EngineId, UnifiedMessage, VisionSettings, VisionTarget } from '@shared/types';
import { isVisionTarget } from '@shared/vision';
import { buildConditionedPrompt, detectVisionQuery } from '@shared/visionQuery';
import { inlineImageMime } from './attachments';

/** 单张图片转写选项。 */
export interface DescribeImageOptions {
  /** 覆盖默认转写 prompt（问题感知转写：命中视觉属性关键词时注入量化指令）。 */
  prompt?: string;
  /** 只转述图中局部区域（相对百分比 0–100，所见即所得）。 */
  region?: { x: number; y: number; w: number; h: number };
  /** 流式增量回调：视觉模型每产出一段文本即上报「该图已累计的完整快照」
   *  （非增量片；分块图按块序拼接各块快照）。缺省 = 非流式一次性返回。 */
  onDelta?: (accumulated: string) => void;
  /** 用户中止信号：VisionService 在排队/建连/读流各阶段响应，
   *  尽早切断在途视觉转写（fetch 收到 abort 即 reject）。 */
  signal?: AbortSignal;
}

/** 若信号已中止则抛出其 reason（缺省 AbortError）。纯函数，供转写桥与
 *  SessionManager 共用同一套取消语义。 */
export function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
}

/** 转写服务最小契约（VisionService 实现；测试用 fake 注入）。 */
export interface ImageDescriber {
  describeImagePath(path: string, opts?: DescribeImageOptions): Promise<string>;
}

export interface VisionTranscribeResult {
  /** 转写后发给引擎的消息文本（含图片描述与失败附注）。 */
  text: string;
  /** 转写后发给引擎的附件（图片已移除；undefined = 无剩余附件）。 */
  attachments?: string[];
  /** 是否发生了自动转写。 */
  transcribed: boolean;
  /** 转写失败的图片数（note 策略下仅附注提示，消息照发）。 */
  failed: number;
  /** true = 发送等待上限触发的降级结果（degradeOnDeadline 产物）：
   *  图片一律从附件移除并附注 —— 命中名单即用户声明的纯文本模型，
   *  原图照发只会让后端拒收/挂起（claude 实测 API 重试/报错）。 */
  degraded?: boolean;
}

/** 单张图片的转写结果：成功描述或失败原因。 */
interface ImageOutcome {
  name: string;
  ok: boolean;
  text?: string;
  error?: string;
}

/** 发送等待上限超限时的降级结果（P0：命中名单 = 用户声明的纯文本模型，
 *  绝不能把原图再塞给它 —— 纯文本后端收到图片块会拒收/挂起/重试）。
 *  - note：移除全部白名单图片（非图片附件保留），正文追加逐图超时附注；
 *  - block：抛错阻止发送（与 transcribeForModel 的失败策略同源 ——
 *    等待上限本质是「转写未能完成」，block 用户显式选择了不降级发送）。 */
export function degradeOnDeadline(
  text: string,
  attachments: string[] | undefined,
  onError: 'note' | 'block' | undefined,
): VisionTranscribeResult {
  const imgs = (attachments ?? []).filter((p) => inlineImageMime(p));
  const others = (attachments ?? []).filter((p) => !inlineImageMime(p));
  if (!imgs.length) return { text, attachments, transcribed: false, failed: 0 };
  if (onError === 'block') {
    throw new Error(`视觉转写超过发送等待上限（${imgs.length} 张图片未完成），按配置阻止发送`);
  }
  const parts = imgs.map(
    (p, i) => `【图片 ${i + 1}（${shortName(p)}，转写超时）】等待视觉模型超过发送等待上限，本次未附带该图片内容`,
  );
  const newText = [text, parts.join('\n\n')].filter(Boolean).join('\n\n');
  return {
    text: newText,
    attachments: others.length ? others : undefined,
    transcribed: false,
    failed: imgs.length,
    degraded: true,
  };
}

export async function transcribeForModel(
  cfg: VisionSettings,
  engine: EngineId,
  modelId: string,
  text: string,
  attachments: string[] | undefined,
  svc: ImageDescriber,
  onProgress?: (done: number, total: number) => void,
  onDelta?: (imageIndex: number, accumulated: string) => void,
  signal?: AbortSignal,
): Promise<VisionTranscribeResult> {
  const untouched: VisionTranscribeResult = { text, attachments, transcribed: false, failed: 0 };
  throwIfAborted(signal);
  if (!isVisionTarget(cfg, engine, modelId)) return untouched;
  const imgs: Array<{ path: string; name: string }> = [];
  const others: string[] = [];
  for (const path of attachments ?? []) {
    if (inlineImageMime(path)) imgs.push({ path, name: shortName(path) });
    else others.push(path);
  }
  if (!imgs.length) return untouched;
  onProgress?.(0, imgs.length);
  const target = cfg.targets.find((t) => t.engine === engine) as VisionTarget;
  // 问题感知转写：检测用户文本里的视觉属性关键词（颜色/距离/对齐/布局等），
  // 命中则改写转写 prompt 让它针对性输出量化描述；有改写 prompt 时不走
  // VisionService 指纹缓存（不同问题需不同描述）。
  const hint = cfg.queryConditioned === false ? undefined : detectVisionQuery(text);
  const prompt = hint && hint.classes.length ? buildConditionedPrompt(cfg.prompt, text) : undefined;
  // 多图并发转写（顺序保持：Promise.all 按输入序落位）；单张失败不拖垮其余
  // 图片，失败计数进入 note/block 决策。全局并发上限由 VisionService 信号量
  // 承担，此处只负责并行编排。
  // 逐图完成回报进度（会话状态提示用；计数只增，与完成顺序无关）。
  let doneCount = 0;
  const outcomes = await Promise.all(
    imgs.map(async (img, idx): Promise<ImageOutcome> => {
      try {
        const opts: DescribeImageOptions = {
          ...(prompt ? { prompt } : {}),
          // 流式预览：上报图序（0 基）+ 该图累计快照，渲染层滚动展示（用户知情）。
          ...(onDelta ? { onDelta: (acc: string) => onDelta(idx, acc) } : {}),
          ...(signal ? { signal } : {}),
        };
        const desc = await svc.describeImagePath(img.path, Object.keys(opts).length ? opts : undefined);
        return { name: img.name, ok: true, text: desc };
      } catch (err) {
        return {
          name: img.name,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        doneCount += 1;
        onProgress?.(doneCount, imgs.length);
      }
    }),
  );
  // 取消优先：即使某个 fake/describer 吞掉 AbortError 后落为失败结果，
  // 这里也把取消变成 rejection，让 SessionManager 不再继续投递引擎。
  throwIfAborted(signal);
  const failed = outcomes.filter((o) => !o.ok).length;
  if (failed > 0 && target.onError === 'block') {
    const detail = outcomes
      .filter((o) => !o.ok)
      .map((o) => `${o.name}：${o.error}`)
      .join('；');
    throw new Error(`视觉转写失败（${failed}/${imgs.length} 张），按配置阻止发送：${detail}`);
  }
  const parts: string[] = [];
  for (let i = 0; i < outcomes.length; i++) {
    const o = outcomes[i]!;
    if (o.ok) {
      parts.push(`【图片 ${i + 1}（${o.name}，已由视觉模型转写）】\n${o.text}`);
    } else {
      parts.push(`【图片 ${i + 1}（${o.name}，转写失败）】${o.error}`);
    }
  }
  const note = failed > 0
    ? `\n\n[提示：${failed} 张图片转写失败，原图路径：${imgs.filter((_, i) => !outcomes[i]!.ok).map((p) => p.name).join('、')}]`
    : '';
  const newText = [text, parts.join('\n\n')].filter(Boolean).join('\n\n') + note;
  return {
    text: newText,
    attachments: others.length ? others : undefined,
    transcribed: true,
    failed,
  };
}

function shortName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

// ------------------------------------------------------------ 历史图片转写
//
// 引擎切换（forkToEngine）/ fork 降级 / 回退重播（undo）会把会话历史经
// serializeHistory 序列化成纯文本种子注入新引擎 —— 历史 user 消息里的图片
// 附件在旧通道要么被转写成了文本（纯文本模型时代）、要么以原始图片 part
// 留在引擎侧（多模态模型时代）。序列化种子只有文本通道，图片无法原样带
// 过去；此处把「历史里仍是原始图片路径的附件」批量转写为文字描述，注入
// 种子文本，让新引擎（尤其纯文本模型）能看到历史图片内容。

/** 单张历史图片的转写结果。 */
export interface HistoryImageOutcome {
  ok: boolean;
  text?: string;
  error?: string;
}

/** 收集历史消息里的图片附件路径（白名单格式；去重保持首次出现顺序）。
 *  与当条消息转写同一判定：只认 inlineImageMime 白名单，bmp 等不安全格式
 *  一律不进转写（避免污染 / 浪费视觉配额）。 */
export function collectImagePaths(messages: UnifiedMessage[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of messages) {
    if (m.kind !== 'user') continue;
    for (const path of m.attachments ?? []) {
      if (!inlineImageMime(path)) continue;
      if (seen.has(path)) continue;
      seen.add(path);
      out.push(path);
    }
  }
  return out;
}

/**
 * 批量转写历史图片（用于 serializeHistory 前的种子增强）。
 *
 * 语义：
 *  - 未命中「引擎 + 模型名单」或总开关关 → 返回空 map（种子维持旧行为：
 *    图片只渲染为路径文本，零网络请求）；
 *  - 多图并发转写（顺序保持），单张失败不拖垮其余，**绝不抛错** ——
 *    历史重建是用户可见的主流程动作（切引擎/回退），失败降级为
 *    「该图渲染为路径 + 失败原因」即可，不能阻塞流程（与当条消息的
 *    note/block 策略解耦：block 只对用户主动发送的新消息有意义）。
 */
export async function transcribeHistoryImages(
  cfg: VisionSettings,
  engine: EngineId,
  modelId: string,
  paths: string[],
  svc: ImageDescriber,
  onProgress?: (done: number, total: number) => void,
  onDelta?: (imageIndex: number, accumulated: string) => void,
  signal?: AbortSignal,
): Promise<Map<string, HistoryImageOutcome>> {
  const out = new Map<string, HistoryImageOutcome>();
  throwIfAborted(signal);
  if (!isVisionTarget(cfg, engine, modelId)) return out;
  const unique = [...new Set(paths)];
  if (unique.length) onProgress?.(0, unique.length);
  let doneCount = 0;
  const settled = await Promise.all(
    unique.map(async (path, idx): Promise<[string, HistoryImageOutcome]> => {
      try {
        const opts: DescribeImageOptions = {
          ...(onDelta ? { onDelta: (acc: string) => onDelta(idx, acc) } : {}),
          ...(signal ? { signal } : {}),
        };
        const desc = await svc.describeImagePath(path, Object.keys(opts).length ? opts : undefined);
        return [path, { ok: true, text: desc }];
      } catch (err) {
        return [
          path,
          { ok: false, error: err instanceof Error ? err.message : String(err) },
        ];
      } finally {
        doneCount += 1;
        onProgress?.(doneCount, unique.length);
      }
    }),
  );
  throwIfAborted(signal);
  for (const [path, outcome] of settled) out.set(path, outcome);
  return out;
}
