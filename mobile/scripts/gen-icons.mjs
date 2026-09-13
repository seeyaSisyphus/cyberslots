/**
 * 手机端 PWA 高清图标与全分辨率 iOS/Android 启动图（Splash Screens）生成器。
 * 零依赖：SDF 矢量抗锯齿 + 纯手写 PNG 编码（zlib.deflateSync）。
 *
 * 解决痛点：
 * 1. 启动图 logo 太大且发虚：
 *    - Android Chromium PWA 启动时会从 manifest 提取 icon（512x512/192x192）居中放置在
 *      background_color (#1b1814) 屏幕正中央。若 icon 为带圆角大黑底卡片，启动屏中央会
 *      呈现一个占满 70% 屏幕宽的巨大黑金方块且放大发虚。
 *    - iOS PWA 缺失 apple-touch-startup-image 时也会抓取 icon 粗暴拉伸。
 *    - 修复：icon-512/192 改为透明底、62% 舒适视觉比例的精致纯金标（BrandMark ✦✦✦），
 *      在 Android 启动屏中央呈现精致小巧、原生级超清的金色品牌 Logo（占屏宽约 22%~25%）。
 * 2. 桌面与启动屏图标兼容：
 *    - PWA 图标（含 icon-maskable-512.png）统一采用透明底 + 62% 精致比例，避免 Chromium WebAPK
 *      在生成纯白启动闪屏时错误抽取实底 maskable 图标产生突兀的深色方块边界；
 *    - apple-touch-icon.png 采用满铺 #1b1814 实底（180x180），供 iOS 裁切 Squircle 无黑边。
 *
 * 用法：node mobile/scripts/gen-icons.mjs
 */
import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'public');
mkdirSync(outDir, { recursive: true });

const clamp01 = (v) => Math.min(Math.max(v, 0), 1);
const lerp = (a, b, t) => a + (b - a) * t;
const mix = (c1, c2, t) => [lerp(c1[0], c2[0], t), lerp(c1[1], c2[1], t), lerp(c1[2], c2[2], t)];

// ---- SDF 几何基元 ----
function sdRoundRect(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - (hw - r);
  const qy = Math.abs(py - cy) - (hh - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}
function sdSegment(px, py, ax, ay, bx, by, r) {
  const dx = bx - ax, dy = by - ay;
  const t = clamp01(((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy));
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t)) - r;
}
function sdRhombus(px, py, cx, cy, bw, bh) {
  const x = Math.abs(px - cx), y = Math.abs(py - cy);
  const h = Math.min(Math.max(((bw - 2 * x) * bw - (bh - 2 * y) * bh) / (bw * bw + bh * bh), -1), 1);
  const d = Math.hypot(x - 0.5 * bw * (1 - h), y - 0.5 * bh * (1 + h));
  return d * (x * bh + y * bw - bw * bh > 0 ? 1 : -1);
}
function sdSparkle(px, py, cx, cy, R) {
  return Math.min(sdRhombus(px, py, cx, cy, R * 0.38, R), sdRhombus(px, py, cx, cy, R, R * 0.38));
}

// ---- 黑金材质与品牌配色 ----
const GOLD_HI = [0xf6, 0xe2, 0xa4];
const GOLD_MID = [0xc9, 0x9d, 0x3f];
const GOLD_LO = [0x8f, 0x68, 0x1e];
const GOLD_SHEEN = [0xff, 0xf4, 0xcc];
const BG_ONYX = [0x1b, 0x18, 0x14]; // #1b1814 (--bg 基色)

function goldColor(x, y) {
  const t = clamp01((y - 3.5) / 17);
  let c = t < 0.5 ? mix(GOLD_HI, GOLD_MID, t * 2) : mix(GOLD_MID, GOLD_LO, (t - 0.5) * 2);
  const sheen = Math.exp(-((x + y - 18.5) ** 2) / 22) * 0.42;
  return mix(c, GOLD_SHEEN, sheen);
}

// ---- 老虎机线稿几何（与 brand.tsx / gen-icon.mjs 一致） ----
const BODY = { cx: 10.6, cy: 12.3, hw: 5.6, hh: 6.2, r: 2.0 };
const WIN = { cx: 10.6, cy: 9.8, hw: 3.5, hh: 1.8, r: 0.9 };

function glyphDist(x, y) {
  const bodyStroke = Math.abs(sdRoundRect(x, y, BODY.cx, BODY.cy, BODY.hw, BODY.hh, BODY.r)) - 0.42;
  const winStroke = Math.abs(sdRoundRect(x, y, WIN.cx, WIN.cy, WIN.hw, WIN.hh, WIN.r)) - 0.3;
  let d = Math.min(bodyStroke, winStroke);
  for (const dx of [-2.0, 0, 2.0]) d = Math.min(d, sdSparkle(x, y, WIN.cx + dx, WIN.cy, 0.7));
  d = Math.min(d, Math.hypot(x - 18.8, y - 6.5) - 1.2); // 拉杆球
  d = Math.min(d, sdSegment(x, y, 18.8, 7.6, 18.8, 12.3, 0.42)); // 拉杆
  d = Math.min(d, sdSegment(x, y, 16.2, 12.3, 18.8, 12.3, 0.42)); // 连接臂
  return d;
}

function sparkleDist(x, y) {
  let d = Infinity;
  for (const dx of [-2.0, 0, 2.0]) d = Math.min(d, sdSparkle(x, y, WIN.cx + dx, WIN.cy, 0.7));
  return d;
}

const keylineDist = (x, y) => Math.abs(sdRoundRect(x, y, 12, 12, 9.95, 9.95, 4.5)) - 0.13;

// ---- PNG 编码器 ----
const CRC_TABLE = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
function crc32(buf) {
  let c = -1;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePng(width, height, rgbaBuf) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(height * (width * 4 + 1));
  for (let row = 0; row < height; row++) {
    rgbaBuf.copy(raw, row * (width * 4 + 1) + 1, row * width * 4, (row + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * 渲染 Android PWA 启动画面（Splash Screen）及通用 any 图标：
 * - 纯透明底色（无任何黑色/有色背景色块，苹果风极简设计）
 * - 精致黄金比例（内缩至 62% 画布，留出 19% 呼吸边距）
 * - 纯净香槟金老虎机线稿 + 三颗 AI 星芒，无向外溢出的脏漫射光晕
 * - 亚像素级精确 SDF 抗锯齿，在纯白或深色启动屏中央呈现锐利清澈的纯净金色标
 */
function renderPwaAnyIcon(size) {
  const sg = size / 24;
  const aa = 1 / sg;
  const out = Buffer.alloc(size * size * 4);

  const scale = 0.62;
  const offset = 12 * (1 - scale);

  for (let py = 0; py < size; py++) {
    const rawY = (py + 0.5) / sg;
    const y = (rawY - offset) / scale;
    for (let px = 0; px < size; px++) {
      const rawX = (px + 0.5) / sg;
      const x = (rawX - offset) / scale;
      const i = (py * size + px) * 4;

      const gd = glyphDist(x, y);
      const glyphAlpha = clamp01(0.5 - gd / aa);
      if (glyphAlpha <= 0) {
        out[i] = 0;
        out[i + 1] = 0;
        out[i + 2] = 0;
        out[i + 3] = 0;
        continue;
      }

      const spA = clamp01(0.5 - sparkleDist(x, y) / aa);
      const gold = mix(goldColor(x, y), GOLD_SHEEN, spA * 0.85);

      out[i] = Math.round(clamp01(gold[0] / 255) * 255);
      out[i + 1] = Math.round(clamp01(gold[1] / 255) * 255);
      out[i + 2] = Math.round(clamp01(gold[2] / 255) * 255);
      out[i + 3] = Math.round(glyphAlpha * 255);
    }
  }
  return out;
}

/**
 * 渲染桌面实底/自适应图标（Maskable & Apple Touch Icon）
 * @param {number} size - 目标尺寸（如 512, 180）
 * @param {'solid'|'maskable'} mode
 *  - 'solid': 平底满铺（#1b1814 实底 + keyline 金框，用于 apple-touch-icon）
 *  - 'maskable': Android 自适应遮罩（满铺 #1b1814 底，内容内缩至 80% 安全区）
 */
function renderAppIcon(size, mode = 'solid') {
  const sg = size / 24;
  const aa = 1 / sg;
  const out = Buffer.alloc(size * size * 4);

  // Android Maskable 严格遵循 80% 安全区（scale = 0.74 留出 13% 外圈安全边距供系统裁切）
  const scale = mode === 'maskable' ? 0.74 : 1.0;
  const offset = 12 * (1 - scale);

  for (let py = 0; py < size; py++) {
    const rawY = (py + 0.5) / sg;
    const y = (rawY - offset) / scale;
    for (let px = 0; px < size; px++) {
      const rawX = (px + 0.5) / sg;
      const x = (rawX - offset) / scale;
      const i = (py * size + px) * 4;

      // 深咖/Onyx 底色：左上微亮顶光 + 四角轻微暗角
      const lit = clamp01(Math.hypot(x - 12, y - 7) / 17);
      let c = mix([0x28, 0x20, 0x17], [0x17, 0x12, 0x0d], lit);
      c = mix(c, [0x44, 0x36, 0x26], 0.16 * Math.exp(-((x + y - 12) ** 2) / 30));

      const gd = glyphDist(x, y);
      const kd = keylineDist(x, y);

      // 金色内边框与线条
      c = mix(c, goldColor(x, y), clamp01(0.5 - kd / aa) * 0.85);

      const spA = clamp01(0.5 - sparkleDist(x, y) / aa);
      const gold = mix(goldColor(x, y), GOLD_SHEEN, spA * 0.85);
      c = mix(c, gold, clamp01(0.5 - gd / aa));

      out[i] = Math.round(clamp01(c[0] / 255) * 255);
      out[i + 1] = Math.round(clamp01(c[1] / 255) * 255);
      out[i + 2] = Math.round(clamp01(c[2] / 255) * 255);
      out[i + 3] = 255;
    }
  }
  return out;
}

/**
 * 渲染全屏 iOS 启动图（Splash Screen）
 */
function renderSplash(width, height) {
  const out = Buffer.alloc(width * height * 4);

  // 全图填底色 #1b1814
  for (let i = 0; i < width * height; i++) {
    const idx = i * 4;
    out[idx] = BG_ONYX[0];
    out[idx + 1] = BG_ONYX[1];
    out[idx + 2] = BG_ONYX[2];
    out[idx + 3] = 0xff;
  }

  // 中央老虎机 BrandMark：占屏幕宽约 23%（约 88~96pt），微抬 2%
  const logoSize = Math.max(Math.round(width * 0.23), 80);
  const logoX0 = Math.round((width - logoSize) / 2);
  const logoY0 = Math.round((height - logoSize) / 2) - Math.round(height * 0.02);
  const sg = logoSize / 24;
  const aa = 1 / sg;

  for (let py = 0; py < logoSize; py++) {
    const imgY = logoY0 + py;
    if (imgY < 0 || imgY >= height) continue;
    const y = (py + 0.5) / sg;
    for (let px = 0; px < logoSize; px++) {
      const imgX = logoX0 + px;
      if (imgX < 0 || imgX >= width) continue;
      const x = (px + 0.5) / sg;
      const gd = glyphDist(x, y);
      const alpha = clamp01(0.5 - gd / aa);
      if (alpha <= 0) continue;

      const idx = (imgY * width + imgX) * 4;
      let c = [...BG_ONYX];
      const spA = clamp01(0.5 - sparkleDist(x, y) / aa);
      const gold = mix(goldColor(x, y), GOLD_SHEEN, spA * 0.85);
      c = mix(c, gold, alpha);

      out[idx] = Math.round(clamp01(c[0] / 255) * 255);
      out[idx + 1] = Math.round(clamp01(c[1] / 255) * 255);
      out[idx + 2] = Math.round(clamp01(c[2] / 255) * 255);
      out[idx + 3] = 0xff;
    }
  }

  return out;
}

console.log('Generating high-res PWA icons and iOS/Android splash screens...');

// 1. Android PWA "any" 图标（透明底 + 精致比例金标：用于闪屏/通知/通用展示，避免出现方块边界）
const anyIcons = [
  { name: 'icon.png', size: 512 },
  { name: 'icon-512.png', size: 512 },
  { name: 'icon-192.png', size: 192 },
];
for (const spec of anyIcons) {
  const buf = renderPwaAnyIcon(spec.size);
  const png = encodePng(spec.size, spec.size, buf);
  const path = join(outDir, spec.name);
  writeFileSync(path, png);
  console.log(`  ✓ ${spec.name} (${spec.size}x${spec.size}, mode: pwa-any-brandmark)`);
}

// 1b. Android maskable 图标：WebAPK 自适应图标的背景层是 Chromium 壳模板写死的纯白
//     （white_adaptive_ic_launcher_background），透明 maskable 会露出白底 → 桌面图标变白。
//     故 maskable 必须自带不透明深色满幅底（与 manifest background_color 同色，启动闪屏无方块边界）。
const maskableIcons = [
  { name: 'icon-maskable-512.png', size: 512, mode: 'maskable' },
];
for (const spec of maskableIcons) {
  const buf = renderAppIcon(spec.size, spec.mode);
  const png = encodePng(spec.size, spec.size, buf);
  const path = join(outDir, spec.name);
  writeFileSync(path, png);
  console.log(`  ✓ ${spec.name} (${spec.size}x${spec.size}, mode: ${spec.mode}, onyx solid)`);
}

// 2. iOS Apple Touch Icons（实底，用于主屏幕 App 图标裁剪）
const solidIcons = [
  { name: 'apple-touch-icon.png', size: 180, mode: 'solid' },
];
for (const spec of solidIcons) {
  const buf = renderAppIcon(spec.size, spec.mode);
  const png = encodePng(spec.size, spec.size, buf);
  const path = join(outDir, spec.name);
  writeFileSync(path, png);
  console.log(`  ✓ ${spec.name} (${spec.size}x${spec.size}, mode: ${spec.mode})`);
}

// 3. iOS Apple Touch Startup Images
const splashSpecs = [
  { name: 'splash-1290x2796.png', w: 1290, h: 2796 },
  { name: 'splash-1179x2556.png', w: 1179, h: 2556 },
  { name: 'splash-1284x2778.png', w: 1284, h: 2778 },
  { name: 'splash-1170x2532.png', w: 1170, h: 2532 },
  { name: 'splash-1242x2688.png', w: 1242, h: 2688 },
  { name: 'splash-828x1792.png', w: 828, h: 1792 },
  { name: 'splash-1125x2436.png', w: 1125, h: 2436 },
  { name: 'splash-750x1334.png', w: 750, h: 1334 },
  { name: 'splash.png', w: 1179, h: 2556 },
];

for (const spec of splashSpecs) {
  const buf = renderSplash(spec.w, spec.h);
  const png = encodePng(spec.w, spec.h, buf);
  const path = join(outDir, spec.name);
  writeFileSync(path, png);
  console.log(`  ✓ ${spec.name} (${spec.w}x${spec.h})`);
}

console.log('All icons and splash screens generated successfully.');
