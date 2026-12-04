/**
 * omp / opencode 本地配置里的供应商凭据只读探测。
 *
 * 只读取引擎已经保存的配置，不启动 CLI、不执行命令型密钥，也不展开文件型密钥。
 * 返回值仅供应商归类与主进程配额查询所需的 baseUrl/apiKey，不进入日志或渲染层。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface EngineConfigCredential {
  baseUrl: string;
  apiKey: string;
}

type Json = Record<string, unknown>;

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function unsafeIndirectKey(value: string): boolean {
  return value.startsWith('!') || /^\{\s*file\s*:/i.test(value);
}

// ---------------------------------------------------------------- omp YAML

interface OmpProviderFields {
  baseUrl?: string;
  apiKey?: string;
}

/** 去掉 YAML 行尾注释；# 只有在字符串外且位于空白后才表示注释。 */
function stripYamlComment(raw: string): string {
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote === '"') {
      if (ch === '\\') i++;
      else if (ch === '"') quote = undefined;
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && raw[i + 1] === "'") i++;
      else if (ch === "'") quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]!))) return raw.slice(0, i);
  }
  return raw;
}

function yamlScalar(raw: string): string | undefined {
  const value = stripYamlComment(raw).trim();
  if (!value) return undefined;
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      return nonEmpty(JSON.parse(value));
    } catch {
      return undefined;
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return nonEmpty(value.slice(1, -1).replace(/''/g, "'"));
  }
  return nonEmpty(value);
}

function yamlEntry(raw: string): { key: string; value: string } | undefined {
  const line = stripYamlComment(raw).trim();
  const match = /^([^:]+):(?:\s*(.*))?$/.exec(line);
  if (!match) return undefined;
  const key = yamlScalar(match[1]!);
  return key ? { key, value: match[2]?.trim() ?? '' } : undefined;
}

/** omp 的 apiKey 先按环境变量名解析；变量未设置或为空时才回退为字面值。 */
function resolveOmpKey(raw: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  const value = nonEmpty(raw);
  if (!value || unsafeIndirectKey(value)) return undefined;
  return nonEmpty(env[value]) ?? value;
}

/**
 * 行级读取 providers.<id> 的直属 baseUrl/apiKey。更深缩进的 models[] 同名字段
 * 不会覆盖 provider 字段；损坏或不受支持的 YAML 形态只表现为少探测到一条凭据。
 */
export function parseOmpModelsCredentials(
  text: string,
  env: NodeJS.ProcessEnv = process.env,
): EngineConfigCredential[] {
  const providers: OmpProviderFields[] = [];
  let inProviders = false;
  let providersIndent = -1;
  let providerIndent = -1;
  let fieldIndent = -1;
  let current: OmpProviderFields | undefined;

  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    const entry = yamlEntry(raw);
    if (!inProviders) {
      if (entry?.key === 'providers' && !entry.value) {
        inProviders = true;
        providersIndent = indent;
      }
      continue;
    }
    if (indent <= providersIndent) break;
    if (!entry) continue;

    if (providerIndent < 0) providerIndent = indent;
    if (indent === providerIndent) {
      current = entry.value ? undefined : {};
      if (current) providers.push(current);
      fieldIndent = -1;
      continue;
    }
    if (!current || indent < providerIndent) continue;
    if (fieldIndent < 0) fieldIndent = indent;
    if (indent !== fieldIndent) continue;
    if (entry.key === 'baseUrl') current.baseUrl = yamlScalar(entry.value);
    else if (entry.key === 'apiKey') current.apiKey = yamlScalar(entry.value);
  }

  const credentials: EngineConfigCredential[] = [];
  for (const provider of providers) {
    const baseUrl = nonEmpty(provider.baseUrl);
    const apiKey = resolveOmpKey(provider.apiKey, env);
    if (baseUrl && apiKey) credentials.push({ baseUrl, apiKey });
  }
  return credentials;
}

export function detectOmpCredentials(
  agentDir: string,
  env: NodeJS.ProcessEnv = process.env,
): EngineConfigCredential[] {
  for (const name of ['models.yml', 'models.yaml']) {
    const path = join(agentDir, name);
    if (!existsSync(path)) continue;
    try {
      return parseOmpModelsCredentials(readFileSync(path, 'utf8'), env);
    } catch {
      return [];
    }
  }
  return [];
}

// ---------------------------------------------------------- opencode JSONC

/** 删除字符串外的 // 与块注释，保留字符串中的 URL、转义与注释样文本。 */
function stripJsonComments(text: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === '\\' && next !== undefined) out += text[++i]!;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === '/' && next === '/') {
      out += ' ';
      i += 2;
      while (i < text.length && text[i] !== '\n') i++;
      if (i < text.length) out += '\n';
    } else if (ch === '/' && next === '*') {
      out += ' ';
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] === '\n') out += '\n';
        i++;
      }
      i++;
    } else {
      out += ch;
    }
  }
  return out;
}

function stripTrailingCommas(text: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (ch === '\\' && text[i + 1] !== undefined) out += text[++i]!;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    if (ch === ',') {
      let next = i + 1;
      while (next < text.length && /\s/.test(text[next]!)) next++;
      if (text[next] === '}' || text[next] === ']') continue;
    }
    out += ch;
  }
  return out;
}

function resolveOpencodeKey(raw: unknown, env: NodeJS.ProcessEnv): string | undefined {
  const value = nonEmpty(raw);
  if (!value || unsafeIndirectKey(value)) return undefined;
  const envRef = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value);
  return envRef ? nonEmpty(env[envRef[1]!]) : value;
}

export function parseOpencodeConfigCredentials(
  text: string,
  env: NodeJS.ProcessEnv = process.env,
): EngineConfigCredential[] {
  let doc: Json;
  try {
    doc = JSON.parse(stripTrailingCommas(stripJsonComments(text.replace(/^\uFEFF/, '')))) as Json;
  } catch {
    return [];
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return [];
  const providers = doc.provider;
  if (!providers || typeof providers !== 'object' || Array.isArray(providers)) return [];

  const credentials: EngineConfigCredential[] = [];
  for (const value of Object.values(providers as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const options = (value as Json).options;
    if (!options || typeof options !== 'object' || Array.isArray(options)) continue;
    const opts = options as Json;
    const baseUrl = nonEmpty(opts.baseURL) ?? nonEmpty(opts.baseUrl);
    const apiKey = resolveOpencodeKey(opts.apiKey, env);
    if (baseUrl && apiKey) credentials.push({ baseUrl, apiKey });
  }
  return credentials;
}

export function detectOpencodeCredentials(
  configPath: string,
  configExists: boolean,
  env: NodeJS.ProcessEnv = process.env,
): EngineConfigCredential[] {
  if (!configExists) return [];
  try {
    return parseOpencodeConfigCredentials(readFileSync(configPath, 'utf8'), env);
  } catch {
    return [];
  }
}
