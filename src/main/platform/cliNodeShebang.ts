import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

const NODE_SHEBANG_HEAD_BYTES = 256;
const NODE_SHEBANG_RE = /^#!\s*(?:\/\S*\/)?env(?:\s+-S)?\s+(?:\/\S*\/)?node(?:\s|$)|^#!\s*(?:\/\S*\/)?node(?:\s|$)/;

export interface ShebangReadFileSystem {
  isFile(path: string): boolean;
  readFile(path: string): Buffer;
}

export interface NodeShebangProbeOptions {
  fileSystem?: ShebangReadFileSystem;
  rejectUnc?: boolean;
  isUnc?: (filePath: string) => boolean;
  withNoAsar?: <T>(filePath: string, fn: () => T) => T;
}

/** 判定路径末段无扩展名（允许父目录含点，排除 dotfiles 与带扩展名文件）。 */
export function isExtensionlessPath(filePath: string): boolean {
  const base = filePath.split(/[\\/]/).pop() ?? '';
  return base.length > 0 && !base.startsWith('.') && !base.includes('.');
}

function readFileHeadBounded(
  filePath: string,
  maxBytes: number,
  fileSystem: ShebangReadFileSystem | undefined,
  withNoAsar: (<T>(p: string, fn: () => T) => T) | undefined,
): Buffer | undefined {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return undefined;
  if (!fileSystem) {
    let fd: number | undefined;
    try {
      const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
      fd = withNoAsar ? withNoAsar(filePath, () => openSync(filePath, flags)) : openSync(filePath, flags);
      const st = fstatSync(fd);
      if (!st.isFile() || st.size === 0) return undefined;
      const limit = Math.min(maxBytes, st.size);
      const buf = Buffer.allocUnsafe(limit);
      let offset = 0;
      while (offset < limit) {
        const read = readSync(fd, buf, offset, limit - offset, offset);
        if (read === 0) break;
        offset += read;
      }
      return offset > 0 ? buf.subarray(0, offset) : undefined;
    } catch {
      return undefined;
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          /* ignore close error */
        }
      }
    }
  }
  try {
    if (!fileSystem.isFile(filePath)) return undefined;
    const buf = fileSystem.readFile(filePath);
    if (buf.byteLength === 0) return undefined;
    return buf.byteLength > maxBytes ? buf.subarray(0, maxBytes) : buf;
  } catch {
    return undefined;
  }
}

/** 仅对无扩展名、非 `.asar`（及按需非 UNC）常规文件探测首行 `#!...node` shebang。 */
export function probeNodeShebangFile(filePath: string, opts: NodeShebangProbeOptions = {}): boolean {
  if (!isExtensionlessPath(filePath)) return false;
  if (opts.rejectUnc && opts.isUnc?.(filePath)) return false;
  if (/\.asar(?:[\\/]|$)/i.test(filePath)) return false;
  const head = readFileHeadBounded(filePath, NODE_SHEBANG_HEAD_BYTES, opts.fileSystem, opts.withNoAsar);
  if (!head || head.byteLength < 2 || head[0] !== 0x23 || head[1] !== 0x21 || head.includes(0)) {
    return false;
  }
  const firstLine = head.toString('utf8').split(/\r?\n/, 1)[0] ?? '';
  return NODE_SHEBANG_RE.test(firstLine);
}
