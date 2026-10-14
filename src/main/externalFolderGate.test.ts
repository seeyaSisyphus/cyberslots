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

import { tmpdir } from 'node:os';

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
  readExternalFolderTarget,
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

  /**
   * 尾部分隔符必须被剥掉（评审 F5）：`path.win32.resolve` 对**根**保留尾分隔符
   * （实测 `\\server\share\` 原样保留），若去重键只做小写，同一 UNC 根会产出两个
   * key → 判 `different-folder` → 同一次意图二次投递（契约 174 要防的方向）。
   */
  it('尾部路径分隔符不得穿透去重（UNC 根 / 盘根 / 普通目录）', () => {
    for (const platform of ['win32', 'linux'] as const) {
      expect(normalizeExternalFolderKey('\\\\server\\share\\', platform)).toBe(
        normalizeExternalFolderKey('\\\\server\\share', platform),
      );
      expect(normalizeExternalFolderKey('D:\\repo\\', platform)).toBe(
        normalizeExternalFolderKey('D:\\repo', platform),
      );
      expect(normalizeExternalFolderKey('/home/u/repo/', platform)).toBe(
        normalizeExternalFolderKey('/home/u/repo', platform),
      );
    }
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

/**
 * 目标目录随载荷广播 —— 2026-10-14 Windows 故障的修复核心。
 *
 * 广播方与首实例**未必是同一份程序**（实测：开发态 Electron 命令行广播给打包版首实例），
 * 首实例自行解析 argv 会把开发态 appPath 当成目标目录。故目标目录的判据跑在产生 argv
 * 的那个进程里，首实例只认结果；`null`（解析过、确实没有目标）必须与
 * `undefined`（老版本没这个字段）严格区分 —— 前者不投递，后者才退回本地解析。
 */
describe('readExternalFolderTarget / payload — 目标目录的 wire 形状', () => {
  it('payload 与 reader 成对：目标目录（含 null）都能原样读出', () => {
    const s: ExternalFolderSource = { bootId: 'b-1', sweptDescendant: false };
    expect(readExternalFolderTarget(externalFolderLockPayload(s, 'D:\\projects\\scanner'))).toBe(
      'D:\\projects\\scanner',
    );
    // 显式 null 与「字段缺失」必须可区分（JSON 会丢弃 undefined 键，故用 null 表达）
    expect(readExternalFolderTarget(externalFolderLockPayload(s, null))).toBeNull();
    expect(readExternalFolderTarget(externalFolderLockPayload(s, '   '))).toBeNull();
  });

  it('字段缺失 / 形状不符 → undefined（调用方退回本地 argv 解析）', () => {
    expect(readExternalFolderTarget(undefined)).toBeUndefined();
    expect(readExternalFolderTarget(null)).toBeUndefined();
    expect(readExternalFolderTarget('nope')).toBeUndefined();
    expect(readExternalFolderTarget({})).toBeUndefined();
    // 老版本广播方：只有来源标记、没有目标目录键
    expect(
      readExternalFolderTarget({ csExternalFolderSource: { bootId: 'b', sweptDescendant: false } }),
    ).toBeUndefined();
    expect(readExternalFolderTarget({ csExternalFolderTarget: 42 })).toBeUndefined();
  });

  /**
   * 评审 F4：`folder` 省略时必须**不写这个键**，否则「漏传参」会被读成「解析过、无目标」，
   * 首实例就不再回退 argv → 真实打开被静默吞掉。undefined（不写）与 null（写了、值为空）
   * 是两种不同语义，必须分别钉住。
   */
  it('省略 folder ⇒ 不写键（读者得到 undefined → 可回退 argv）；显式 null ⇒ 写键', () => {
    const s: ExternalFolderSource = { bootId: 'b-3', sweptDescendant: false };
    const omitted = externalFolderLockPayload(s);
    expect('csExternalFolderTarget' in omitted).toBe(false);
    expect(readExternalFolderTarget(omitted)).toBeUndefined();
    expect('csExternalFolderTarget' in externalFolderLockPayload(s, null)).toBe(true);
    expect(readExternalFolderTarget(externalFolderLockPayload(s, null))).toBeNull();
  });

  it('JSON 往返（Electron 实际传输形态）后语义不变', () => {
    const s: ExternalFolderSource = { bootId: 'b-2', sweptDescendant: true };
    const roundTrip = (payload: Record<string, unknown>) =>
      readExternalFolderTarget(JSON.parse(JSON.stringify(payload)));
    expect(roundTrip(externalFolderLockPayload(s, 'D:\\a\\b'))).toBe('D:\\a\\b');
    expect(roundTrip(externalFolderLockPayload(s, null))).toBeNull();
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

  it('大小写不同的同一目录仍视为同一目标（按运行平台的大小写口径）', () => {
    // 该用例断言的是「大小写口径」本身（win32 不敏感 / 其余平台敏感），故路径必须
    // 在该平台上**真实存在**才能落到口径分支：
    //   · win32：把 `C:\Users` 当小写写（`c:\users`），系统本就不区分 → 同一目标；
    //   · 其余：对 tmpdir 做大小写翻转，Linux 上这是**不同**路径 → 放行。
    // 旧写法用 Windows 盘符字面量（`D:\Software\…` vs `d:\software\…`）：在 Linux 上
    // `normalizeExternalFolderKey` 保留大小写 → 必然判成两个目标，该用例**只在 Windows
    // 能过**（2026-10-14 本机顺手改成平台无关，否则它就是一条在开发机上永远红的假信号）。
    const base = process.env.USERPROFILE ?? process.env.HOME ?? tmpdir();
    const flip = (s: string) => (s === s.toUpperCase() ? s.toLowerCase() : s.toUpperCase());
    const first = process.platform === 'win32' ? base.toLowerCase() : base;
    const second = process.platform === 'win32' ? base.toUpperCase() : flip(base);
    const r = replay([
      { folder: first, source: P2, at: T.b1 },
      { folder: second, source: { bootId: 'boot-other', sweptDescendant: false }, at: T.b2 },
    ]);
    if (process.platform === 'win32') {
      expect(r.delivered).toEqual([0]);
      expect(r.reasons[1]).toBe('same-folder-window');
    } else {
      expect(r.delivered).toEqual([0, 1]);
      expect(r.reasons[1]).toBe('different-folder');
    }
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
