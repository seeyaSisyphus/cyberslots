/**
 * Qoder 模型 id 里的上下文窗口档位（纯函数，双端共用）。
 *
 * Qoder ACP 把 200K / 400K / 1M 作为**独立 modelId 变体**暴露（实测
 * `qoder-hub/Ultimate-200K` / `-400K` / `-1M`）；`--context-window` 是另一个
 * 进程级覆盖。默认（无后缀 / 普通模型）按用户确认的 ACP 1M 档位。
 */

export const QODER_DEFAULT_CONTEXT_WINDOW = 1_000_000;

/** `foo-200K` / `foo-400K` / `foo-1M` → token 数；无后缀返回 undefined。 */
export function qoderContextWindowFromModelId(modelId: string | undefined): number | undefined {
  const m = /(?:^|[-_/])(200K|400K|1M)$/i.exec(modelId ?? '');
  if (!m) return undefined;
  const tag = m[1]!.toUpperCase();
  if (tag === '200K') return 200_000;
  if (tag === '400K') return 400_000;
  return 1_000_000;
}
