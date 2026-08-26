# 4.72 手机 PWA 冷启动落配对页路由收口（「有 token + #pair」反向守卫 + manifest start_url）

> 2026-08-25 落地 · 用户反馈 Android 桌面 PWA 杀后台再开总停在配对页，以为又要重连而反复复制迁移码。根因是路由守卫只规划了「未配对保护」单向分支，漏了「已配对但冷启动落在配对页」的反向分支——功能设计遗漏收口。

## 背景

浏览器页签 F5 停留 `#home` 一切正常；Android 桌面 PWA 杀后台再开后却停在配对页，用户以为 token 丢了、反复走「复制迁移码」流程制造出一堆重复设备。日志里 PWA 重开后其实很快出现：

```
auth ok { deviceId: "…", invite: false }
```

（token 还在、背景连接已恢复），随后却又生成新的 `device transfer ticket`——说明不是存储/auth 失败，而是**路由停在 `#pair`**：认证在后台默默成功了，界面却把用户引向重新配对。

## 根因（功能设计遗漏）

- `mobile/public/manifest.json` 原 `start_url: "./"`——PWA 冷启动进入时 URL 无 hash，`App.tsx` 的 `parseHash()` 兜底落到 `{ page: 'pair' }`；
- 原路由守卫只有「无 token + 非 pair → 踹回 `#pair`」一个方向的分支（防未配对用户进内页），**没处理反方向的「有 token + 当前在 pair」**——已配对设备从 `start_url` 冷启动就永远卡在配对页。

属「路由守卫只按未配对保护单向规划、漏了『已配对但冷启动落在配对页』这一入口」的功能设计遗漏收口。

## 落地

### ① `mobile/src/App.tsx` 水合后反向守卫

既有守卫 effect（等 zustand persist `hydrated` 完成再判定，避免 F5 首帧 token 为空误判）内补反向分支：

```tsx
const paired = Boolean(deviceToken && relayUrl && hostId);
if (paired) {
  if (route.page === 'pair') {
    setRoute({ page: 'home' });
    location.hash = '#home';
  }
  return;
}
if (route.page !== 'pair') { /* 未配对踹回 #pair（原逻辑不变） */ }
```

已配对 + 落在 `#pair` → 主动回 `#home`；背景认证由连接层自行收敛，路由不等它。未配对方向逻辑一字不动（新设备仍会进配对页扫码）。

### ② `mobile/public/manifest.json` `start_url` 改 `"./#home"`

新安装的 PWA 直接进首页；未配对仍会被守卫带回 `#pair` 扫码。两条路径在任意状态下都收敛到正确页面。

### ③ 配套小补齐：迁移码设备名优先用填写名

`src/main/remote/deviceTransfer.ts` `consume(ticket, fallbackName)`：新设备名优先用兑换方在配对页填写的 `deviceName`（`fallbackName || 原设备名 || 'Phone'`，统一 64 字截断），不再永远沿用来源设备名——用户给桌面 PWA 单独起名时台账里能区分开。签发侧同设备重复申请自动作废旧票（既有行为，回归覆盖）。

## 附注（纯 bug，不占功能点）

F5 后「需要重连」的另一并发根因是 `deviceRegistry.authenticate` 把已哈希 token 再做一次 `sha256` 与库内哈希比对——实现与既定设计不符的纯代码 bug，修复与回归见 `deviceRegistry.test.ts`（双哈希比对用例），完整排查记录在 `docs/远程控制交接.md` §4。

## 验证

- headless Chrome 以有效 deviceToken 从根 URL（无 hash）冷启动 → 页面自动落 `#home`、UI 显「● 已连接」，桌面日志同步 `client connected` + `auth ok { invite: false }`；
- 真机桌面 PWA 划掉重开同验通过：`auth ok { invite:false }` 后直接拉取会话/审批/通知/定时并成功发送消息（`session.send` / `device.ping`），无需任何迁移码操作；
- 线上 VPS 已部署最新 bundle（entry `index-C1W1pZEZ.js`、`/manifest.json` 返回 `"./#home"`），设备台账清理后恢复 3 台；
- `mobile/` 下 `npm run build`（tsc + vite build）通过；`vitest run src/main/remote` 全绿（含 `deviceTransfer.test.ts` 回归）。

## 改动文件

`mobile/src/App.tsx`（守卫反向分支）· `mobile/public/manifest.json`（start_url）· `src/main/remote/deviceTransfer.ts`（consume 设备名优先级）· `src/main/remote/deviceTransfer.test.ts`（回归）

> [← 返回总览](../index.md)
