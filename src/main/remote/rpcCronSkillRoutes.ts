/**
 * Cron, skill proposal, and slash command RPC route definitions.
 */

import * as cronSkillHandlers from './rpcCronSkillHandlers';
import { defineRpcRoutes, type RpcRouteTable } from './rpcRoutes';

export function createCronSkillRoutes(cronSkillHost: () => cronSkillHandlers.RpcCronSkillHost): RpcRouteTable {
  return defineRpcRoutes({
    'skill.proposalSave': (params) => cronSkillHandlers.skillProposalSave(cronSkillHost(), params),
    'skill.proposalStatus': (params) => cronSkillHandlers.skillProposalStatus(cronSkillHost(), params),
    'slash.list': (params) => cronSkillHandlers.slashList(cronSkillHost(), params),
    'cron.list': (_params, ctx) => cronSkillHandlers.cronList(cronSkillHost(), ctx),
    'cron.save': (params) => cronSkillHandlers.cronSave(cronSkillHost(), params),
    'cron.delete': (params) => cronSkillHandlers.cronDelete(cronSkillHost(), params),
    'cron.runs': (params, ctx) => cronSkillHandlers.cronRuns(cronSkillHost(), params, ctx),
    'cron.cancelRun': (params) => cronSkillHandlers.cronCancelRun(cronSkillHost(), params),
    'cron.trigger': (params) => cronSkillHandlers.cronTrigger(cronSkillHost(), params),
    'cron.railAct': (params) => cronSkillHandlers.cronRailAct(cronSkillHost(), params),
  });
}
