/**
 * composition/application — 跨端应用层唯一组装根（Commit 1.5 / 2.1）。
 *
 * 两条传输入口（桌面 `registerIpc` 与手机 `RemoteService`）消费同一份 `ApplicationServices`
 * 实例，从而在同一进程内保持会话状态、设置广播、派发护栏、Worktree 合流与目录列表的
 * 完全同源。单元测试在未传入 `application` 时可通过同一工厂按需组装隔离实例。
 *
 * 注意 D6 约束：本模块只依赖 `../app/*`，绝不直接 import `../cron/*` 或 `../race/*`。
 */

import { ArchiveDeleteFlowService } from '../app/archiveDeleteFlow';
import { CronAppService, type CronAppDeps } from '../app/cronApp';
import { createDomainEventBus, type DomainEventBus } from '../app/domainEventBus';
import { RaceControlAppService, type RaceControlAppDeps } from '../app/raceControl';
import { SessionDispatchAppService, type SessionDispatchDeps } from '../app/sessionDispatch';
import { SessionLinkAppService, type SessionLinkAppDeps } from '../app/sessionLinkApp';
import { SessionLifecycleService, type SessionLifecycleDeps } from '../app/sessionLifecycle';
import type { SessionQueryPort } from '../app/sessionPort';
import { SkillProposalAppService, type SkillProposalDeps } from '../app/skillProposal';
import { SubagentRoleAppService, type SubagentRoleAppDeps } from '../app/subagentRole';
import { UpdateSettingsService, type UpdateSettingsDeps } from '../app/updateSettings';
import { WorkspaceCatalogAppService, type WorkspaceCatalogDeps } from '../app/workspaceCatalog';
import { WorktreeAppService, type WorktreeAppDeps } from '../app/worktreeApp';

export interface ApplicationDeps extends Omit<UpdateSettingsDeps, 'sessions'>, Omit<SessionLifecycleDeps, 'sessions' | 'cron'> {
  sessions: UpdateSettingsDeps['sessions'] &
    SessionLifecycleDeps['sessions'] &
    Pick<SessionQueryPort, 'list'> &
    SessionDispatchDeps['sessions'] &
    SkillProposalDeps['sessions'] &
    WorktreeAppDeps['sessions'] &
    WorkspaceCatalogDeps['sessions'] &
    SubagentRoleAppDeps['sessions'];
  cron?: CronAppDeps['cron'] & SessionLifecycleDeps['cron'];
  race?: RaceControlAppDeps['race'] & SessionLifecycleDeps['race'];
  domainEvents?: Pick<DomainEventBus, 'emit'>;
  skillService?: SkillProposalDeps['skillService'];
  managedSkillsRoot?: SkillProposalDeps['managedSkillsRoot'];
  worktree?: WorktreeAppDeps['worktree'];
  directUsage?: SessionDispatchDeps['directUsage'];
  xagent?: SessionDispatchDeps['xagent'];
  cronAttachRail?: SessionDispatchDeps['cronAttachRail'];
  cronHelpers?: CronAppDeps['cronHelpers'];
  trust?: RaceControlAppDeps['trust'];
  sessionLink?: SessionLinkAppDeps['sessionLink'];
}

export interface ApplicationServices {
  readonly settings: UpdateSettingsService;
  readonly sessionLifecycle: SessionLifecycleService;
  /** 归档批量删除的宿主单飞执行器（手机 / 桌面都只发起与投影，契约 188 跨端收口）。 */
  readonly archiveDeleteFlow: ArchiveDeleteFlowService;
  readonly sessionDispatch: SessionDispatchAppService;
  readonly sessionLink: SessionLinkAppService;
  readonly skillProposal: SkillProposalAppService;
  readonly worktree: WorktreeAppService;
  readonly workspaceCatalog: WorkspaceCatalogAppService;
  readonly cron: CronAppService;
  readonly subagentRole: SubagentRoleAppService;
  readonly raceControl: RaceControlAppService;
}

export function createApplicationServices(deps: ApplicationDeps): ApplicationServices {
  const domainEvents = deps.domainEvents ?? createDomainEventBus();
  const settings = new UpdateSettingsService({
    settings: deps.settings,
    sessions: deps.sessions,
    domainEvents,
  });
  const sessionLifecycle = new SessionLifecycleService({
    sessions: deps.sessions,
    cron: deps.cron as SessionLifecycleDeps['cron'],
    race: deps.race as SessionLifecycleDeps['race'],
    notifications: deps.notifications,
  });
  const archiveDeleteFlow = new ArchiveDeleteFlowService({
    sessions: deps.sessions,
    lifecycle: sessionLifecycle,
  });
  const sessionDispatch = new SessionDispatchAppService({
    sessions: deps.sessions,
    settings: deps.settings,
    directUsage: deps.directUsage,
    xagent: deps.xagent,
    notifications: deps.notifications,
    cronAttachRail: deps.cronAttachRail,
    domainEvents,
  });
  const sessionLink = new SessionLinkAppService({
    sessionLink: deps.sessionLink,
  });
  const skillProposal = new SkillProposalAppService({
    settings: deps.settings,
    sessions: deps.sessions,
    skillService: deps.skillService,
    managedSkillsRoot: deps.managedSkillsRoot,
    domainEvents,
  });
  const worktree = new WorktreeAppService({
    sessions: deps.sessions,
    settings: deps.settings,
    worktree: deps.worktree,
    dispatchPrompt: (input) => sessionDispatch.dispatchAsync(input),
  });
  const workspaceCatalog = new WorkspaceCatalogAppService({
    sessions: deps.sessions,
    settings: deps.settings,
    domainEvents,
  });
  const cron = new CronAppService({
    cron: deps.cron as CronAppDeps['cron'],
    sessions: deps.sessions,
    settings: deps.settings,
    cronHelpers: deps.cronHelpers,
  });
  const subagentRole = new SubagentRoleAppService({
    sessions: deps.sessions,
    settings: deps.settings,
  });
  const raceControl = new RaceControlAppService({
    race: deps.race,
    trust: deps.trust,
  });
  return {
    settings,
    sessionLifecycle,
    archiveDeleteFlow,
    sessionDispatch,
    sessionLink,
    skillProposal,
    worktree,
    workspaceCatalog,
    cron,
    subagentRole,
    raceControl,
  };
}
