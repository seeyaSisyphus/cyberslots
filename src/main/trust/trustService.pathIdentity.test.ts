/**
 * trustService.dirKey 兼容导出的路径身份定向用例：
 * 该符号已被收口到 `util/pathFlavor.pathKeyOf`（契约 202 只留一行 re-export），
 * Windows 形态大小写折叠、POSIX 保留大小写。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '' } }));
vi.mock('../config/engineConfigs', () => ({ codexHomeDir: () => '' }));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { pathKeyOf } from '../util/pathFlavor';
import { dirKey } from './trustService';

describe('trustService.dirKey', () => {
  it('与 pathKeyOf 同源：Windows 形态大小写/分隔符归一', () => {
    expect(dirKey('C:/Work')).toBe(pathKeyOf('c:\\work\\'));
    expect(dirKey('C:/Work')).toBe('c:/work');
  });

  it.skipIf(process.platform === 'win32')('POSIX 大小写保留（不无条件小写）', () => {
    expect(dirKey('/Work')).toBe('/Work');
    expect(dirKey('/Work')).not.toBe(dirKey('/work'));
  });
});
