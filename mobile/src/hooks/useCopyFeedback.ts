/**
 * useCopyFeedback — 手机端「复制 → 震动 + 图标变对勾 → 1.5s 复位」的唯一实现。
 *
 * 此前这段逻辑抄在 3 处（MdCodeBlock / MdMermaid / SelectionViewSheet），且用
 * `navigator.clipboard?.writeText(...)` 的空值保护写法 —— 在证书未信任的非安全上下文下
 * 它是静默 no-op：不震动、不对勾、也不报错，用户点下去完全没反应。另有若干处直接
 * `navigator.clipboard.writeText` 会同步抛。
 *
 * 这里把「成功/失败都要有反馈」定成契约：
 * - 成功：`haptics.notification('success')` + 进入反馈态；
 * - 失败：`haptics.notification('error')`，**不**进入反馈态（不谎报成功）。
 *
 * `key` 是**单槽**语义：同一时刻至多一个键处于反馈态，换键即接棒（后一个键的对勾
 * 亮起时，前一个键的对勾随之熄灭），并非多路各自独立计时。只需要一句提示的可以用
 * `copy` 的返回值自行决定要不要 `showToast`。
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { haptics } from '../services/haptics';
import { copyText } from '../services/clipboard';

const DEFAULT_KEY = 'default';

export interface MobileCopyFeedback {
  /** 当前处于「已复制」反馈态的键（无 = null）。 */
  copiedKey: string | null;
  /** 该键是否处于反馈态（不传 key 即默认键）。 */
  isCopied: (key?: string) => boolean;
  /** 复制并触发震动反馈；成功时进入反馈态。返回是否成功（调用方可用它出 toast）。 */
  copy: (text: string, key?: string) => Promise<boolean>;
  /** 手动进入反馈态（供自行完成写入的调用方）。 */
  markCopied: (key?: string) => void;
}

export function useCopyFeedback(ms = 1500): MobileCopyFeedback {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = useCallback((): void => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => clearTimer, [clearTimer]);

  const markCopied = useCallback(
    (key: string = DEFAULT_KEY): void => {
      // 先清旧定时器：连点两次时后一次的反馈不该被前一次的复位提前掐掉。
      clearTimer();
      setCopiedKey(key);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setCopiedKey(null);
      }, ms);
    },
    [clearTimer, ms],
  );

  const copy = useCallback(
    async (text: string, key: string = DEFAULT_KEY): Promise<boolean> => {
      const ok = await copyText(text);
      if (ok) {
        haptics.notification('success');
        markCopied(key);
      } else {
        // 失败也要有触觉反馈：否则用户只会觉得「点了没反应」。
        haptics.notification('error');
      }
      return ok;
    },
    [markCopied],
  );

  const isCopied = useCallback((key: string = DEFAULT_KEY): boolean => copiedKey === key, [copiedKey]);

  return { copiedKey, isCopied, copy, markCopied };
}
