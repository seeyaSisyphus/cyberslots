/**
 * clipboard — 剪贴板读写的唯一实现（桌面渲染层）。
 *
 * 为什么集中：仓库里此前有 15 处直接摸 `navigator.clipboard`，各自写法不同，
 * 且带两类真实缺陷：
 *
 * 1. **非安全上下文下 `navigator.clipboard` 是 `undefined`**（http 来源、部分
 *    PWA 场景）。`void navigator.clipboard.writeText(x).catch(…)` 这种写法**挡不住**：
 *    属性访问与调用发生在建立 promise 之前，会同步抛 `TypeError`，`.catch` 根本
 *    没机会挂上去 → 未捕获异常，用户看到的是「点了没反应」。所以一律先
 *    `clipboard()` 判可用性再调用，失败返回 `false` 由调用方决定提示。
 * 2. **失败后假装成功**：SettingsRemote 的 `copyLanAddr` / `copySecret` 先
 *    `.catch(() => undefined)` 吞掉错误，再无条件 `setCopied(true)` —— 复制没成功
 *    也弹「已复制」。这里改成返回布尔，由调用方只在成功时给反馈。
 *
 * 两端（桌面 / 手机）各自持有本文件：它触碰 DOM，进不了 `src/shared`
 * （见 AGENTS.md 契约 24 与 `scripts/check-reuse.mjs` 的 R2 规则）。
 */

import { dataUrlToBlob } from '../chipMarkers';

/**
 * 富剪贴板负载：`text/plain` 必给（外部应用兼容 + 降级路径），
 * `text/html` 供应用内还原容器，`imageDataUrl` 供单图场景附原生位图。
 */
export interface RichCopyPayload {
  text: string;
  html?: string;
  imageDataUrl?: string;
}

/** 取剪贴板对象；不可用（非安全上下文 / 无 navigator）时返回 null。 */
function clipboard(): Clipboard | null {
  if (typeof navigator === 'undefined') return null;
  // 显式判 undefined：非安全上下文下这个属性不存在，直接访问 .writeText 会同步抛。
  const cb = navigator.clipboard as Clipboard | undefined;
  return cb ?? null;
}

/** 写纯文本。**永不抛**；返回是否成功。 */
export async function copyText(text: string): Promise<boolean> {
  const cb = clipboard();
  if (!cb || typeof cb.writeText !== 'function' || !text) return false;
  try {
    await cb.writeText(text);
    return true;
  } catch {
    // 权限被拒 / 焦点不在文档 / 平台拒绝：交给调用方提示，不再吞掉真假不分。
    return false;
  }
}

/** 读纯文本。**永不抛**；不可用或为空返回 null。 */
export async function readClipboardText(): Promise<string | null> {
  const cb = clipboard();
  if (!cb || typeof cb.readText !== 'function') return null;
  try {
    return (await cb.readText()) || null;
  } catch {
    return null;
  }
}

/**
 * 富剪贴板写入：`text/plain` + `text/html` (+ 单图原生位图)。
 * 富路径不可用或失败时**自动退回** `copyText(text)`，所以只要文本能进剪贴板就返回 true。
 */
export async function copyRich(payload: RichCopyPayload): Promise<boolean> {
  const cb = clipboard();
  const ItemCtor = typeof ClipboardItem !== 'undefined' ? ClipboardItem : null;
  if (cb && typeof cb.write === 'function' && ItemCtor) {
    try {
      const blobs: Record<string, Blob> = {
        'text/plain': new Blob([payload.text], { type: 'text/plain' }),
      };
      if (payload.html) blobs['text/html'] = new Blob([payload.html], { type: 'text/html' });
      if (payload.imageDataUrl) {
        try {
          const mime = payload.imageDataUrl.slice(5, payload.imageDataUrl.indexOf(';'));
          if (mime) blobs[mime] = dataUrlToBlob(payload.imageDataUrl);
        } catch {
          // 位图解码失败不该拖垮整条复制：文本表示仍然是有用的。
        }
      }
      await cb.write([new ItemCtor(blobs)]);
      return true;
    } catch {
      // 落到下面的纯文本兜底。
    }
  }
  return copyText(payload.text);
}
