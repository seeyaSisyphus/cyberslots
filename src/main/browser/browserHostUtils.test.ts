/**
 * browser host 共用原语纯函数单测（无 electron/playwright 依赖）。
 */

import { createServer } from 'node:net';
import { describe, expect, it } from 'vitest';
import { isLoopbackPortOpen, parseDevToolsActivePort } from './browserHostUtils';

describe('parseDevToolsActivePort', () => {
  it('解析 Chrome DevToolsActivePort（首行端口，次行 ws 路径）', () => {
    expect(parseDevToolsActivePort('9222\n/devtools/browser/abc\n')).toEqual({
      port: 9222,
      wsPath: '/devtools/browser/abc',
    });
    expect(parseDevToolsActivePort('  \n9222\n/devtools/browser/abc\n')).toEqual({
      port: 9222,
      wsPath: '/devtools/browser/abc',
    });
    expect(parseDevToolsActivePort('9222\n')).toEqual({ port: 9222 });
  });

  it('非法内容或非法 wsPath 返回 undefined', () => {
    expect(parseDevToolsActivePort('')).toBeUndefined();
    expect(parseDevToolsActivePort('abc\n')).toBeUndefined();
    expect(parseDevToolsActivePort('0\n')).toBeUndefined();
    expect(parseDevToolsActivePort('65536\n')).toBeUndefined();
    expect(parseDevToolsActivePort('9222\n/devtools/browser/../secret\n')).toBeUndefined();
    expect(parseDevToolsActivePort('9222\n/devtools/browser/id?token=1\n')).toBeUndefined();
    expect(parseDevToolsActivePort('9222\n/other/path\n')).toBeUndefined();
  });

  it('isLoopbackPortOpen 正确探测本地监听端口与未监听端口', async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      await expect(isLoopbackPortOpen(port, 500)).resolves.toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await expect(isLoopbackPortOpen(port, 300)).resolves.toBe(false);
    await expect(isLoopbackPortOpen(0, 100)).resolves.toBe(false);
  });
});
