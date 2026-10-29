/** 赛马角色交接准备与 SessionMeta 装配叶子；不持有会话或引擎运行时状态。 */
import type { AppSettings, EngineId, SessionMeta, UnifiedMessage } from '@shared/types';
import { buildInitialContextSeed } from '../systemPromptSeed';
import type { RaceContextSnapshot, RaceSessionHandover } from '@shared/raceContext';
import type { NativeCodec } from '../codec';
import type { HistoryImageOutcome } from '../visionBridge';
import { estimateSeedTokens } from '../historySeed';
import { joinSeed } from '../workspaceFacts';
import { nativeRaceHandover, type NativeHandoverResult } from './raceHistoryInjector';

export interface RaceHandoverHost {
  resolveWindow(engine: EngineId, modelId: string): Promise<number | undefined>;
  isVisionBridged(engine: EngineId, modelId: string): boolean;
  transcribe(sessionKey: string, engine: EngineId, modelId: string, messages: UnifiedMessage[]): Promise<Map<string, HistoryImageOutcome>>;
  encodeNative(codec: NativeCodec, cwd: string, model: string, history: UnifiedMessage[], preset?: string): NativeHandoverResult | undefined;
}

export async function prepareRaceHandover(
  snapshot: RaceContextSnapshot,
  engine: EngineId,
  modelId: string,
  cwd: string,
  agentPreset: string | undefined,
  host: RaceHandoverHost,
): Promise<RaceSessionHandover> {
  const visionBridged = host.isVisionBridged(engine, modelId);
  const [window, images] = await Promise.all([
    host.resolveWindow(engine, modelId),
    visionBridged ? host.transcribe(`race:${snapshot.raceId}`, engine, modelId, snapshot.messages) : Promise.resolve(undefined),
  ]);
  return nativeRaceHandover(snapshot, engine, modelId, cwd, window, agentPreset, host.encodeNative, visionBridged, images);
}

/** 降级补种：以最新历史重建种子，保留系统提示且不叠加任何旧历史段。 */
export function raceSeedWithInitial(
  meta: SessionMeta,
  seed: string,
  settings: AppSettings,
  roots: readonly string[] | undefined,
): string {
  const workspace = meta.workspaceId ? settings.workspaces.find((w) => w.id === meta.workspaceId) : undefined;
  const initial = buildInitialContextSeed(
    workspace ? { name: workspace.name, folders: roots ? [...roots] : workspace.folders } : undefined,
    settings.engineDefaults,
    meta.engine,
  );
  return joinSeed(initial, seed) ?? seed;
}

/** create 的单次 meta 映射：无快照时也只返回初始 contextSeed，不夹带其它键。 */
export function raceHandoverMetaFields(
  handover: RaceSessionHandover | undefined,
  initialContextSeed: string | undefined,
  engine: EngineId,
): Partial<SessionMeta> {
  if (!handover) return { contextSeed: initialContextSeed };
  return {
    contextSeed: handover.handover.channel === 'text'
      ? joinSeed(initialContextSeed, handover.handover.seed)
      : initialContextSeed,
    forkSeedCount: handover.messages.length,
    raceHandoverReceipt: handover.receipt,
    branchSeedTokens: handover.seedTokens + (initialContextSeed ? estimateSeedTokens(initialContextSeed.length) : 0),
    contextSeedIsHandover: handover.handover.channel === 'text' ? true : undefined,
    contextWindow: handover.window,
    engineSessionId: handover.handover.channel === 'native-file' ? handover.handover.engineSessionId : undefined,
    nativeHandoverPending: handover.handover.channel === 'native-pending' ? engine : undefined,
  };
}
