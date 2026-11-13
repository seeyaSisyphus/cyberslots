/**
 * 权威全文到达时的流自愈判定（纯函数）。
 *
 * 引擎在 `*_end` 帧里给一次**权威全文**。本端此前靠 delta 累积出 `seen`：
 *  · 权威以 `seen` 为前缀 → 说明只是漏收了尾巴，补发这段后缀即可（自愈）；
 *  · 否则两段对不上（乱序 / 丢帧 / 上游改语义）→ **绝不按长度切后缀拼上去**：
 *    `abc` + `xyz123` 若切 `seen.length` 之后的部分，会拼成 `abc123`（错字且不可回溯）。
 *
 * 所以「对不上」只允许返回 `mismatch`（调用方留痕 + 一次可见提示，并保留已显示内容,
 * 停止追加）。真正的修正需要引擎侧重发或协议提供替换语义 —— 本端没有「替换整段正文」
 * 的事件通道，不能假装修好了。
 */

export type PiStreamRepair =
  /** 完全一致或没有新增内容：什么都不用做。 */
  | { kind: 'noop' }
  /** 权威全文不以已见内容为前缀：只留痕，不拼接。 */
  | { kind: 'mismatch'; seenLength: number; authoritativeLength: number }
  /** 前缀成立：只补这段尾巴。 */
  | { kind: 'tail'; tail: string };

export function decidePiStreamRepair(seen: string, authoritative: string): PiStreamRepair {
  if (authoritative === seen) return { kind: 'noop' };
  if (!authoritative.startsWith(seen)) {
    return { kind: 'mismatch', seenLength: seen.length, authoritativeLength: authoritative.length };
  }
  const tail = authoritative.slice(seen.length);
  // 前缀成立但没有新增（理论上被上面的相等判断吃掉）：退化为 noop，避免发空 delta。
  if (tail === '') return { kind: 'noop' };
  return { kind: 'tail', tail };
}
