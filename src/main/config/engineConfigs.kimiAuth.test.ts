/**
 * Kimi 认证配置只读快照 —— 覆盖上游全部合法凭据形态的布尔投影、生效顺序、冲突、健壮性与
 * 「不泄露」不变量。
 *
 * 事实来源（kimi-code 2.6.3 / 2.8.1 源码，路径相对 `/home/mytit/ai-agent/engines/kimi-code`）：
 *  · `packages/agent-core-v2/src/llm-adapter/model/model-auth.ts` resolveModelAuthMaterial ——
 *    模型级 api_key / oauth 最优先，其次 provider 的 api_key / api_key_env / env 子表惯用键 /
 *    oauth / 云厂商环境凭据；`resolveEndpointBaseUrl` —— bedrock 解析不出 region 直接抛。
 *  · `packages/oauth/src/provider-credential.ts` declaredProviderCredential —— api_key /
 *    api_key_env / oauth 三者互斥。
 *  · `packages/agent-core-v2/src/app/kosongConfig/envOverlay.ts` —— KIMI_MODEL_NAME + 凭据的
 *    零配置环境模型。
 *  · `packages/core/src/llm/builtin/provider/endpoints.ts` —— 各 type 的子表惯用键名。
 *
 * 就绪判据的单一真源是 `@shared/engines` 的 kimiProviderAuthed / kimiSnapshotAuthed
 * （与首启引导、设置页共用）；本文件只验证解析结果喂给它们之后的对错。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const spawnProbeStub = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock('../engine/spawnProbe', () => ({
  spawnProbe: (...args: unknown[]) => spawnProbeStub.fn(...args),
}));

vi.mock('../engine/npmGlobal', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../engine/npmGlobal')>();
  return { ...actual, newestNpmPackage: () => undefined };
});

vi.mock('../engine/kimi/resolveKimi', () => ({
  resolveKimiCli: () => ({ command: 'kimi', args: ['--version'], shell: false }),
  kimiSpawnEnv: () => undefined,
}));

import { kimiProviderAuthed, kimiSnapshotAuthed } from '@shared/engines';
import { invalidateEngineConfigVersionCache, readKimiConfigAsync } from './engineConfigs';

type Snap = Awaited<ReturnType<typeof readKimiConfigAsync>>;
type Provider = Snap['providers'][number];

const ENV_KEY = 'CYBERSLOTS_KIMI_AUTH_TEST_KEY';
const TOUCHED_ENV = [
  'KIMI_CODE_HOME',
  ENV_KEY,
  'KIMI_MODEL_NAME',
  'KIMI_MODEL_API_KEY',
  'AWS_REGION',
  'AWS_DEFAULT_REGION',
  'AWS_BEDROCK_BASE_URL',
] as const;

let home: string;
let previousEnv: Record<string, string | undefined>;

function writeConfig(body: string): void {
  writeFileSync(join(home, 'config.toml'), body, 'utf8');
}

/** 读快照并断言解析没有降级 —— `api_key_env = "toString"` / `type = "constructor"` 这类值在
 *  旧实现里会把整份快照抛进 catch。 */
async function readSnap(): Promise<Snap> {
  const snap = await readKimiConfigAsync();
  expect(snap.error).toBeUndefined();
  return snap;
}

async function readProvider(id: string): Promise<Provider> {
  const snap = await readSnap();
  const provider = snap.providers.find((entry) => entry.id === id);
  expect(provider, `provider ${id} 应在快照里`).toBeDefined();
  return provider!;
}

beforeEach(() => {
  previousEnv = Object.fromEntries(TOUCHED_ENV.map((key) => [key, process.env[key]]));
  for (const key of TOUCHED_ENV) delete process.env[key];
  home = mkdtempSync(join(tmpdir(), 'cs-kimi-auth-'));
  process.env.KIMI_CODE_HOME = home;
  spawnProbeStub.fn.mockReset();
  spawnProbeStub.fn.mockResolvedValue({ status: 0, stdout: 'kimi-code 2.8.1', stderr: '', timedOut: false });
  invalidateEngineConfigVersionCache();
});

afterEach(() => {
  for (const key of TOUCHED_ENV) {
    const value = previousEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

describe('Kimi 认证配置只读快照', () => {
  describe('provider 级凭据', () => {
    it('内联 api_key 只投影 hasKey，不泄露密钥本体；纯空白按上游视为未设', async () => {
      writeConfig('[providers.p]\ntype = "kimi"\napi_key = "sk-inline-probe"\n');
      const provider = await readProvider('p');
      expect(provider).toMatchObject({
        hasKey: true,
        hasEnvKey: false,
        hasEnvTableKey: false,
        hasOAuth: false,
        hasAmbientAuth: false,
        conflict: false,
      });
      expect(kimiProviderAuthed(provider)).toBe(true);
      expect(JSON.stringify(provider)).not.toContain('sk-inline-probe');

      writeConfig('[providers.p]\ntype = "kimi"\napi_key = "   "\n');
      const blank = await readProvider('p');
      expect(blank.hasKey).toBe(false);
      expect(kimiProviderAuthed(blank)).toBe(false);
    });

    it('OAuth provider 的 api_key 为空仍识别 oauth 引用；storage / key 缺一或非表则不算', async () => {
      writeConfig(
        '[providers.p]\ntype = "kimi"\napi_key = ""\n\n[providers.p.oauth]\nstorage = "file"\nkey = "oauth/kimi-code"\n',
      );
      const provider = await readProvider('p');
      expect(provider).toMatchObject({ hasKey: false, hasOAuth: true, conflict: false });
      expect(kimiProviderAuthed(provider)).toBe(true);
      expect(JSON.stringify(provider)).not.toContain('oauth/kimi-code');

      const invalid = [
        '[providers.p]\ntype = "kimi"\n\n[providers.p.oauth]\nkey = "oauth/kimi-code"\n',
        '[providers.p]\ntype = "kimi"\n\n[providers.p.oauth]\nstorage = "file"\nkey = ""\n',
        '[providers.p]\ntype = "kimi"\n\n[providers.p.oauth]\nstorage = "memory"\nkey = "oauth/kimi-code"\n',
        '[providers.p]\ntype = "kimi"\noauth = "oauth/kimi-code"\n',
      ];
      for (const body of invalid) {
        writeConfig(body);
        const rejected = await readProvider('p');
        expect(rejected.hasOAuth, body).toBe(false);
        expect(kimiProviderAuthed(rejected), body).toBe(false);
      }
    });

    it('api_key_env 仅在对应环境变量有非空白值时就绪，变量名两侧空白按上游 trim，且不泄露变量名与值', async () => {
      writeConfig(`[providers.p]\ntype = "kimi"\napi_key_env = "${ENV_KEY}"\n`);
      expect((await readProvider('p')).hasEnvKey).toBe(false);
      process.env[ENV_KEY] = '   ';
      expect((await readProvider('p')).hasEnvKey).toBe(false);
      process.env[ENV_KEY] = 'sk-env-probe';
      const provider = await readProvider('p');
      expect(provider).toMatchObject({ hasKey: false, hasOAuth: false, hasEnvKey: true });
      expect(kimiProviderAuthed(provider)).toBe(true);
      expect(JSON.stringify(provider)).not.toContain('sk-env-probe');
      expect(JSON.stringify(provider)).not.toContain(ENV_KEY);

      writeConfig(`[providers.p]\ntype = "kimi"\napi_key_env = "  ${ENV_KEY}  "\n`);
      expect((await readProvider('p')).hasEnvKey).toBe(true);
    });

    it('api_key_env / type 取原型链属性名（toString / __proto__ / constructor）不抛异常，也不拖垮同文件其它 provider', async () => {
      writeConfig(
        '[providers.a]\ntype = "kimi"\napi_key_env = "toString"\n\n' +
          '[providers.b]\ntype = "kimi"\napi_key_env = "__proto__"\n\n' +
          '[providers.c]\ntype = "kimi"\napi_key_env = "constructor"\n\n' +
          '[providers.d]\ntype = "constructor"\n\n' +
          '[providers.e]\ntype = "toString"\n\n' +
          '[providers.f]\ntype = "kimi"\napi_key = "sk-inline-probe"\n\n' +
          '[models.m]\nprovider = "e"\nmodel = "x"\nmax_context_size = 1024\nprotocol = "constructor"\n',
      );
      const snap = await readSnap();
      expect(snap.providers.map((entry) => entry.id)).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
      expect(snap.providers.slice(0, 5).every((entry) => kimiProviderAuthed(entry) === false)).toBe(true);
      expect(snap.providers[5]!.hasKey).toBe(true);
      expect(kimiSnapshotAuthed(snap)).toBe(true);
    });

    it('[providers.<id>.env] 子表惯用键按 provider type 识别（与上游 endpoint 声明逐项对齐），且不泄露键名与值', async () => {
      const cases: Array<[string, string]> = [
        ['kimi', 'KIMI_API_KEY'],
        ['anthropic', 'ANTHROPIC_API_KEY'],
        ['openai', 'OPENAI_API_KEY'],
        ['openai_responses', 'OPENAI_API_KEY'],
        ['bedrock', 'AWS_BEARER_TOKEN_BEDROCK'],
        ['google-genai', 'VERTEXAI_API_KEY'],
        ['google-genai', 'GOOGLE_API_KEY'],
      ];
      for (const [type, key] of cases) {
        writeConfig(`[providers.p]\ntype = "${type}"\n\n[providers.p.env]\n${key} = "sk-table-probe"\n`);
        const provider = await readProvider('p');
        expect(provider.hasEnvTableKey, `${type} / ${key}`).toBe(true);
        expect(kimiProviderAuthed(provider), `${type} / ${key}`).toBe(true);
        const serialized = JSON.stringify(provider);
        expect(serialized).not.toContain('sk-table-probe');
        expect(serialized).not.toContain(key);
      }
      // 空白值不算；`GOOGLE_GEMINI_API_KEY` 是 base URL 键名、不是凭据键（上游 endpoints.ts）
      writeConfig('[providers.p]\ntype = "kimi"\n\n[providers.p.env]\nKIMI_API_KEY = "  "\n');
      expect((await readProvider('p')).hasEnvTableKey).toBe(false);
      writeConfig('[providers.p]\ntype = "google-genai"\n\n[providers.p.env]\nGOOGLE_GEMINI_API_KEY = "sk-table-probe"\n');
      expect((await readProvider('p')).hasEnvTableKey).toBe(false);
    });

    it('provider 未写 type 时按归属它的各模型 protocol 逐个解析子表惯用键；归属含 provider_id / default_provider', async () => {
      // 两个模型 protocol 不同：任一模型能拿到凭据即算（上游按被解析的模型逐个解析）
      writeConfig(
        '[providers.p]\n\n[providers.p.env]\nANTHROPIC_API_KEY = "sk-table-probe"\n\n' +
          '[models.a]\nprovider = "p"\nmodel = "x"\nprotocol = "openai"\nmax_context_size = 1024\n\n' +
          '[models.b]\nprovider = "p"\nmodel = "y"\nprotocol = "anthropic"\nmax_context_size = 1024\n',
      );
      expect((await readProvider('p')).hasEnvTableKey).toBe(true);

      // 归属走 provider_id
      writeConfig(
        '[providers.p]\n\n[providers.p.env]\nOPENAI_API_KEY = "sk-table-probe"\n\n' +
          '[models.a]\nprovider_id = "p"\nmodel = "x"\nprotocol = "openai"\nmax_context_size = 1024\n',
      );
      expect((await readProvider('p')).hasEnvTableKey).toBe(true);

      // 归属走 default_provider
      writeConfig(
        'default_provider = "p"\n\n[providers.p]\n\n[providers.p.env]\nOPENAI_API_KEY = "sk-table-probe"\n\n' +
          '[models.a]\nmodel = "x"\nprotocol = "openai"\nmax_context_size = 1024\n',
      );
      expect((await readProvider('p')).hasEnvTableKey).toBe(true);

      // 无 protocol / protocol 非法 / 未登记 type 都不算
      writeConfig(
        '[providers.p]\n\n[providers.p.env]\nOPENAI_API_KEY = "sk-table-probe"\n\n' +
          '[models.a]\nprovider = "p"\nmodel = "x"\nmax_context_size = 1024\n',
      );
      expect((await readProvider('p')).hasEnvTableKey).toBe(false);
      writeConfig(
        '[providers.p]\n\n[providers.p.env]\nOPENAI_API_KEY = "sk-table-probe"\n\n' +
          '[models.a]\nprovider = "p"\nmodel = "x"\nprotocol = "openai_legacy"\nmax_context_size = 1024\n',
      );
      expect((await readProvider('p')).hasEnvTableKey).toBe(false);
      writeConfig('[providers.p]\ntype = "totally-unknown"\n\n[providers.p.env]\nKIMI_API_KEY = "sk-table-probe"\n');
      const unknown = await readProvider('p');
      expect(unknown.hasEnvTableKey).toBe(false);
      expect(kimiProviderAuthed(unknown)).toBe(false);
    });

    it('生效顺序：api_key > api_key_env > 子表键 > oauth > 云厂商环境凭据', async () => {
      // 内联 key 在场：子表键不是生效来源（但也不冲突）
      writeConfig(
        '[providers.p]\ntype = "kimi"\napi_key = "sk-inline-probe"\n\n[providers.p.env]\nKIMI_API_KEY = "sk-table-probe"\n',
      );
      let provider = await readProvider('p');
      expect(provider).toMatchObject({ hasKey: true, hasEnvTableKey: false, conflict: false });
      expect(kimiProviderAuthed(provider)).toBe(true);

      // api_key_env 已声明但变量未设：上游 fail-fast，不回落子表键
      writeConfig(
        `[providers.p]\ntype = "kimi"\napi_key_env = "${ENV_KEY}"\n\n[providers.p.env]\nKIMI_API_KEY = "sk-table-probe"\n`,
      );
      provider = await readProvider('p');
      expect(provider).toMatchObject({ hasEnvKey: false, hasEnvTableKey: false, conflict: false });
      expect(kimiProviderAuthed(provider)).toBe(false);

      // api_key_env 变量已设：它生效，子表键让位
      process.env[ENV_KEY] = 'sk-env-probe';
      provider = await readProvider('p');
      expect(provider).toMatchObject({ hasEnvKey: true, hasEnvTableKey: false });
      expect(kimiProviderAuthed(provider)).toBe(true);
    });

    it('bedrock 走 AWS 凭证链，但缺 region 且无 base URL 时上游解析模型即抛错 → 不算就绪', async () => {
      writeConfig('[providers.p]\ntype = "bedrock"\n');
      let provider = await readProvider('p');
      expect(provider).toMatchObject({ hasAmbientAuth: false, hasKey: false, hasOAuth: false });
      expect(kimiProviderAuthed(provider)).toBe(false);

      // region：子表优先
      writeConfig('[providers.p]\ntype = "bedrock"\n\n[providers.p.env]\nAWS_REGION = "us-east-1"\n');
      provider = await readProvider('p');
      expect(provider.hasAmbientAuth).toBe(true);
      expect(kimiProviderAuthed(provider)).toBe(true);

      // region：进程环境兜底
      writeConfig('[providers.p]\ntype = "bedrock"\n');
      process.env.AWS_DEFAULT_REGION = 'us-west-2';
      expect((await readProvider('p')).hasAmbientAuth).toBe(true);

      // base URL（provider / 子表）齐备时不需要 region
      delete process.env.AWS_DEFAULT_REGION;
      writeConfig(
        '[providers.p]\ntype = "bedrock"\n\n[providers.p.env]\nAWS_BEDROCK_BASE_URL = "https://bedrock.example.test"\n',
      );
      expect((await readProvider('p')).hasAmbientAuth).toBe(true);
      writeConfig('[providers.p]\ntype = "bedrock"\nbase_url = "https://bedrock.example.test"\n');
      expect((await readProvider('p')).hasAmbientAuth).toBe(true);

      // 子表 base URL 键按 type 各取各的：Google 的键不是 bedrock 的 base URL
      writeConfig(
        '[providers.p]\ntype = "bedrock"\n\n[providers.p.env]\nGOOGLE_VERTEX_BASE_URL = "https://aiplatform.example.test/v1"\n',
      );
      expect(kimiProviderAuthed(await readProvider('p'))).toBe(false);
    });

    it('google-genai 走 Vertex ADC：project 与 location 齐备才算（location 可来自子表 / provider / 模型 base URL / 子表 base URL 键）', async () => {
      const head = '[providers.p]\ntype = "google-genai"\n';
      const envProject = '\n[providers.p.env]\nGOOGLE_CLOUD_PROJECT = "proj"\n';
      const aiplatform = 'https://us-central1-aiplatform.googleapis.com/v1';

      writeConfig(head + envProject);
      expect(kimiProviderAuthed(await readProvider('p'))).toBe(false);

      writeConfig(head + envProject + 'GOOGLE_CLOUD_LOCATION = "us-central1"\n');
      expect((await readProvider('p')).hasAmbientAuth).toBe(true);

      writeConfig(head + `base_url = "${aiplatform}"\n` + envProject);
      expect((await readProvider('p')).hasAmbientAuth).toBe(true);

      writeConfig(
        head +
          envProject +
          `\n[models.m]\nprovider = "p"\nmodel = "x"\nprotocol = "google-genai"\nmax_context_size = 1024\nbase_url = "${aiplatform}"\n`,
      );
      expect((await readProvider('p')).hasAmbientAuth).toBe(true);

      writeConfig(head + envProject + `GOOGLE_VERTEX_BASE_URL = "${aiplatform}"\n`);
      expect((await readProvider('p')).hasAmbientAuth).toBe(true);

      // 主机名恰为 suffix（location 段为空）不算；aiplatform 之外的 base URL 也不算
      writeConfig(head + 'base_url = "https://-aiplatform.googleapis.com/v1"\n' + envProject);
      expect(kimiProviderAuthed(await readProvider('p'))).toBe(false);
      writeConfig(head + 'base_url = "https://api.example.test/v1"\n' + envProject);
      expect(kimiProviderAuthed(await readProvider('p'))).toBe(false);

      // 反向：AWS 的键不是 google-genai 的 base URL（即使主机名像 aiplatform）
      writeConfig(head + envProject + `AWS_BEDROCK_BASE_URL = "${aiplatform}"\n`);
      expect(kimiProviderAuthed(await readProvider('p'))).toBe(false);

      // 有子表凭据键时它优先，不走 ADC
      writeConfig(head + envProject + 'GOOGLE_CLOUD_LOCATION = "us-central1"\nGOOGLE_API_KEY = "sk-table-probe"\n');
      const keyed = await readProvider('p');
      expect(keyed).toMatchObject({ hasEnvTableKey: true, hasAmbientAuth: false });
    });

    it('api_key / api_key_env / oauth 互斥、子表键与 oauth 同设：判为冲突，不算就绪', async () => {
      const oauthTable = '\n[providers.p.oauth]\nstorage = "file"\nkey = "oauth/kimi-code"\n';
      const conflicts: Array<[string, string]> = [
        ['api_key + oauth', `[providers.p]\ntype = "kimi"\napi_key = "sk-inline-probe"${oauthTable}`],
        [
          'api_key + api_key_env',
          `[providers.p]\ntype = "kimi"\napi_key = "sk-inline-probe"\napi_key_env = "${ENV_KEY}"\n`,
        ],
        ['api_key_env + oauth', `[providers.p]\ntype = "kimi"\napi_key_env = "${ENV_KEY}"${oauthTable}`],
        [
          '子表键 + oauth',
          `[providers.p]\ntype = "kimi"\n\n[providers.p.env]\nKIMI_API_KEY = "sk-table-probe"${oauthTable}`,
        ],
        [
          'api_key + 形状不合法的 oauth（上游只看 oauth 键是否在场）',
          '[providers.p]\ntype = "kimi"\napi_key = "sk-inline-probe"\n\n[providers.p.oauth]\nkey = "oauth/kimi-code"\n',
        ],
      ];
      process.env[ENV_KEY] = 'sk-env-probe';
      for (const [label, body] of conflicts) {
        writeConfig(body);
        const provider = await readProvider('p');
        expect(provider.conflict, label).toBe(true);
        expect(kimiProviderAuthed(provider), label).toBe(false);
      }

      // 空内联 key 不算声明：OAuth 登录写出的 api_key = "" 不构成冲突
      writeConfig(`[providers.p]\ntype = "kimi"\napi_key = ""${oauthTable}`);
      const oauthOnly = await readProvider('p');
      expect(oauthOnly).toMatchObject({ conflict: false, hasOAuth: true });
      expect(kimiProviderAuthed(oauthOnly)).toBe(true);
    });
  });

  describe('快照级凭据', () => {
    it('模型级 api_key / oauth：恰好其一、形状合法、且模型结构可用才让引擎就绪', async () => {
      const withProvider = (modelLines: string): string =>
        `[providers.p]\ntype = "kimi"\n\n[models.m]\nprovider = "p"\n${modelLines}\n`;

      writeConfig(withProvider('model = "x"\nmax_context_size = 1024\napi_key = "sk-model-probe"\n'));
      let snap = await readSnap();
      expect(snap.hasModelAuth).toBe(true);
      expect(kimiSnapshotAuthed(snap)).toBe(true);
      expect(JSON.stringify(snap)).not.toContain('sk-model-probe');

      writeConfig(
        withProvider('model = "x"\nmax_context_size = 1024\n\n[models.m.oauth]\nstorage = "file"\nkey = "oauth/kimi-code"\n'),
      );
      expect((await readSnap()).hasModelAuth).toBe(true);

      // 扁平模型：自带 base_url + protocol 即可（无 provider）
      writeConfig('[models.m]\nbase_url = "https://api.example.test/v1"\nprotocol = "openai"\nmodel = "x"\nmax_context_size = 1024\napi_key = "sk-model-probe"\n');
      expect((await readSnap()).hasModelAuth).toBe(true);

      // overrides 覆盖 base 的同名字段（上游 effectiveModelConfig）
      writeConfig(withProvider('model = "x"\napi_key = "sk-model-probe"\n\n[models.m.overrides]\nmax_context_size = 262144\n'));
      expect((await readSnap()).hasModelAuth).toBe(true);

      // default_provider 纯空白按上游视为未设 → 回落扁平模型分支
      writeConfig(
        'default_provider = "  "\n\n[models.m]\nbase_url = "https://api.example.test/v1"\nprotocol = "openai"\nmodel = "x"\nmax_context_size = 1024\napi_key = "sk-model-probe"\n',
      );
      expect((await readSnap()).hasModelAuth).toBe(true);

      // 两者同设是冲突；oauth 形状不合法也不算
      writeConfig(
        withProvider('model = "x"\nmax_context_size = 1024\napi_key = "sk-model-probe"\n\n[models.m.oauth]\nstorage = "file"\nkey = "oauth/kimi-code"\n'),
      );
      expect((await readSnap()).hasModelAuth).toBe(false);
      writeConfig(withProvider('model = "x"\nmax_context_size = 1024\n\n[models.m.oauth]\nkey = "oauth/kimi-code"\n'));
      expect((await readSnap()).hasModelAuth).toBe(false);

      // 结构不可用：归属的 provider 不存在 / 无归属又无 base_url / 缺模型名 / 上下文非正整数 / 协议不可解
      const unusable: Array<[string, string]> = [
        ['provider 不存在', '[models.m]\nprovider = "nope"\nmodel = "x"\nmax_context_size = 1024\napi_key = "sk-model-probe"\n'],
        [
          'provider 为空串（上游裸 ??：空串也是有效 id ⇒ provider-missing）',
          '[models.m]\nprovider = ""\nbase_url = "https://api.example.test/v1"\nprotocol = "openai"\nmodel = "x"\nmax_context_size = 1024\napi_key = "sk-model-probe"\n',
        ],
        ['无归属且无 base_url', '[models.m]\nmodel = "x"\nmax_context_size = 1024\napi_key = "sk-model-probe"\n'],
        ['缺模型名', withProvider('max_context_size = 1024\napi_key = "sk-model-probe"\n')],
        [
          'base 缺 model/name、只在 overrides 里给 name（上游不可覆盖 → unresolvable）',
          withProvider('max_context_size = 1024\napi_key = "sk-model-probe"\n\n[models.m.overrides]\nname = "x"\n'),
        ],
        [
          'base 缺 model/name、只在 overrides 里给 model（上游不可覆盖 → unresolvable）',
          withProvider('max_context_size = 1024\napi_key = "sk-model-probe"\n\n[models.m.overrides]\nmodel = "x"\n'),
        ],
        ['上下文非正整数', withProvider('model = "x"\nmax_context_size = 0\napi_key = "sk-model-probe"\n')],
        ['扁平模型未声明 protocol', '[models.m]\nbase_url = "https://api.example.test/v1"\nmodel = "x"\nmax_context_size = 1024\napi_key = "sk-model-probe"\n'],
        ['protocol 非法', withProvider('model = "x"\nmax_context_size = 1024\nprotocol = "openai_legacy"\napi_key = "sk-model-probe"\n')],
      ];
      for (const [label, body] of unusable) {
        writeConfig(body);
        const rejected = await readSnap();
        expect(rejected.hasModelAuth, label).toBe(false);
        expect(kimiSnapshotAuthed(rejected), label).toBe(false);
      }
    });

    it('KIMI_MODEL_* 零配置环境模型刻意不在本判断里半支持（无 config.toml 即不算就绪、不读环境变量）', async () => {
      process.env.KIMI_MODEL_NAME = 'probe-model';
      process.env.KIMI_MODEL_API_KEY = 'sk-envmodel-probe';
      const snap = await readKimiConfigAsync();
      expect(snap.exists).toBe(false);
      expect(kimiSnapshotAuthed(snap)).toBe(false);
      expect(JSON.stringify(snap)).not.toContain('sk-envmodel-probe');
    });
  });

  describe('不泄露与降级出口', () => {
    it('全形态快照只含布尔量：不出现任何密钥、变量名、oauth key / host', async () => {
      process.env[ENV_KEY] = 'sk-env-probe';
      process.env.KIMI_MODEL_NAME = 'probe-model';
      process.env.KIMI_MODEL_API_KEY = 'sk-envmodel-probe';
      writeConfig(
        'default_model = "m"\n\n' +
          `[providers.p]\ntype = "kimi"\napi_key = "sk-inline-probe"\napi_key_env = "${ENV_KEY}"\n\n` +
          '[providers.p.env]\nKIMI_API_KEY = "sk-table-probe"\n\n' +
          '[providers.p.oauth]\nstorage = "file"\nkey = "oauth/kimi-code-probe"\noauth_host = "https://oauth.example.test"\n\n' +
          '[models.m]\nprovider = "p"\nmodel = "x"\nmax_context_size = 1024\napi_key = "sk-model-probe"\n',
      );
      const snap = await readSnap();
      const serialized = JSON.stringify(snap);
      const forbidden = [
        'sk-inline-probe',
        'sk-env-probe',
        'sk-table-probe',
        'sk-model-probe',
        'sk-envmodel-probe',
        'oauth/kimi-code-probe',
        'oauth.example.test',
        ENV_KEY,
        'KIMI_API_KEY',
        'KIMI_MODEL_API_KEY',
        'KIMI_MODEL_NAME',
      ];
      for (const secret of forbidden) {
        expect(serialized, secret).not.toContain(secret);
      }
      expect(snap.providers[0]).toMatchObject({
        hasKey: true,
        hasEnvKey: true,
        hasEnvTableKey: false,
        hasOAuth: true,
        conflict: true,
      });
      expect(snap.hasModelAuth).toBe(true);
    });

    it('config.toml 非法 → snap.error 且 providers 为空、不算就绪', async () => {
      writeConfig('[broken\napi_key = ');
      const snap = await readKimiConfigAsync();
      expect(snap.exists).toBe(true);
      expect(snap.error).toMatch(/配置解析失败|Config parse failed/);
      expect(snap.providers).toEqual([]);
      expect(kimiSnapshotAuthed(snap)).toBe(false);
    });

    it('已知取舍：providers 段在上游整段 schema 失效时，本端仍可能报 ready（不复制 schema 校验）', async () => {
      // providers.a 的 oauth 缺 storage → 上游 buildValidated 丢弃整个 providers 段；本端逐条解析，
      // providers.b 的内联 key 仍让它就绪。坏配置由引擎自己报 CONFIG_INVALID，这里只钉住当前行为。
      writeConfig(
        '[providers.a]\ntype = "kimi"\n\n[providers.a.oauth]\nkey = "oauth/kimi-code"\n\n' +
          '[providers.b]\ntype = "kimi"\napi_key = "sk-inline-probe"\n',
      );
      const snap = await readSnap();
      expect(snap.providers[0]!.hasOAuth).toBe(false);
      expect(kimiSnapshotAuthed(snap)).toBe(true);
    });
  });
});
