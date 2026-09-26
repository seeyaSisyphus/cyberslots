/**
 * settings.sttVertex.test.ts — 桌面 sanitizeSTTSettings 的 Vertex 凭据消毒回归。
 *
 * 锁三件事：
 *  1. **字面 `\n` 私钥必须被归一化**——桌面设置页粘贴整段 SA JSON 时，用户拿到的
 *     是 JSON 源文本里的字面两字符，不还原则能过 `includes` 校验入库、但每次签名
 *     必炸（`error:1E08010C:DECODER routines::unsupported`，已实测）。这是与手机 RPC
 *     路径同款的缺口，两端都必须堵。
 *  2. 整段 SA JSON 导入优先于逐字段。
 *  3. 三字段不齐备时整体丢弃（不写半套配置导致运行期才报错）。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('electron', () => ({
  app: { getPath: () => 'C:/tmp/cyberslots-test', on: () => undefined, whenReady: () => Promise.resolve() },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { SettingsStore } from './settings';

const BS = String.fromCharCode(92);

/** 造一对临时 RSA 私钥（测试专用，非真实凭据）。 */
function makeKey(): string {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return privateKey;
}

const TEST_KEY = makeKey();

/**
 * 每个用例独立临时目录。
 *
 * SettingsStore.set 会**真写盘**；若共用固定目录，后一个用例的 get() 会读到前一个
 * 用例落盘的 stt（与「测试套件跨用例泄漏」同类）。当前断言恰好只看本次 patch 字段
 * 所以看起来绿，但一旦写入路径带上 current 兜底，污染目录下就会假红——同一份代码
 * 在干净 CI 绿、在开发机红，是最难排查的失败形态。
 */
let dir: string;
let dirSeq = 0;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), `cs-stt-${++dirSeq}-`));
});

function newStore(): SettingsStore {
  return new SettingsStore(dir);
}

/** 通过 store 的 set() 走完整 sanitize 链路，再读回。 */
function setAndRead(stt: unknown): Record<string, unknown> | undefined {
  const store = newStore();
  store.set({ stt } as never);
  return store.get().stt?.vertex as Record<string, unknown> | undefined;
}

function cleanup(): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响断言 */
  }
}

describe('桌面 STT Vertex 凭据消毒', () => {
  it('字面 \\n 私钥应当被归一化为真换行（否则签名必炸）', () => {
    const literalKey = TEST_KEY.split('\n').join(BS + 'n');
    expect(literalKey).toContain(BS + 'n'); // 确认构造出字面形态
    const vertex = setAndRead({
      enabled: true,
      provider: 'gemini-vertex',
      vertex: { projectId: 'p', clientEmail: 'a@b.c', privateKey: literalKey },
    });
    const key = String(vertex?.privateKey ?? '');
    expect(key).toContain('\n');
    expect(key).not.toContain(BS + 'n');
  });

  it('已是真换行的私钥应当原样保留', () => {
    const vertex = setAndRead({
      enabled: true,
      provider: 'gemini-vertex',
      vertex: { projectId: 'p', clientEmail: 'a@b.c', privateKey: TEST_KEY },
    });
    expect(String(vertex?.privateKey ?? '')).toContain('BEGIN PRIVATE KEY');
  });

  it('整段 SA JSON 应当拆解出三字段', () => {
    const blob = JSON.stringify({
      type: 'service_account',
      project_id: 'blob-proj',
      client_email: 'svc@blob-proj.iam.gserviceaccount.com',
      private_key: TEST_KEY,
    });
    const vertex = setAndRead({
      enabled: true,
      provider: 'gemini-vertex',
      vertex: { serviceAccountJson: blob },
    });
    expect(vertex?.projectId).toBe('blob-proj');
    expect(vertex?.clientEmail).toBe('svc@blob-proj.iam.gserviceaccount.com');
    expect(String(vertex?.privateKey ?? '')).toContain('BEGIN PRIVATE KEY');
  });

  it('整段 SA JSON 应当优先于同批次逐字段', () => {
    const blob = JSON.stringify({
      type: 'service_account',
      project_id: 'from-blob',
      client_email: 'a@blob.c',
      private_key: TEST_KEY,
    });
    const vertex = setAndRead({
      enabled: true,
      provider: 'gemini-vertex',
      vertex: { serviceAccountJson: blob, projectId: 'from-field' },
    });
    expect(vertex?.projectId).toBe('from-blob');
  });

  it('三字段不齐备时应当整体丢弃（不写半套配置）', () => {
    const vertex = setAndRead({
      enabled: true,
      provider: 'gemini-vertex',
      vertex: { projectId: 'p' }, // 缺 clientEmail 与 privateKey
    });
    expect(vertex).toBeUndefined();
  });

  it('私钥非法（无 PRIVATE KEY 字样）时应当整体丢弃', () => {
    const vertex = setAndRead({
      enabled: true,
      provider: 'gemini-vertex',
      vertex: { projectId: 'p', clientEmail: 'a@b.c', privateKey: 'not-a-key' },
    });
    expect(vertex).toBeUndefined();
  });

  it('location 应当归一化为小写', () => {
    const withLoc = setAndRead({
      enabled: true,
      provider: 'gemini-vertex',
      vertex: { projectId: 'p', clientEmail: 'a@b.c', privateKey: TEST_KEY, location: '  US-Central1 ' },
    });
    expect(withLoc?.location).toBe('us-central1');
  });

  it('首次配置未给 location 时应当缺省为 global', () => {
    // 必须是干净目录：写入路径带 current 兜底后，复用同目录会把上一次的 location 回落过来
    const noLoc = setAndRead({
      enabled: true,
      provider: 'gemini-vertex',
      vertex: { projectId: 'p', clientEmail: 'a@b.c', privateKey: TEST_KEY },
    });
    expect(noLoc?.location).toBe('global');
  });

  it('provider 应当保留 gemini-vertex（不被强制收敛为腾讯云）', () => {
    const store = newStore();
    store.set({
      stt: { enabled: true, provider: 'gemini-vertex' },
    } as never);
    expect(store.get().stt?.provider).toBe('gemini-vertex');
  });

  it('非法 provider 应当回退默认腾讯云', () => {
    const store = newStore();
    store.set({ stt: { enabled: true, provider: 'bogus' } } as never);
    expect(store.get().stt?.provider).toBe('tencent-asr');
  });
});

/**
 * 写入路径的 current 兜底（M-1 回归）。
 *
 * 桌面 `set()` 与手机 RPC 是两条写入路径，共用同一 sanitize。若写入路径不传 current，
 * 「清空单个字段」会被判成「三字段不齐」→ 整套凭据连同私钥被静默删除，用户重输也救不回来。
 * 这两条锁住该属性；反例自检：去掉 set() 处的 current 实参即变红。
 */
describe('桌面写入路径必须保留原有 Vertex 凭据', () => {
  /** 预置一套完整凭据，返回该 store。 */
  function withConfiguredVertex(): SettingsStore {
    const store = newStore();
    store.set({
      stt: {
        enabled: true,
        provider: 'gemini-vertex',
        vertex: { projectId: 'proj-1', clientEmail: 'svc@proj-1.iam.gserviceaccount.com', privateKey: TEST_KEY },
      },
    } as never);
    return store;
  }

  it('清空 projectId（全选删除准备重输）应当保留私钥与邮箱', () => {
    const store = withConfiguredVertex();
    store.set({
      stt: {
        enabled: true,
        provider: 'gemini-vertex',
        vertex: { ...store.get().stt?.vertex, projectId: '' },
      },
    } as never);
    const v = store.get().stt?.vertex;
    expect(v?.privateKey).toContain('PRIVATE KEY');
    expect(v?.clientEmail).toBe('svc@proj-1.iam.gserviceaccount.com');
    expect(v?.projectId).toBe('proj-1'); // 回落到原值
  });

  it('粘贴非法私钥应当保留原私钥', () => {
    const store = withConfiguredVertex();
    store.set({
      stt: {
        enabled: true,
        provider: 'gemini-vertex',
        vertex: { ...store.get().stt?.vertex, privateKey: 'not-a-pem' },
      },
    } as never);
    expect(store.get().stt?.vertex?.privateKey).toContain('PRIVATE KEY');
  });

  it('清空 clientEmail 应当保留私钥与 projectId', () => {
    const store = withConfiguredVertex();
    store.set({
      stt: {
        enabled: true,
        provider: 'gemini-vertex',
        vertex: { ...store.get().stt?.vertex, clientEmail: '' },
      },
    } as never);
    const v = store.get().stt?.vertex;
    expect(v?.privateKey).toContain('PRIVATE KEY');
    expect(v?.projectId).toBe('proj-1');
  });

  it('加载期（无 current）仍应丢弃不完整凭据——消毒语义不变', () => {
    const store = newStore();
    // 首次写入即不完整：没有 current 可回落，应当整体丢弃
    store.set({
      stt: { enabled: true, provider: 'gemini-vertex', vertex: { projectId: 'only-project' } },
    } as never);
    expect(store.get().stt?.vertex).toBeUndefined();
  });
});
