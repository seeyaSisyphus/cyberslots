/* CyberSlots Remote — Web Push service worker。
 *
 * 只负责系统通知：push 事件弹系统级通知（PWA 页面被划掉/后台时浏览器仍会
 * 唤醒本 worker），notificationclick 聚焦已有窗口或打开对应 hash 路由。
 * 不做缓存/离线，避免与 VPS 的 index.html no-cache 策略冲突。
 */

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
    event.respondWith(
      fetch(event.request, { cache: 'no-cache' }).catch(() => fetch(event.request)),
    );
  }
});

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
