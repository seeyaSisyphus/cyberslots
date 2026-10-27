/**
 * OMP 出站载荷预算（叶子模块，契约 448/452）。
 *
 * omp 传输层单帧上限 `ready.maxFrameBytes`（实测 1MiB）；`prompt` / `steer` 的
 * images 是 base64 内联，手机端 2048/q90 截图 base64 可达 1.6MB。本模块把
 * 「帧上限 − 正文/JSON 开销」交给图片逐级压缩，压不下的图片按契约 465 降级为
 * 路径注记；正文自身超限则明确报错，绝不把超限帧交给传输层。
 */

import { L } from '../../i18n';
import { partitionOmpAttachments, withAttachmentNotes, type OmpImageBlock } from './attachmentNotes';
import type { OmpFrame } from './rpcTransport';

/** 组帧预留：JSON 键名、附件注记文本、转义与尾随换行。 */
const OUTBOUND_FRAME_RESERVE_BYTES = 4096;

interface OmpPreparedFrame {
  frame: OmpFrame;
  message: string;
  images: OmpImageBlock[];
}

interface OmpOutboundPayload {
  message: string;
  images: OmpImageBlock[];
}

/**
 * @param measure 序列化整帧后的 utf8 字节数（含尾随换行）；由适配器用
 *                `frameBytes` 注入，避免本模块依赖传输层的具体实现。
 */
function prepareOmpPayload(
  text: string,
  attachments: string[] | undefined,
  budget: number,
  measure: (message: string, images: OmpImageBlock[]) => number,
): OmpOutboundPayload {
  if (!Number.isFinite(budget) || budget <= 0) {
    const { images, notes } = partitionOmpAttachments(attachments);
    return { message: withAttachmentNotes(text, notes), images };
  }

  const emptyBytes = measure(text, []);
  let imageBudget = Math.max(0, budget - emptyBytes - OUTBOUND_FRAME_RESERVE_BYTES);
  let partition = partitionOmpAttachments(attachments, { maxTotalBase64Chars: imageBudget });
  let message = withAttachmentNotes(text, partition.notes);
  let bytes = measure(message, partition.images);
  if (bytes > budget) {
    // 附件注记文本也会占字节；按实际超出量再收紧一轮。
    imageBudget = Math.max(0, imageBudget - (bytes - budget) - OUTBOUND_FRAME_RESERVE_BYTES);
    partition = partitionOmpAttachments(attachments, { maxTotalBase64Chars: imageBudget });
    message = withAttachmentNotes(text, partition.notes);
    bytes = measure(message, partition.images);
  }
  if (bytes > budget) {
    // 最后兜底：图片全部退化为路径注记（契约 465：不丢附件、不丢消息）。
    partition = partitionOmpAttachments(attachments, { maxTotalBase64Chars: 0 });
    message = withAttachmentNotes(text, partition.notes);
    bytes = measure(message, partition.images);
  }
  if (bytes > budget) {
    throw new Error(
      L(
        `omp 消息超过单帧上限（${bytes}B > ${budget}B），请缩短正文或减少附件`,
        `omp message exceeds the frame limit (${bytes}B > ${budget}B); shorten the text or attachments`,
      ),
    );
  }
  return { message, images: partition.images };
}

function buildFrame(
  type: 'prompt' | 'steer',
  id: string,
  message: string,
  images: OmpImageBlock[],
): OmpFrame {
  return { type, id, message, ...(images.length ? { images } : {}) };
}

function prepareFrame(
  type: 'prompt' | 'steer',
  id: string,
  text: string,
  attachments: string[] | undefined,
  budget: number,
  measure: (frame: OmpFrame) => number,
): OmpPreparedFrame {
  const payload = prepareOmpPayload(text, attachments, budget, (message, images) =>
    measure(buildFrame(type, id, message, images)),
  );
  return { frame: buildFrame(type, id, payload.message, payload.images), ...payload };
}

/** prompt 载荷：正文/附件都不可用时抛错（红线 8），其余错误经 `onError` 留痕后原样抛。 */
export function prepareOmpPromptFrame(
  id: string,
  text: string,
  attachments: string[] | undefined,
  budget: number,
  measure: (frame: OmpFrame) => number,
  onError: (detail: string) => void,
): OmpFrame {
  try {
    const prepared = prepareFrame('prompt', id, text, attachments, budget, measure);
    if (!prepared.message.trim() && prepared.images.length === 0) {
      throw new Error(L('空消息：无正文且无可用图片，已拒绝发送', 'Empty message: no text and no usable image — refused'));
    }
    return prepared.frame;
  } catch (err) {
    onError(err instanceof Error ? err.message : String(err));
    throw err;
  }
}

/** steer 载荷：空载荷/超限返回 undefined（调用方保持队列项），错误经 `onError` 留痕。 */
export function prepareOmpSteerFrame(
  id: string,
  text: string,
  attachments: string[] | undefined,
  budget: number,
  measure: (frame: OmpFrame) => number,
  onError: (detail: string) => void,
): OmpFrame | undefined {
  try {
    const prepared = prepareFrame('steer', id, text, attachments, budget, measure);
    return prepared.message.trim() || prepared.images.length > 0 ? prepared.frame : undefined;
  } catch (err) {
    onError(err instanceof Error ? err.message : String(err));
    return undefined;
  }
}
