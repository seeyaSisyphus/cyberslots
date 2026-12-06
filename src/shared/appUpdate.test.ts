/**
 * appUpdate 共享纯逻辑单测：版本比较、URL 信任、release 解析、资产归类、
 * 更新说明清洗、状态派生、落盘消毒。每个出口各有用例（含 null / 降级分支）。
 */
import { describe, expect, it } from 'vitest';

import {
  APP_UPDATE_SNOOZE_MS,
  classifyAssets,
  cleanReleaseNotes,
  compareVersions,
  degradedRelease,
  deriveAppUpdateState,
  isAppUpdateAvailable,
  isNewerVersion,
  isTrustedReleaseUrl,
  normalizeVersion,
  parseGitHubRelease,
  parseLatestTagRedirect,
  sanitizeAppUpdatePersisted,
  type AppUpdateAsset,
  type AppUpdateHost,
  type AppUpdatePersisted,
  type AppUpdateRelease,
} from './appUpdate';

const REPO = 'seeyaSisyphus/cyberslots';

function asset(name: string, extra: Partial<AppUpdateAsset> = {}): AppUpdateAsset {
  return {
    name,
    url: `https://github.com/${REPO}/releases/download/v1.0.3/${name}`,
    size: 100,
    digest: null,
    ...extra,
  };
}

const LINUX_X64: AppUpdateHost = { platform: 'linux', arch: 'x64', translated: false };

function persisted(over: Partial<AppUpdatePersisted> = {}): AppUpdatePersisted {
  return {
    autoCheck: true,
    etag: null,
    lastCheckedAt: null,
    skippedVersion: null,
    snoozedUntil: null,
    cardHiddenVersion: null,
    degraded: false,
    snapshot: null,
    ...over,
  };
}

function release(version: string, over: Partial<AppUpdateRelease> = {}): AppUpdateRelease {
  return {
    version,
    tag: `v${version}`,
    htmlUrl: `https://github.com/${REPO}/releases/tag/v${version}`,
    publishedAt: null,
    body: '',
    assets: [],
    ...over,
  };
}

describe('版本号比较', () => {
  it('去 v 前缀与首尾空白', () => {
    expect(normalizeVersion(' v1.0.3 ')).toBe('1.0.3');
    expect(normalizeVersion('V2.0.0')).toBe('2.0.0');
  });

  it('按数值比较而非字典序（1.0.10 > 1.0.9）', () => {
    expect(compareVersions('1.0.10', '1.0.9')).toBe(1);
    expect(compareVersions('1.0.9', '1.0.10')).toBe(-1);
    expect(compareVersions('v1.2.0', '1.2.0')).toBe(0);
    expect(compareVersions('2.0.0', '1.99.99')).toBe(1);
  });

  it('预发布低于同版本正式版，且预发布之间按 semver 规则排序', () => {
    expect(compareVersions('1.2.3-rc1', '1.2.3')).toBe(-1);
    expect(compareVersions('1.2.3', '1.2.3-rc1')).toBe(1);
    expect(compareVersions('1.2.3-rc1', '1.2.3-rc2')).toBe(-1);
    expect(compareVersions('1.2.3-rc.2', '1.2.3-rc.10')).toBe(-1);
    // 数字标识 < 字母标识
    expect(compareVersions('1.2.3-1', '1.2.3-alpha')).toBe(-1);
    // 字段少者更小
    expect(compareVersions('1.2.3-alpha', '1.2.3-alpha.1')).toBe(-1);
    expect(compareVersions('1.2.3-alpha.1', '1.2.3-alpha')).toBe(1);
    expect(compareVersions('1.2.3-rc1', '1.2.3-rc1')).toBe(0);
  });

  it('构建元数据不参与比较', () => {
    expect(compareVersions('1.2.3+build.5', '1.2.3')).toBe(0);
  });

  it('任一侧不可解析 → null（调用方按「不构成更新」处理）', () => {
    expect(compareVersions('release-2026-12-06', '1.0.2')).toBeNull();
    expect(compareVersions('1.0', '1.0.2')).toBeNull();
    expect(compareVersions('1.0.3', '')).toBeNull();
    expect(isNewerVersion('release-2026-12-06', '1.0.2')).toBe(false);
    expect(isNewerVersion('1.0.3', '1.0.2')).toBe(true);
    expect(isNewerVersion('1.0.2', '1.0.2')).toBe(false);
  });
});

describe('URL 信任', () => {
  it('只认 https + GitHub 域', () => {
    expect(isTrustedReleaseUrl('https://github.com/a/b/releases/download/v1/x.exe')).toBe(true);
    expect(isTrustedReleaseUrl('https://objects.githubusercontent.com/x')).toBe(true);
    expect(isTrustedReleaseUrl('https://raw.githubusercontent.com/x')).toBe(true);
    expect(isTrustedReleaseUrl('http://github.com/a/b')).toBe(false);
    expect(isTrustedReleaseUrl('https://github.com.evil.example/a')).toBe(false);
    expect(isTrustedReleaseUrl('https://evilgithub.com/a')).toBe(false);
    expect(isTrustedReleaseUrl('file:///etc/passwd')).toBe(false);
    expect(isTrustedReleaseUrl('javascript:alert(1)')).toBe(false);
    expect(isTrustedReleaseUrl('not a url')).toBe(false);
    expect(isTrustedReleaseUrl(undefined)).toBe(false);
    expect(isTrustedReleaseUrl(42)).toBe(false);
  });
});

describe('release 载荷解析', () => {
  const json = {
    tag_name: 'v1.0.3',
    html_url: `https://github.com/${REPO}/releases/tag/v1.0.3`,
    body: '## Features\n\n- x',
    published_at: '2026-12-06T00:00:00Z',
    draft: false,
    prerelease: false,
    assets: [
      { name: 'CyberSlots-1.0.3-win-x64-setup.exe', browser_download_url: `https://github.com/${REPO}/releases/download/v1.0.3/CyberSlots-1.0.3-win-x64-setup.exe`, size: 150, digest: 'sha256:' + 'a'.repeat(64) },
      { name: 'latest.yml', browser_download_url: `https://github.com/${REPO}/releases/download/v1.0.3/latest.yml`, size: 1 },
      { name: 'evil.exe', browser_download_url: 'https://evil.example/evil.exe', size: 1 },
      { name: 'bad-digest.zip', browser_download_url: `https://github.com/${REPO}/releases/download/v1.0.3/bad-digest.zip`, size: 2, digest: 'md5:abc' },
      'not-an-object',
    ],
  };

  it('解析合法 release，丢弃不可信资产与非法 digest', () => {
    const r = parseGitHubRelease(json, REPO);
    expect(r).not.toBeNull();
    expect(r!.version).toBe('1.0.3');
    expect(r!.tag).toBe('v1.0.3');
    expect(r!.htmlUrl).toBe(`https://github.com/${REPO}/releases/tag/v1.0.3`);
    expect(r!.body).toBe('## Features\n\n- x');
    expect(r!.publishedAt).toBe('2026-12-06T00:00:00Z');
    expect(r!.assets.map((a) => a.name)).toEqual(['CyberSlots-1.0.3-win-x64-setup.exe', 'latest.yml', 'bad-digest.zip']);
    expect(r!.assets[0]!.digest).toBe('sha256:' + 'a'.repeat(64));
    expect(r!.assets[1]!.digest).toBeNull();
    expect(r!.assets[2]!.digest).toBeNull();
  });

  it('草稿 / 预发布 / 无 tag / 非对象 → null', () => {
    expect(parseGitHubRelease({ ...json, draft: true }, REPO)).toBeNull();
    expect(parseGitHubRelease({ ...json, prerelease: true }, REPO)).toBeNull();
    expect(parseGitHubRelease({ ...json, tag_name: '' }, REPO)).toBeNull();
    expect(parseGitHubRelease({ ...json, tag_name: 42 }, REPO)).toBeNull();
    expect(parseGitHubRelease(null, REPO)).toBeNull();
    expect(parseGitHubRelease('x', REPO)).toBeNull();
  });

  it('html_url 不可信时回落构造的发布页；body 缺省为空串', () => {
    const r = parseGitHubRelease({ tag_name: 'v1.0.3', html_url: 'https://evil.example/x', assets: 'nope' }, REPO);
    expect(r!.htmlUrl).toBe(`https://github.com/${REPO}/releases/tag/v1.0.3`);
    expect(r!.body).toBe('');
    expect(r!.assets).toEqual([]);
    expect(r!.publishedAt).toBeNull();
  });

  it('降级快照只有版本号与发布页', () => {
    expect(degradedRelease(REPO, 'v1.0.4')).toEqual({
      version: '1.0.4',
      tag: 'v1.0.4',
      htmlUrl: `https://github.com/${REPO}/releases/tag/v1.0.4`,
      publishedAt: null,
      body: '',
      assets: [],
    });
  });
});

describe('302 回退取 tag', () => {
  it('从最终 URL 取 tag', () => {
    expect(parseLatestTagRedirect(`https://github.com/${REPO}/releases/tag/v1.0.3`)).toBe('v1.0.3');
    expect(parseLatestTagRedirect(`https://github.com/${REPO}/releases/tag/v1.0.3%2Brc1`)).toBe('v1.0.3+rc1');
  });

  it('没有正式版（落到 /releases）、非 GitHub 域、非字符串 → null', () => {
    expect(parseLatestTagRedirect(`https://github.com/${REPO}/releases`)).toBeNull();
    expect(parseLatestTagRedirect(`https://github.com/${REPO}/releases/latest`)).toBeNull();
    expect(parseLatestTagRedirect('https://evil.example/releases/tag/v9')).toBeNull();
    expect(parseLatestTagRedirect(undefined)).toBeNull();
  });
});

describe('资产归类', () => {
  const assets = [
    asset('CyberSlots-1.0.3-linux-x64.tar.gz'),
    asset('CyberSlots-1.0.3-linux-amd64.deb'),
    asset('CyberSlots-1.0.3-linux-x86_64.AppImage'),
    asset('CyberSlots-1.0.3-win-x64-setup.exe'),
    asset('CyberSlots-1.0.3-win-x64-portable.zip'),
    asset('CyberSlots-1.0.3-win-x64-setup.exe.blockmap'),
    asset('CyberSlots-1.0.3-mac-arm64.dmg'),
    asset('CyberSlots-1.0.3-mac-arm64.zip'),
    asset('CyberSlots-1.0.3-mac-x64.dmg'),
    asset('latest.yml'),
    asset('latest-linux.yml'),
    asset('CyberSlots-1.0.3-notes.txt'),
  ];

  it('Linux x64：AppImage → deb → tar.gz，其余平台进 others，元数据与非安装包丢弃', () => {
    const { recommended, others } = classifyAssets(assets, LINUX_X64);
    expect(recommended.map((e) => e.kind)).toEqual(['appimage', 'deb', 'targz']);
    expect(recommended.map((e) => e.asset.name)).toEqual([
      'CyberSlots-1.0.3-linux-x86_64.AppImage',
      'CyberSlots-1.0.3-linux-amd64.deb',
      'CyberSlots-1.0.3-linux-x64.tar.gz',
    ]);
    expect(others.map((e) => e.asset.name)).toEqual([
      'CyberSlots-1.0.3-win-x64-setup.exe',
      'CyberSlots-1.0.3-win-x64-portable.zip',
      'CyberSlots-1.0.3-mac-arm64.dmg',
      'CyberSlots-1.0.3-mac-arm64.zip',
      'CyberSlots-1.0.3-mac-x64.dmg',
    ]);
  });

  it('Windows：安装包优先于免安装包', () => {
    const { recommended } = classifyAssets(assets, { platform: 'win32', arch: 'x64', translated: false });
    expect(recommended.map((e) => e.kind)).toEqual(['exe', 'zip']);
  });

  it('macOS 按架构；Rosetta 转译运行时以 arm64 为真架构', () => {
    const native = classifyAssets(assets, { platform: 'darwin', arch: 'arm64', translated: false });
    expect(native.recommended.map((e) => e.asset.name)).toEqual([
      'CyberSlots-1.0.3-mac-arm64.dmg',
      'CyberSlots-1.0.3-mac-arm64.zip',
    ]);
    const translated = classifyAssets(assets, { platform: 'darwin', arch: 'x64', translated: true });
    expect(translated.recommended.map((e) => e.asset.name)).toEqual([
      'CyberSlots-1.0.3-mac-arm64.dmg',
      'CyberSlots-1.0.3-mac-arm64.zip',
    ]);
    const intel = classifyAssets(assets, { platform: 'darwin', arch: 'x64', translated: false });
    expect(intel.recommended.map((e) => e.asset.name)).toEqual(['CyberSlots-1.0.3-mac-x64.dmg']);
  });

  it('Windows ARM64 转译不套用 macOS 的 Rosetta 规则：仍推荐 x64', () => {
    const { recommended } = classifyAssets(assets, { platform: 'win32', arch: 'x64', translated: true });
    expect(recommended.map((e) => e.kind)).toEqual(['exe', 'zip']);
    expect(recommended.every((e) => e.asset.name.includes('-win-x64-'))).toBe(true);
  });

  it('命名不匹配 / 未知架构 / 未知平台：全部进 others 或丢弃', () => {
    const odd = [asset('CyberSlots-1.0.3-win-arm64-setup.exe'), asset('mystery.bin'), asset('CyberSlots-1.0.3.exe')];
    const { recommended, others } = classifyAssets(odd, { platform: 'win32', arch: 'x64', translated: false });
    expect(recommended).toEqual([]);
    expect(others.map((e) => e.asset.name)).toEqual(['CyberSlots-1.0.3-win-arm64-setup.exe', 'CyberSlots-1.0.3.exe']);
    expect(classifyAssets(assets, { platform: 'freebsd', arch: 'x64', translated: false }).recommended).toEqual([]);
  });
});

describe('更新说明清洗', () => {
  it('剥掉徽章块、排版标签与脚本，保留正文与尖括号自动链接', () => {
    const body = [
      '## Features',
      '',
      '- **engine** 新增 <https://example.com/a> 与 `code`',
      '',
      '<div align="center">',
      '',
      '[![downloads@v1.0.3](https://img.shields.io/github/downloads/a/b/v1.0.3/total)](https://github.com/a/b/releases/tag/v1.0.3)',
      '',
      '</div>',
      '',
      '<script>alert(1)</script>',
      '<!-- hidden -->',
      'line<br>break',
    ].join('\n');
    const out = cleanReleaseNotes(body);
    expect(out).toContain('## Features');
    expect(out).toContain('<https://example.com/a>');
    expect(out).toContain('`code`');
    expect(out).toContain('line\nbreak');
    expect(out).not.toContain('<div');
    expect(out).not.toContain('img.shields.io');
    expect(out).not.toContain('alert(1)');
    expect(out).not.toContain('hidden');
    expect(out).not.toContain('<br>');
  });

  it('删除「Download based on your OS」小节的标题与表格，后续小节与其后的段落保留', () => {
    const body = [
      '## Features',
      '- a',
      '### Download based on your OS:',
      '',
      '| OS | Download |',
      '| --- | --- |',
      '| Windows | [exe](https://github.com/x) |',
      '',
      '**List of all changes**: [ChangeLog](https://github.com/x/compare/v1...v2)',
      '',
      '## Fixes',
      '- b',
    ].join('\n');
    const out = cleanReleaseNotes(body);
    expect(out).toContain('## Features');
    expect(out).toContain('## Fixes');
    expect(out).toContain('- b');
    // 表格后的 ChangeLog 链接不是表格行，必须保留（它紧跟下载表、后面没有新标题）
    expect(out).toContain('**List of all changes**: [ChangeLog](https://github.com/x/compare/v1...v2)');
    expect(out).not.toContain('Download based on your OS');
    expect(out).not.toContain('| Windows |');
    expect(out).not.toContain('| --- | --- |');
  });

  it('代码围栏内的 HTML 字面量原样保留；围栏外仍清洗', () => {
    const body = ['## Fixes', '```html', '<div>line<br>literal</div>', '<script>example()</script>', '```', '', 'outside<br>text'].join('\n');
    const out = cleanReleaseNotes(body);
    expect(out).toContain('<div>line<br>literal</div>');
    expect(out).toContain('<script>example()</script>');
    expect(out).toContain('outside\ntext');
  });

  it('空串 / 纯空白 → 空串；连续空行折叠', () => {
    expect(cleanReleaseNotes('')).toBe('');
    expect(cleanReleaseNotes('   \n\n  ')).toBe('');
    expect(cleanReleaseNotes('a\n\n\n\nb')).toBe('a\n\nb');
  });
});

describe('状态派生', () => {
  const now = 1_000_000;

  it('从未检查 → idle；有快照但不更新 → upToDate', () => {
    expect(deriveAppUpdateState(persisted(), { checking: false, manual: false, error: null }, '1.0.2', LINUX_X64, now).status).toBe('idle');
    const upToDate = deriveAppUpdateState(
      persisted({ lastCheckedAt: 1, snapshot: release('1.0.2') }),
      { checking: false, manual: false, error: null },
      '1.0.2',
      LINUX_X64,
      now,
    );
    expect(upToDate.status).toBe('upToDate');
    expect(upToDate.cardVisible).toBe(false);
    expect(isAppUpdateAvailable(upToDate)).toBe(false);
  });

  it('自动检查发现新版 → available 且弹公告卡', () => {
    const s = deriveAppUpdateState(
      persisted({ lastCheckedAt: 1, snapshot: release('1.0.3') }),
      { checking: false, manual: false, error: null },
      '1.0.2',
      LINUX_X64,
      now,
    );
    expect(s.status).toBe('available');
    expect(s.cardVisible).toBe(true);
    expect(s.currentVersion).toBe('1.0.2');
    expect(s.host).toEqual(LINUX_X64);
    expect(isAppUpdateAvailable(s)).toBe(true);
  });

  it('检查中优先于一切；检查中不弹卡', () => {
    const s = deriveAppUpdateState(
      persisted({ lastCheckedAt: 1, snapshot: release('1.0.3') }),
      { checking: true, manual: false, error: null },
      '1.0.2',
      LINUX_X64,
      now,
    );
    expect(s.status).toBe('checking');
    expect(s.cardVisible).toBe(false);
  });

  it('手动检查发现新版：状态 available 但不弹卡（结果在关于页就地显示）', () => {
    const s = deriveAppUpdateState(
      persisted({ lastCheckedAt: 1, snapshot: release('1.0.3') }),
      { checking: false, manual: true, error: null },
      '1.0.2',
      LINUX_X64,
      now,
    );
    expect(s.status).toBe('available');
    expect(s.cardVisible).toBe(false);
  });

  it('手动失败才暴露错误码；后台失败静默（status 回落、error 为 null）', () => {
    const manual = deriveAppUpdateState(
      persisted({ lastCheckedAt: 1, snapshot: release('1.0.2') }),
      { checking: false, manual: true, error: 'rateLimited' },
      '1.0.2',
      LINUX_X64,
      now,
    );
    expect(manual.status).toBe('error');
    expect(manual.error).toBe('rateLimited');
    const auto = deriveAppUpdateState(
      persisted({ lastCheckedAt: 1, snapshot: release('1.0.2') }),
      { checking: false, manual: false, error: 'offline' },
      '1.0.2',
      LINUX_X64,
      now,
    );
    expect(auto.status).toBe('upToDate');
    expect(auto.error).toBeNull();
    // 已知新版时失败不把它降级
    const stillAvailable = deriveAppUpdateState(
      persisted({ lastCheckedAt: 1, snapshot: release('1.0.3') }),
      { checking: false, manual: true, error: 'offline' },
      '1.0.2',
      LINUX_X64,
      now,
    );
    expect(stillAvailable.status).toBe('available');
    expect(stillAvailable.error).toBe('offline');
  });

  it('稍后提醒：静默期内不弹，过期后重新弹', () => {
    const base = persisted({ lastCheckedAt: 1, snapshot: release('1.0.3'), snoozedUntil: now + APP_UPDATE_SNOOZE_MS });
    const inWindow = deriveAppUpdateState(base, { checking: false, manual: false, error: null }, '1.0.2', LINUX_X64, now);
    expect(inWindow.cardVisible).toBe(false);
    expect(inWindow.status).toBe('available');
    const expired = deriveAppUpdateState(base, { checking: false, manual: false, error: null }, '1.0.2', LINUX_X64, now + APP_UPDATE_SNOOZE_MS);
    expect(expired.cardVisible).toBe(true);
  });

  it('本版本已收起过 → 不再弹；更高版本出现 → 重新弹', () => {
    const hidden = persisted({ lastCheckedAt: 1, snapshot: release('1.0.3'), cardHiddenVersion: '1.0.3' });
    expect(deriveAppUpdateState(hidden, { checking: false, manual: false, error: null }, '1.0.2', LINUX_X64, now).cardVisible).toBe(false);
    const newer = { ...hidden, snapshot: release('1.0.4') };
    expect(deriveAppUpdateState(newer, { checking: false, manual: false, error: null }, '1.0.2', LINUX_X64, now).cardVisible).toBe(true);
  });

  it('跳过版本：整体视为无更新（徽标与卡片都消失）；用户升级后同版本也不再提示', () => {
    const skipped = deriveAppUpdateState(
      persisted({ lastCheckedAt: 1, snapshot: release('1.0.3'), skippedVersion: '1.0.3' }),
      { checking: false, manual: false, error: null },
      '1.0.2',
      LINUX_X64,
      now,
    );
    expect(skipped.status).toBe('upToDate');
    expect(skipped.cardVisible).toBe(false);
    expect(skipped.skippedVersion).toBe('1.0.3');
    expect(isAppUpdateAvailable(skipped)).toBe(false);
    const upgraded = deriveAppUpdateState(
      persisted({ lastCheckedAt: 1, snapshot: release('1.0.3') }),
      { checking: false, manual: false, error: null },
      '1.0.3',
      LINUX_X64,
      now,
    );
    expect(upgraded.status).toBe('upToDate');
  });
});

describe('落盘消毒', () => {
  it('非对象 / 字段类型不对 → 默认值', () => {
    expect(sanitizeAppUpdatePersisted(null)).toEqual(persisted());
    expect(sanitizeAppUpdatePersisted('x')).toEqual(persisted());
    expect(sanitizeAppUpdatePersisted({ autoCheck: 'yes', lastCheckedAt: -1, snoozedUntil: NaN, etag: '' })).toEqual(persisted());
  });

  it('保留合法字段；快照里的不可信 URL 被清掉', () => {
    const p = sanitizeAppUpdatePersisted({
      schema: 1,
      autoCheck: false,
      etag: 'W/"abc"',
      lastCheckedAt: 123,
      skippedVersion: 'v1.0.3',
      snoozedUntil: 456,
      cardHiddenVersion: '1.0.3',
      degraded: true,
      snapshot: {
        version: '1.0.3',
        tag: 'v1.0.3',
        htmlUrl: 'https://evil.example/x',
        body: 'b',
        assets: [{ name: 'a.exe', url: 'https://evil.example/a.exe', size: 1 }, { name: 'b.exe', url: 'https://github.com/a/b.exe', size: 2 }],
      },
    });
    expect(p.autoCheck).toBe(false);
    expect(p.etag).toBe('W/"abc"');
    expect(p.lastCheckedAt).toBe(123);
    expect(p.skippedVersion).toBe('1.0.3');
    expect(p.snoozedUntil).toBe(456);
    expect(p.cardHiddenVersion).toBe('1.0.3');
    expect(p.degraded).toBe(true);
    expect(p.snapshot!.htmlUrl).toBe('');
    expect(p.snapshot!.assets.map((a) => a.name)).toEqual(['b.exe']);
  });

  it('畸大的 snoozedUntil 在读取时钳到最多 24 小时，防止跨重启永久屏蔽', () => {
    const now = 1_000_000;
    const p = sanitizeAppUpdatePersisted({ snoozedUntil: now + APP_UPDATE_SNOOZE_MS * 365 }, now);
    expect(p.snoozedUntil).toBe(now + APP_UPDATE_SNOOZE_MS);
    expect(sanitizeAppUpdatePersisted({ snoozedUntil: 123 }, now).snoozedUntil).toBe(123);
  });

  it('快照不可解析 → null；etag 超长 → null', () => {
    expect(sanitizeAppUpdatePersisted({ snapshot: { version: '' }, etag: 'x'.repeat(201) })).toEqual(persisted());
  });
});
