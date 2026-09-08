import { describe, expect, it } from 'vitest';
import { getContextMenuStatus, enableContextMenu, disableContextMenu } from './contextMenu';

describe('contextMenu platform registrar', () => {
  it('getContextMenuStatus 返回符合 ContextMenuStatus 结构的对象', async () => {
    const status = await getContextMenuStatus();
    expect(typeof status.supported).toBe('boolean');
    expect(typeof status.enabled).toBe('boolean');
    expect(typeof status.pathMismatch).toBe('boolean');
    expect(typeof status.currentPath).toBe('string');
  });

  if (process.platform === 'win32') {
    it('win32 下能够幂等启用、查询并注销 HKCU 注册表右键菜单', async () => {
      // 1. 启用
      const enableRes = await enableContextMenu('通过 CyberSlots 测试打开');
      expect(enableRes.success).toBe(true);

      // 2. 查询启用状态
      const statusAfter = await getContextMenuStatus();
      expect(statusAfter.supported).toBe(true);
      expect(statusAfter.enabled).toBe(true);

      // 3. 注销清理
      const disableRes = await disableContextMenu();
      expect(disableRes.success).toBe(true);

      // 4. 查询确认注销状态
      const statusClean = await getContextMenuStatus();
      expect(statusClean.enabled).toBe(false);
    });
  }
});
