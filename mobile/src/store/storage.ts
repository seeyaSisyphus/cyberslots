/**
 * dualStorage  zustand persist 的双写存储：localStorage + IndexedDB。
 *
 * 部分移动平台（尤其 iOS 独立 PWA / WebView 清理）会丢 localStorage，
 * 但 IndexedDB 往往更耐清；反过来某些隐私模式禁用 IndexedDB，所以两边都写、
 * 读取时 localStorage 优先并回填。单个 key 的 JSON 字符串在两层保持一致。
 */

const DB_NAME = 'cyberlots-remote';
const DB_VERSION = 1;
const STORE = 'kv';

function idbAvailable(): boolean {
  return typeof indexedDB !== 'undefined' && !!indexedDB;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!idbAvailable()) {
      reject(new Error('indexeddb unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('indexeddb open failed'));
  });
}

function idbGet(name: string): Promise<string | null> {
  return openDb().then(
    (db) =>
      new Promise<string | null>((resolve, reject) => {
        try {
          const tx = db.transaction(STORE, 'readonly');
          const req = tx.objectStore(STORE).get(name);
          req.onsuccess = () => resolve(typeof req.result === 'string' ? req.result : null);
          req.onerror = () => reject(req.error ?? new Error('indexeddb get failed'));
        } catch (err) {
          reject(err instanceof Error ? err : new Error('indexeddb get failed'));
        } finally {
          try { db.close(); } catch { /* ignore */ }
        }
      }),
    () => null,
  );
}

function idbSet(name: string, value: string): Promise<void> {
  return openDb().then(
    (db) =>
      new Promise<void>((resolve, reject) => {
        try {
          const tx = db.transaction(STORE, 'readwrite');
          tx.objectStore(STORE).put(value, name);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error ?? new Error('indexeddb set failed'));
          tx.onabort = () => reject(tx.error ?? new Error('indexeddb set aborted'));
        } catch (err) {
          reject(err instanceof Error ? err : new Error('indexeddb set failed'));
        } finally {
          try { db.close(); } catch { /* ignore */ }
        }
      }),
    () => undefined,
  );
}

function idbRemove(name: string): Promise<void> {
  return openDb().then(
    (db) =>
      new Promise<void>((resolve, reject) => {
        try {
          const tx = db.transaction(STORE, 'readwrite');
          tx.objectStore(STORE).delete(name);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error ?? new Error('indexeddb remove failed'));
          tx.onabort = () => reject(tx.error ?? new Error('indexeddb remove aborted'));
        } catch (err) {
          reject(err instanceof Error ? err : new Error('indexeddb remove failed'));
        } finally {
          try { db.close(); } catch { /* ignore */ }
        }
      }),
    () => undefined,
  );
}


// ---------------------------------------------------------------- cookie fallback
// 独立 PWA 在部分机型上杀后台会连 localStorage/IndexedDB 一起清掉；再补一层
// 同源 Secure Cookie。只保存持久化字段子集（token/relay/host/device/name），
// 避免把 queues/drafts 等易膨胀数据塞进 4KB cookie。

const COOKIE_NAME = 'cyberlots_remote_v1';

function cookieSubset(value: string): { state: Record<string, unknown>; version: number } | null {
  try {
    const parsed = JSON.parse(value) as { state?: Record<string, unknown>; version?: number };
    const s = parsed.state ?? {};
    return {
      state: {
        relayUrl: typeof s.relayUrl === 'string' ? s.relayUrl : '',
        hostId: typeof s.hostId === 'string' ? s.hostId : '',
        deviceToken: typeof s.deviceToken === 'string' ? s.deviceToken : '',
        deviceId: typeof s.deviceId === 'string' ? s.deviceId : '',
        deviceName: typeof s.deviceName === 'string' ? s.deviceName : '',
      },
      version: typeof parsed.version === 'number' ? parsed.version : 0,
    };
  } catch {
    return null;
  }
}

function readCookie(): string | null {
  try {
    const m = document.cookie.match(new RegExp(`(?:^|;\\s*)${COOKIE_NAME}=([^;]*)`));
    if (!m?.[1]) return null;
    const json = decodeURIComponent(m[1]);
    const subset = cookieSubset(json);
    return subset ? JSON.stringify({ state: { ...subset.state, queues: {}, drafts: {} }, version: subset.version }) : null;
  } catch {
    return null;
  }
}

function writeCookie(value: string): void {
  try {
    const subset = cookieSubset(value);
    if (!subset?.state.deviceToken) {
      document.cookie = `${COOKIE_NAME}=; Path=/; Max-Age=0; SameSite=Strict${location.protocol === 'https:' ? '; Secure' : ''}`;
      return;
    }
    const json = JSON.stringify(subset);
    const encoded = encodeURIComponent(json);
    document.cookie = `${COOKIE_NAME}=${encoded}; Path=/; Max-Age=31536000; SameSite=Strict${location.protocol === 'https:' ? '; Secure' : ''}`;
  } catch {
    /* ignore */
  }
}
export const dualStorage = {
  async getItem(name: string): Promise<string | null> {
    try {
      const local = window.localStorage.getItem(name);
      if (local !== null) return local;
    } catch {
      /* localStorage 不可用时继续尝试 IndexedDB */
    }
    try {
      const remote = await idbGet(name);
      if (remote !== null) {
        try { window.localStorage.setItem(name, remote); } catch { /* 回填失败忽略 */ }
        return remote;
      }
    } catch {
      /* ignore */
    }
    const cookie = readCookie();
    if (cookie !== null) {
      try { window.localStorage.setItem(name, cookie); } catch { /* ignore */ }
      try { void idbSet(name, cookie); } catch { /* ignore */ }
      return cookie;
    }
    return null;
  },

  async setItem(name: string, value: string): Promise<void> {
    try {
      window.localStorage.setItem(name, value);
    } catch {
      /* 写 localStorage 失败不阻断 IndexedDB 写 */
    }
    try {
      await idbSet(name, value);
    } catch {
      /* ignore */
    }
    writeCookie(value);
  },

  async removeItem(name: string): Promise<void> {
    try { window.localStorage.removeItem(name); } catch { /* ignore */ }
    try { await idbRemove(name); } catch { /* ignore */ }
    writeCookie('');
  },
};
