import type { InitializeResponse } from '@agentclientprotocol/sdk';
import type { AntigravityAccountTierInfo } from '@shared/antigravity';
import { cutText } from '@shared/text';

export interface AntigravityAuthMethod {
  id: string;
  name: string;
  description?: string;
}

export interface AntigravityInitializeInfo {
  protocolVersion: number;
  agentName?: string;
  agentVersion?: string;
  authMethods: AntigravityAuthMethod[];
  capabilities: {
    loadSession: boolean;
    prompt: {
      image: boolean;
      audio: boolean;
      embeddedContext: boolean;
    };
    sessions: {
      resume: boolean;
      close: boolean;
      load: boolean;
      list: boolean;
      additionalDirectories: boolean;
      fork: boolean;
      delete: boolean;
    };
    tier: boolean;
    systemPromptAppend: boolean;
    mcpHttp: boolean;
    autoReview: boolean;
    turnUsage: boolean;
  };
}

export class AntigravityProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AntigravityProtocolError';
  }
}

import { isRecord as agyRecord } from './dialect/wireParse';
export { isRecord } from './dialect/wireParse';

export function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function optionalRecord(value: unknown, path: string): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (!agyRecord(value)) throw new AntigravityProtocolError(`${path} must be an object`);
  return value;
}

function optionalString(value: unknown, path: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !value.trim()) {
    throw new AntigravityProtocolError(`${path} must be a non-empty string`);
  }
  return value;
}

function booleanValue(value: unknown, path: string): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'boolean') throw new AntigravityProtocolError(`${path} must be a boolean`);
  return value;
}

function capabilityMarker(parent: Record<string, unknown>, key: string, path: string): boolean {
  if (!Object.prototype.hasOwnProperty.call(parent, key)) return false;
  optionalRecord(parent[key], `${path}.${key}`);
  return true;
}

function firstRecord(
  parent: Record<string, unknown>,
  camelKey: string,
  snakeKey: string,
  path: string,
): Record<string, unknown> {
  if (parent[camelKey] !== undefined) return optionalRecord(parent[camelKey], `${path}.${camelKey}`);
  return optionalRecord(parent[snakeKey], `${path}.${snakeKey}`);
}

export function parseAntigravityInitialize(raw: InitializeResponse | unknown): AntigravityInitializeInfo {
  if (!agyRecord(raw)) throw new AntigravityProtocolError('initialize response must be an object');
  if (typeof raw.protocolVersion !== 'number' || !Number.isInteger(raw.protocolVersion)) {
    throw new AntigravityProtocolError('initialize.protocolVersion must be an integer');
  }

  const agentInfo = optionalRecord(raw.agentInfo, 'initialize.agentInfo');
  const capabilities = optionalRecord(raw.agentCapabilities, 'initialize.agentCapabilities');
  const prompt = optionalRecord(capabilities.promptCapabilities, 'initialize.agentCapabilities.promptCapabilities');
  const sessions = firstRecord(
    capabilities,
    'sessionCapabilities',
    'session_capabilities',
    'initialize.agentCapabilities',
  );
  const mcp = firstRecord(
    capabilities,
    'mcpCapabilities',
    'mcp_capabilities',
    'initialize.agentCapabilities',
  );
  const meta = optionalRecord(capabilities._meta, 'initialize.agentCapabilities._meta');
  const antigravity = optionalRecord(meta.antigravity, 'initialize.agentCapabilities._meta.antigravity');
  const systemPrompt = optionalRecord(
    antigravity.systemPrompt,
    'initialize.agentCapabilities._meta.antigravity.systemPrompt',
  );

  const authMethods: AntigravityAuthMethod[] = [];
  if (raw.authMethods !== undefined && !Array.isArray(raw.authMethods)) {
    throw new AntigravityProtocolError('initialize.authMethods must be an array');
  }
  for (const [index, value] of (raw.authMethods ?? []).entries()) {
    const method = optionalRecord(value, `initialize.authMethods[${index}]`);
    const id = optionalString(method.id, `initialize.authMethods[${index}].id`);
    const name = optionalString(method.name, `initialize.authMethods[${index}].name`);
    if (!id || !name) throw new AntigravityProtocolError(`initialize.authMethods[${index}] requires id and name`);
    const description = optionalString(method.description, `initialize.authMethods[${index}].description`);
    authMethods.push({ id, name, ...(description ? { description } : {}) });
  }

  const agentName = optionalString(agentInfo.name, 'initialize.agentInfo.name');
  const agentVersion = optionalString(agentInfo.version, 'initialize.agentInfo.version');
  return {
    protocolVersion: raw.protocolVersion,
    ...(agentName ? { agentName } : {}),
    ...(agentVersion ? { agentVersion } : {}),
    authMethods,
    capabilities: {
      loadSession: booleanValue(capabilities.loadSession ?? capabilities.load_session, 'initialize.agentCapabilities.loadSession'),
      prompt: {
        image: booleanValue(prompt.image, 'initialize.agentCapabilities.promptCapabilities.image'),
        audio: booleanValue(prompt.audio, 'initialize.agentCapabilities.promptCapabilities.audio'),
        embeddedContext: booleanValue(prompt.embeddedContext, 'initialize.agentCapabilities.promptCapabilities.embeddedContext'),
      },
      sessions: {
        resume: capabilityMarker(sessions, 'resume', 'initialize.agentCapabilities.sessionCapabilities'),
        close: capabilityMarker(sessions, 'close', 'initialize.agentCapabilities.sessionCapabilities'),
        load: capabilityMarker(sessions, 'load', 'initialize.agentCapabilities.sessionCapabilities'),
        list: capabilityMarker(sessions, 'list', 'initialize.agentCapabilities.sessionCapabilities'),
        additionalDirectories: capabilityMarker(sessions, 'additionalDirectories', 'initialize.agentCapabilities.sessionCapabilities'),
        fork: capabilityMarker(sessions, 'fork', 'initialize.agentCapabilities.sessionCapabilities'),
        delete: capabilityMarker(sessions, 'delete', 'initialize.agentCapabilities.sessionCapabilities'),
      },
      tier: agyRecord(antigravity.tier)
        ? true
        : booleanValue(
            antigravity.tier,
            'initialize.agentCapabilities._meta.antigravity.tier',
          ),
      systemPromptAppend: booleanValue(
        systemPrompt.append,
        'initialize.agentCapabilities._meta.antigravity.systemPrompt.append',
      ),
      mcpHttp: booleanValue(mcp.http, 'initialize.agentCapabilities.mcpCapabilities.http'),
      autoReview: agyRecord(antigravity.autoReview)
        ? true
        : booleanValue(
            antigravity.autoReview,
            'initialize.agentCapabilities._meta.antigravity.autoReview',
          ),
      turnUsage: agyRecord(antigravity.turnUsage)
        ? true
        : booleanValue(
            antigravity.turnUsage,
            'initialize.agentCapabilities._meta.antigravity.turnUsage',
          ),
    },
  };
}

/** 从 ACP `session/new` / `session/load` / `session/resume` 响应提取官方 `_meta.antigravity.tier`。 */
export function extractAntigravitySessionTier(session: unknown): AntigravityAccountTierInfo | undefined {
  if (!agyRecord(session) || !agyRecord(session._meta)) return undefined;
  const agy = session._meta.antigravity;
  if (!agyRecord(agy) || !agyRecord(agy.tier)) return undefined;
  const id = str(agy.tier.id)?.trim();
  const name = str(agy.tier.name)?.trim();
  if (!id && !name) return undefined;
  return {
    ...(id ? { id } : {}),
    ...(name ? { name } : {}),
  };
}

export function antigravityDiagnostic(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return cutText(text
    .replace(/https?:\/\/\S+/g, '<url>')
    .replace(/(access_token|refresh_token|authorization|code)=\S+/gi, '$1=<redacted>')
    .replace(/\b4\/[A-Za-z0-9_-]{16,}/g, '<authorization-code>')
    .replace(/\s+/g, ' '), 300);
}

export function isAntigravityAuthRequired(error: unknown): boolean {
  if (!agyRecord(error)) return false;
  return error.code === -32000
    && typeof error.message === 'string'
    && error.message.trim().toLowerCase() === 'authentication required';
}
