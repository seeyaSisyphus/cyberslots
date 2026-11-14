/**
 * 手机远程图片入口的配额与载荷判据（单一真源）。
 *
 * 口径边界（实测依据，勿把产品额度当上游保证）：
 * - 张数是**产品侧保守额度**，不是「模型一定能识别这么多」的承诺；
 * - omp 当前安装版（18.4.x）对未知 provider 的图片预算为**整个请求上下文** 5 张，
 *   超出会静默裁掉最旧图片且无回执，故手机端在 omp 会话只放行 5 张；
 * - 其余引擎未逐模型实测视觉张数上限，按 10 张收口（本端适配器不截断，上游行为待实测）；
 * - 体积一律按 **base64 字符数**计量，与服务端 ingestAttachments 同口径。
 */
/** 普通会话 base64 合计上限：7 MiB（与文本护栏共同受 32MiB 解压后整帧硬闸约束）。 */
export const MOBILE_IMAGE_BASE64_MAX = 7 * 1024 * 1024;
/** 普通会话默认张数。 */
export const MOBILE_IMAGE_COUNT_DEFAULT = 10;
/** omp：未知 provider 整请求预算 5 张，超出静默裁旧图，必须客户端先拦。 */
export const MOBILE_IMAGE_COUNT_OMP = 5;
/** 赛马沿用原额度：6 张 / 5 MiB（赛马图片会扇出给多名选手）。 */
export const RACE_IMAGE_LIMIT = 6;
export const RACE_IMAGE_BASE64_MAX = 5 * 1024 * 1024;
/** 完整 JSON-RPC 帧的 UTF-8 字节安全线：relay/host 解压后硬闸 32 MiB，留 2 MiB 余量。 */
export const MOBILE_FRAME_MAX_BYTES = 30 * 1024 * 1024;

import type { EngineId } from './types';

const FIVE_IMAGE_LIMIT_ENGINES: Record<EngineId, boolean> = {
  omp: true,
  codex: false,
  kimi: false,
  opencode: false,
  claude: false,
  dsh: false,
  pi: false,
  antigravity: false,
  qoder: false,
};

/** 5 张收口适用的引擎：omp（oh-my-pi RPC 壳）对未知 provider 的整请求图片预算
 *  为 5 张，超出静默裁旧图 —— 单点判据，两个消费函数共用。 */
function isFiveImageEngine(engine: string | undefined): boolean {
  return Boolean(engine && Object.hasOwn(FIVE_IMAGE_LIMIT_ENGINES, engine) && FIVE_IMAGE_LIMIT_ENGINES[engine as EngineId]);
}

/** 单会话（普通消息）图片张数上限。 */
export function imageLimitForEngine(engine: string | undefined): number {
  return isFiveImageEngine(engine) ? MOBILE_IMAGE_COUNT_OMP : MOBILE_IMAGE_COUNT_DEFAULT;
}

/** 赛马图片只随选手的规划回合下发；任一实际收图的选手为 omp 时按 5 张收口。 */
export function raceImageLimitForEngines(engines: readonly (string | undefined)[]): number {
  return engines.some(isFiveImageEngine) ? MOBILE_IMAGE_COUNT_OMP : RACE_IMAGE_LIMIT;
}

export type ImageDraftIssue = 'count' | 'processing' | 'bytes';

/**
 * 草稿可发送性判据（发送前必须调用，UI 与 RPC 同源）：
 * - count：超过张数额度；
 * - processing：仍有占位图未编码完成；
 * - bytes：base64 合计超过体积额度；
 * - undefined：可发送。
 */
export function imageDraftIssue(
  images: readonly { dataBase64: string }[],
  engine: string | undefined,
  options: { limit?: number; byteLimit?: number } = {},
): ImageDraftIssue | undefined {
  const limit = options.limit ?? imageLimitForEngine(engine);
  if (images.length > limit) return 'count';
  if (images.some((image) => !image.dataBase64)) return 'processing';
  const byteLimit = options.byteLimit ?? MOBILE_IMAGE_BASE64_MAX;
  if (images.reduce((sum, image) => sum + image.dataBase64.length, 0) > byteLimit) return 'bytes';
  return undefined;
}

/** 字符串的 UTF-8 字节数（发送前真实整帧校验用）。 */
export function utf8ByteLength(text: string): number {
  if (typeof TextEncoder === 'function') return new TextEncoder().encode(text).length;
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      index += 1;
    } else bytes += 3;
  }
  return bytes;
}
