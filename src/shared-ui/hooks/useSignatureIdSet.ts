/**
 * useSignatureIdSet — 根据逗号分隔的签名字符串集合推导稳定引用的 id `ReadonlySet<string>`。
 *
 * 供桌面/移动 `useBackgroundRunningIds` 等状态订阅 hook 共用：订阅侧先在 selector
 * 内部投影为逗号分隔签名，再经本 hook 去重并 memo 化为只读集合，避免上层随流式帧
 * 换引用触发整树重渲染。
 */

import { useMemo } from 'react';

export function useSignatureIdSet(
  ...signatures: readonly (string | null | undefined)[]
): ReadonlySet<string> {
  const key = signatures
    .flatMap((s) => (s ? s.split(',') : []))
    .filter(Boolean)
    .join(',');
  return useMemo(() => {
    const ids = new Set<string>();
    if (!key) return ids;
    for (const id of key.split(',')) ids.add(id);
    return ids;
  }, [key]);
}
