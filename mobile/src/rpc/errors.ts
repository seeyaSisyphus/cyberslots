/**
 * rpcErrorMessage  RPC 错误的手机端可读文案。
 * method_not_found（-32601）通常表示桌面主机还在跑旧版本：手机端不无限转圈，
 * 给出明确升级/重启提示。
 */
import { RpcError } from './client';

export function rpcErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof RpcError && err.code === -32601) {
    return '桌面端版本过旧，不支持此操作：请升级并重启桌面端';
  }
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}
