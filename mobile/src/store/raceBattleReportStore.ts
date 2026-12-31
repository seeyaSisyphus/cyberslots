/**
 * raceBattleReportStore — 手机端全局赛马战报抽屉状态（独立于大体积 remoteStore.ts）。
 *
 * 允许对话内赛马结果里程碑卡、统计卡、完赛横幅与缩略图在任意页面直接打开战报，
 * 无需切页或打断当前阅读位置；缺省 raceViewModel 的按需拉取由 `RaceBattleReportSheetHost` 单点负责。
 */
import { create } from 'zustand';

interface RaceBattleReportSheetState {
  raceId: string | null;
  open: (raceId: string) => void;
  close: () => void;
}

export const useRaceBattleReportStore = create<RaceBattleReportSheetState>((set) => ({
  raceId: null,
  open: (raceId) => set({ raceId }),
  close: () => set({ raceId: null }),
}));
