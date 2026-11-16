/**
 * RemoteHost — 远程功能的统一生命周期管理接口。
 *
 * 职责：
 *   • 定义 remote 模块的公开 API（start/dispose/registerIpc/attachTaps）
 *   • 确保订阅资源对称释放（dispose 与 start/attach 顺序对应）
 *   • 为 desktop-only 构建提供 stub 实现（返回 undefined）
 */

import type { RaceEvent } from '@shared/race';
import type { SettingsStore } from './config/settings';
import type { SessionPort } from './app/sessionPort';
import type { NotificationCenter } from './notify/NotificationCenter';
import type { BrowserService } from './browser/BrowserService';
import type { ComputerService } from './computer/ComputerService';

/** RemoteHost 对赛马协调器的窄端口（结构子类型兼容 RaceManager，不耦合 race 实现目录）。 */
export interface RemoteHostRaceTarget {
  setRemoteEmitter(emitter: (raceId: string, event: RaceEvent) => void): void;
}

/** RemoteHost 端口定义 —— core 层只依赖此接口，不直接 import remote 实现 */
export interface RemoteHost {
  /** 启动远程连接（在 did-finish-load 后调用） */
  start(): void;
  
  /** 释放所有资源（订阅、定时器、连接） */
  dispose(): void;
  
  /** 注册远程 IPC 端点（需在 start 前调用） */
  registerIpc(settings: SettingsStore): void;
  
  /** 注册所有 event taps（需在 start 前完成） */
  attachTaps(
    race: RemoteHostRaceTarget,
    sessions: SessionPort,
    browser: BrowserService,
    computer: ComputerService,
    notifications: NotificationCenter,
  ): void;
}

/** 
 * Desktop-only stub implementation 
 * （桌面专用 profile 返回此空实现，不创建任何远程功能）
 */
export const RemoteHostStub: RemoteHost = {
  start(): void { /* no-op */ },
  dispose(): void { /* no-op */ },
  registerIpc(_settings: SettingsStore): void { /* no-op */ },
  attachTaps(
    _race: RemoteHostRaceTarget,
    _sessions: SessionPort,
    _browser: BrowserService,
    _computer: ComputerService,
    _notifications: NotificationCenter,
  ): void { /* no-op */ }
};
