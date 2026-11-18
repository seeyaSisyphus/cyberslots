/**
 * antigravityPoolCache — 双端共享的 Antigravity 账号池快照轻量级前端缓存（纯 TS，零框架依赖）。
 *
 * 按调用源（桌面端 `window.cyberslots.antigravityAccountsGet` 或移动端 `client.call`）
 * 用 WeakMap 隔离缓存，做到：
 *  - 真实运行期全局单一桥接函数下，用量页、悬浮小窗、设置页与 `+` 切号菜单秒开零闪烁共享最新快照；
 *  - 主进程推回渐进快照（每完成一个槽即推）时，所有活跃订阅组件原地同步刷新；
 *  - 单测在 `beforeEach` 替换 mock / spy 时自动命中独立缓存桶，零跨用例状态污染。
 */
import type { AntigravityAccountPoolSnapshot } from './antigravity';

type CacheListener = (snapshot: AntigravityAccountPoolSnapshot) => void;

interface Bucket {
  snapshot?: AntigravityAccountPoolSnapshot;
  listeners: Set<CacheListener>;
  pushUnsub?: () => void;
  pushSource?: object;
}

const buckets = new WeakMap<object, Bucket>();

function ensureBucket(key: object): Bucket {
  let bucket = buckets.get(key);
  if (!bucket) {
    bucket = { listeners: new Set() };
    buckets.set(key, bucket);
  }
  return bucket;
}

export function readAntigravityPoolCache(key: object | undefined | null): AntigravityAccountPoolSnapshot | undefined {
  if (!key || (typeof key !== 'object' && typeof key !== 'function')) return undefined;
  return buckets.get(key)?.snapshot;
}

export function writeAntigravityPoolCache(
  key: object | undefined | null,
  snapshot: AntigravityAccountPoolSnapshot,
): void {
  if (!key || (typeof key !== 'object' && typeof key !== 'function')) return;
  const bucket = ensureBucket(key);
  bucket.snapshot = snapshot;
  for (const listener of bucket.listeners) {
    listener(snapshot);
  }
}

export function subscribeAntigravityPoolCache(
  key: object | undefined | null,
  listener: CacheListener,
  pushRegister?: (onUpdate: CacheListener) => (() => void) | undefined,
): () => void {
  if (!key || (typeof key !== 'object' && typeof key !== 'function')) return () => undefined;
  const bucket = ensureBucket(key);
  bucket.listeners.add(listener);
  if (pushRegister && !bucket.pushUnsub) {
    bucket.pushSource = pushRegister;
    bucket.pushUnsub = pushRegister((snapshot) => writeAntigravityPoolCache(key, snapshot));
  }
  return () => {
    bucket.listeners.delete(listener);
    if (bucket.listeners.size === 0 && bucket.pushUnsub) {
      bucket.pushUnsub();
      bucket.pushUnsub = undefined;
      bucket.pushSource = undefined;
    }
  };
}

export function clearAntigravityPoolCache(key: object | undefined | null): void {
  if (!key || (typeof key !== 'object' && typeof key !== 'function')) return;
  const bucket = buckets.get(key);
  if (bucket?.pushUnsub) {
    bucket.pushUnsub();
    bucket.pushUnsub = undefined;
  }
  buckets.delete(key);
}
