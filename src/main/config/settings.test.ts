/**
 * settings 单测：onboardingCompleted 首启引导标记的迁移/消毒（04-48）——
 * 新装默认 false、老配置缺字段回填 false（老用户由渲染层「无会话」判定兜住，
 * 不会误弹）、已存 true 保留、非法值回退、set() 通道写入并落盘。
 */

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => join(tmpdir(), 'cyberslots-settings-test') },
}));

import { SettingsStore } from './settings';
import { SCHEMA_VERSION } from './schemaVersion';

const dirs: string[] = [];

/** 建临时 userData 目录并可选预写 settings.json（raw=undefined 模拟新装）。 */
function storeWith(raw: unknown): SettingsStore {
  const dir = mkdtempSync(join(tmpdir(), 'cyberslots-settings-'));
  dirs.push(dir);
  if (raw !== undefined) writeFileSync(join(dir, 'settings.json'), JSON.stringify(raw), 'utf8');
  return new SettingsStore(dir);
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  rmSync(join(tmpdir(), 'cyberslots-settings-test'), { recursive: true, force: true });
});

/** 预写 settings.json 的临时目录（同一目录可重复构造实例验证幂等）。 */
function rawDir(raw: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'cyberslots-settings-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'settings.json'), JSON.stringify(raw), 'utf8');
  return dir;
}

describe('全新安装默认值（语言 / 主题）', () => {
  it('新装（无 settings.json）默认英文 + 深色', () => {
    const s = storeWith(undefined).get();
    expect(s.language).toBe('en');
    expect(s.themeMode).toBe('dark');
  });

  it('老配置已存语言 / 主题原样保留（只改默认，不覆盖存量）', () => {
    expect(storeWith({ language: 'zh' }).get().language).toBe('zh');
    expect(storeWith({ language: 'en' }).get().language).toBe('en');
    expect(storeWith({ themeMode: 'light' }).get().themeMode).toBe('light');
    expect(storeWith({ themeMode: 'white' }).get().themeMode).toBe('white');
  });

  it('legacy `theme` 字段的显式 light 不被新默认翻成 dark', () => {
    expect(storeWith({ theme: 'light' }).get().themeMode).toBe('light');
    expect(storeWith({ theme: 'dark' }).get().themeMode).toBe('dark');
  });
});

describe('engineDefaults 按引擎合并（跨端写入互不洗掉）', () => {
  it('部分表写入只改目标引擎，其它引擎默认值原样保留', () => {
    const store = storeWith({
      engineDefaults: { codex: { modelId: 'gpt-5', effort: 'high' }, kimi: { modelId: 'k3' } },
    });
    const next = store.set({ engineDefaults: { codex: { effort: 'low' } } });
    expect(next.engineDefaults).toEqual({
      codex: { modelId: 'gpt-5', effort: 'low' },
      kimi: { modelId: 'k3' },
    });
  });

  it("'' / null = 清除该字段（手机端「跟随引擎默认」语义），清空后条目整条移除", () => {
    const store = storeWith({ engineDefaults: { codex: { modelId: 'gpt-5', effort: 'high' } } });
    expect(store.set({ engineDefaults: { codex: { modelId: '' } } }).engineDefaults).toEqual({
      codex: { effort: 'high' },
    });
    // null 只会来自远程 wire（JSON null）：类型层不允许，测试按原始载荷模拟
    const wireClear = { engineDefaults: { codex: { effort: null } } } as unknown as Parameters<SettingsStore['set']>[0];
    expect(store.set(wireClear).engineDefaults).toBeUndefined();
  });

  it('清空落盘后新实例重读一致（不留空对象）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cyberslots-settings-'));
    dirs.push(dir);
    const store = new SettingsStore(dir);
    store.set({ engineDefaults: { codex: { modelId: 'gpt-5' } } });
    store.set({ engineDefaults: { codex: { modelId: '' } } });
    expect(new SettingsStore(dir).get().engineDefaults).toBeUndefined();
  });
});

describe('onboardingCompleted 迁移与消毒', () => {
  it('新装（无 settings.json）默认 false', () => {
    expect(storeWith(undefined).get().onboardingCompleted).toBe(false);
  });

  it('老配置缺字段 → 回填 false 且不丢既有字段', () => {
    const s = storeWith({ themeMode: 'dark', language: 'en' }).get();
    expect(s.onboardingCompleted).toBe(false);
    expect(s.themeMode).toBe('dark');
    expect(s.language).toBe('en');
  });

  it('已存 true 保留', () => {
    expect(storeWith({ onboardingCompleted: true }).get().onboardingCompleted).toBe(true);
  });

  it('非法值（非布尔）回退 false', () => {
    expect(storeWith({ onboardingCompleted: 'yes' }).get().onboardingCompleted).toBe(false);
  });

  it('set() 写入并持久化（新实例重读同目录可见）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cyberslots-settings-'));
    dirs.push(dir);
    const store = new SettingsStore(dir);
    const next = store.set({ onboardingCompleted: true });
    expect(next.onboardingCompleted).toBe(true);
    expect(new SettingsStore(dir).get().onboardingCompleted).toBe(true);
  });
});

describe('已退役 motionPack 字段兼容与清理', () => {
  it('老配置残留 motionPack 在 get() 时忽略不回传、set() 透传时剔除且不落盘', () => {
    const dir = rawDir({ themeMode: 'dark', motionPack: 'calm' });
    const store = new SettingsStore(dir);
    const loaded = store.get() as unknown as Record<string, unknown>;
    expect('motionPack' in loaded).toBe(false);
    expect(loaded.themeMode).toBe('dark');

    const wireLegacy = { themeMode: 'light', motionPack: 'off' } as unknown as Parameters<SettingsStore['set']>[0];
    const next = store.set(wireLegacy) as unknown as Record<string, unknown>;
    expect('motionPack' in next).toBe(false);
    const disk = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as Record<string, unknown>;
    expect('motionPack' in disk).toBe(false);
  });
});


describe('browserUse.devtoolsWhitelist 消毒', () => {
  it('新装与老配置缺字段 → 默认空数组', () => {
    expect(storeWith(undefined).get().browserUse.devtoolsWhitelist).toEqual([]);
    expect(storeWith({ browserUse: { enabled: true } }).get().browserUse.devtoolsWhitelist).toEqual([]);
  });

  it('合法条目 trim + 小写保留；非法条目（非字符串/空串）丢弃', () => {
    const s = storeWith({
      browserUse: { enabled: true, mode: 'builtin', devtoolsWhitelist: ['Example.COM ', ' *.Foo.Bar', '', 42, null] },
    }).get();
    expect(s.browserUse.devtoolsWhitelist).toEqual(['example.com', '*.foo.bar']);
  });
});

describe('browser.pageNotifications 消毒', () => {
  it('新装与老配置缺字段 → 默认 true（默认抓取网页通知）', () => {
    expect(storeWith(undefined).get().browser.pageNotifications).toBe(true);
    expect(storeWith({ browser: { tabLimit: 5 } }).get().browser.pageNotifications).toBe(true);
  });

  it('显式 false 保留；非法值回落默认 true', () => {
    expect(storeWith({ browser: { pageNotifications: false } }).get().browser.pageNotifications).toBe(false);
    expect(storeWith({ browser: { pageNotifications: 'no' } }).get().browser.pageNotifications).toBe(true);
    expect(storeWith({ browser: { pageNotifications: 1 } }).get().browser.pageNotifications).toBe(true);
  });
});

describe('browser.restoreTabs 消毒', () => {
  it('新装与老配置缺字段 → 默认 true（默认恢复上次页签）', () => {
    expect(storeWith(undefined).get().browser.restoreTabs).toBe(true);
    expect(storeWith({ browser: { tabLimit: 5 } }).get().browser.restoreTabs).toBe(true);
  });

  it('显式 false 保留；非法值回落默认 true', () => {
    expect(storeWith({ browser: { restoreTabs: false } }).get().browser.restoreTabs).toBe(false);
    expect(storeWith({ browser: { restoreTabs: 'no' } }).get().browser.restoreTabs).toBe(true);
    expect(storeWith({ browser: { restoreTabs: 0 } }).get().browser.restoreTabs).toBe(true);
  });
});

describe('browser.tabLimit 默认值与范围消毒', () => {
  it('新装与缺字段默认 20；允许 1..50，越界钳制', () => {
    expect(storeWith(undefined).get().browser.tabLimit).toBe(20);
    expect(storeWith({ browser: {} }).get().browser.tabLimit).toBe(20);
    expect(storeWith({ browser: { tabLimit: 35 } }).get().browser.tabLimit).toBe(35);
    expect(storeWith({ browser: { tabLimit: 0 } }).get().browser.tabLimit).toBe(1);
    expect(storeWith({ browser: { tabLimit: 99 } }).get().browser.tabLimit).toBe(50);
  });
});

describe('subagentRoles 消毒与默认', () => {
  it('新装默认空表（零配置零入口）', () => {
    expect(storeWith(undefined).get().subagentRoles).toEqual({});
  });

  it('合法 claude 角色保留，inherit 不落 model 字段以外的杂质', () => {
    const s = storeWith({
      subagentRoles: {
        claude: [
          { slug: 'explorer', displayName: '深度探索', description: '只读探索', prompt: 'p', tools: ['Read', 'Grep'], model: 'haiku' },
          { slug: 'reviewer', displayName: '审查', description: '审查 diff', prompt: 'p', model: 'inherit' },
        ],
      },
    }).get();
    expect(s.subagentRoles.claude).toHaveLength(2);
    expect(s.subagentRoles.claude?.[0]?.model).toBe('haiku');
    expect(s.subagentRoles.claude?.[1]?.model).toBe('inherit');
  });

  it('非法 slug / 重复 / 空字段 / 非法模型逐条丢弃', () => {
    const s = storeWith({
      subagentRoles: {
        claude: [
          { slug: 'Bad', displayName: 'x', description: 'x', prompt: 'x', model: 'inherit' },
          { slug: 'a', displayName: 'x', description: 'x', prompt: 'x', model: 'default' },
          { slug: 'b', displayName: ' ', description: 'x', prompt: 'x', model: 'inherit' },
          { slug: 'b', displayName: 'b', description: 'x', prompt: 'x', model: 'inherit' },
          { slug: 'ok', displayName: 'ok', description: 'x', prompt: 'x', model: 'claude-fable-5' },
        ],
      },
    }).get();
    expect(s.subagentRoles.claude?.map((r) => r.slug)).toEqual(['b', 'ok']);
    expect(s.subagentRoles.claude?.[1]?.model).toBe('claude-fable-5');
  });

  it('set() 全删光可持久化且不回填默认', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cyberslots-settings-'));
    dirs.push(dir);
    const store = new SettingsStore(dir);
    store.set({ subagentRoles: { claude: [{ slug: 'x', displayName: 'x', description: 'x', prompt: 'x', model: 'inherit' }] } });
    store.set({ subagentRoles: { claude: [] } });
    expect(store.get().subagentRoles).toEqual({});
    expect(new SettingsStore(dir).get().subagentRoles).toEqual({});
  });
});

describe('kimiSubagentModel 消毒', () => {
  it('合法统一模型保留', () => {
    expect(storeWith({ kimiSubagentModel: { model: 'kimi-k2', force: true } }).get().kimiSubagentModel).toEqual({ model: 'kimi-k2', force: true });
  });
  it('inherit 也保留（表示未启用）', () => {
    expect(storeWith({ kimiSubagentModel: { model: 'inherit', force: false } }).get().kimiSubagentModel).toEqual({ model: 'inherit', force: false });
  });
  it('非法模型/结构丢弃', () => {
    // 注意：`'bad model'`（含空格）**不再是非法值** —— kimi 的值是用户自定义别名，
    // 空格合法（真别名 `GLM 5.3` / `Kimi K3`）。旧用例曾断言它被拒，那正是本事故的
    // 错误契约本身，故改判为「收」，非法判据换成控制字符（见下方专测）。
    expect(storeWith({ kimiSubagentModel: { model: 'bad\nmodel', force: true } }).get().kimiSubagentModel).toBeUndefined();
    expect(storeWith({ kimiSubagentModel: 'k3' }).get().kimiSubagentModel).toBeUndefined();
  });

  /** 2026-10-04「手机端设置 kimi 子代理模型显示设置失败」根治回归。
   *
   *  kimi 的值是 config.toml 的 `[models.<alias>]` **用户别名**，实测含空格与斜杠。
   *  这里曾手写第二份正则（只收 `[A-Za-z0-9._:-]`），与 UI 候选项（引擎目录原样铺出）
   *  口径分叉：手机端点 `wb/deepseek-flash` → RPC `settings.update` → 本函数判非法
   *  → 返回 null → `-32602 invalid_params` → 用户看到「设置保存失败」。
   *
   *  下面这些别名是**用户机器上真实存在**的，必须收；控制字符仍必须拒。 */
  it('真别名（含空格/斜杠/冒号分段）必须收 —— 与 UI 候选项同源，不得再有第二份正则', () => {
    for (const model of ['k3', 'k3-256k', 'm3', 'wb/deepseek-flash', 'wb/g:deepseek-flash', 'GLM 5.3', 'Kimi K3']) {
      const store = storeWith({ kimiSubagentModel: { model, force: false } });
      expect(store.get().kimiSubagentModel, `alias ${JSON.stringify(model)} must survive sanitize`).toEqual({ model, force: false });
    }
  });

  it('写入通道（set）同样放行真别名 —— 手机 RPC 走的就是这条', () => {
    const store = storeWith(undefined);
    expect(store.set({ kimiSubagentModel: { model: 'wb/deepseek-flash', force: true } }).kimiSubagentModel)
      .toEqual({ model: 'wb/deepseek-flash', force: true });
    expect(store.set({ kimiSubagentModel: { model: 'GLM 5.3', force: false } }).kimiSubagentModel)
      .toEqual({ model: 'GLM 5.3', force: false });
  });

  it('控制字符（换行/制表/NUL）仍被拒 —— 真别名放行不等于不设防', () => {
    for (const model of ['bad\nmodel', 'bad\tmodel', 'x\u0000y']) {
      expect(storeWith({ kimiSubagentModel: { model, force: true } }).get().kimiSubagentModel).toBeUndefined();
    }
  });
});

describe('controlGlow 屏幕边缘发光范围消毒', () => {
  it('新装默认 computer（仅桌面控制时亮）', () => {
    expect(storeWith(undefined).get().controlGlow).toBe('computer');
  });

  it('老配置缺字段 → 回填 computer 且不丢既有字段', () => {
    const s = storeWith({ computerUse: true, computerUseMode: 'background' }).get();
    expect(s.controlGlow).toBe('computer');
    expect(s.computerUse).toBe(true);
    expect(s.computerUseMode).toBe('background');
  });

  it('合法值 off / browser / computer / both 原样保留（both 不再被消毒成默认档）', () => {
    for (const scope of ['off', 'browser', 'computer', 'both'] as const) {
      expect(storeWith({ controlGlow: scope }).get().controlGlow).toBe(scope);
    }
  });

  it('非法值回退 computer', () => {
    expect(storeWith({ controlGlow: 'screen' }).get().controlGlow).toBe('computer');
    expect(storeWith({ controlGlow: true }).get().controlGlow).toBe('computer');
  });

  it('set() 写入并持久化（新实例重读同目录可见）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cyberslots-settings-'));
    dirs.push(dir);
    const store = new SettingsStore(dir);
    expect(store.set({ controlGlow: 'computer' }).controlGlow).toBe('computer');
    expect(new SettingsStore(dir).get().controlGlow).toBe('computer');
    store.set({ controlGlow: 'off' });
    expect(new SettingsStore(dir).get().controlGlow).toBe('off');
  });
});

// ---------------------------------------------------------------------------
// 远程身份分离 + 损坏留证（2026-09-15 磁盘写满截断 settings.json 事故复盘修复）
// ---------------------------------------------------------------------------

const REMOTE_HOST_ID = 'b1ee489f-60a4-4670-82ef-2f341d21f032';
const REMOTE_SECRET = 'x'.repeat(64);
const REMOTE_DEVICE = {
  deviceId: 'a1ee489f-60a4-4670-82ef-2f341d21f032',
  deviceName: 'Phone',
  tokenHash: 'f'.repeat(64),
  pairedAt: 1726000000000,
  lastSeenAt: 1726000000000,
};

function legacyRemoteSettings(): Record<string, unknown> {
  return {
    remote: {
      enabled: true,
      relayUrl: 'wss://relay.example.com/ws',
      hostId: REMOTE_HOST_ID,
      hostSecretEncrypted: REMOTE_SECRET,
      devices: [REMOTE_DEVICE],
      deviceTrustHours: 168,
    },
  };
}

describe('远程身份分离（remote-identity.json）', () => {
  it('旧版 settings.json 内的身份字段迁移到身份文件，并从 settings.json 剥离', () => {
    const store = storeWith(legacyRemoteSettings());

    const remote = store.get().remote;
    // 读取视图不变：身份字段照常合并返回
    expect(remote?.hostId).toBe(REMOTE_HOST_ID);
    expect(remote?.hostSecretEncrypted).toBe(REMOTE_SECRET);
    expect(remote?.devices).toHaveLength(1);
    expect(remote?.relayUrl).toBe('wss://relay.example.com/ws');

    // 身份权威源已落独立文件
    const dir = dirs[dirs.length - 1]!;
    const identity = JSON.parse(readFileSync(join(dir, 'remote-identity.json'), 'utf8')) as {
      hostId: string;
      hostSecretEncrypted: string;
      devices: unknown[];
    };
    expect(identity.hostId).toBe(REMOTE_HOST_ID);
    expect(identity.hostSecretEncrypted).toBe(REMOTE_SECRET);
    expect(identity.devices).toHaveLength(1);

    // settings.json 落盘投影已剥离身份（事故核心：偏好文件损坏不再连坐身份）
    const disk = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as {
      remote: { hostId: string; hostSecretEncrypted: string; devices: unknown[]; relayUrl: string };
    };
    expect(disk.remote.hostId).toBe('');
    expect(disk.remote.hostSecretEncrypted).toBe('');
    expect(disk.remote.devices).toEqual([]);
    expect(disk.remote.relayUrl).toBe('wss://relay.example.com/ws');
  });

  it('set({remote}) 拆分身份写身份文件；重启后从身份文件恢复', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cyberslots-settings-'));
    dirs.push(dir);
    const store = new SettingsStore(dir);
    store.set({
      remote: {
        enabled: true,
        relayUrl: 'wss://a.com/ws',
        hostId: REMOTE_HOST_ID,
        hostSecretEncrypted: REMOTE_SECRET,
        devices: [REMOTE_DEVICE],
        deviceTrustHours: 168,
        tailscaleRelayEnabled: true,
      },
    });

    const identity = JSON.parse(readFileSync(join(dir, 'remote-identity.json'), 'utf8')) as { hostId: string };
    expect(identity.hostId).toBe(REMOTE_HOST_ID);
    const disk = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as { remote: { hostId: string; devices: unknown[]; tailscaleRelayEnabled?: boolean } };
    expect(disk.remote.hostId).toBe('');
    expect(disk.remote.devices).toEqual([]);
    expect(disk.remote.tailscaleRelayEnabled).toBe(true);

    // 新实例（模拟重启）从身份文件恢复，不依赖 settings.json
    const restarted = new SettingsStore(dir);
    expect(restarted.get().remote?.hostId).toBe(REMOTE_HOST_ID);
    expect(restarted.get().remote?.devices).toHaveLength(1);
    expect(restarted.get().remote?.tailscaleRelayEnabled).toBe(true);
  });

  it('remote.providers 消毒：保留合法扩展通道配置、拒绝原型链保留键与非法条目并可重启恢复', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cyberslots-settings-'));
    dirs.push(dir);
    writeFileSync(
      join(dir, 'settings.json'),
      JSON.stringify({
        schemaVersion: SCHEMA_VERSION,
        remote: {
          enabled: true,
          relayUrl: '',
          hostId: REMOTE_HOST_ID,
          hostSecretEncrypted: REMOTE_SECRET,
          devices: [],
          deviceTrustHours: 168,
          providers: {
            tailscale: { enabled: true },
            cloudflare: { enabled: true, options: { mode: 'quick', retries: 2 } },
            constructor: { enabled: true },
            '123bad': { enabled: true },
            emptyObj: {},
          },
        },
      }),
      'utf8',
    );
    const loaded = new SettingsStore(dir);
    expect(loaded.get().remote?.providers).toEqual({
      tailscale: { enabled: true },
      cloudflare: { enabled: true, options: { mode: 'quick', retries: 2 } },
    });
    const restarted = new SettingsStore(dir);
    expect(restarted.get().remote?.providers).toEqual(loaded.get().remote?.providers);
  });

  it('settings.json 被截断（ENOSPC 半截写复刻）：留证 + 回退默认 + 身份不受连坐', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cyberslots-settings-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'settings.json'), JSON.stringify(legacyRemoteSettings()).slice(0, 40), 'utf8');
    writeFileSync(join(dir, 'remote-identity.json'), JSON.stringify({ hostId: REMOTE_HOST_ID, hostSecretEncrypted: REMOTE_SECRET, devices: [REMOTE_DEVICE] }), 'utf8');

    const store = new SettingsStore(dir);
    const info = store.corruptLoadInfo();
    expect(info.settings).toBe(true);
    expect(info.identity).toBe(false);
    // 本次修复的核心断言：偏好文件损坏，身份仍然完整可读
    expect(store.get().remote?.hostId).toBe(REMOTE_HOST_ID);
    expect(store.get().remote?.devices).toHaveLength(1);
    // 损坏文件已留证
    expect(readdirSync(dir).filter((n) => n.startsWith('settings.json.corrupt-'))).toHaveLength(1);
  });

  it('remote-identity.json 损坏：留证 + identity 标记（手机需重新配对）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cyberslots-settings-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'remote-identity.json'), '{ "hostId": "not-json', 'utf8');

    const store = new SettingsStore(dir);
    const info = store.corruptLoadInfo();
    expect(info.identity).toBe(true);
    expect(info.settings).toBe(false);
    expect(existsSync(join(dir, 'remote-identity.json'))).toBe(true); // 原件保留（留证是副本）
    expect(readdirSync(dir).filter((n) => n.startsWith('remote-identity.json.corrupt-'))).toHaveLength(1);
  });

  it('空身份的 remote 补丁不清空已有身份（防部分补丁误抹配对台账）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cyberslots-settings-'));
    dirs.push(dir);
    const store = new SettingsStore(dir);
    store.set({
      remote: {
        enabled: true,
        relayUrl: 'wss://a.com/ws',
        hostId: REMOTE_HOST_ID,
        hostSecretEncrypted: REMOTE_SECRET,
        devices: [REMOTE_DEVICE],
        deviceTrustHours: 168,
      },
    });
    // 模拟不携带身份的补丁（sanitize 后身份为空）：只改偏好，身份必须原样保留
    store.set({ remote: { enabled: true, relayUrl: 'wss://b.com/ws', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 24 } });
    expect(store.get().remote?.hostId).toBe(REMOTE_HOST_ID);
    expect(store.get().remote?.devices).toHaveLength(1);
    expect(store.get().remote?.relayUrl).toBe('wss://b.com/ws');
    expect(store.get().remote?.deviceTrustHours).toBe(24);
    // 重启后身份依然完整
    expect(new SettingsStore(dir).get().remote?.hostId).toBe(REMOTE_HOST_ID);
  });

  it('原子写：落盘不产生 tmp 残留', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cyberslots-settings-'));
    dirs.push(dir);
    new SettingsStore(dir).set({ language: 'en' });
    expect(readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('set() 写入 chatContentWidth 时按 16px 步进消毒并在默认 768 或非法值时删键', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cyberslots-settings-'));
    dirs.push(dir);
    const store = new SettingsStore(dir);

    store.set({ chatContentWidth: 9999 });
    expect(store.get().chatContentWidth).toBe(1152);

    store.set({ chatContentWidth: 888 });
    expect(store.get().chatContentWidth).toBe(896);

    store.set({ chatContentWidth: 768 });
    expect('chatContentWidth' in store.get()).toBe(false);
    expect(new SettingsStore(dir).get().chatContentWidth).toBeUndefined();

    store.set({ chatContentWidth: 1024 });
    expect(store.get().chatContentWidth).toBe(1024);

    store.set({ chatContentWidth: Number.NaN });
    expect('chatContentWidth' in store.get()).toBe(false);
  });
});

describe('builtinAgentSwitches 消毒（引擎内置代理的进程级开关集）', () => {
  it('只留台账登记且带 escapeEnv 的键；伪造 env 名 / 未登记 agent / 非法项一律丢弃', () => {
    const s = storeWith({
      builtinAgentSwitches: [
        'claude:Explore',
        'claude:Plan', // 台账里 Plan 没有 escapeEnv（真跟随主模型，无需开关）
        'claude:Explore=OTHER', // 伪造：不是台账 agent id
        'claude:CLAUDE_CODE_DISABLE_EXPLORE_INHERIT_CAP', // 想直接塞 env 名 → 必须被丢弃
        'codex:explorer', // 别家引擎没有登记开关
        'claude:Explore', // 重复 → 收敛一条
        42,
      ],
    }).get();
    expect(s.builtinAgentSwitches).toEqual(['claude:Explore']);
  });

  it('空表 / 全非法 / 缺省 → undefined（不注入任何变量，回到引擎原生行为）', () => {
    expect(storeWith({ builtinAgentSwitches: [] }).get().builtinAgentSwitches).toBeUndefined();
    expect(storeWith({ builtinAgentSwitches: ['nope'] }).get().builtinAgentSwitches).toBeUndefined();
    expect(storeWith(undefined).get().builtinAgentSwitches).toBeUndefined();
  });

  it('set() 通道：写入经同一套消毒（空数组 = 清空 → undefined）', () => {
    const store = storeWith(undefined);
    expect(store.set({ builtinAgentSwitches: ['claude:Explore', 'claude:Nope'] }).builtinAgentSwitches).toEqual(['claude:Explore']);
    expect(store.set({ builtinAgentSwitches: [] }).builtinAgentSwitches).toBeUndefined();
  });
});

describe('builtinAgentTakeovers 消毒（同名接管键集）', () => {
  it('只留台账登记过 takeover 的键；其余（开关键/伪造/别家）一律丢弃', () => {
    const s = storeWith({
      builtinAgentTakeovers: ['claude:Explore', 'claude:Plan', 'claude:explorer', 'codex:explorer', 'claude:Explore'],
    }).get();
    expect(s.builtinAgentTakeovers).toEqual(['claude:Explore']);
  });

  it('空表 / 全非法 / 缺省 → undefined（不接管，回到引擎原生动作）', () => {
    expect(storeWith({ builtinAgentTakeovers: [] }).get().builtinAgentTakeovers).toBeUndefined();
    expect(storeWith({ builtinAgentTakeovers: ['nope'] }).get().builtinAgentTakeovers).toBeUndefined();
    expect(storeWith(undefined).get().builtinAgentTakeovers).toBeUndefined();
  });
});

describe('folderPickerStart 平台默认与消毒', () => {
  // 平台默认：Windows 沿用「此电脑」盘符列表，Linux/macOS 落主目录 ~。
  const platformDefault = process.platform === 'win32' ? 'roots' : 'home';

  it('新装（无 settings.json）默认 = 平台默认', () => {
    expect(storeWith(undefined).get().folderPickerStart).toBe(platformDefault);
  });

  it('老配置缺字段 → 回填平台默认且不丢既有字段', () => {
    const s = storeWith({ language: 'zh', themeMode: 'dark' }).get();
    expect(s.folderPickerStart).toBe(platformDefault);
    expect(s.themeMode).toBe('dark');
  });

  it('合法值双向保留（显式选择不被平台默认顶替）', () => {
    expect(storeWith({ folderPickerStart: 'roots' }).get().folderPickerStart).toBe('roots');
    expect(storeWith({ folderPickerStart: 'home' }).get().folderPickerStart).toBe('home');
  });

  it('非法值（非枚举/旧脏值）回退平台默认', () => {
    expect(storeWith({ folderPickerStart: 'desktop' }).get().folderPickerStart).toBe(platformDefault);
    expect(storeWith({ folderPickerStart: 1 }).get().folderPickerStart).toBe(platformDefault);
  });

  it('set() 写入并持久化（新实例重读同目录可见）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cyberslots-settings-'));
    dirs.push(dir);
    const store = new SettingsStore(dir);
    const flipped = platformDefault === 'home' ? 'roots' : 'home';
    const next = store.set({ folderPickerStart: flipped });
    expect(next.folderPickerStart).toBe(flipped);
    expect(new SettingsStore(dir).get().folderPickerStart).toBe(flipped);
  });
});

describe('模型展示黑名单设置', () => {
  it('四新增引擎旧存档缺省回填 []，显式字符串保留、脏项丢弃', () => {
    const missing = new SettingsStore(rawDir({})).get();
    expect(missing).toMatchObject({
      kimiHiddenModels: [],
      dshHiddenModels: [],
      codexHiddenModels: [],
      antigravityHiddenModels: [],
    });

    const explicit = new SettingsStore(rawDir({
      kimiHiddenModels: ['kimi-x', 42],
      dshHiddenModels: ['dsh/x', null],
      codexHiddenModels: ['codex-x'],
      antigravityHiddenModels: ['agy-x'],
    })).get();
    expect(explicit).toMatchObject({
      kimiHiddenModels: ['kimi-x'],
      dshHiddenModels: ['dsh/x'],
      codexHiddenModels: ['codex-x'],
      antigravityHiddenModels: ['agy-x'],
    });
  });
});

describe('引擎正名 omp-rpc → omp 迁移（幂等）', () => {
  const role = (slug: string, displayName: string) => ({ slug, displayName, description: 'd', prompt: '', model: 'inherit' });

  it('ompRpcHiddenModels 并入 ompHiddenModels：并集去重，omp 已有值优先', () => {
    const dir = rawDir({ ompRpcHiddenModels: ['a/x', 'b/y'], ompHiddenModels: ['b/y', 'c/z'] });
    const store = new SettingsStore(dir);
    expect(store.get().ompHiddenModels).toEqual(['b/y', 'c/z', 'a/x']);
    expect('ompRpcHiddenModels' in (store.get() as unknown as Record<string, unknown>)).toBe(false);
    // 幂等：同一目录重建实例（原始文件未被读路径改写）结果不变。
    expect(new SettingsStore(dir).get().ompHiddenModels).toEqual(['b/y', 'c/z', 'a/x']);
  });

  it('engineDefaults["omp-rpc"] 并入 engineDefaults.omp：两键同存以较新的旧键为准', () => {
    const store = new SettingsStore(rawDir({
      engineDefaults: { 'omp-rpc': { modelId: 'legacy/m', effort: 'high' }, omp: { modelId: 'current/m' } },
    }));
    expect(store.get().engineDefaults?.omp).toEqual({ modelId: 'legacy/m', effort: 'high' });
    expect((store.get().engineDefaults as Record<string, unknown> | undefined)?.['omp-rpc']).toBeUndefined();
  });

  it('subagentRoles["omp-rpc"] 并入 subagentRoles.omp：按 slug 去重，较新的旧键角色优先', () => {
    const store = new SettingsStore(rawDir({
      subagentRoles: {
        'omp-rpc': [role('scout', 'Scout Legacy'), role('legacy-only', 'Legacy')],
        omp: [role('scout', 'Scout Current')],
      },
    }));
    expect(store.get().subagentRoles.omp).toEqual([role('scout', 'Scout Legacy'), role('legacy-only', 'Legacy')]);
    expect((store.get().subagentRoles as Record<string, unknown>)['omp-rpc']).toBeUndefined();
  });

  it('mcpServers 的 engines["omp-rpc"] 并入 omp：当前显式值优先，旧键清除', () => {
    const transport = { type: 'stdio', command: 'srv', args: [], env: {} };
    const dir = rawDir({
      mcpServers: [
        { id: 'm1', name: 'legacy-only', transport, engines: { 'omp-rpc': true, codex: true } },
        { id: 'm2', name: 'target-explicit-false', transport, engines: { 'omp-rpc': true, omp: false } },
        { id: 'm3', name: 'current-only', transport, engines: { 'omp-rpc': true } },
      ],
    });
    const store = new SettingsStore(dir);
    const engines = Object.fromEntries(store.get().mcpServers.map((e) => [e.name, e.engines]));
    // 只勾选过旧 id 的条目升级后仍注入 omp（其它引擎勾选原样保留）
    expect(engines['legacy-only']).toEqual({ codex: true, omp: true });
    // 当前键已有显式 false 优先（与 engineDefaults/subagentRoles 同口径）
    expect(engines['target-explicit-false']).toEqual({ omp: false });
    expect(engines['current-only']).toEqual({ omp: true });
    // 幂等：同一目录重建实例结果一致（读路径迁移不改写磁盘，但结果稳定）
    expect(new SettingsStore(dir).get().mcpServers).toEqual(store.get().mcpServers);
  });

  it('旧 vision 块（含明文 apiKey）在首次 get() 后被剔除并落盘（视觉子系统已移除）', () => {
    const dir = rawDir({
      onboardingCompleted: true,
      vision: { enabled: true, apiKey: 'SECRET-VISION-KEY', baseUrl: 'https://vision.invalid/v1', model: 'glm-4v', targets: [] },
    });
    const store = new SettingsStore(dir);
    const settings = store.get() as unknown as Record<string, unknown>;
    expect('vision' in settings).toBe(false);
    const disk = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as Record<string, unknown>;
    expect(disk.vision).toBeUndefined();
    expect(JSON.stringify(disk)).not.toContain('SECRET-VISION-KEY');
  });

  it('vision 与旧身份字段共存：一次 get() 后两者都清干净，身份进 remote-identity.json', () => {
    const dir = rawDir({
      vision: { enabled: true, apiKey: 'SECRET', targets: [] },
      remote: { hostId: '11111111-1111-4111-8111-111111111111', hostSecretEncrypted: 'enc-1', devices: [] },
    });
    const store = new SettingsStore(dir);
    expect(store.get().remote?.hostId).toBe('11111111-1111-4111-8111-111111111111');
    const disk = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as Record<string, Record<string, unknown> | undefined>;
    expect(disk.vision).toBeUndefined();
    expect(disk.remote?.hostId).toBe('');
    expect(disk.remote?.hostSecretEncrypted).toBe('');
    const identity = JSON.parse(readFileSync(join(dir, 'remote-identity.json'), 'utf8')) as Record<string, unknown>;
    expect(identity.hostId).toBe('11111111-1111-4111-8111-111111111111');
  });

  it('损坏的 settings.json 不被默认值覆盖（清理 persist 必须跳过损坏文件）', () => {
    const dir = rawDir({});
    const file = join(dir, 'settings.json');
    const broken = '{"broken":';
    writeFileSync(file, broken, 'utf8');
    new SettingsStore(dir).get();
    expect(readFileSync(file, 'utf8')).toBe(broken);
  });

  it('engineOrder 里的 omp-rpc 被消毒丢弃（缺失引擎按默认序补齐）', () => {
    const store = new SettingsStore(rawDir({ engineOrder: ['omp-rpc', 'codex'] }));
    const order = store.get().engineOrder;
    expect(order[0]).toBe('codex');
    expect(order).not.toContain('omp-rpc');
    expect(order).toContain('omp');
  });

  it('race.roles 的 omp-rpc 引擎归一为 omp（保留模型/档位），未知引擎回落角色默认', () => {
    const dir = rawDir({
      race: {
        roles: {
          racerA: { engine: 'omp-rpc', modelId: 'legacy/m', effort: 'high' },
          racerB: { engine: 'bogus', modelId: 'x', effort: 'low' },
          judge: { engine: 'omp-rpc', modelId: 'rpc/m' },
        },
      },
    });
    const roles = new SettingsStore(dir).get().race.roles;
    // 退役 id → 当前 id；同一条目的模型/档位原样保留
    expect(roles.racerA).toEqual({ engine: 'omp', modelId: 'legacy/m', effort: 'high' });
    // 非法引擎回落该角色默认（racerB 默认 kimi），不静默保留脏值
    // 引擎回退必须清旧 slug/effort（目标引擎目录里没有 bogus 的模型）。
    expect(roles.racerB).toEqual({ engine: 'kimi', modelId: '' });
    // 合法引擎原样保留；未配置角色按默认补全
    expect(roles.judge).toEqual({ engine: 'omp', modelId: 'rpc/m' });
    expect(roles.builder).toEqual({ engine: 'codex', modelId: '', effort: '' });
    // 幂等：同一目录重建实例结果一致（读路径迁移不改写磁盘，但结果稳定）
    expect(new SettingsStore(dir).get().race.roles.racerA!.engine).toBe('omp');
  });
});

describe('claudeSkillProposals 消毒', () => {
  it('默认 false；true/false 保留；非布尔回退 false', () => {
    expect(storeWith(undefined).get().claudeSkillProposals).toBe(false);
    expect(storeWith({ claudeSkillProposals: true }).get().claudeSkillProposals).toBe(true);
    expect(storeWith({ claudeSkillProposals: false }).get().claudeSkillProposals).toBe(false);
    expect(storeWith({ claudeSkillProposals: 'yes' }).get().claudeSkillProposals).toBe(false);
  });

  it('set() 通道：布尔保留；非布尔回退 false', () => {
    const store = storeWith(undefined);
    expect(store.set({ claudeSkillProposals: true }).claudeSkillProposals).toBe(true);
    expect(store.set({ claudeSkillProposals: 'yes' as never }).claudeSkillProposals).toBe(false);
  });
});

describe('engineWireRuntime 消毒（运行期 wire 采集，默认关）', () => {
  it('默认 false；true/false 保留；非布尔回退 false', () => {
    expect(storeWith(undefined).get().engineWireRuntime).toBe(false);
    expect(storeWith({ engineWireRuntime: true }).get().engineWireRuntime).toBe(true);
    expect(storeWith({ engineWireRuntime: false }).get().engineWireRuntime).toBe(false);
    expect(storeWith({ engineWireRuntime: 'yes' }).get().engineWireRuntime).toBe(false);
    expect(storeWith({ engineWireRuntime: 1 }).get().engineWireRuntime).toBe(false);
  });

  it('set() 通道：布尔保留；非布尔回退 false', () => {
    const store = storeWith(undefined);
    expect(store.set({ engineWireRuntime: true }).engineWireRuntime).toBe(true);
    expect(store.set({ engineWireRuntime: 'yes' as never }).engineWireRuntime).toBe(false);
  });
});

describe('持久化版本标记', () => {
  it('set() 落盘保留 schemaVersion（不被内存投影抹掉）', () => {
    const dir = rawDir({ theme: 'dark' });
    const store = new SettingsStore(dir);
    store.set({ closeBehavior: 'tray' });
    const disk = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as { schemaVersion?: number };
    expect(disk.schemaVersion).toBe(SCHEMA_VERSION);
  });
});

describe('SettingsStore.onChanged 可观测变更事件', () => {
  it('真实变更触发 (next, before)，等价重复写入不触发，退订后不再接收', () => {
    const store = storeWith({ language: 'zh' });
    const events: Array<{ before: string; next: string }> = [];
    const off = store.onChanged((next, before) => {
      events.push({ before: before.language, next: next.language });
    });

    store.set({ language: 'zh' });
    expect(events).toEqual([]);

    store.set({ language: 'en' });
    expect(events).toEqual([{ before: 'zh', next: 'en' }]);

    off();
    store.set({ language: 'zh' });
    expect(events).toEqual([{ before: 'zh', next: 'en' }]);
  });
});

describe('engineUpdateRegistry 消毒与持久化', () => {
  it('新装默认空串，老配置合法值剥尾斜杠保留，非法值收敛为空串', () => {
    expect(storeWith(undefined).get().engineUpdateRegistry).toBe('');
    expect(storeWith({ engineUpdateRegistry: 'https://registry.npmjs.org/' }).get().engineUpdateRegistry).toBe(
      'https://registry.npmjs.org',
    );
    expect(storeWith({ engineUpdateRegistry: 'http://nexus.local:8081/repository/npm-all/' }).get().engineUpdateRegistry).toBe(
      'http://nexus.local:8081/repository/npm-all',
    );
    for (const bad of ['ftp://bad', 'https://a.com --flag', 'https://a.com"b', 42]) {
      expect(storeWith({ engineUpdateRegistry: bad }).get().engineUpdateRegistry).toBe('');
    }
  });

  it('set() 与 migrate() 走同一消毒并持久落盘', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cyberslots-settings-'));
    dirs.push(dir);
    const store = new SettingsStore(dir);
    expect(store.set({ engineUpdateRegistry: 'https://registry.npmjs.org/' }).engineUpdateRegistry).toBe(
      'https://registry.npmjs.org',
    );
    expect(new SettingsStore(dir).get().engineUpdateRegistry).toBe('https://registry.npmjs.org');
    expect(store.set({ engineUpdateRegistry: 'https://evil.example --arg' }).engineUpdateRegistry).toBe('');
    expect(new SettingsStore(dir).get().engineUpdateRegistry).toBe('');
  });
});

describe('详细过程（CLI 风格）按引擎布尔表的迁移 / 消毒 / 落盘', () => {
  it('新装缺省：两张表都不落字段（= 标准折叠）', () => {
    const s = storeWith(undefined).get();
    expect(s.verboseTranscript).toBeUndefined();
    expect(s.mobileVerboseTranscript).toBeUndefined();
  });

  it('migrate 保留合法项、丢非法键/非布尔值（白名单重建后不得丢字段）', () => {
    const store = storeWith({
      verboseTranscript: { codex: true, claude: false, 'not-an-engine': true, kimi: 'yes' },
      mobileVerboseTranscript: { opencode: true, omp: 1 },
    });
    expect(store.get().verboseTranscript).toEqual({ codex: true, claude: false });
    expect(store.get().mobileVerboseTranscript).toEqual({ opencode: true });
  });

  it('set() 写入后新实例重读一致（跨重启持久化）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cyberslots-settings-'));
    dirs.push(dir);
    new SettingsStore(dir).set({ verboseTranscript: { codex: true }, mobileVerboseTranscript: { kimi: true } });
    const reread = new SettingsStore(dir).get();
    expect(reread.verboseTranscript).toEqual({ codex: true });
    expect(reread.mobileVerboseTranscript).toEqual({ kimi: true });
  });

  it('两张表互不覆盖（桌面写入不动手机端独立开关）', () => {
    const store = storeWith({ verboseTranscript: { codex: true }, mobileVerboseTranscript: { codex: false } });
    const next = store.set({ verboseTranscript: { claude: true } });
    expect(next.verboseTranscript).toEqual({ claude: true });
    expect(next.mobileVerboseTranscript).toEqual({ codex: false });
  });

  it('全部非法 = 不写盘（空表不得冒充「全部显式关」）', () => {
    const store = storeWith({ verboseTranscript: { codex: true } });
    const wire = { verboseTranscript: { 'not-an-engine': true } } as unknown as Parameters<SettingsStore['set']>[0];
    expect(store.set(wire).verboseTranscript).toEqual({ codex: true });
  });
});

describe('browserUse.automationLevel 升权闸与白名单消毒', () => {
  it('默认 off + []；set() 禁从 off/whitelist 直接升为 all，须走 confirmBrowserAutomationAll()；降级允许', () => {
    const store = storeWith(undefined);
    expect(store.get().browserUse.automationLevel).toBe('off');
    expect(store.get().browserUse.automationWhitelist).toEqual([]);

    expect(() =>
      store.set({ browserUse: { ...store.get().browserUse, automationLevel: 'all' } }),
    ).toThrow(/main-process confirmation/);
    expect(store.get().browserUse.automationLevel).toBe('off');

    const wl = store.set({
      browserUse: {
        ...store.get().browserUse,
        automationLevel: 'whitelist',
        automationWhitelist: [' HTTP://LOCALHOST:* ', 'http://localhost:*', ''],
      },
    });
    expect(wl.browserUse.automationLevel).toBe('whitelist');
    expect(wl.browserUse.automationWhitelist).toEqual(['http://localhost:*']);

    const confirmed = store.confirmBrowserAutomationAll();
    expect(confirmed.browserUse.automationLevel).toBe('all');

    // 已在 all 时允许更新其它字段，且允许降级回 off
    const updated = store.set({
      browserUse: { ...confirmed.browserUse, warmStart: false },
    });
    expect(updated.browserUse.automationLevel).toBe('all');
    expect(updated.browserUse.warmStart).toBe(false);

    const downgraded = store.set({
      browserUse: { ...updated.browserUse, automationLevel: 'off' },
    });
    expect(downgraded.browserUse.automationLevel).toBe('off');
  });
});
