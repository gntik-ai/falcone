import { createRevisionRouteStore } from '../../revision-route-store.mjs';

export class ActiveRevisionNotFound extends Error {}
export class ActiveRevisionConflict extends Error {}

// Supply the caller's transaction client to commit revision and binding together.
export function createActiveRevisionBinding(db) {
  const store = createRevisionRouteStore(db);
  return {
    async record(scope, revisionId, { expected_generation, cross_mode_opt_in = false }) {
      const revision = await store.getRevision(scope, revisionId);
      if (!revision || revision.contract_version !== 'v2') {
        throw Object.assign(new Error('Active binding requires a scoped v2 revision'), { code: 'INVALID_REVISION' });
      }
      const state = await store.compareAndSetRoute(scope, {
        expected_generation, targets: [{ revision_id: revisionId, weight: 100 }], cross_mode_opt_in,
      });
      if (!state) throw new ActiveRevisionConflict('Active revision generation changed');
      return { revision_id: revisionId, generation: state.generation };
    },
    async read(scope) {
      const state = await store.getRouteState(scope);
      if (!state || state.targets.length !== 1 || state.targets[0].weight !== 100) {
        throw new ActiveRevisionNotFound('No single active revision in scope');
      }
      return { revision_id: state.targets[0].revision_id, generation: state.generation };
    },
  };
}
