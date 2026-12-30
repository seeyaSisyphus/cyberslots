/**
 * useCopyFeedback — 「复制 → 图标变对勾 → 1.5s 复位」这一套反馈态的唯一实现。
 *
 * 此前同样一段 `setCopied(true); setTimeout(() => setCopied(false), 1500)` 抄在
 * 10 处（MdCodeBlock / MdMermaid / PlanDocPanel / MessageItem ×3 / FilePreview /
 * SelectionViewerModal / SettingsRemote ×2），带来两个问题：
 *
 * 1. **定时器不清理**：组件在那 1.5s 内卸载（关面板、切会话、消息被虚拟化回收）
 *    后仍会跑 `setState`。React 18 对卸载后 setState 不再告警，所以它一直没被发现，
 *    但快速连点两次时前一个定时器会把后一次的反馈提前掐掉 —— 表现为「点了对勾一闪」。
 *    这里用 ref 存定时器：重标记时先 clearTimeout，卸载时清空。
 * 2. **失败也显示成功**（调用方各自吞错误导致）。这里 `copy` 返回布尔，调用方只在
 *    成功时得到反馈；失败时不置标记，由调用方决定是否另给提示。
 *
 * `key` 是**单槽**语义：同一时刻至多一个键处于反馈态，换键即接棒（后一个键的对勾
 * 亮起时，前一个键的对勾随之熄灭）。它只解决「多个按钮共用一个 hook 时谁在对勾」，
 * 不是「多路各自独立计时」。MessageItem 的正文复制与结论复制、SettingsRemote 的
 * 地址与密钥都按此用 `key` 区分，而非各声明一份 useState。
 */

import { useCallback, useEffect, useRef, useState } from 'react';

// 别名导入：本 hook 对外也导出一个叫 `copyRich` 的方法，若原样导入同名符号，
// 方法体内的 `copyRich(...)` 会解析到该 const 自身（函数表达式在自己的初始化器
// 里自引用），变成无限递归。桌面「复制提问」曾因此完全失效。
import { copyRich as writeRichClipboard, copyText, type RichCopyPayload } from '../lib/clipboard';

/** 默认反馈键；单反馈态组件不必传 key。 */
const DEFAULT_KEY = 'default';

export interface CopyFeedback {
  /** 当前处于「已复制」反馈态的键（无 = null）。 */
  copiedKey: string | null;
  /** 该键是否处于反馈态（不传 key 即默认键）。 */
  isCopied: (key?: string) => boolean;
  /** 复制纯文本；成功时把对应键置为反馈态，ms 后自动复位。返回是否成功。 */
  copy: (text: string, key?: string) => Promise<boolean>;
  /** 富剪贴板复制（富文本 / 位图，失败自动降级纯文本）。语义同 `copy`。 */
  copyRich: (payload: RichCopyPayload, key?: string) => Promise<boolean>;
  /** 手动进入反馈态（供自行完成写入的调用方，如 FilePreview 的整文复制）。 */
  markCopied: (key?: string) => void;
  /** 立即清除当前反馈态与在途定时器（如再次发起扫描前或失败时撤销旧成功态）。 */
  reset: () => void;
}

/**
 * @param ms 反馈态保持时长（毫秒）。默认 1500，与迁移前的各处一致。
 */
export function useCopyFeedback(ms = 1500): CopyFeedback {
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
      if (ok) markCopied(key);
      return ok;
    },
    [markCopied],
  );

  const copyRich = useCallback(
    async (payload: RichCopyPayload, key: string = DEFAULT_KEY): Promise<boolean> => {
      const ok = await writeRichClipboard(payload);
      if (ok) markCopied(key);
      return ok;
    },
    [markCopied],
  );

  const reset = useCallback((): void => {
    clearTimer();
    setCopiedKey(null);
  }, [clearTimer]);

  const isCopied = useCallback((key: string = DEFAULT_KEY): boolean => copiedKey === key, [copiedKey]);

  return { copiedKey, isCopied, copy, copyRich, markCopied, reset };
}
