/**
 * clipboard — 手机端剪贴板读写的唯一入口。
 *
 * 为什么必须收口：手机端是 PWA，正常情况下经 **HTTPS**（局域网自签证书 / VPS Caddy）
 * 提供，`navigator.clipboard` 可用。但局域网路径要求用户把导出的自签证书装成受信任
 * CA —— 用户若只在浏览器里点「继续访问（不安全）」绕过证书告警，该 origin 就**不是
 * secure context**，`navigator.clipboard` 为 `undefined`。
 *
 * 此前 12 处调用写法不齐，在这个前提下分三种坏法：
 * 1. **同步抛**（`navigator.clipboard.writeText(…)` 后接 `.catch()`）——属性访问发生
 *    在建立 promise 之前，`.catch` 接不住同步异常。6 处这样写（含「复制提问」「计划卡」
 *    「计划评审卡」三条日常路径），用户点下去是未捕获异常 + 毫无反应。
 * 2. **静默 no-op**（`navigator.clipboard?.writeText(…)`）——不崩，但既不震动也不出
 *    对勾，用户同样不知道发生了什么。
 * 3. 失败后仍提示成功。
 *
 * 所以统一到这里：先判可用性，失败返回 `false` 由调用方决定反馈（手机端的约定是
 * `haptics.notification('error')` 或 `showToast(t('copyFailed'))`）。
 *
 * 与桌面端 `src/renderer/src/lib/clipboard.ts` 是**刻意各自持有**的两份：本文件触碰
 * DOM，进不了 `src/shared`（AGENTS.md 契约 24 + `scripts/check-reuse.mjs` R2），
 * 且手机端没有富剪贴板（ClipboardItem）需求，桌面端那套 text/html + 位图表示在这里
 * 是多余的。改动其一不必同步另一。
 */

/** 取剪贴板对象；不可用（非安全上下文 / 无 navigator）时返回 null。 */
function clipboard(): Clipboard | null {
  if (typeof navigator === 'undefined') return null;
  // 显式判 undefined：非安全上下文下这个属性不存在。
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
    // 权限被拒 / 页面失焦 / 平台拒绝：交给调用方给失败反馈。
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

/** 将 PNG 等位图 Blob 写入系统剪贴板。**永不抛**；不可用或失败返回 false。 */
export async function copyImageBlob(blob: Blob): Promise<boolean> {
  const cb = clipboard();
  const ItemCtor = typeof ClipboardItem !== 'undefined' ? ClipboardItem : null;
  if (!cb || typeof cb.write !== 'function' || !ItemCtor || !blob || blob.size <= 0) {
    return false;
  }
  try {
    const mime = blob.type || 'image/png';
    await cb.write([new ItemCtor({ [mime]: blob })]);
    return true;
  } catch {
    return false;
  }
}
