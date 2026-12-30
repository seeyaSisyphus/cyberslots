import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import {
  GrantMemory,
  createBrowserDecideGate,
  createBrowserGrantKey,
  decideGate,
  grantKey,
  hostMatchesWhitelist,
  isAutoApproveMode,
  type SaveTargetLike,
} from './approvalGate';

describe('approvalGate', () => {
  it('GrantMemory FIFO 上限与按会话前缀清理', () => {
    const mem = new GrantMemory();
    mem.add('s1|tool:click');
    mem.add('s2|tool:type');
    expect(mem.has('s1|tool:click')).toBe(true);
    expect(mem.deleteSession('s1')).toBe(1);
    expect(mem.has('s1|tool:click')).toBe(false);
    expect(mem.has('s2|tool:type')).toBe(true);
  });

  it('isAutoApproveMode 与 hostMatchesWhitelist 口径正确', () => {
    expect(isAutoApproveMode('auto', false)).toBe(true);
    expect(isAutoApproveMode('yolo', true)).toBe(false);
    expect(hostMatchesWhitelist('api.example.com', ['*.example.com'])).toBe(true);
    expect(hostMatchesWhitelist('example.com', ['*.example.com'])).toBe(true);
    expect(hostMatchesWhitelist('evil.com', ['*.example.com'])).toBe(false);
  });

  it('decideGate / grantKey 覆盖 computer 与 browser 双域', () => {
    expect(decideGate({ name: 'screenshot', tier: 'read' }, true)).toEqual({ decision: 'allow' });
    expect(decideGate({ name: 'click', tier: 'write' }, true).decision).toBe('deny');
    expect(decideGate({ name: 'click', tier: 'write' }, false).decision).toBe('approve');

    expect(grantKey('s1', { name: 'click', tier: 'write' })).toBe('s1|tool:click');
    expect(grantKey('s1', { name: 'screenshot', tier: 'read' })).toBeUndefined();

    expect(grantKey('s1', { name: 'mock_route', tier: 'write' }, { urlPattern: '*' })).toBeUndefined();
    expect(grantKey('s1', { name: 'navigate_page', tier: 'navigate' }, { url: 'https://Example.COM/a' })).toBe(
      's1|nav:example.com',
    );
    expect(
      grantKey('s1', { name: 'get_network', tier: 'inspect' }, { includeBody: true }, 'Api.Example.COM'),
    ).toBe('s1|inspect:get_network_body:api.example.com');

    const browserGate = createBrowserDecideGate({
      requiresPerCallApproval: (def, args) => def.name === 'get_storage' && args.values === true,
      mockRouteGateReason: () => 'mock reason',
      storageLabel: (t) => t,
      parseStorageType: (raw) => String(raw ?? 'local'),
    });
    expect(browserGate({ name: 'navigate_page', tier: 'navigate' }, { url: 'https://a.example.com' }, ['*.example.com'])).toEqual({
      decision: 'allow',
    });
    expect(browserGate({ name: 'get_storage', tier: 'inspect' }, { values: true }, [], 'yolo').decision).toBe('approve');

    // Step 1.1 + policy UX: 6-arg saveTarget & createBrowserGrantKey invariants
    // （工作区新建文件按父目录归键、覆写已有文件与缺 saveTarget 恒 fail-closed 禁归键；证书按 origin+指纹归键）
    // dir 桶键由 pathFlavor 按**平台**实解析：Windows 上必须带盘符，
    // 否则 `/ws` 会按当前盘符补前缀（c:/ws 或 d:/ws），断言会随工作目录漂移。
    const wsDir = process.platform === 'win32' ? 'C:\\ws' : '/ws';
    const wsDirKey = process.platform === 'win32' ? 'c:/ws' : '/ws';
    const isoDir = process.platform === 'win32' ? 'C:\\iso' : '/iso';
    const wsPath = join(wsDir, 'out.png');
    const isoPath = join(isoDir, 'out.png');
    const wsTarget: SaveTargetLike = { canonicalRealPath: wsPath, isolated: false, exists: false };
    const wsExists: SaveTargetLike = { canonicalRealPath: wsPath, isolated: false, exists: true };
    const isoTarget: SaveTargetLike = { canonicalRealPath: isoPath, isolated: true, exists: false };
    const isoExists: SaveTargetLike = { canonicalRealPath: isoPath, isolated: true, exists: true };
    expect(grantKey('s1', { name: 'take_screenshot', tier: 'read' }, { filePath: wsPath }, undefined, wsTarget)).toBe(
      `s1|save:take_screenshot:dir:${wsDirKey}`,
    );
    expect(grantKey('s1', { name: 'take_screenshot', tier: 'read' }, { filePath: wsPath }, undefined, wsExists)).toBeUndefined();
    expect(grantKey('s1', { name: 'take_screenshot', tier: 'read' }, { filePath: wsPath })).toBeUndefined();
    expect(grantKey('s1', { name: 'take_screenshot', tier: 'read' }, { filePath: isoPath }, undefined, isoExists)).toBeUndefined();
    expect(grantKey('s1', { name: 'take_screenshot', tier: 'read' }, { filePath: isoPath }, undefined, isoTarget)).toBe('s1|save:take_screenshot:isolated');
    expect(grantKey('s1', { name: 'get_network', tier: 'inspect' }, { responseFilePath: join(wsDir, 'b.json') }, 'Api.Example.COM', wsTarget)).toBe(
      `s1|inspect:get_network_body:api.example.com:dir:${wsDirKey}`,
    );
    expect(grantKey('s1', { name: 'get_network', tier: 'inspect' }, { responseFilePath: join(isoDir, 'b.json') }, 'Api.Example.COM', isoTarget)).toBe(
      's1|inspect:get_network_body:api.example.com:isolated',
    );
    expect(grantKey('s1', { name: 'navigate_page', tier: 'navigate' }, { url: 'https://A.Example:8443/p', certificateFingerprint: 'sha256/AbCd' })).toBe(
      's1|cert:https://a.example:8443|sha256/AbCd',
    );
    expect(grantKey('s1', { name: 'navigate_page', tier: 'navigate' }, { url: 'http://a.example/p', certificateFingerprint: 'sha256/AbCd' })).toBeUndefined();
    expect(
      grantKey(
        's1',
        { name: 'new_page', tier: 'write' },
        { url: 'https://a.example/p', certificateFingerprint: 'sha256/AbCd', isolatedContext: true },
      ),
    ).toBeUndefined();

    // P0-4: POSIX 反斜杠是普通文件名字符，严禁折叠为 `/` 导致目录授权碰撞；Windows 形态折叠 `\` 与大小写。
    const posixBackslash: SaveTargetLike = { canonicalRealPath: '/ws/alpha\\beta/one.png', isolated: false, exists: false };
    const posixNested: SaveTargetLike = { canonicalRealPath: '/ws/alpha/beta/two.png', isolated: false, exists: false };
    if (process.platform !== 'win32') {
      expect(grantKey('s1', { name: 'take_screenshot', tier: 'read' }, { filePath: posixBackslash.canonicalRealPath }, undefined, posixBackslash)).toBe(
        's1|save:take_screenshot:dir:/ws/alpha\\beta',
      );
      expect(grantKey('s1', { name: 'take_screenshot', tier: 'read' }, { filePath: posixNested.canonicalRealPath }, undefined, posixNested)).toBe(
        's1|save:take_screenshot:dir:/ws/alpha/beta',
      );
      expect(
        grantKey('s1', { name: 'take_screenshot', tier: 'read' }, { filePath: posixBackslash.canonicalRealPath }, undefined, posixBackslash),
      ).not.toBe(
        grantKey('s1', { name: 'take_screenshot', tier: 'read' }, { filePath: posixNested.canonicalRealPath }, undefined, posixNested),
      );
    }
    if (process.platform !== 'win32') {
      // POSIX 根是最小绝对路径；Windows 上 `/a.png` 会按当前盘符补前缀，断言会随 cwd 漂移。
      expect(grantKey('s1', { name: 'take_screenshot', tier: 'read' }, { filePath: '/a.png' }, undefined, { canonicalRealPath: '/a.png', isolated: false, exists: false })).toBe(
        's1|save:take_screenshot:dir:/',
      );
    }
    expect(grantKey('s1', { name: 'take_screenshot', tier: 'read' }, { filePath: 'C:\\Users\\Me\\a.png' }, undefined, { canonicalRealPath: 'C:\\Users\\Me\\a.png', isolated: false, exists: false })).toBe(
      's1|save:take_screenshot:dir:c:/users/me',
    );
    expect(grantKey('s1', { name: 'take_screenshot', tier: 'read' }, { filePath: 'c:/users/me/b.png' }, undefined, { canonicalRealPath: 'c:/users/me/b.png', isolated: false, exists: false })).toBe(
      's1|save:take_screenshot:dir:c:/users/me',
    );
    expect(grantKey('s1', { name: 'take_screenshot', tier: 'read' }, { filePath: 'C:\\root.png' }, undefined, { canonicalRealPath: 'C:\\root.png', isolated: false, exists: false })).toBe(
      's1|save:take_screenshot:dir:c:/',
    );
    expect(grantKey('s1', { name: 'take_screenshot', tier: 'read' }, { filePath: '\\\\server\\share\\a.png' }, undefined, { canonicalRealPath: '\\\\server\\share\\a.png', isolated: false, exists: false })).toBe(
      's1|save:take_screenshot:dir://server/share',
    );
    expect(grantKey('s1', { name: 'take_screenshot', tier: 'read' }, { filePath: '//server/share/b.png' }, undefined, { canonicalRealPath: '//server/share/b.png', isolated: false, exists: false })).toBe(
      's1|save:take_screenshot:dir://server/share',
    );
    expect(grantKey('s1', { name: 'take_screenshot', tier: 'read' }, { filePath: 'rel/a.png' }, undefined, { canonicalRealPath: 'rel/a.png', isolated: false, exists: false })).toBeUndefined();

    const customGrant = createBrowserGrantKey({
      requiresPerCallApproval: (_def, _args, _m, _p, st) => !st || st.exists,
      hasSavePathArg: (_def, args) => typeof args.filePath === 'string',
    });
    expect(customGrant('s1', { name: 'visual_compare', tier: 'read' }, { filePath: '/ws/d.png' }, undefined, wsExists)).toBeUndefined();
    expect(customGrant('s1', { name: 'visual_compare', tier: 'read' }, { filePath: '/ws/d.png' }, undefined, wsTarget)).toBe(
      `s1|save:visual_compare:dir:${wsDirKey}`,
    );
    expect(customGrant('s1', { name: 'visual_compare', tier: 'read' }, { filePath: '/iso/d.png' }, undefined, isoTarget)).toBe('s1|save:visual_compare:isolated');
  });
});
