# 4.57 手机端图片附件 MIME 兼容（HEIC + Android 空 MIME 走 canvas 解码探测）

> 用户提请「安卓手机的相册」——iPhone 相册默认 HEIC（`image/heic`）、安卓部分文件管理器/相册返回**空 MIME** 的图片文件。此前手机端 `WHITELIST_MIME = /^image\/(png|jpeg|webp|gif)$/` 白名单一刀切：HEIC 被拒、空 MIME 被拒，只有 PNG/JPEG/WebP/GIF 能进。属「附件格式只按服务端硬约束规划、未按手机端相册真实格式分布规划」的功能设计遗漏收口。

## 解码兼容方案

引擎/视觉管线只吃 PNG/JPEG/WebP/GIF（§4.38 文档附件硬约束），其余格式浏览器能解码的走 canvas 强转 JPEG 入列；canvas 解不动的才拒绝：

```ts
const WHITELIST_MIME = /^image\/(png|jpeg|webp|gif)$/;
// 白名单内：FileReader.readAsDataURL 直读 base64
// 白名单外 + 可被 Image 解码：drawImage → canvas.toDataURL('image/jpeg', 0.9)
// 任何阶段 onerror：撤回该 slot + toast「该图片格式不支持」
```

**canvas 尺寸收敛**：长边 > 2048 时按比例缩（`scale = min(1, 2048/max(w,h))`），避免 iPhone Live Photo 长边 4032px 进列后服务端再被压；体积按 base64 ≈ 4/3 × 字节估算（`f.size * 1.4`），额度真源见 [04-68](04-68-mobile-image-attachments.md)（2026-10-05 起普通会话 7MiB / omp 5 张、其余 10 张）。

## 空 MIME 放行

```ts
// 明确的非图片直接拒；空 type / image/* 全部走 canvas 探测
if (f.type && !f.type.startsWith('image/')) {
  showToast('仅支持图片文件');
  continue;
}
```

- 安卓部分相册返回空 MIME —— 放行进 canvas 解码，真非图片会在 `img.onerror` 被撤下
- iPhone 相册的 HEIC —— `image/heic` 不在白名单但浏览器可解码（部分 Safari、Android Chrome），走 canvas 强转 JPEG

> 这是兼容性兜底而非兼容性扩展：服务端硬约束没变（png/jpeg/webp/gif），手机端只是把「能解就强转」做掉，不再依赖相册应用本身返回合规 MIME。

## 上限与反馈

- 张数额度已改**按引擎取**（`@shared/mobileImagePolicy`：omp 5 张、其余 10 张），与服务端 `rpcHandler` 同源（2026-10-05 收口，详见 [04-68](04-68-mobile-image-attachments.md)）
- base64 总和上限 7MiB（普通会话）/ 5MiB（赛马）
- 超上限时**保留草稿**并阻止发送（张数超限提示「最多 N 张」；体积超限先静默降档，仍超提示移除或分条），不再静默跳过已选图片

## 验证

- `tsc -p tsconfig.web.json` 通过；改动文件零类型错误
- 改动 = `mobile/src/pages/SessionPage.tsx` `fillSlotBase64` + `addImageFiles`（WHITELIST 命中分流 + 空 MIME 放行 + canvas 探测 + onerror 撤下 + 上限反馈）

> [← 返回总览](../index.md)