/**
 * codec/imagePayload 回归锚点 —— 原生图片载荷（omp blob / dsh 内容寻址附件）的
 * **类型嗅探、尺寸解析、预算夹取与内容寻址写盘**。
 *
 * 尺寸样本的来源逐个注明 —— 且期望值都由**独立解码器**解出，不是拿本模块自己算的
 * 结果当期望（否则「解析器自证」毫无意义）：
 *   · **PNG** —— 本文件内用 `node:zlib` 现场编码的**真 PNG**（与探针
 *     `.dev/probe-omp-image.mjs` 同款最小灰度编码器），尺寸由构造决定；该形状的
 *     PNG 已被 omp 视觉链路真机读出暗号（探针六臂 PASS，`.dev/_omp-image-verdict.log`）。
 *   · **JPEG** —— `fixtures/omp-store-sample.jpg`：**只读**抽取自本机真实 omp blob
 *     store（`~/.omp/agent/blobs/991f1b9c…`，一张真截图），1568x882 由 Pillow 独立解出。
 *   · **WebP** —— `fixtures/omp-store-sample.webp`：同为真实 store 抽取（**VP8 有损**
 *     块，store 里 161 个这一型），1568x204 由 Pillow 独立解出。
 *   · **GIF** —— `fixtures/sample.gif`（gifwrap 自带夹具里的真 GIF），80x112 由 Pillow
 *     与 gifwrap 两个独立解码器各自解出。
 *   · **VP8L（无损）/ VP8X（扩展）两种 WebP 无真实样本**（本机 store：VP8L 0 个；
 *     最小的真实 VP8X 有 10.4KB，内嵌成本不值）→ 按规范**构造**最小结构样本覆盖那
 *     两个分支，并在用例里如实标注「构造样本」。真实分支（VP8）由上面那个真样本覆盖。
 *
 * 全部纯函数/临时目录测试：不碰任何真实 store（fixtures 只读，临时目录用例结束即删）。
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { makePng } from './fixtures/png';
import { inlineImages } from './inlineImages';
import { collectNativeImages, parseRasterImage, publishContentAddressedFile } from './imagePayload';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const fixture = (name: string): Buffer => readFileSync(join(FIXTURES, name));

/** RIFF 容器（WebP 的外壳）：`RIFF <size> WEBP <fourcc> <size> <payload>`（偶对齐）。 */
function webp(fourcc: string, payload: Buffer): Buffer {
  const pad = payload.length % 2 ? Buffer.from([0]) : Buffer.alloc(0);
  const chunkBuf = Buffer.concat([
    Buffer.from(fourcc, 'ascii'),
    (() => {
      const s = Buffer.alloc(4);
      s.writeUInt32LE(payload.length);
      return s;
    })(),
    payload,
    pad,
  ]);
  const head = Buffer.alloc(4);
  head.writeUInt32LE(chunkBuf.length + 4);
  return Buffer.concat([Buffer.from('RIFF', 'ascii'), head, Buffer.from('WEBP', 'ascii'), chunkBuf]);
}

/** t 目录：每个用例一个临时工作目录（附件从这里读；实体往这里写）。 */
const dirs: string[] = [];
let tmp = '';
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'img-payload-'));
  dirs.push(tmp);
});
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('parseRasterImage：真实样本身份 + 内在尺寸', () => {
  it('★ 四个真实样本（PNG 现场编码 + 探针 PNG / JPEG·WebP 来自真实 store / GIF 真夹具）', () => {
    const png = makePng(23, 7);
    expect(parseRasterImage(png)).toEqual({ mediaType: 'image/png', width: 23, height: 7 });
    // 探针自造的真 PNG（`.dev/_img-selftest.png`，omp 视觉链路真机读出过它的暗号）：462x154
    expect(parseRasterImage(fixture('probe-selftest.png'))).toEqual({
      mediaType: 'image/png',
      width: 462,
      height: 154,
    });

    // 1568x882（Pillow 独立解出）——真截图的 JPEG：APP0/EXIF 段都要被正确跳过
    expect(parseRasterImage(fixture('omp-store-sample.jpg'))).toEqual({
      mediaType: 'image/jpeg',
      width: 1568,
      height: 882,
    });

    // 1568x204（Pillow 独立解出）——VP8 有损块（store 里 161 个这一型）
    expect(parseRasterImage(fixture('omp-store-sample.webp'))).toEqual({
      mediaType: 'image/webp',
      width: 1568,
      height: 204,
    });

    // 80x112（Pillow + gifwrap 各自独立解出）
    expect(parseRasterImage(fixture('sample.gif'))).toEqual({ mediaType: 'image/gif', width: 80, height: 112 });
  });

  it('PNG 的尺寸来自 IHDR（块顺序/签名都要对，缺一即拒）', () => {
    const png = makePng(1, 1);
    expect(parseRasterImage(png)).toEqual({ mediaType: 'image/png', width: 1, height: 1 });
    // 签名坏 → 拒
    const badSig = Buffer.from(png);
    badSig[1] = 0x00;
    expect(parseRasterImage(badSig)).toBeUndefined();
    // 首块不是 IHDR → 拒
    const badOrder = Buffer.from(png);
    badOrder.write('IHDR', 12, 'latin1');
    badOrder.write('IDAT', 12, 'latin1');
    expect(parseRasterImage(badOrder)).toBeUndefined();
  });

  it('WebP 的 VP8L（无损）与 VP8X（扩展）分支：构造样本（无真实样本，见文件头）', () => {
    // VP8L：签名 0x2f + 4 字节里 14 位宽-1 + 14 位高-1（小端位序）→ 33x9
    const bits = Buffer.alloc(4);
    bits.writeUInt32LE(32 | (8 << 14));
    expect(parseRasterImage(webp('VP8L', Buffer.concat([Buffer.from([0x2f]), bits])))).toEqual({
      mediaType: 'image/webp',
      width: 33,
      height: 9,
    });
    // VP8L 签名错 → 拒
    const badSign = Buffer.alloc(4);
    badSign.writeUInt32LE(32 | (8 << 14));
    expect(parseRasterImage(webp('VP8L', Buffer.concat([Buffer.from([0x00]), badSign])))).toBeUndefined();

    // VP8X：flags(1) + reserved(3) + 24 位画布宽-1 / 高-1 → 706x1568（与真实 VP8X
    // 样本同尺寸，方便人眼比对：那个样本是 10.4KB 的真实截图条）
    const vp8x = Buffer.alloc(10);
    vp8x.writeUIntLE(705, 4, 3);
    vp8x.writeUIntLE(1567, 7, 3);
    expect(parseRasterImage(webp('VP8X', vp8x))).toEqual({ mediaType: 'image/webp', width: 706, height: 1568 });
  });

  it('坏字节 / 不支持的类型 / 截断 → undefined（绝不让调用方按扩展名猜类型）', () => {
    expect(parseRasterImage(Buffer.alloc(0))).toBeUndefined();
    expect(parseRasterImage(Buffer.from('not an image at all'))).toBeUndefined();
    // BMP（provider / 两引擎都不接受）：头部合法但不是四种栅格之一
    expect(parseRasterImage(Buffer.from('BM000000000000000000000000', 'latin1'))).toBeUndefined();
    // 截断的真 JPEG（前 3 字节）→ 找不到 SOF
    expect(parseRasterImage(fixture('omp-store-sample.jpg').subarray(0, 3))).toBeUndefined();
    // 只留 PNG 签名（缺 IHDR）→ 拒
    expect(parseRasterImage(makePng(4, 4).subarray(0, 20))).toBeUndefined();
    // 尺寸为 0 的 PNG（IOHDR 里写 0）→ 拒（dsh 的引用校验要求正整数）
    const zero = makePng(4, 4);
    zero.writeUInt32BE(0, 16);
    expect(parseRasterImage(zero)).toBeUndefined();
  });
});

describe('collectNativeImages：闸门顺序 / 载荷派生 / 与共享策略同源', () => {
  const budget = (over: Partial<Parameters<typeof collectNativeImages>[1]> = {}) => ({
    maxImages: 8,
    maxImageBytes: 4 * 1024 * 1024,
    used: 0,
    ...over,
  });

  it('★ 真 PNG：mediaType 嗅探所得、sha256 = sha256(原始字节)、name = 去路径文件名', () => {
    const png = makePng(9, 5);
    const path = join(tmp, 'shot.png');
    writeFileSync(path, png);
    const { images, plain, skippedImages } = collectNativeImages([path], budget());
    expect(plain).toEqual([]);
    expect(skippedImages).toBe(0);
    expect(images).toHaveLength(1);
    expect(images[0]).toMatchObject({ mediaType: 'image/png', width: 9, height: 5, name: 'shot.png' });
    expect(images[0]!.sha256).toBe(createHash('sha256').update(png).digest('hex'));
    expect(images[0]!.bytes.equals(png)).toBe(true);
  });

  it('★ 类型以**字节**为准：JPEG 改名成 .png 仍报 image/jpeg（扩展名只决定「要不要按图处理」）', () => {
    // 引擎不嗅探：**声明**与字节不符的 mime 在 omp 上会让图静默不送达，在 dsh 上会砖化。
    // 故这里必须用字节嗅探出的类型，而不是扩展名映射出的类型。
    const jpeg = fixture('omp-store-sample.jpg');
    const path = join(tmp, 'renamed.png');
    writeFileSync(path, jpeg);
    const { images, skippedImages } = collectNativeImages([path], budget());
    expect(skippedImages).toBe(0);
    expect(images[0]).toMatchObject({ mediaType: 'image/jpeg', width: 1568, height: 882 });
  });

  it('非图片附件 → 只留路径、**不计**跳过；坏字节的真图片 → 计数（如实披露口径）', () => {
    const doc = join(tmp, 'spec.pdf');
    writeFileSync(doc, 'x');
    const broken = join(tmp, 'broken.png');
    writeFileSync(broken, 'not really a png');
    const missing = join(tmp, 'gone.png');
    const { images, plain, skippedImages } = collectNativeImages([doc, broken, missing], budget());
    expect(images).toEqual([]);
    expect(plain).toEqual([doc, broken, missing]);
    // pdf 本来就不该内联（不计）；坏字节与读盘失败都是「该内联却没内联」（计）
    expect(skippedImages).toBe(2);
  });

  it('★ 张数上限：跨消息累计（used）生效，超出的进 plain 并计数', () => {
    const paths = Array.from({ length: 6 }, (_, i) => {
      const p = join(tmp, `img-${i}.png`);
      writeFileSync(p, makePng(4 + i, 4));
      return p;
    });
    const { images, plain, skippedImages } = collectNativeImages(paths, budget({ maxImages: 5 }));
    expect(images).toHaveLength(5);
    expect(plain).toEqual([paths[5]]);
    expect(skippedImages).toBe(1);
    // 已用额度跨消息累计：第二条消息只剩 1 张
    const second = collectNativeImages(paths.slice(0, 3), budget({ maxImages: 5, used: 4 }));
    expect(second.images).toHaveLength(1);
    expect(second.skippedImages).toBe(2);
  });

  it('单张字节上限与像素/维度预算各自成闸（超限 → plain + 计数）', () => {
    const png = makePng(10, 10);
    const path = join(tmp, 'ten.png');
    writeFileSync(path, png);
    expect(collectNativeImages([path], budget({ maxImageBytes: 16 })).skippedImages).toBe(1);
    expect(collectNativeImages([path], budget({ maxImagePixels: 99 })).skippedImages).toBe(1);
    expect(collectNativeImages([path], budget({ maxImageDimension: 9 })).skippedImages).toBe(1);
    // 边界值不误伤（100 px = 10x10 恰好在预算内；单边 10 也恰好）
    expect(collectNativeImages([path], budget({ maxImagePixels: 100, maxImageDimension: 10 })).images).toHaveLength(1);
    // 真大图（3000x1500 = 4.5M px）超 2048² 预算（dsh 的归一路径上限）→ 不写
    const big = join(tmp, 'big.png');
    writeFileSync(big, makePng(3000, 1500));
    expect(collectNativeImages([big], budget({ maxImagePixels: 2048 * 2048 })).skippedImages).toBe(1);
  });

  it('★ 与共享策略（claude/codex 用的 inlineImages）判定**逐条一致**（防两处闸门分叉）', () => {
    // 本模块不重抄闸门：单条判定直接调 inlineImages。这个用例把「一致性」机械锁住
    // —— 将来谁改了共享策略的闸门顺序/口径，这里会红。
    const good = join(tmp, 'good.png');
    writeFileSync(good, makePng(6, 6));
    const doc = join(tmp, 'a.pdf');
    writeFileSync(doc, 'x');
    const missing = join(tmp, 'missing.png');
    const paths = [good, doc, missing, good];
    for (const opts of [
      { maxImages: 8, maxImageBytes: 4 * 1024 * 1024, used: 0 },
      { maxImages: 1, maxImageBytes: 4 * 1024 * 1024, used: 0 },
      { maxImages: 8, maxImageBytes: 4, used: 0 },
    ]) {
      const shared = inlineImages(paths, opts);
      const native = collectNativeImages(paths, opts);
      expect(native.plain).toEqual(shared.plain);
      expect(native.skippedImages).toBe(shared.skippedImages);
      expect(native.images.length).toBe(shared.images.length);
    }
  });
});

describe('publishContentAddressedFile：原子 + 幂等 + 摘要校验', () => {
  it('写入实体（目录自动创建），重复写同一 hash 不动既有实体', () => {
    const png = makePng(12, 3);
    const hex = createHash('sha256').update(png).digest('hex');
    const target = join(tmp, 'blobs', hex);
    publishContentAddressedFile(target, png, hex);
    expect(readFileSync(target).equals(png)).toBe(true);
    // 幂等：同 hash 再写一次（内容相同）→ 正常返回
    publishContentAddressedFile(target, png, hex);
    expect(readFileSync(target).equals(png)).toBe(true);
    // 不留临时文件残骸
    expect(readdirSync(join(tmp, 'blobs')).filter((f) => f.includes('.tmp-'))).toEqual([]);
  });

  it('★ 目标已存在但摘要不符 → 抛错且**不覆盖**既有实体（别人的数据一个字节都不动）', () => {
    const hex = createHash('sha256').update(makePng(3, 3)).digest('hex');
    const target = join(tmp, hex);
    writeFileSync(target, 'someone elses bytes');
    expect(() => publishContentAddressedFile(target, makePng(5, 5), hex)).toThrow(/does not match its digest/);
    expect(readFileSync(target, 'utf8')).toBe('someone elses bytes');
  });

  it('目标父目录不存在时会被建出来（首次交接的全新 home 也要能落）', () => {
    const png = makePng(2, 2);
    const hex = createHash('sha256').update(png).digest('hex');
    const target = join(tmp, 'attachments', 'v1', 'objects', hex.slice(0, 2), hex);
    expect(existsSync(dirname(target))).toBe(false);
    publishContentAddressedFile(target, png, hex);
    expect(readFileSync(target).equals(png)).toBe(true);
  });
});
