import { createNamespaceResolver } from './namespace-resolver.mjs';

// Serverless integration boundary: placement must succeed before any consumer
// receives control to project desired state, record dispatch, or write to Kubernetes.
export function createServerlessAdmissionDispatch({ bindings, projectDesiredState, recordDispatch, dispatch }) {
  const resolver = createNamespaceResolver(bindings);
  return Object.freeze({
    async admit({ identity, revision }) {
      const namespace = resolver.resolve(identity, revision);
      return projectDesiredState({ identity, revision, namespace });
    },
    async dispatch({ identity, revision, parameters }) {
      const namespace = resolver.resolve(identity, revision);
      const record = await recordDispatch({ identity, revision, namespace });
      return dispatch({ identity, revision, parameters, namespace, record });
    },
  });
}
