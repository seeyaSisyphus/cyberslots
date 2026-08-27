import { describe, expect, it } from 'vitest';
import { RpcError } from './client';
import { rpcErrorMessage } from './errors';

describe('rpcErrorMessage', () => {
  it('method_not_found 给出版本过旧提示', () => {
    expect(rpcErrorMessage(new RpcError(-32601, 'method_not_found'), '读取失败')).toContain('桌面端版本过旧');
  });
  it('普通错误原样返回', () => {
    expect(rpcErrorMessage(new Error('boom'), '读取失败')).toBe('boom');
    expect(rpcErrorMessage({}, '读取失败')).toBe('读取失败');
  });
});
