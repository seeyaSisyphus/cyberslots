import { computeFamilyTimestamps, type SessionFamilyNode } from '@shared/sessionFamily';
import type { RaceGroup } from '@shared/race';
import type { SessionMeta } from '@shared/types';
import type { DerivedUsageSnapshot } from '../../usage/derivedCostRollup';
import { PermissionRouter, type PermissionHandler } from '../permissionRouter';

/**
 * 会话管理器跨子系统扩展点注册表：集中管理派生会话、赛马回调、权限路由与宿主子代理取消处理器。
 */
export class SessionDerivedRegistry {
  readonly permissionRouter = new PermissionRouter();
  readonly subagentCancelHandlers = new Map<
    string,
    (subagentId: string, sessionId: string) => Promise<boolean> | boolean
  >();
  permissionInterceptor: PermissionHandler | undefined;
  raceRoleSessionsOf: (parentSessionId: string) => string[] = () => [];
  raceById: (raceId: string) => RaceGroup | undefined = () => undefined;
  raceActiveForHost: (sessionId: string) => boolean = () => false;

  readonly derivedSessionResolvers = new Map<string, (parentSessionId: string) => string[]>();
  readonly derivedUsageResolvers = new Map<string, (parentSessionId: string) => DerivedUsageSnapshot[]>();
  readonly derivedActiveResolvers = new Map<string, (parentSessionId: string) => boolean>();
  readonly derivedContinuationResolvers = new Map<string, (parentSessionId: string) => boolean>();
  readonly derivedFamilyResolvers = new Map<string, () => SessionFamilyNode[]>();

  registerDerivedSessionsResolver(kind: string, resolver: (parentSessionId: string) => string[]): () => void {
    this.derivedSessionResolvers.set(kind, resolver);
    return () => {
      if (this.derivedSessionResolvers.get(kind) === resolver) this.derivedSessionResolvers.delete(kind);
    };
  }

  registerDerivedUsageResolver(
    kind: string,
    resolver: (parentSessionId: string) => DerivedUsageSnapshot[],
  ): () => void {
    this.derivedUsageResolvers.set(kind, resolver);
    return () => {
      if (this.derivedUsageResolvers.get(kind) === resolver) this.derivedUsageResolvers.delete(kind);
    };
  }

  registerDerivedActiveResolver(kind: string, resolver: (parentSessionId: string) => boolean): () => void {
    this.derivedActiveResolvers.set(kind, resolver);
    return () => {
      if (this.derivedActiveResolvers.get(kind) === resolver) this.derivedActiveResolvers.delete(kind);
    };
  }

  registerDerivedContinuationResolver(kind: string, resolver: (parentSessionId: string) => boolean): () => void {
    this.derivedContinuationResolvers.set(kind, resolver);
    return () => {
      if (this.derivedContinuationResolvers.get(kind) === resolver) this.derivedContinuationResolvers.delete(kind);
    };
  }

  registerDerivedFamilyResolver(kind: string, resolver: () => SessionFamilyNode[]): () => void {
    this.derivedFamilyResolvers.set(kind, resolver);
    return () => {
      if (this.derivedFamilyResolvers.get(kind) === resolver) this.derivedFamilyResolvers.delete(kind);
    };
  }

  derivedFamilyTimestamps(metas: readonly SessionMeta[]): Map<string, number> {
    if (this.derivedFamilyResolvers.size === 0) return computeFamilyTimestamps([...metas]);
    const nodes: SessionFamilyNode[] = [...metas];
    for (const resolve of this.derivedFamilyResolvers.values()) nodes.push(...resolve());
    return computeFamilyTimestamps(nodes);
  }

  derivedSessionSources(sessionId: string): Array<{ id: string; isRace: boolean }> {
    return [...this.derivedSessionResolvers.entries()].flatMap(([kind, fn]) =>
      fn(sessionId).map((id) => ({ id, isRace: kind === 'race' })),
    );
  }

  derivedClosedSnapshots(sessionId: string): DerivedUsageSnapshot[] {
    return [...this.derivedUsageResolvers.values()].flatMap((fn) => fn(sessionId));
  }

  hasActiveDerived(sessionId: string): boolean {
    return [...this.derivedActiveResolvers.values()].some((fn) => fn(sessionId));
  }

  hasPendingDerivedContinuation(sessionId: string): boolean {
    return [...this.derivedContinuationResolvers.values()].some((fn) => fn(sessionId));
  }

  registerSubagentCancelHandler(
    prefix: string,
    handler: (subagentId: string, sessionId: string) => Promise<boolean> | boolean,
  ): () => void {
    this.subagentCancelHandlers.set(prefix, handler);
    return () => {
      if (this.subagentCancelHandlers.get(prefix) === handler) {
        this.subagentCancelHandlers.delete(prefix);
      }
    };
  }

  dispatchHostSubagentCancel(subagentId: string, sessionId: string): Promise<boolean> | undefined {
    for (const [prefix, handler] of this.subagentCancelHandlers) {
      if (subagentId.startsWith(prefix)) {
        return Promise.resolve(handler(subagentId, sessionId));
      }
    }
    return undefined;
  }
}
