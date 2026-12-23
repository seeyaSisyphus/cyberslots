import { isAbsolute, join, resolve } from 'node:path';

export function resolveDevOutputRoot(command, env = process.env, root = process.cwd(), argv = process.argv) {
  if (command !== 'serve' || argv.includes('preview')) return undefined;
  const custom = env.CS_DEV_OUT_DIR?.trim();
  if (custom && !isAbsolute(custom)) throw new Error(`CS_DEV_OUT_DIR must be absolute, got ${custom}`);
  return custom ? resolve(custom) : resolve(root, '.dev', 'electron-vite');
}

export function resolveDevMainEntry(command, env = process.env, root = process.cwd()) {
  const output = resolveDevOutputRoot(command, env, root);
  return output ? join(output, 'main', 'index.js') : undefined;
}
