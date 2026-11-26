/**
 * Multi-model race RPC route definitions.
 */

import * as raceHandlers from './rpcRaceHandlers';
import { defineRpcRoutes, type RpcRouteTable } from './rpcRoutes';

export function createRaceRoutes(raceHost: () => raceHandlers.RpcRaceHost): RpcRouteTable {
  return defineRpcRoutes({
    'race.list': (params) => raceHandlers.raceList(raceHost(), params),
    'race.defaults': () => raceHandlers.raceDefaults(raceHost()),
    'race.create': (params) => raceHandlers.raceCreate(raceHost(), params),
    'race.get': (params) => raceHandlers.raceGet(raceHost(), params),
    'race.messages': (params) => raceHandlers.raceMessages(raceHost(), params),
    'race.subscribeLane': (params, ctx) => raceHandlers.raceSubscribeLane(raceHost(), params, ctx),
    'race.unsubscribeLane': (params, ctx) => raceHandlers.raceUnsubscribeLane(raceHost(), params, ctx),
    'race.messageBody': (params) => raceHandlers.raceMessageBody(raceHost(), params),
    'race.workflowTranscript': (params) => raceHandlers.raceWorkflowTranscript(raceHost(), params),
    'race.steer': (params) => raceHandlers.raceSteer(raceHost(), params),
    'race.cancelSteer': (params) => raceHandlers.raceCancelSteer(raceHost(), params),
    'race.dismissSteer': (params) => raceHandlers.raceDismissSteer(raceHost(), params),
    'race.stop': (params) => raceHandlers.raceStop(raceHost(), params),
    'race.resume': (params) => raceHandlers.raceResume(raceHost(), params),
    'race.adopt': (params) => raceHandlers.raceAdopt(raceHost(), params),
    'race.revise': (params) => raceHandlers.raceRevise(raceHost(), params),
    'race.finalize': (params) => raceHandlers.raceFinalize(raceHost(), params),
    'race.reopen': (params) => raceHandlers.raceReopen(raceHost(), params),
    'race.setPreJudgeMode': (params) => raceHandlers.raceSetPreJudgeMode(raceHost(), params),
    'race.artifact': (params) => raceHandlers.raceArtifact(raceHost(), params),
    'race.overrideAudit': (params) => raceHandlers.raceOverrideAudit(raceHost(), params),
    'race.eliminateRacer': (params) => raceHandlers.raceEliminateRacer(raceHost(), params),
    'race.retryRacer': (params) => raceHandlers.raceRetryRacer(raceHost(), params),
    'race.acceptPreJudge': (params) => raceHandlers.raceAcceptPreJudge(raceHost(), params),
    'race.dismissPreJudge': (params) => raceHandlers.raceDismissPreJudge(raceHost(), params),
    'race.updateRole': (params) => raceHandlers.raceUpdateRole(raceHost(), params),
    'race.stopRole': (params) => raceHandlers.raceStopRole(raceHost(), params),
    'race.restartPlanning': (params) => raceHandlers.raceRestartPlanning(raceHost(), params),
    'race.rerunJudge': (params) => raceHandlers.raceRerunJudge(raceHost(), params),
    'race.revokeAdopt': (params) => raceHandlers.raceRevokeAdopt(raceHost(), params),
  });
}
