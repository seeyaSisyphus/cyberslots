/**
 * toolCallId — 原生 codec 合成为历史回合时使用的**工具调用 id 形状**（单一实现）。
 *
 * 为什么共享：codex 与 dsh 的工具调用 id 形状**实测完全一致** ——
 * `call_00_` + 24 位 base62：
 *   · codex 真实 rollout：`call_00_EqFk5zqnDGv7mWAFEKxX8486`；
 *   · dsh 真实会话日志：`call_00_806y8BVekMlVsEBCEIxM0414`。
 * 两处各抄一份的话，将来要改形状（或发现形状理解有误）就会出现「改一处漏一处」
 * 的静默漂移 —— 故收成一份。
 *
 * **刻意不沿用 IR 的 `toolCallId`**：那是**源引擎**的 id 形状（claude 的
 * `toolu_…`、kimi 的 ACP call id），写进 codex/dsh 的产物只会让格式自相矛盾。
 * 各 codec 只要求「调用与结果**成对**」，配对键就是本函数产出的 id。
 */

import { randomBytes } from 'node:crypto';

/** base62 字符表（大写 + 小写 + 数字，与实测样本的字符集一致）。 */
const BASE62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** 尾部随机段的长度（实测样本恒为 24）。 */
const SUFFIX_LEN = 24;

/**
 * 生成一个引擎形状的工具调用 id（`call_00_<24 位 base62>`）。
 *
 * 随机源取 `node:crypto`（每个字符 1 字节取模 —— base62 不整除 256 会有极轻微
 * 偏置，但这里只需要「互不相同且形状正确」，不用于任何密码学用途；沿用 codex
 * 侧原有实现的同一取舍，避免两边算法分叉）。
 */
export function newToolCallId(): string {
  const bytes = randomBytes(SUFFIX_LEN);
  let out = '';
  for (let i = 0; i < SUFFIX_LEN; i++) out += BASE62[bytes[i]! % BASE62.length];
  return `call_00_${out}`;
}
