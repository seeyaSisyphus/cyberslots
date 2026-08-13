/**
 * browser host 共用原语纯函数单测（无 electron/playwright 依赖）。
 */

import { describe, expect, it } from 'vitest';
import { parseDevToolsActivePort } from './browserHostUtils';

describe('parseDevToolsActivePort', () => {
  it('解析 Chrome DevToolsActivePort（首行端口，次行 ws 路径）', () => {
    expect(parseDevToolsActivePort('9222\n/devtools/browser/abc\n')).toEqual({ port: 9222 });
    expect(parseDevToolsActivePort('  \n9222\n/devtools/browser/abc\n')).toEqual({ port: 9222 });
  });

  it('非法内容返回 undefined', () => {
    expect(parseDevToolsActivePort('')).toBeUndefined();
    expect(parseDevToolsActivePort('abc\n')).toBeUndefined();
    expect(parseDevToolsActivePort('0\n')).toBeUndefined();
    expect(parseDevToolsActivePort('65536\n')).toBeUndefined();
  });
});
