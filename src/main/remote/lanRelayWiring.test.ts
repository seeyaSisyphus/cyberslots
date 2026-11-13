/**
 * 契约 133 的**接线**断言（与 `lanRelayReclaim.test.ts` 的纯判定互补）。
 *
 * 为什么用源码断言而不是起进程：这条契约的两半都在别处不可达 ——
 *   · `RELAY_PARENT_PID` 是 spawn 时注入的环境变量，只在真 spawn 那一帧可见
 *     （探针里要拉起 electron + 证书 + 端口 9190，本仓测试环境不具备）；
 *   · 父进程看门狗跑在**中继子进程**里（`resources/relay-server/relay.js`），
 *     本仓单测跑不到那个进程（它要监听 9190，CI 上会撞端口）。
 * 所以这里钉「接线是否还在」：环境变量注入点、5s 探活周期、ESRCH→exit 分支、
 * 以及 EADDRINUSE 回收的 60s 节流。删掉任一处，线上就退化成「崩溃后留孤儿霸占端口」。
 *
 * 反例自检：删掉 `lanRelay.ts` 里的 `RELAY_PARENT_PID: String(process.pid)`、
 * 把 relay.js 的 `5_000` 改成别的值、或把节流的 `60_000` 去掉，本文件必红。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const relayService = readFileSync(join(ROOT, 'src', 'main', 'remote', 'lanRelay.ts'), 'utf8');
const relayScript = readFileSync(join(ROOT, 'resources', 'relay-server', 'relay.js'), 'utf8');

describe('契约 133 · 内置中继的父进程看门狗与端口自愈接线', () => {
  it('★ 启动子进程注入 RELAY_PARENT_PID（父死自杀的前提）', () => {
    expect(relayService).toMatch(/RELAY_PARENT_PID:\s*String\(process\.pid\)/);
  });

  it('★ relay.js 有 5s 周期探活，且只在 ESRCH（进程真不存在）时退出', () => {
    expect(relayScript).toMatch(/process\.env\.RELAY_PARENT_PID/);
    expect(relayScript, '探活必须用 process.kill(pid, 0)').toMatch(/process\.kill\(PARENT_PID,\s*0\)/);
    // 5_000ms 周期：改大 = 崩溃后孤儿多占端口更久；改小 = 无谓 CPU。
    expect(relayScript, '探活周期必须是 5 秒').toMatch(/\}\s*,\s*5_000\s*\)/);
    // ESRCH 才退出；EPERM（存在但无权限）必须视为存活 —— 否则会误杀活着的父进程场景。
    // 判据必须落在**代码**上：注释里也写着 `ESRCH`，只匹配裸词会被注释蒙混过关（实测过）。
    expect(relayScript, '必须按 err.code === ESRCH 判').toMatch(/err\.code\s*===\s*['"]ESRCH['"]/);
    expect(relayScript).toMatch(/process\.exit\(0\)/);
  });

  it('★ EADDRINUSE → 走 reclaimOrphanedRelay，且节流到每分钟最多 1 次', () => {
    expect(relayService, 'EADDRINUSE 必须触发回收').toMatch(/stderrTail\.includes\(\x27EADDRINUSE\x27\)/);
    expect(relayService).toMatch(/reclaimOrphanedRelay\(LAN_RELAY_PORT\)/);
    // 节流：`now - lastReclaimAt < 60_000` 就返回（每分钟最多一次），否则重启退避会连环调 PowerShell。
    expect(relayService, '回收必须节流 60s').toMatch(/lastReclaimAt[\s\S]{0,80}60_000/);
  });

  it('判定不含「取最早的占位者」式兜底：非本程序 relay.js 一律 foreign（绝不误杀）', async () => {
    const { judgeHolder } = await import('./lanRelayReclaim');
    expect(
      judgeHolder(
        { pid: 1234, ppid: 1, cmd: 'node C:/other/server.js', parentAlive: false, parentIsApp: false, parentRenderers: -1 },
        process.pid,
      ),
    ).toBe('foreign');
  });
});
