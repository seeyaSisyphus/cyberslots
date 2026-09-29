/**
 * externalFolderGate 单测：外部文件夹事件「只投递一次」是硬契约。
 *
 * 回归背景（2026-09-28 用户实测，目录 D:\tools\sample-app）：
 * 资源管理器右键「通过 CyberSlots 打开」→ 建好会话用了一会 → 界面被自动拉回
 * 该目录的新建会话页（activeSessionId 被清空）。真因是单实例自愈链耗时被拉到
 * 10s 以上，击穿了旧判据的固定 10s 去重窗，重复投递 openExternalFolder。
 *
 * 下面用**报告提供的当天日志时间戳**做时序重放（把绝对时刻换成相对 ms）。
 * 注：该日志所在 userData 与当前工作机不同，本机日志里没有这条记录，故这些
 * 时刻按「已报告的复现现场」对待；本机可独立佐证的是**机制**本身（15 个日志
 * 分片里 6 次 relaunch 的 swept 值全为 0、其中 5 次是空转）。
 * 时序重放的价值在于把「旧判据会击穿、新判据不击穿」变成可执行锚点。
 */

import { describe, expect, it } from 'vitest';

import {
  decideExternalFolderDelivery,
  decideLockFailureAction,
  EXTERNAL_FOLDER_FALLBACK_WINDOW_MS,
  EXTERNAL_FOLDER_SAME_TARGET_WINDOW_MS,
  externalFolderLockPayload,
  initialDeliveryState,
  isSweptArgv,
  normalizeExternalFolderKey,
  readExternalFolderSource,
  type DeliveryState,
  type ExternalFolderEvent,
  type ExternalFolderSource,
} from './externalFolderGate';

const FOLDER = 'D:\\tools\\sample-app';
/** 当天现场：15:49:21.981 起算的相对毫秒。 */
const T = { b1: 0, b2: 2441, created: 6719, b3: 12640, b4: 15998 };

/** 第二实例（首环，非 swept）。 */
const P2: ExternalFolderSource = { bootId: 'boot-second', sweptDescendant: false };
/** --cs-swept 后代（relaunch 产物）。 */
const SWEPT: ExternalFolderSource = { bootId: 'boot-swept', sweptDescendant: true };

/** 按顺序喂入一串事件，返回每次的投递判定与终态。 */
function replay(
  events: Array<{ folder: string; source: ExternalFolderSource | null; at: number }>,
  state: DeliveryState = initialDeliveryState(),
): { delivered: number[]; reasons: string[]; state: DeliveryState } {
  const delivered: number[] = [];
  const reasons: string[] = [];
  let s = state;
  events.forEach((e, i) => {
    const d = decideExternalFolderDelivery(s, { folder: e.folder, source: e.source }, e.at);
    reasons.push(d.reason);
    if (d.deliver) delivered.push(i);
    s = d.state;
  });
  return { delivered, reasons, state: s };
}

describe('normalizeExternalFolderKey — 平台大小写规范化', () => {
  it('win32 下大小写不敏感（盘符/路径段差异不得穿透去重）', () => {
    expect(normalizeExternalFolderKey('D:\\Repo\\App', 'win32')).toBe(normalizeExternalFolderKey('d:\\repo\\app', 'win32'));
  });

  it('非 win32 保留原始大小写', () => {
    expect(normalizeExternalFolderKey('/Repo/App', 'linux')).toBe('/Repo/App');
    expect(normalizeExternalFolderKey('/Repo/App', 'linux')).not.toBe(normalizeExternalFolderKey('/repo/app', 'linux'));
  });
});

describe('readExternalFolderSource / externalFolderLockPayload — 广播来源标记的 wire 形状', () => {
  it('payload 与 reader 成对：写进去能原样读出来', () => {
    const s: ExternalFolderSource = { bootId: 'b-1', sweptDescendant: true };
    expect(readExternalFolderSource(externalFolderLockPayload(s))).toEqual(s);
  });

  it('形状不符 / 空值 → 视为来源不可识别（退回时间窗兜底）', () => {
    expect(readExternalFolderSource(undefined)).toBeNull();
    expect(readExternalFolderSource(null)).toBeNull();
    expect(readExternalFolderSource('nope')).toBeNull();
    expect(readExternalFolderSource({})).toBeNull();
    expect(readExternalFolderSource({ csExternalFolderSource: {} })).toBeNull();
    expect(readExternalFolderSource({ csExternalFolderSource: { bootId: '', sweptDescendant: false } })).toBeNull();
    expect(readExternalFolderSource({ csExternalFolderSource: { bootId: 'b', sweptDescendant: 'yes' } })).toBeNull();
  });
});

describe('isSweptArgv — argv 兜底通道（首实例为未升级老版本时）', () => {
  it('识别 --cs-swept', () => {
    expect(isSweptArgv(['electron', 'D:\\tools\\sample-app', '--cs-swept'])).toBe(true);
    expect(isSweptArgv(['electron', 'D:\\tools\\sample-app'])).toBe(false);
  });
});

describe('回归锚点：2026-09-28 15:49 现场 4 次广播', () => {
  /**
   * 现场真实序列（相对 ms）：
   *   b1  0      第 2 实例首次拿锁失败 → 广播#1（投递，用户看到新建页）
   *   b2  2441   同进程清孤儿后重试锁   → 广播#2（同 bootId）
   *   b3  12640  --cs-swept 后代拿锁失败 → 广播#3（击穿旧 10s 窗 → 拉回新建页）
   *   b4  15998  swept 进程收尾又广播    → 广播#4
   */
  const scene = [
    { folder: FOLDER, source: P2, at: T.b1 },
    { folder: FOLDER, source: P2, at: T.b2 },
    { folder: FOLDER, source: SWEPT, at: T.b3 },
    { folder: FOLDER, source: SWEPT, at: T.b4 },
  ];

  it('新判据：整条链只投递第 1 次（会话不会被二次清空）', () => {
    const r = replay(scene);
    expect(r.delivered).toEqual([0]);
    expect(r.reasons).toEqual(['first', 'same-boot', 'swept-descendant', 'swept-descendant']);
  });

  it('固话旧判据的失效点：b3 距上次**投递** 12.64s，击穿 10s 窗', () => {
    // 旧实现比较 now - lastDelivered.at，而 at 只在真正投递时推进（b2 被抑制不推进）。
    const lastDeliveredAt = T.b1;
    const OLD_WINDOW_MS = 10_000;
    expect(T.b3 - lastDeliveredAt).toBe(12_640);
    expect(T.b3 - lastDeliveredAt).toBeGreaterThan(OLD_WINDOW_MS); // 旧判据在此放行 → 故障
    // 报告正文按「b2→b3 = 10.199s」估算，但真正的比较基准是上次投递时刻：
    // 击穿量 12.64s，比「超出 199ms」宽裕得多 —— 调阈值治不了本。
    expect(T.b3 - T.b2).toBe(10_199);
  });

  it('新判据下击穿与阈值大小无关：即使链路拉到 1 小时也只投递一次', () => {
    const r = replay([
      { folder: FOLDER, source: P2, at: 0 },
      { folder: FOLDER, source: P2, at: 3_600_000 }, // 同 bootId 的重试
      { folder: FOLDER, source: SWEPT, at: 3_600_100 }, // swept 后代
    ]);
    expect(r.delivered).toEqual([0]);
    expect(r.reasons).toEqual(['first', 'same-boot', 'swept-descendant']);
  });

  it('即使 swept 后代与上次目标文件夹不同也不放行（回声不是新意图）', () => {
    const r = replay([
      { folder: FOLDER, source: P2, at: T.b1 },
      { folder: 'D:\\other\\repo', source: SWEPT, at: T.b3 },
    ]);
    expect(r.delivered).toEqual([0]);
    expect(r.reasons[1]).toBe('swept-descendant');
  });

  it('把窗口放宽到 30s 也不够：swept 标记缺失时靠兜底窗，链一旦更长仍会击穿', () => {
    // 来源不可识别（老版本进程）：退回兜底窗。b3 落在 30s 内 → 抑制（正确）。
    const r = replay([
      { folder: FOLDER, source: null, at: T.b1 },
      { folder: FOLDER, source: null, at: T.b3 },
    ]);
    expect(r.delivered).toEqual([0]);
    expect(r.reasons[1]).toBe('fallback-window');
    // 但若链路拉到 30s 之外，兜底窗同样击穿 —— 这正是必须靠来源判据的原因。
    const r2 = replay([
      { folder: FOLDER, source: null, at: T.b1 },
      { folder: FOLDER, source: null, at: T.b1 + EXTERNAL_FOLDER_FALLBACK_WINDOW_MS + 1 },
    ]);
    expect(r2.delivered).toEqual([0, 1]);
    expect(r2.reasons[1]).toBe('window-expired');
  });
});

describe('真实意图不得被误杀', () => {
  it('新进程、同目标、已出 10s 窗 → 放行（用户的再次打开不被吞掉）', () => {
    const r = replay([
      { folder: FOLDER, source: P2, at: T.b1 },
      { folder: FOLDER, source: { bootId: 'boot-later', sweptDescendant: false }, at: T.b1 + EXTERNAL_FOLDER_SAME_TARGET_WINDOW_MS },
    ]);
    expect(r.delivered).toEqual([0, 1]);
    expect(r.reasons[1]).toBe('window-expired');
  });

  it('新进程但仍在窗内 → 抑制（与「同一次动作被启两次」不可区分，取代价小的一侧）', () => {
    const r = replay([
      { folder: FOLDER, source: P2, at: T.b1 },
      { folder: FOLDER, source: { bootId: 'boot-later', sweptDescendant: false }, at: T.b2 },
    ]);
    expect(r.delivered).toEqual([0]);
    expect(r.reasons[1]).toBe('same-folder-window');
  });

  it('目标不同 → 放行（新的用户意图）', () => {
    const r = replay([
      { folder: FOLDER, source: P2, at: T.b1 },
      { folder: 'D:\\demo\\deepseek-harness', source: P2, at: T.b2 },
    ]);
    expect(r.delivered).toEqual([0, 1]);
    expect(r.reasons[1]).toBe('different-folder');
  });

  it('大小写不同的同一目录仍视为同一目标（win32）', () => {
    const r = replay([
      { folder: 'D:\\Software\\sample-app', source: P2, at: T.b1 },
      { folder: 'D:\\tools\\sample-app', source: { bootId: 'boot-other', sweptDescendant: false }, at: T.b2 },
    ]);
    expect(r.delivered).toEqual([0]);
    expect(r.reasons[1]).toBe('same-folder-window');
  });

  it('来源不可识别且已出兜底窗 → 放行', () => {
    const r = replay([
      { folder: FOLDER, source: null, at: T.b1 },
      { folder: FOLDER, source: null, at: T.b1 + EXTERNAL_FOLDER_FALLBACK_WINDOW_MS },
    ]);
    expect(r.delivered).toEqual([0, 1]);
    expect(r.reasons[1]).toBe('window-expired');
  });
});

describe('swept 抑制不污染状态（防「回声先于真广播到达」乱序）', () => {
  /**
   * 承重性质：swept 分支返回**原 state 引用**（不推进）。若它误推进了状态，
   * 一次先到的 swept 回声就会把 key/bootId 写脏，导致紧随其后的**真实**广播
   * 被判成 same-boot / 窗内而吞掉 —— 用户右键后什么都不发生。
   */
  it('swept 先到 → 不建立状态；随后的真实广播仍以 first 投递', () => {
    const r = replay([
      { folder: FOLDER, source: SWEPT, at: 0 },
      { folder: FOLDER, source: P2, at: 10 },
    ]);
    expect(r.delivered).toEqual([1]);
    expect(r.reasons).toEqual(['swept-descendant', 'first']);
  });

  it('真实广播先到、swept 后到 → 状态未被 swept 改写（at/bootId 保持首投值）', () => {
    const first = decideExternalFolderDelivery(initialDeliveryState(), { folder: FOLDER, source: P2 }, 1000);
    const afterSwept = decideExternalFolderDelivery(first.state, { folder: FOLDER, source: SWEPT }, 999_999);
    expect(afterSwept.deliver).toBe(false);
    expect(afterSwept.state).toBe(first.state); // 同一引用
    expect(afterSwept.state.at).toBe(1000);
    expect(afterSwept.state.bootId).toBe('boot-second');
  });
});

describe('冷启动与 second-instance 交错（共用同一 deliveryState）', () => {
  /**
   * 首实例冷启动带目录（真实意图）后，他进程广播同一目录 —— 走 ⑤ 同目标 10s 窗
   * 抑制，不会二次清空会话；乱序（广播先到、冷启动投递后到）由 ③ 同 bootId 拦下。
   */
  it('冷启动先投递 → 随后他进程同目标广播被 10s 窗抑制', () => {
    const coldLaunch: ExternalFolderSource = { bootId: 'boot-self', sweptDescendant: false };
    const r = replay([
      { folder: FOLDER, source: coldLaunch, at: 120 },
      { folder: FOLDER, source: P2, at: 5000 },
    ]);
    expect(r.delivered).toEqual([0]);
    expect(r.reasons[1]).toBe('same-folder-window');
  });

  it('乱序：他进程广播先到 → 冷启动自身的延迟投递被同 bootId 拦下（不会双投）', () => {
    const coldLaunch: ExternalFolderSource = { bootId: 'boot-self', sweptDescendant: false };
    const r = replay([
      { folder: FOLDER, source: P2, at: 100 },
      { folder: FOLDER, source: coldLaunch, at: 120 },
    ]);
    expect(r.delivered).toEqual([0]);
    expect(r.reasons[1]).toBe('same-folder-window'); // 不同 bootId，落 10s 窗
  });
});

describe('swept 后代若**赢得**锁：其自身冷启动投递不得被当作回声抑制', () => {
  /**
   * 自愈链的 swept 后代并非永远是回声：当 `swept > 0`（确实清掉了孤儿）时，
   * relaunch 出来的进程可能成功拿到锁、成为新的首实例。此时它 argv 里那个
   * 目录就是用户当初右键的目标 —— 是真实意图。
   *
   * 这正是 index.ts 里 `SELF_COLD_LAUNCH_SOURCE` 刻意把 sweptDescendant 置为
   * false 的原因：若沿用 SELF_SOURCE（sweptDescendant=true），这条唯一的自救
   * 路径会被判成 swept-descendant 而**静默吞掉用户的打开意图**。
   */
  it('冷启动来源标记（非 swept）→ 投递；若误标 swept → 被抑制（故必须区分）', () => {
    const coldLaunchReal: ExternalFolderSource = { bootId: 'boot-winner', sweptDescendant: false };
    const coldLaunchIfMislabeled: ExternalFolderSource = { bootId: 'boot-winner', sweptDescendant: true };

    const ok = replay([{ folder: FOLDER, source: coldLaunchReal, at: 0 }]);
    expect(ok.delivered).toEqual([0]);
    expect(ok.reasons[0]).toBe('first');

    const swallowed = replay([{ folder: FOLDER, source: coldLaunchIfMislabeled, at: 0 }]);
    expect(swallowed.delivered).toEqual([]);
    expect(swallowed.reasons[0]).toBe('swept-descendant');
  });
});

describe('decideLockFailureAction — 锁失败后是否还值得 relaunch', () => {
  /**
   * 回归锚点（对抗评审发现）：`sweepOrphanEngines()` 的旧契约把「跑完了没清到」
   * 与「没跑成（非 win32 / PowerShell 失败/超时）」都返回 0，据此裁掉 relaunch
   * 会把「清扫失败但其实没有活实例」误判成「活实例持锁」—— 表现为用户双击后
   * 没有任何窗口出现（首次拿锁失败的广播无人接收），而旧逻辑 relaunch 一次能自救。
   */
  it('清扫跑完且没清到孤儿 → exit（锁确被活实例持有，relaunch 必然无效）', () => {
    expect(decideLockFailureAction({ sweepRan: true, sweptCount: 0, alreadySwept: false })).toBe('exit');
  });

  it('清扫没跑成（失败/超时/非 win32）→ relaunch（可能压根没有活实例）', () => {
    expect(decideLockFailureAction({ sweepRan: false, sweptCount: 0, alreadySwept: false })).toBe('relaunch');
  });

  it('清掉了孤儿 → relaunch（锁可能确由已死进程残留）', () => {
    expect(decideLockFailureAction({ sweepRan: true, sweptCount: 3, alreadySwept: false })).toBe('relaunch');
  });

  it('已 relaunch 过仍失败 → exit（防无限链）', () => {
    expect(decideLockFailureAction({ sweepRan: false, sweptCount: 0, alreadySwept: true })).toBe('exit');
    expect(decideLockFailureAction({ sweepRan: true, sweptCount: 5, alreadySwept: true })).toBe('exit');
  });

  it('绝不出现「relaunch 后再 relaunch」的无限链', () => {
    for (const sweepRan of [true, false]) {
      for (const sweptCount of [0, 1, 9]) {
        expect(decideLockFailureAction({ sweepRan, sweptCount, alreadySwept: true })).toBe('exit');
      }
    }
  });
});

describe('decideExternalFolderDelivery — 纯函数契约', () => {
  const event: ExternalFolderEvent = { folder: FOLDER, source: P2 };

  it('不改入参、不改状态对象（返回新状态）', () => {
    const state = initialDeliveryState();
    const snapshot = JSON.stringify(state);
    const d = decideExternalFolderDelivery(state, event, 1000);
    expect(JSON.stringify(state)).toBe(snapshot);
    expect(d.state).not.toBe(state);
  });

  it('抑制时不推进状态（at 保持上次投递时刻，故 elapsed 是真实的）', () => {
    const first = decideExternalFolderDelivery(initialDeliveryState(), event, 1000);
    const dup = decideExternalFolderDelivery(first.state, event, 5000);
    expect(dup.deliver).toBe(false);
    expect(dup.state).toBe(first.state); // 同一引用：未推进
    expect(dup.state.at).toBe(1000);
  });

  it('首投后同 bootId 的重试一律抑制，与时间无关（不受阈值大小影响）', () => {
    let s = decideExternalFolderDelivery(initialDeliveryState(), event, 0).state;
    for (const at of [1, 100, 60_000, 3_600_000]) {
      const d = decideExternalFolderDelivery(s, event, at);
      expect(d.deliver).toBe(false);
      expect(d.reason).toBe('same-boot');
      s = d.state;
    }
  });
});
