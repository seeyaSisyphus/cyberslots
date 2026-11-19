/**
 * Shared domain model barrel — re-exports domain modules under `src/shared/domain/`.
 * All external `@shared/types` import paths remain 100% compatible.
 */

export type { EngineConfigsSnapshot } from './engineConfigs';
export {
  type TurnOrigin,
  type EngineStreamEvent,
  type HostSessionEvent,
  type ProductFeatureEvent,
  type AdapterEngineEvent,
  type EngineEventOwnership,
  ENGINE_EVENT_OWNERSHIP,
  engineEventOwnershipOf,
  isEngineStreamEvent,
  isHostSessionEvent,
  isProductFeatureEvent,
  isAdapterEngineEvent,
} from './engineEventOwnership';
export * from './domain/engine';
export * from './domain/worktree';
export * from './domain/usage';
export * from './domain/tower';
export * from './domain/ui';
export * from './domain/session';
export * from './domain/settings';
