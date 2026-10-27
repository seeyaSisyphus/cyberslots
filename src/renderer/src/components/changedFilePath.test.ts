/**
 * @vitest-environment jsdom
 *
 * 被测模块是 `.tsx`（`relativeDirLabel` 与 `Tip` 同文件，模块加载期即要 DOM）。
 * 本文件是 `.test.ts`，vitest 默认 node 环境 —— 不显式声明 jsdom 会整包
 * `ReferenceError: window is not defined`（与扩展名无关，环境只认 docblock）。
 */
import { describe, expect, it } from 'vitest';

import { relativeDirLabel } from './changedFilePath';

describe('relativeDirLabel', () => {
  it('返回相对 root 的目录部分（posix、尾带 /）', () => {
    expect(relativeDirLabel('D:\\proj\\src\\main\\engine\\SessionManager.ts', 'D:\\proj')).toBe('src/main/engine/');
  });

  it('root 直接子文件返回空串', () => {
    expect(relativeDirLabel('D:\\proj\\README.md', 'D:\\proj')).toBe('');
  });

  it('root 尾部分隔符 / 正斜杠混用不影响', () => {
    expect(relativeDirLabel('D:/proj/src/a.ts', 'D:\\proj\\')).toBe('src/');
  });

  it('大小写不敏感（Windows）', () => {
    expect(relativeDirLabel('d:\\PROJ\\src\\a.ts', 'D:\\proj')).toBe('src/');
  });

  it('root 之外回退为绝对目录（tracked:false 条目仍有位置信息）', () => {
    expect(relativeDirLabel('E:\\else\\lib\\x.ts', 'D:\\proj')).toBe('E:/else/lib/');
  });

  it('嵌套 git 仓库内的文件（root 内但更深目录）照常给相对目录', () => {
    expect(relativeDirLabel('D:\\proj\\vendor\\sub\\f.ts', 'D:\\proj')).toBe('vendor/sub/');
  });

  it('多根 workspace：深层路径补归属根项目名前缀', () => {
    expect(relativeDirLabel('D:\\ws\\cyberslots\\src\\main\\engine\\SessionManager.ts', 'D:\\ws\\cyberslots', true)).toBe(
      'cyberslots/src/main/engine/',
    );
  });

  it('多根 workspace：root 直接子文件显示 `项目名/`', () => {
    expect(relativeDirLabel('D:\\ws\\cyberslots\\README.md', 'D:\\ws\\cyberslots', true)).toBe('cyberslots/');
  });

  it('多根 workspace：root 之外回退绝对目录，不加项目名', () => {
    expect(relativeDirLabel('E:\\else\\lib\\x.ts', 'D:\\ws\\cyberslots', true)).toBe('E:/else/lib/');
  });

  it('单根 project：showRootName=false 时路径保持现状', () => {
    expect(relativeDirLabel('D:\\ws\\cyberslots\\src\\a.ts', 'D:\\ws\\cyberslots', false)).toBe('src/');
  });
});
