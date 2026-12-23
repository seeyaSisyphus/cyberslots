import { join } from 'node:path';

import type { EngineId } from '@shared/types';

import { harnessEnabled } from './isolationPolicy';

export interface EngineIsolationSpec {
  homeEnv: readonly string[];
  credentialPrefixes: readonly string[];
  allowSharedHost: boolean;
  allowSharedAccountSlot: boolean;
}

export const ENGINE_ISOLATION_MATRIX: Record<EngineId, EngineIsolationSpec> = {
  codex: { homeEnv: ['CODEX_HOME'], credentialPrefixes: ['OPENAI_', 'CODEX_'], allowSharedHost: false, allowSharedAccountSlot: false },
  claude: { homeEnv: ['CLAUDE_CONFIG_DIR'], credentialPrefixes: ['ANTHROPIC_', 'CLAUDE_'], allowSharedHost: false, allowSharedAccountSlot: false },
  kimi: { homeEnv: ['KIMI_CODE_HOME'], credentialPrefixes: ['KIMI_', 'MOONSHOT_'], allowSharedHost: false, allowSharedAccountSlot: false },
  pi: { homeEnv: ['PI_CODING_AGENT_DIR'], credentialPrefixes: ['PI_'], allowSharedHost: false, allowSharedAccountSlot: false },
  omp: { homeEnv: ['PI_CODING_AGENT_DIR', 'PI_CONFIG_DIR', 'OMP_PROFILE', 'PI_PROFILE'], credentialPrefixes: ['CODEBUDDY_', 'OMP_'], allowSharedHost: false, allowSharedAccountSlot: false },
  opencode: { homeEnv: ['OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG_CONTENT', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME'], credentialPrefixes: ['OPENCODE_'], allowSharedHost: false, allowSharedAccountSlot: false },
  dsh: { homeEnv: ['DSH_HOME'], credentialPrefixes: ['DSH_', 'DEEPSEEK_'], allowSharedHost: false, allowSharedAccountSlot: false },
  antigravity: { homeEnv: ['GEMINI_HOME'], credentialPrefixes: ['GEMINI_', 'GOOGLE_'], allowSharedHost: false, allowSharedAccountSlot: false },
};

const SENSITIVE_ENV_KEY = /(?:_API_KEY|_TOKEN|_SECRET|_PASSWORD|_CREDENTIALS?)$/i;
const SENSITIVE_ENV_PREFIX = /^(?:ANTHROPIC_|OPENAI_|GEMINI_|GOOGLE_|CODEBUDDY_|OPENCODE_|KIMI_|MOONSHOT_|CLAUDE_|CODEX_|DSH_|DEEPSEEK_|OMP_|PI_|AWS_)/i;
const PROCESS_LOCAL_ENV_KEY = /^(?:SSH_AUTH_SOCK|GIT_ASKPASS|PI_CONFIG_DIR|PI_PROFILE|OMP_PROFILE)$/i;

export function sanitizedHarnessEnv(source: NodeJS.ProcessEnv, live = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...source };
  const liveKeys = new Set((source.CS_HARNESS_LIVE_KEYS ?? '').split(',').map((key) => key.trim()).filter(Boolean));
  for (const key of Object.keys(env)) {
    if (PROCESS_LOCAL_ENV_KEY.test(key) || SENSITIVE_ENV_PREFIX.test(key) || SENSITIVE_ENV_KEY.test(key)) {
      if (!live || !liveKeys.has(key)) delete env[key];
    }
  }
  delete env.CS_TEST_LIVE;
  return env;
}

export function engineHome(profileDir: string, engine: EngineId): string {
  return join(profileDir, 'engine-homes', engine);
}

const HOME_ENV_BUILDERS: Record<EngineId, (root: string) => NodeJS.ProcessEnv> = {
  codex: (root) => ({ CODEX_HOME: root }),
  claude: (root) => ({ CLAUDE_CONFIG_DIR: root }),
  kimi: (root) => ({ KIMI_CODE_HOME: root }),
  pi: (root) => ({ PI_CODING_AGENT_DIR: root }),
  omp: (root) => ({ PI_CODING_AGENT_DIR: root }),
  opencode: (root) => ({ OPENCODE_CONFIG_DIR: join(root, 'config') }),
  dsh: (root) => ({ DSH_HOME: root }),
  antigravity: (root) => ({ GEMINI_HOME: root }),
};

export function harnessEngineEnv(engine: EngineId, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (!harnessEnabled()) return { ...source };
  const profileDir = source.CS_HARNESS_PROFILE_DIR?.trim();
  if (!profileDir) throw new Error('CS_HARNESS_PROFILE_DIR is required for engine isolation');
  const live = source.CS_TEST_LIVE === '1';
  const env = sanitizedHarnessEnv(source, live);
  if (live) {
    const allowed = ENGINE_ISOLATION_MATRIX[engine].credentialPrefixes;
    const liveKeys = new Set((source.CS_HARNESS_LIVE_KEYS ?? '').split(',').map((key) => key.trim()).filter(Boolean));
    for (const key of liveKeys) {
      if (!allowed.some((prefix) => key.startsWith(prefix))) delete env[key];
    }
  }
  const home = join(profileDir, 'home');
  const root = engineHome(profileDir, engine);
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    TEMP: join(home, 'tmp'),
    TMP: join(home, 'tmp'),
    TMPDIR: join(home, 'tmp'),
    CS_HARNESS_PROFILE_DIR: profileDir,
  });
  delete env.OMP_PROFILE;
  delete env.PI_PROFILE;
  delete env.PI_CONFIG_DIR;
  delete env.OPENCODE_CONFIG;
  delete env.OPENCODE_CONFIG_CONTENT;
  Object.assign(env, HOME_ENV_BUILDERS[engine](root));
  return env;
}

export function harnessControlEnv(): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const key of ['CS_TEST_HARNESS', 'CS_TEST_LIVE', 'CS_HARNESS_PROFILE_DIR', 'CS_HARNESS_LIVE_KEYS']) {
    if (process.env[key] !== undefined) out[key] = process.env[key];
  }
  return out;
}
