import { dispatchTask, resolveActivity } from './catalog.mjs';

/** Run a task with engine-supplied context and platform dependencies. */
export async function runTask({ taskType, params, tenant, credential, context = {} }, deps = {}) {
  resolveActivity(taskType);
  const result = await dispatchTask(
    { taskType, params, tenant, nodeId: context.nodeId },
    { ...deps, credential },
    context,
  );
  return result.output;
}
