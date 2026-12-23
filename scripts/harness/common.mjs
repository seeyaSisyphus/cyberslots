import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
export const nowId = (prefix = 'run') => `${prefix}-${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`;
export const sha1 = (value) => createHash('sha1').update(value).digest('hex');

export async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (arguments.length >= 2) return fallback;
    throw error;
  }
}

export async function writeJsonAtomic(file, value) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await writeFile(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
}

export async function appendNdjson(file, value) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value)}\n`, { encoding: 'utf8', flag: 'a' });
}

function cutUtf16(text, max) {
  let end = Math.min(text.length, max);
  if (end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1])) end -= 1;
  return text.slice(0, end);
}

export function errorSignature(error, channel = '') {
  const name = typeof error?.name === 'string' && error.name ? error.name : 'Error';
  let message = String(error?.message ?? error);
  if (message.startsWith(`${name}:`)) message = message.slice(name.length + 1).trimStart();
  const endpoints = [];
  message = message.replace(/\/(?:trace\/run|trace\/mark|session\/settle|logs\/flush|events\/ring|events\/stream|health|state|quit)\b/g, (endpoint) => {
    endpoints.push(endpoint);
    return `__CS_ENDPOINT_${endpoints.length - 1}__`;
  });
  const normalized = message
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\bBearer\s+[\w.~+/=-]+/gi, 'Bearer <redacted>')
    .replace(/\b(?:Basic|Digest|Negotiate)\s+[A-Za-z0-9+/=._~-]{4,}/gi, '<redacted>')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[^\s,;"']+/g, '<redacted>')
    .replace(
      /((?:^|[^A-Za-z0-9])[A-Za-z0-9_.-]*(?:authorization|token|auth|secret|session[_-]?(?:token|secret|key)|key|password|passwd|pwd|credential|cookie|jwt|api[_-]?key|access[_-]?token|refresh[_-]?token)["']?\s*[:=]\s*)"[^"]*"/gi,
      '$1"<redacted>"',
    )
    .replace(
      /((?:^|[^A-Za-z0-9])[A-Za-z0-9_.-]*(?:authorization|token|auth|secret|session[_-]?(?:token|secret|key)|key|password|passwd|pwd|credential|cookie|jwt|api[_-]?key|access[_-]?token|refresh[_-]?token)["']?\s*[:=]\s*)'[^']*'/gi,
      "$1'<redacted>'",
    )
    .replace(
      /((?:^|[^A-Za-z0-9])[A-Za-z0-9_.-]*(?:authorization|token|auth|secret|session[_-]?(?:token|secret|key)|key|password|passwd|pwd|credential|cookie|jwt|api[_-]?key|access[_-]?token|refresh[_-]?token)["']?\s*[:=]\s*)[^\s,;"'&]+/gi,
      '$1<redacted>',
    )
    .replace(/([a-z][a-z0-9+.-]{0,31}:\/\/)[^/@\s]+@/gi, '$1<redacted>@')
    .replace(/([?&](?:code|token|access_token|api_key|key|secret|password|signature|sig)=)[^&#\s]+/gi, '$1<redacted>')
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/gi, '<redacted>')
    .replace(/\b(?:ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{20,})\b/g, '<redacted>')
    .replace(/\b[a-z][a-z0-9+.-]{1,31}:\/\/[^\s)"']+/gi, '<url>')
    .replace(/(?:[A-Za-z]:)?[\\/](?:[^\\/\s]+[\\/])+[^\\/\s]+/g, '<path>')
    .replace(/(?:^|[^\w])(?:\.{1,2}[\\/])+(?:[^\\/\s]+[\\/])+[^\\/\s]+/g, '<path>')
    .replace(/(^|[\s('"])((?:[A-Za-z0-9_@.-]+[\\/])+[A-Za-z0-9_@.-]+\.[A-Za-z0-9]+(?::\d+(?::\d+)?)?)/g, '$1<path>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\b[0-9a-f]{16,}\b/gi, '<hex>')
    .replace(/:\d+:\d+\b/g, ':<line>')
    .replace(/\b\d+(?:\.\d+)?ms\b/gi, '<ms>')
    .replace(/\s+/g, ' ')
    .replace(/__CS_ENDPOINT_(\d+)__/g, (_match, index) => endpoints[Number(index)] ?? '<endpoint>')
    .trim();
  return cutUtf16(`${channel ? `${channel}:` : ''}${name}:${normalized}`, 500);
}

export function parseJsonArgument(raw, fallback = []) {
  if (raw === undefined) return fallback;
  return JSON.parse(raw);
}

const OPTION_VALUE_FLAGS = new Set(['--profile', '--max-chars', '--selector', '--uid', '--since', '--count', '--run', '--turn', '--timeout']);
const BOOLEAN_FLAGS = new Set(['--json', '--regex', '--fresh', '--live', '--with-remote', '--with-mobile', '--changed', '--e2e', '--selftest']);

export function positionalArgs(args) {
  const out = [];
  let optionsEnded = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!optionsEnded && arg === '--') {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && OPTION_VALUE_FLAGS.has(arg)) {
      index += 1;
      continue;
    }
    if (!optionsEnded && (BOOLEAN_FLAGS.has(arg) || [...OPTION_VALUE_FLAGS].some((flag) => arg.startsWith(`${flag}=`)))) continue;
    out.push(arg);
  }
  return out;
}

export function parseFiniteIntegerOption(raw, name, { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = {}) {
  const text = String(raw ?? '').trim();
  if (!/^-?\d+$/.test(text)) throw new Error(`${name} must be an integer, got ${raw}`);
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer in ${min}..${max}, got ${raw}`);
  }
  return value;
}

export function assert(condition, message) {
  if (!condition) throw new Error(message);
}
