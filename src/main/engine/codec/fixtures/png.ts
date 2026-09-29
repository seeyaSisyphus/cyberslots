/**
 * fixtures/png — 测试用的**最小真 PNG 编码器**（灰度 8 位、无附属块）。
 *
 * 为什么要有它：codec 的图片用例需要「尺寸已知、字节可控、且是**真** PNG（任何解码器
 * 都能读）」的样本 —— 随手 `Buffer.alloc(16,1)` 那种伪 PNG 会让 `parseRasterImage`
 * 直接判不支持，用例就退化成「什么都不过闸」的空转。
 * 实现与探针 `.dev/probe-omp-image.mjs` 的编码器同款：那张图被 omp 视觉链路真机读出过
 * 暗号（探针六臂 PASS），所以这不是「我们自己造个格式自己解析」的自证循环。
 *
 * 只被 `*.test.ts` 引用（生产代码不 import 本目录）。
 */

import { deflateSync } from 'node:zlib';

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typed = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed));
  return Buffer.concat([len, typed, crc]);
}

/** 一张真 PNG（像素全黑）；内在尺寸由 `w`/`h` 决定（IHDR 里如实写）。 */
export function makePng(w: number, h: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // color type: grayscale
  const raw = Buffer.alloc(h * (w + 1)); // 每行首字节 = 滤波器 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
