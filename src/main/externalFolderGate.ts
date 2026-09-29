/**
 * externalFolderGate — 「通过 CyberSlots 打开」外部文件夹事件的**投递判据**。
 *
 * 纯逻辑、不 import electron，可单测（与 windowPlacement 同款）。
 *
 * ── 为什么固定时间窗兜不住 ─────────────────────────────────────────────────
 * 旧判据是「同文件夹 + 距上次投递 < 10s → 抑制」。它默认「同一次右键产生的
 * 重复广播都落在 10s 内」，而这个前提在自愈链被拖长时会破。以 2026-09-28
 * 15:49（D:\tools\sample-app）实测时序为例：
 *
 *   21.981  第 2 实例首次 requestSingleInstanceLock 失败 → 广播#1 → 投递（用户看到新建页）
 *   24.422  同进程清孤儿后**重试**锁（bootId 不变）      → 广播#2 → 抑制（距投递 2.44s）
 *   28.700  用户创建会话成功
 *   34.621  --cs-swept 后代进程拿锁失败                  → 广播#3 → **判为新事件**
 *            → 渲染层 openExternalFolder 清空 activeSessionId → 用户被拉回新建页
 *
 * 判据比较的是 `now - lastDelivered.at`，而 `at` **只在真正投递时推进**（被抑制
 * 的事件不推进）。故击穿量 = 34.621 − 21.981 = 12.64s（超出 10s 窗 2.64s），
 * 不是「24.422 到 34.621 的 10.199s」—— 比报告估计的更宽裕，也就更说明调阈值
 * 治不了本：链路一旦再慢一点，20s、30s 同样会被击穿。
 *
 * ── 真正的判据是「来源」而非「时间」 ───────────────────────────────────────
 * 广播携带来源标记（`requestSingleInstanceLock(additionalData)` 是 Electron
 * 文档指定的可靠通道 —— argv 会被追加/重排，additionalData 不会）：
 *   - `sweptDescendant=true`（--cs-swept 后代）：这类进程存在的唯一理由就是
 *     重试那把**已被活实例持有**的锁，它产生的广播只是首环事件的回声，不可能是
 *     新的用户意图 → **一律抑制**（即使目标文件夹与上次不同、即使隔了很久）。
 *     这一条与时间无关，故自愈链被拖到 1 小时也不会击穿 —— 这正是本 bug 的修法。
 *   - 同 `bootId`：同一进程内多次调 requestSingleInstanceLock（重试）→ 一律抑制。
 *   - 另一进程指向**同一目标**：沿用旧的 10s 窗（防「同一次点击被启动两次」；
 *     不放大，以免吞掉用户正当的再次打开）。目标不同则直接放行。
 *   - 来源不可识别（广播方是老版本，载荷丢失）：退回 30s 兜底窗（须盖住整条链）。
 *
 * 窗口取 30s：实测这条链跨度可达 ~16s，兜底窗必须盖住整条链，否则广播方不带
 * 来源标记时就会原样复现本次故障。
 */

/** 单实例锁广播的来源标记（第二实例随 requestSingleInstanceLock 传给首实例）。 */
export interface ExternalFolderSource {
  /** 触发本次广播的进程 boot id（每次进程启动唯一）。 */
  bootId: string;
  /** 该进程是否为单实例自愈链 relaunch 的产物（argv 带 --cs-swept）。 */
  sweptDescendant: boolean;
}

/**
 * additionalData 里的命名空间键。Electron 会把 additionalData 原样传给首实例的
 * `second-instance`；占一个命名空间便于将来追加其它启动期载荷而不互相踩踏。
 */
export const EXTERNAL_FOLDER_SOURCE_KEY = 'csExternalFolderSource';

/** 第二实例传给首实例的 additionalData（与 readExternalFolderSource 共享同一形状）。 */
export function externalFolderLockPayload(source: ExternalFolderSource): Record<string, unknown> {
  return { [EXTERNAL_FOLDER_SOURCE_KEY]: { bootId: source.bootId, sweptDescendant: source.sweptDescendant } };
}

/**
 * 从 Electron `additionalData`（unknown）里安全读出来源标记；形状不符则视为不可识别
 * （老版本进程 / 传输异常 → 由调用方退回 argv 兜底或时间窗兜底）。
 */
export function readExternalFolderSource(data: unknown): ExternalFolderSource | null {
  if (!data || typeof data !== 'object') return null;
  const raw = (data as Record<string, unknown>)[EXTERNAL_FOLDER_SOURCE_KEY];
  if (!raw || typeof raw !== 'object') return null;
  const d = raw as Record<string, unknown>;
  if (typeof d.bootId !== 'string' || !d.bootId) return null;
  if (typeof d.sweptDescendant !== 'boolean') return null;
  return { bootId: d.bootId, sweptDescendant: d.sweptDescendant };
}

/** 一次待判定的外部文件夹事件。 */
export interface ExternalFolderEvent {
  folder: string;
  /** 来源不可识别（老进程/异常启动器）时为 null，退回时间窗兜底。 */
  source: ExternalFolderSource | null;
}

/** 去重状态机（模块级单例，只在**真正投递**时推进）。 */
export interface DeliveryState {
  /** 已投递目标文件夹的规范化键；null = 尚未投递过。 */
  key: string | null;
  /** 上次真正投递的时间戳（被抑制的事件不推进它）。 */
  at: number;
  /** 上次投递事件的来源进程 boot id（来源不可识别时为 null）。 */
  bootId: string | null;
}

/** 判定结果：是否投递 + 原因（原因进日志，便于线上排障与回归断言）。 */
export interface DeliveryDecision {
  deliver: boolean;
  reason:
    | 'first' // 首次投递
    | 'different-folder' // 目标不同 = 新的用户意图
    | 'window-expired' // 同一目标但已出对应时间窗 → 视为新的打开意图
    | 'swept-descendant' // 自愈链后代（--cs-swept），绝不重投
    | 'same-boot' // 同一进程的锁重试
    | 'same-folder-window' // 另一进程但仍在窗内（可能是同一次动作被启两次）
    | 'fallback-window'; // 来源不可识别且仍在兜底窗内
  state: DeliveryState;
}

/**
 * 兜底时间窗（**来源不可识别**时）：必须盖住整条自愈链。来源标记由**广播方**
 * （第二实例）随 `requestSingleInstanceLock` 传出；若广播方是未升级的老版本，
 * 它不会带 additionalData，首实例只能靠时间窗兜底。实测链路跨度 ~16s，取 30s 留余量。
 */
export const EXTERNAL_FOLDER_FALLBACK_WINDOW_MS = 30_000;

/**
 * 可识别「另一进程」时的同目标窗（沿用旧实现的 10s）。这条分支**不是**在防自愈链
 * ——链的重复广播必然是同 bootId（同进程重试）或 swept 后代，两者已在前面与时间
 * 无关地拦掉。它只防「同一次点击被启动了两次」（shell 动词重复触发），那种情况
 * 相隔极近。刻意不放大到 30s：那会把用户 10~30s 内**正当的**再次打开同一目录
 * 也吞掉，表现为「点了没反应」。
 */
export const EXTERNAL_FOLDER_SAME_TARGET_WINDOW_MS = 10_000;

/** 未投递过任何事件的初始状态。 */
export function initialDeliveryState(): DeliveryState {
  return { key: null, at: 0, bootId: null };
}

/**
 * 去重键规范化：Windows 文件系统大小写不敏感，盘符/路径段大小写差异
 * （`D:\repo` vs `d:\repo`）不得穿透去重。
 */
export function normalizeExternalFolderKey(folder: string, platform: string = process.platform): string {
  return platform === 'win32' ? folder.toLowerCase() : folder;
}

/**
 * 从广播 argv 兜底识别自愈链后代。additionalData 是首选通道，但首实例可能是
 * 未升级的老版本（读不到 additionalData），而 `--cs-swept` 是 relaunch 时由本
 * 程序自己追加的，必然出现在 argv 里 —— 两条独立路径互为保险。
 *
 * 已知边界：若用户/脚本手工传 `--cs-swept`，会被当成自愈链后代而抑制（表现为
 * 「点了没反应」，去掉该 flag 即恢复）。该 flag 是私有实现细节，概率极低，
 * 属知情取舍 —— 不为此加更复杂的来源校验（那会让真正的 relaunch 后代漏网）。
 */
export function isSweptArgv(argv: readonly string[]): boolean {
  return argv.includes('--cs-swept');
}

/** 单实例锁两次都没拿到后的处置动作。 */
export type LockFailureAction = 'relaunch' | 'exit';

/**
 * 单实例锁两次都没拿到后该怎么办。与 `decideExternalFolderDelivery` 同属
 * 「单实例自愈链」的客户端判据，故同放本模块。
 *
 * 判据的关键是把「清扫跑完了、没清到孤儿」（= 锁被活实例持有，relaunch 必然
 * 无效，只会再走一遍链并多广播一次）与「清扫没能执行」（= 失败/超时/非 win32，
 * 可能压根没有活实例）分开 —— 后者必须保留 relaunch 这条自救路径，否则会
 * 「双击没反应、窗口永不出现」。
 *
 * 已知残余（知情取舍）：若「锁被**清扫模式外**的进程持有、且无活实例」，清扫会
 * 返回 ran:true/killed:0，本判据判 exit。此时旧逻辑的 relaunch 同样拿不到锁、
 * 一样退出，故最终结果不变（只是少了 ~10s 启动风暴与一次多余广播）。
 */
export function decideLockFailureAction(input: {
  /** 清扫是否真正执行（非 win32 / 脚本失败/超时为 false）。 */
  sweepRan: boolean;
  /** 清掉的孤儿数。 */
  sweptCount: number;
  /** 本进程是否已是 relaunch 产物（argv 带 --cs-swept）。 */
  alreadySwept: boolean;
}): LockFailureAction {
  if (input.sweepRan && input.sweptCount === 0) return 'exit'; // 锁被活实例持有
  if (!input.alreadySwept) return 'relaunch'; // 清了孤儿，或清扫没跑成：值得重试一次
  return 'exit'; // 已 relaunch 过仍失败 → 确有活实例
}

/**
 * 判定一次外部文件夹事件是否投递。纯函数：不读时钟、不改入参，
 * 时间与状态由调用方注入（可单测、可按真实日志时序重放）。
 */
export function decideExternalFolderDelivery(
  state: DeliveryState,
  event: ExternalFolderEvent,
  now: number,
): DeliveryDecision {
  const key = normalizeExternalFolderKey(event.folder);
  const source = event.source;

  // ① 自愈链后代（--cs-swept）的广播只是首环事件的回声：这类进程存在的唯一
  //    理由就是重试那把已被活实例持有的锁，不可能是新的用户意图。放在最前 ——
  //    即使目标文件夹与上次不同也不放行。
  //    这个"过宽"是无害的：`app.relaunch` 原样复用 argv（`process.argv.slice(1)`），
  //    所以 swept 后代携带的目录必然与它所属链的首环相同，不可能带出第二个目录。
  //    故本分支不会吞掉任何用户的真实打开意图。
  if (source?.sweptDescendant) return { deliver: false, reason: 'swept-descendant', state };

  // ② 目标不同 = 新的用户意图：放行并重置链。③ 首次投递：放行。
  if (state.key === null || key !== state.key) {
    return {
      deliver: true,
      reason: state.key === null ? 'first' : 'different-folder',
      state: { key, at: now, bootId: source?.bootId ?? null },
    };
  }

  // ④ 同一进程的锁重试（一次启动内 requestSingleInstanceLock 被调多次）。
  if (source?.bootId && state.bootId === source.bootId) {
    return { deliver: false, reason: 'same-boot', state };
  }

  // ⑤ 另一进程（非 swept）指向**同一目标**：可能是又一次真实右键，也可能是
  //    「同一次点击被启动了两次」（异常启动器 / shell 动词重复触发）—— 二者在事件层
  //    不可区分。按非对称代价取舍：误投递会清空 activeSessionId、把用户正在用的会话
  //    硬拉回新建页（本 bug 本身）；误抑制只是让用户重试一次，而窗口已被聚焦、且他
  //    已在该目录的新建页上。故沿用旧的 10s 窗（不放大：放大会把正当的再次打开吞掉）。
  if (source?.bootId) {
    if (now - state.at < EXTERNAL_FOLDER_SAME_TARGET_WINDOW_MS) {
      return { deliver: false, reason: 'same-folder-window', state };
    }
    return { deliver: true, reason: 'window-expired', state: { key, at: now, bootId: source.bootId } };
  }

  // ⑥ 来源不可识别（老版本进程 / 异常启动器）：只能靠时间窗，且窗口必须盖住
  //    整条自愈链（实测 ~16s），否则来源标记一旦丢失就原样复现本次故障。
  if (now - state.at < EXTERNAL_FOLDER_FALLBACK_WINDOW_MS) {
    return { deliver: false, reason: 'fallback-window', state };
  }

  return { deliver: true, reason: 'window-expired', state: { key, at: now, bootId: null } };
}
