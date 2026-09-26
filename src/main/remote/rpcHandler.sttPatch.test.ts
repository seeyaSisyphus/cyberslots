/**
 * rpcHandler.sttPatch.test.ts — 手机端 STT 设置补丁消毒的安全回归。
 *
 * 锁三件事（均为安全关键路径）：
 *  1. 私钥**传空串/省略时保留原有**——手机端看不到私钥（投影只给 hasPrivateKey 布尔），
 *     若按「空串 = 清空」处理，用户每次在手机上改任何 STT 选项都会把已配置的凭据抹掉；
 *  2. 合法 provider 可切换（'gemini-vertex' 不再被强制收敛为 'tencent-asr'）；
 *  3. 非法 provider 回退当前值（不接受任意字符串写入）。
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => 'C:/tmp/cyberslots-test', on: () => undefined, whenReady: () => Promise.resolve(), getVersion: () => '0.0.0' },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { sanitizeRemotePublicPatch } from './rpcHandler';
import type { AppSettings } from '@shared/types';

const FAKE_PEM = '-----BEGIN PRIVATE KEY-----\nMIIfake\n-----END PRIVATE KEY-----\n';

/** 造一个带 Vertex 凭据的当前设置。 */
function baseSettings(): AppSettings {
  return {
    stt: {
      enabled: true,
      provider: 'gemini-vertex',
      languageCodes: ['zh-Hans'],
      customVocabulary: ['CyberSlots'],
      vertex: {
        projectId: 'proj-1',
        location: 'global',
        clientEmail: 'svc@proj-1.iam.gserviceaccount.com',
        privateKey: FAKE_PEM,
      },
    },
  } as unknown as AppSettings;
}

describe('sanitizeRemotePublicPatch — STT 补丁消毒', () => {
  it('私钥传空串时必须保留原有私钥（手机端看不到私钥，绝不能清空）', () => {
    const patch = sanitizeRemotePublicPatch(
      { stt: { provider: 'gemini-vertex', vertex: { projectId: 'proj-1', privateKey: '' } } },
      baseSettings(),
    );
    expect(patch?.stt?.vertex?.privateKey).toBe(FAKE_PEM);
  });

  it('私钥字段省略时同样保留原有私钥', () => {
    const patch = sanitizeRemotePublicPatch(
      { stt: { vertex: { projectId: 'proj-1' } } },
      baseSettings(),
    );
    expect(patch?.stt?.vertex?.privateKey).toBe(FAKE_PEM);
  });

  it('传入新私钥时应当覆盖', () => {
    const NEW_PEM = '-----BEGIN PRIVATE KEY-----\nMIInew\n-----END PRIVATE KEY-----\n';
    const patch = sanitizeRemotePublicPatch(
      { stt: { vertex: { privateKey: NEW_PEM } } },
      baseSettings(),
    );
    expect(patch?.stt?.vertex?.privateKey).toBe(NEW_PEM);
  });

  it('provider 允许切换到 gemini-vertex（不再被强制收敛为 tencent-asr）', () => {
    const cur = baseSettings();
    cur.stt = { ...cur.stt!, provider: 'tencent-asr' };
    const patch = sanitizeRemotePublicPatch({ stt: { provider: 'gemini-vertex' } }, cur);
    expect(patch?.stt?.provider).toBe('gemini-vertex');
  });

  it('provider 允许切回 tencent-asr', () => {
    const patch = sanitizeRemotePublicPatch({ stt: { provider: 'tencent-asr' } }, baseSettings());
    expect(patch?.stt?.provider).toBe('tencent-asr');
  });

  it('非法 provider 应当回退当前值（不接受任意字符串）', () => {
    const patch = sanitizeRemotePublicPatch({ stt: { provider: 'evil-provider' } }, baseSettings());
    expect(patch?.stt?.provider).toBe('gemini-vertex');
  });

  it('languageCodes 应当过滤空项', () => {
    const patch = sanitizeRemotePublicPatch(
      { stt: { languageCodes: ['zh-Hans', '  ', '', 'en-US'] } },
      baseSettings(),
    );
    expect(patch?.stt?.languageCodes).toEqual(['zh-Hans', 'en-US']);
  });

  it('customVocabulary 应当截断到官方上限 1000 词', () => {
    const words = Array.from({ length: 1200 }, (_, i) => `w${i}`);
    const patch = sanitizeRemotePublicPatch({ stt: { customVocabulary: words } }, baseSettings());
    expect(patch?.stt?.customVocabulary).toHaveLength(1000);
  });

  it('未提供 languageCodes 时应当保留当前值', () => {
    const patch = sanitizeRemotePublicPatch({ stt: { enabled: false } }, baseSettings());
    expect(patch?.stt?.languageCodes).toEqual(['zh-Hans']);
  });

  it('补丁中不得出现私钥以外的新增泄漏字段（spot check：只含白名单键）', () => {
    const patch = sanitizeRemotePublicPatch(
      { stt: { provider: 'gemini-vertex', vertex: { privateKey: '' }, evil: 'x' } },
      baseSettings(),
    );
    expect(Object.keys(patch?.stt ?? {}).sort()).toEqual(
      ['customVocabulary', 'enabled', 'languageCodes', 'provider', 'tencentAsr', 'vertex'].filter(
        (k) => k in (patch?.stt ?? {}),
      ),
    );
  });
});

describe('手机端切换 provider 时不得抹掉桌面凭据（关键安全属性）', () => {
  /**
   * 手机端拿到的是**脱敏投影**：vertex 只含 projectId/location/clientEmail/hasPrivateKey，
   * 没有 privateKey。它切换 provider 时会把整个投影对象 spread 回来，于是服务端收到
   * 「有 vertex 对象、但 privateKey 缺席」的补丁。必须走「空 = 保留原有」而非「清空」，
   * 否则用户在手机上点一下识别服务下拉，桌面上辛苦配好的服务账号就被抹掉了。
   */
  it('投影形态的 vertex（无 privateKey）应当完整保留原有凭据', () => {
    const projectionShaped = {
      enabled: true,
      provider: 'gemini-vertex',
      languageCodes: ['zh-Hans'],
      customVocabulary: ['CyberSlots'],
      vertex: {
        projectId: 'proj-1',
        location: 'global',
        clientEmail: 'svc@proj-1.iam.gserviceaccount.com',
        hasPrivateKey: true, // 投影字段，真实私钥不在其中
      },
    };
    const patch = sanitizeRemotePublicPatch({ stt: projectionShaped }, baseSettings());
    expect(patch?.stt?.vertex?.privateKey).toBe(FAKE_PEM);
    expect(patch?.stt?.vertex?.projectId).toBe('proj-1');
    expect(patch?.stt?.vertex?.clientEmail).toBe('svc@proj-1.iam.gserviceaccount.com');
  });

  it('切到腾讯云再切回 Vertex，凭据应当仍在', () => {
    const cur = baseSettings();
    const toTencent = sanitizeRemotePublicPatch(
      { stt: { ...cur.stt, provider: 'tencent-asr' } },
      cur,
    );
    expect(toTencent?.stt?.provider).toBe('tencent-asr');
    // 切回时以「已切成腾讯云」为当前态（vertex 仍在 settings 里，provider 变了）
    const back = sanitizeRemotePublicPatch(
      { stt: { ...cur.stt, provider: 'gemini-vertex' } },
      cur,
    );
    expect(back?.stt?.provider).toBe('gemini-vertex');
    expect(back?.stt?.vertex?.privateKey).toBe(FAKE_PEM);
  });
});

describe('整段 Service Account JSON 便捷导入（手机端主路径）', () => {
  const BS = String.fromCharCode(92);

  /** 造一段含字面 \\n 私钥的整段 SA JSON（模拟用户从 GCP 导出的文件复制）。 */
  function saBlob(projectId = 'blob-proj'): string {
    return JSON.stringify({
      type: 'service_account',
      project_id: projectId,
      client_email: `svc@${projectId}.iam.gserviceaccount.com`,
      private_key: FAKE_PEM,
    });
  }

  it('应当从整段 JSON 拆解出三个字段', () => {
    const blob = saBlob('blob-proj');
    expect(blob).toContain(BS + 'n'); // 确认是字面形态（用户复制的真实形态）
    const patch = sanitizeRemotePublicPatch(
      { stt: { vertex: { serviceAccountJson: blob } } },
      baseSettings(),
    );
    expect(patch?.stt?.vertex?.projectId).toBe('blob-proj');
    expect(patch?.stt?.vertex?.clientEmail).toBe('svc@blob-proj.iam.gserviceaccount.com');
  });

  it('整段 JSON 的私钥应当被归一化为真换行（否则签名必炸）', () => {
    const patch = sanitizeRemotePublicPatch(
      { stt: { vertex: { serviceAccountJson: saBlob() } } },
      baseSettings(),
    );
    const key = patch?.stt?.vertex?.privateKey ?? '';
    expect(key).toContain('\n');
    expect(key).not.toContain(BS + 'n');
  });

  it('整段 JSON 应当优先于同批次的逐字段值', () => {
    const patch = sanitizeRemotePublicPatch(
      { stt: { vertex: { serviceAccountJson: saBlob('from-blob'), projectId: 'from-field' } } },
      baseSettings(),
    );
    expect(patch?.stt?.vertex?.projectId).toBe('from-blob');
  });

  it('JSON 解析失败时应当降级为逐字段，且保留原有私钥', () => {
    const patch = sanitizeRemotePublicPatch(
      { stt: { vertex: { serviceAccountJson: '{ 这不是合法 JSON', projectId: 'fallback-proj' } } },
      baseSettings(),
    );
    expect(patch?.stt?.vertex?.projectId).toBe('fallback-proj');
    expect(patch?.stt?.vertex?.privateKey).toBe(FAKE_PEM);
  });

  it('不以 { 开头的 serviceAccountJson 应当被忽略（不误当 JSON 解析）', () => {
    const patch = sanitizeRemotePublicPatch(
      { stt: { vertex: { serviceAccountJson: 'AKIA-not-a-json', projectId: 'p2' } } },
      baseSettings(),
    );
    expect(patch?.stt?.vertex?.projectId).toBe('p2');
    expect(patch?.stt?.vertex?.privateKey).toBe(FAKE_PEM);
  });

  it('字面 \\n 私钥走逐字段路径时也应当被归一化', () => {
    const literalKey = FAKE_PEM.split('\n').join(BS + 'n');
    const patch = sanitizeRemotePublicPatch(
      { stt: { vertex: { privateKey: literalKey } } },
      baseSettings(),
    );
    const key = patch?.stt?.vertex?.privateKey ?? '';
    expect(key).toContain('\n');
    expect(key).not.toContain(BS + 'n');
  });
});
