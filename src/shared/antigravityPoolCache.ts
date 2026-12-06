/**
 * antigravityPoolCache — 双端共享的 Antigravity 账号池快照轻量级前端缓存（纯 TS，零框架依赖）。
 *
 * 按调用源（桌面端 `window.cyberslots.antigravityAccountsGet` 或移动端 `client.call`）
 * 用 WeakMap 隔离缓存，做到：
 *  - 真实运行期全局单一桥接函数下，用量页、悬浮小窗、设置页与 `+` 切号菜单秒开零闪烁共享最新快照；
 *  - 主进程推回渐进快照（每完成一个槽即推）时，所有活跃订阅组件原地同步刷新，并依据 `poolId + revision` 防旧快照倒灌；
 *  - 运行期切设备 / 解绑时 `resetAntigravityPoolCache` 清空快照并广播 `undefined` 且保留活跃订阅；
 *  - 单测在 `beforeEach` 替换 mock / spy 时自动命中独立缓存桶，零跨用例状态污染。
 */
import type { AntigravityAccountPoolSnapshot } from './antigravity';

type CacheListener = (snapshot: AntigravityAccountPoolSnapshot | undefined) => void;
type PushListener = (snapshot: AntigravityAccountPoolSnapshot) => void;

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
): AntigravityAccountPoolSnapshot {
  if (!key || (typeof key !== 'object' && typeof key !== 'function')) return snapshot;
  const bucket = ensureBucket(key);
  const prev = bucket.snapshot;
  const samePool =
    prev?.poolId === undefined || snapshot.poolId === undefined || prev.poolId === snapshot.poolId;
  if (
    samePool &&
    prev?.revision !== undefined &&
    snapshot.revision !== undefined &&
    snapshot.revision < prev.revision
  ) {
    return prev;
  }
  bucket.snapshot = snapshot;
  for (const listener of [...bucket.listeners]) {
    listener(snapshot);
  }
  return snapshot;
}

export function resetAntigravityPoolCache(key: object | undefined | null): void {
  if (!key || (typeof key !== 'object' && typeof key !== 'function')) return;
  const bucket = buckets.get(key);
  if (!bucket) return;
  bucket.snapshot = undefined;
  for (const listener of [...bucket.listeners]) {
    listener(undefined);
  }
}

export function subscribeAntigravityPoolCache(
  key: object | undefined | null,
  listener: CacheListener,
  pushRegister?: (onUpdate: PushListener) => (() => void) | undefined,
): () => void {
  if (!key || (typeof key !== 'object' && typeof key !== 'function')) return () => undefined;
  const bucket = ensureBucket(key);
  bucket.listeners.add(listener);
  if (pushRegister && !bucket.pushUnsub) {
    bucket.pushSource = pushRegister;
    const unsub = pushRegister((snapshot) => {
      writeAntigravityPoolCache(key, snapshot);
    });
    bucket.pushUnsub = typeof unsub === 'function' ? unsub : undefined;
  }
  return () => {
    bucket.listeners.delete(listener);
    if (bucket.listeners.size === 0 && bucket.pushUnsub) {
      if (typeof bucket.pushUnsub === 'function') bucket.pushUnsub();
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

/** 账号池目录相关变化指纹（主进程 / 桌面 / 手机统一真源）：归一化 unknown/ready 避免 /usage 轮询风暴，完整覆盖 cliMissing / activeSlot / configured / 健康态 / email / tier / catalogModels。 */
export function antigravityPoolCatalogSignature(
  snapshot: AntigravityAccountPoolSnapshot | undefined,
): string {
  if (!snapshot) return '';
  const slots = snapshot.accounts
    .map((acc) => {
      const health = acc.status === 'unknown' || acc.status === 'ready' ? 'ok' : acc.status;
      return `${acc.slot}:${acc.configured ? 1 : 0}:${health}:${acc.email ?? ''}:${acc.tier?.id ?? ''}:${(acc.catalogModels ?? []).join(',')}`;
    })
    .join(';');
  return `${snapshot.cliMissing ? 1 : 0}|${snapshot.activeSlot}|${slots}`;
}
