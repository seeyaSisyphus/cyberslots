/**
 * secretStore — hostSecret 的 safeStorage 加解密（docs/远程控制实施规格.md §4.7）。
 *
 * 磁盘永不落明文：remote-identity.json（远程身份独立存储）只存 safeStorage
 * 加密后的 base64（hostSecretEncrypted）。safeStorage 不可用时远程功能拒绝
 * 启用（fail closed），绝不回退明文。日志与状态推送永不携带解密值。
 */

import { randomFillSync } from 'node:crypto';

import { safeStorage } from 'electron';

import { log } from '../log/logger';

const SCOPE = 'remote.secret';

/** 当前平台 safeStorage 是否可用于加密字符串（Windows 返回 true 即可用）。 */
export function isSecretStorageAvailable(): boolean {
  try {
    return safeStorage.isEncryptionAvailable();
  } catch {
    return false;
  }
}

function randomHex(bytes: number): string {
  const buf = Buffer.alloc(bytes);
  randomFillSync(buf);
  return buf.toString('hex');
}

/** 生成新 hostSecret（192 bit hex）。 */
export function generateHostSecret(): string {
  return randomHex(24);
}

/** 明文 → base64（safeStorage 加密）。不可用时抛错，调用侧不得降级。 */
export function encryptSecret(plain: string): string {
  if (!isSecretStorageAvailable()) throw new Error('safeStorage unavailable — refusing to store plaintext');
  return safeStorage.encryptString(plain).toString('base64');
}

/** base64 → 明文。失败即抛错（remote 不连接），绝不静默回退。 */
export function decryptSecret(encoded: string): string {
  const decrypted = safeStorage.decryptString(Buffer.from(encoded, 'base64'));
  log.debug(SCOPE, 'host secret decrypted');
  return decrypted;
}
