/**
 * The route each Pipeline runs, kept with the project (canvas state, so it is saved and carried in the
 * .yc export) so a project can be run again with the same route without outside notes. Pure.
 *
 * canvasState.pipelineRoutes[nameKey]   = { choices: {choiceId: value}, route: [...] }
 *   the Pipeline panel's picker choices and the route they select, in the compiler's format
 *   (exportRoutePayload: dataset / process / prompt items), updated when the choices change.
 * canvasState.pipelineLastRuns[nameKey] = { route: [...], input_dataset_ids: [...], runId, at, targetNodeId }
 *   the route of the last Run to here of a step in that Pipeline (runId: its Executions record).
 *
 * Both are absent in older projects, which then behave as before (default picker choices, no label).
 */

const ROUTE_TYPES = new Set(['dataset', 'process', 'prompt']);

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function cleanRoute(value) {
  return (Array.isArray(value) ? value : []).filter(item => isObject(item) && ROUTE_TYPES.has(item.type))
    .map(item => ({ ...item }));
}

export function normalizePipelineRoutes(value) {
  if (!isObject(value)) return {};
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!isObject(entry)) continue;
    const choices = Object.fromEntries(Object.entries(isObject(entry.choices) ? entry.choices : {})
      .filter(([, choice]) => typeof choice === 'string'));
    out[key] = { choices, route: cleanRoute(entry.route) };
  }
  return out;
}

export function normalizePipelineLastRuns(value) {
  if (!isObject(value)) return {};
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!isObject(entry)) continue;
    out[key] = {
      route: cleanRoute(entry.route),
      input_dataset_ids: (Array.isArray(entry.input_dataset_ids) ? entry.input_dataset_ids : []).filter(id => typeof id === 'string'),
      runId: String(entry.runId || ''),
      at: Number(entry.at) || 0,
      targetNodeId: String(entry.targetNodeId || ''),
    };
  }
  return out;
}

/** {choiceId: selected value} of the picker steps on a route built by buildSelectedRoute. */
export function routeChoices(route) {
  const choices = {};
  const visit = (steps) => {
    for (const step of steps || []) {
      if (step?.kind === 'branch') {
        for (const lane of step.lanes || []) visit(lane);
        continue;
      }
      if (step?.choiceId && typeof step.selectedValue === 'string') choices[step.choiceId] = step.selectedValue;
    }
  };
  visit(route);
  return choices;
}

/**
 * The compiler route of a Run to here (planRunTo with mode resume: every upstream step, reused or not):
 * its Datasets, Processes and Prompt/Generate pairs, upstream first.
 */
export function planRoutePayload(state, plan) {
  const nodes = new Map((state?.nodes || []).map(node => [node.nodeId, node]));
  const route = [];
  const inputIds = [];
  for (const input of plan?.inputs || []) {
    if (nodes.get(input.nodeId)?.type !== 'dataset') continue;
    inputIds.push(input.nodeId);
    route.push({ type: 'dataset', dataset_node_id: input.nodeId });
  }
  for (const step of plan?.steps || []) {
    if (step.kind === 'process') route.push({ type: 'process', process_node_id: step.nodeId });
    if (step.kind === 'run') {
      const promptId = (state?.connections || []).find(edge => edge.type === 'prompt-to-run' && edge.toId === step.nodeId)?.fromId;
      if (promptId) route.push({ type: 'prompt', prompt_node_id: promptId, run_node_id: step.nodeId });
    }
  }
  return { route, input_dataset_ids: inputIds };
}

function itemKey(item) {
  if (item.type === 'dataset') return `dataset:${item.dataset_node_id}`;
  if (item.type === 'process') return `process:${item.process_node_id}`;
  return `prompt:${item.prompt_node_id}:${item.run_node_id}`;
}

/** Whether the last run used a step the current route does not select (a run to an earlier step does not differ). */
export function routeDiffersFromLastRun(lastRoute, currentRoute) {
  const current = new Set(cleanRoute(currentRoute).map(itemKey));
  return cleanRoute(lastRoute).some(item => !current.has(itemKey(item)));
}

export function sameJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}
