// 图标生成（MVP）：直接复用桌面端 resources/icon.png（浏览器/PWA 会按
// manifest sizes 自动缩放）。若后续需要真正的 192/512 分辨率产物，把
// sharp 或 ImageMagick 接到这里即可。
import { copyFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, '..', 'resources', 'icon.png');
for (const name of ['icon-192.png', 'icon-512.png', 'apple-touch-icon.png', 'icon.png']) {
  const dest = join(root, 'public', name);
  if (existsSync(src)) {
    copyFileSync(src, dest);
    console.log('generated', dest);
  } else {
    console.warn('source icon missing:', src);
    break;
  }
}
