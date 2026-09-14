const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { NtExecutable, NtExecutableResource } = require('pe-library');
const ResEdit = require('resedit');

const pkg = require('../package.json');

const ICON_SIZES = [16, 32, 48, 256];

function crcTable() {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
}
const CRC_TABLE = crcTable();

function crc32(buf) {
  let c = -1;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function decodePng(buffer) {
  if (buffer.readUInt32BE(0) !== 0x89504e47) throw new Error('Not a valid PNG file');
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idat = [];
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }
  if (!width || !height || bitDepth !== 8 || colorType !== 6) {
    throw new Error('Only 8-bit RGBA PNG is supported; regenerate resources/icon.png with scripts/gen-icon.mjs');
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    if (raw[rowStart] !== 0) throw new Error('PNG row filter is not supported');
    raw.copy(rgba, y * stride, rowStart + 1, rowStart + 1 + stride);
  }
  return { width, height, rgba };
}

function clamp(v, lo, hi) {
  return Math.min(Math.max(v, lo), hi);
}

function resizeRgba(src, sw, sh, dw, dh) {
  const out = Buffer.alloc(dw * dh * 4);
  for (let y = 0; y < dh; y++) {
    for (let x = 0; x < dw; x++) {
      const sx = (x + 0.5) * sw / dw - 0.5;
      const sy = (y + 0.5) * sh / dh - 0.5;
      const x0 = clamp(Math.floor(sx), 0, sw - 1);
      const y0 = clamp(Math.floor(sy), 0, sh - 1);
      const x1 = clamp(x0 + 1, 0, sw - 1);
      const y1 = clamp(y0 + 1, 0, sh - 1);
      const fx = clamp(sx - x0, 0, 1);
      const fy = clamp(sy - y0, 0, 1);
      const oi = (y * dw + x) * 4;
      for (let c = 0; c < 4; c++) {
        const a = src[(y0 * sw + x0) * 4 + c];
        const b = src[(y0 * sw + x1) * 4 + c];
        const d = src[(y1 * sw + x0) * 4 + c];
        const e = src[(y1 * sw + x1) * 4 + c];
        const top = a + (b - a) * fx;
        const bottom = d + (e - d) * fx;
        out[oi + c] = Math.round(top + (bottom - top) * fy);
      }
    }
  }
  return out;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function replaceWithRetry(tmpPath, targetPath) {
  const strategies = [
    () => fs.renameSync(tmpPath, targetPath),
    () => {
      fs.copyFileSync(tmpPath, targetPath);
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath);
    },
  ];
  let lastError;
  for (let attempt = 0; attempt < 15; attempt++) {
    for (const strategy of strategies) {
      try {
        strategy();
        return;
      } catch (error) {
        lastError = error;
      }
    }
    await sleep(1000);
  }
  throw lastError;
}

/**
 * 品牌元数据：Windows 的「任务管理器进程组名」「任务栏右键菜单标题」「文件属性」
 * 「防火墙/安全软件提示」读的都是 exe 的 PE 版本资源（FileDescription / ProductName），
 * 与 package.json 的 productName、app.setName() / app.setAppUserModelId() 无关。
 *
 * electron-builder.yml 关掉了 signAndEditExecutable（避免联网下载 winCodeSign 走 rcedit），
 * electron-builder 便不再改写 exe 元数据，本钩子必须自己补齐；否则产物 exe 永远带着
 * node_modules/electron/dist/electron.exe 的原版元信息（Electron / electron.exe），
 * 任务管理器与任务栏右键菜单都会显示 Electron。
 */
function brandMeta(context) {
  const appInfo = context && context.packager ? context.packager.appInfo : null;
  const productFilename = (appInfo && appInfo.productFilename) || pkg.productName || pkg.name || 'CyberSlots';
  const productName = (appInfo && appInfo.productName) || pkg.productName || productFilename;
  const version = (appInfo && appInfo.version) || pkg.version || '0.0.0';
  const author = typeof pkg.author === 'string' ? pkg.author : (pkg.author && pkg.author.name) || '';
  const copyright =
    (appInfo && appInfo.copyright) ||
    pkg.copyright ||
    'Copyright (C) ' + (author || productName) + '. All rights reserved.';
  return {
    productFilename,
    productName,
    version,
    copyright,
    companyName: (appInfo && appInfo.companyName) || author || productName,
  };
}

/** PE 固定版本信息只接受四段 0-65535 整数，这里取版本号数字核心并补足 4 段。 */
function numericVersion(version) {
  const parts = String(version)
    .split('-')[0]
    .split('.')
    .map((part) => Number.parseInt(part, 10))
    .filter((part) => Number.isFinite(part) && part >= 0)
    .slice(0, 4);
  while (parts.length < 4) parts.push(0);
  return parts.join('.');
}

/** 覆盖版本资源里的字符串表与固定版本信息（资源已存在，只改写既有语言，不新增语言块）。 */
function applyBrandVersionInfo(entries, meta, exeName) {
  const infos = ResEdit.Resource.VersionInfo.fromEntries(entries);
  if (infos.length === 0) throw new Error('No version info resource found in exe');
  const version = numericVersion(meta.version);
  const values = {
    CompanyName: meta.companyName,
    FileDescription: meta.productName,
    FileVersion: version,
    InternalName: exeName,
    LegalCopyright: meta.copyright,
    OriginalFilename: exeName,
    ProductName: meta.productName,
    ProductVersion: version,
  };
  for (const info of infos) {
    const languages = info.getAllLanguagesForStringValues();
    if (languages.length === 0) languages.push({ lang: 1033, codepage: 1200 });
    for (const language of languages) info.setStringValues(language, values, true);
    info.setFileVersion(version);
    info.setProductVersion(version);
    info.outputToResourceEntries(entries);
  }
}

/** 图标 + 版本资源一次改写（同一份 PE 只重写一次，避免反复落盘）。 */
async function patchExe(exePath, pngPath, meta) {
  const png = decodePng(fs.readFileSync(pngPath));
  const items = ICON_SIZES.map((size) => {
    const resized = size === png.width ? png.rgba : resizeRgba(png.rgba, png.width, png.height, size, size);
    const pngBuf = encodePng(size, size, resized);
    return ResEdit.Data.RawIconItem.from(pngBuf, size, size, 32);
  });

  const exe = NtExecutable.from(fs.readFileSync(exePath));
  const res = NtExecutableResource.from(exe);
  const groups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
  if (groups.length === 0) throw new Error('No icon resource found in exe');
  const target = groups[0];
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, target.id, target.lang, items);
  applyBrandVersionInfo(res.entries, meta, path.basename(exePath));
  res.outputResource(exe);
  const newBinary = Buffer.from(exe.generate());
  const tmpPath = exePath + '.brand.tmp';
  fs.writeFileSync(tmpPath, newBinary);
  await replaceWithRetry(tmpPath, exePath);
  console.log(
    'Patched exe: ' + exePath + ' (name=' + meta.productName + ', version=' + numericVersion(meta.version) + ')',
  );
}

async function afterPack(context) {
  const meta = brandMeta(context);
  const exePath = path.join(context.appOutDir, meta.productFilename + '.exe');
  const pngPath = path.resolve(__dirname, '..', 'resources', 'icon.png');
  if (!fs.existsSync(exePath)) throw new Error('missing exe: ' + exePath);
  if (!fs.existsSync(pngPath)) throw new Error('missing icon: ' + pngPath);
  await patchExe(exePath, pngPath, meta);
}

if (require.main === module) {
  const [exeArg, pngArg] = process.argv.slice(2);
  if (!exeArg) throw new Error('usage: node scripts/after-pack.cjs <exe> [png]');
  patchExe(path.resolve(exeArg), path.resolve(pngArg || 'resources/icon.png'), brandMeta(null)).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

exports.default = afterPack;
