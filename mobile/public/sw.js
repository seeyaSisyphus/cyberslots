/* CyberSlots Remote — Web Push service worker。
 *
 * 只负责系统通知：push 事件弹系统级通知（PWA 页面被划掉/后台时浏览器仍会
 * 唤醒本 worker），notificationclick 聚焦已有窗口或打开对应 hash 路由。
 * 不做缓存/离线，避免与 VPS 的 index.html no-cache 策略冲突。
 *
 * 另含**导航取证**（见下方 fetch handler）：SW 生命周期独立于页面，且能在页面 JS
 * 执行前观测到导航，是唯一能覆盖「死在模块加载前」的探针。取证失败绝不影响导航。
 */

// 取证缓冲常量前置声明（SW 难调试，避免读者误判 TDZ）。
const DIAG_DB = 'cyberslots-diag';
const DIAG_STORE = 'nav';
const DIAG_MAX = 32;

self.addEventListener('install', () => {
  // 推送专用 SW 无需等旧页签关闭：更新后立即接管 push 事件。
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  // 无 fetch 缓存逻辑，直接接管所有页面，保证 notificationclick 能找到窗口。
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  // 关键入口与版本文件：强制网络请求，杜绝 WebAPK / PWA 磁盘缓存旧版本
  if (
    event.request.mode === 'navigate' ||
    url.pathname === '/' ||
    url.pathname.endsWith('/index.html') ||
    url.pathname.endsWith('/manifest.json') ||
    url.pathname.endsWith('/version.json')
  ) {
    // 导航取证：SW 的生命周期**独立于页面**，且 fetch handler 在页面 JS 执行前
    // 就能观测到导航 —— 这是唯一能覆盖「死在模块加载前」的探针。
    // 记录导航发生时**还有几个同源 window client 存活**：>0 说明上一个页面没死，
    // 本次是「新页面顶掉旧页面」（桌面日志永远看不到这个信息）。
    if (event.request.mode === 'navigate') {
      event.waitUntil(
        (async () => {
          try {
            const cs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
            const alive = cs.filter((c) => {
              try {
                return new URL(c.url).origin === self.location.origin;
              } catch {
                return false;
              }
            }).length;
            await idbPutNav({ at: Date.now(), url: url.href.slice(0, 200), alive });
          } catch {
            /* 取证失败绝不影响导航 */
          }
        })(),
      );
    }
    event.respondWith(
      fetch(event.request, { cache: 'no-cache' }).catch(() => fetch(event.request)),
    );
  }
});

// ---------------------------------------------------------------- 导航取证缓冲
// 独立 DB（cyberslots-diag），只存最近 DIAG_MAX 条导航记录（常量见文件头）；
// 页面侧下次启动时经 device.logs 回传桌面。刻意与页面缓存分离 —— 本 SW 不做
// 缓存/离线（见文件头）。
function openDiagDb() {
  return new Promise((resolve, reject) => {
    let req;
    try {
      req = indexedDB.open(DIAG_DB, 1);
    } catch (err) {
      reject(err);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(DIAG_STORE)) db.createObjectStore(DIAG_STORE, { autoIncrement: true });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbPutNav(entry) {
  const db = await openDiagDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(DIAG_STORE, 'readwrite');
    const store = tx.objectStore(DIAG_STORE);
    store.add(entry);
    // 环形裁剪：同一事务里按主键删掉超出上限的最旧记录。
    const countReq = store.count();
    countReq.onsuccess = () => {
      let excess = countReq.result - DIAG_MAX;
      if (excess <= 0) return;
      const curReq = store.openCursor();
      curReq.onsuccess = (e) => {
        const cur = e.target.result;
        if (cur && excess > 0) {
          excess -= 1;
          cur.delete();
          cur.continue();
        }
      };
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    /* 非法 payload：仍弹默认通知，不因坏数据吞掉 push */
  }
  const d = data || {};
  const title = typeof d.title === 'string' && d.title ? d.title : 'CyberSlots Remote';
  const options = {
    body: typeof d.body === 'string' ? d.body : '',
    icon: './icon.png',
    badge: './icon.png',
    tag: typeof d.tag === 'string' ? d.tag : 'cyberslots',
    data: { url: typeof d.url === 'string' && d.url ? d.url : '#home' },
    vibrate: [120, 60, 120],
    renotify: false,
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const rawUrl = (event.notification.data && event.notification.data.url) || '#home';
  const target = new URL(rawUrl, self.location.origin).href;
  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const ours = clients.find((c) => {
        try {
          return new URL(c.url).origin === self.location.origin;
        } catch {
          return false;
        }
      });
      if (ours) {
        await ours.focus();
        if (typeof ours.navigate === 'function') {
          try {
            await ours.navigate(target);
          } catch {
            /* 部分浏览器 navigate 受限：窗口已聚焦，用户手动落点 */
          }
        }
        return;
      }
      await self.clients.openWindow(target);
    })(),
  );
});
