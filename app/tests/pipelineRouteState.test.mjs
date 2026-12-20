import test from 'node:test';
import assert from 'node:assert/strict';
import { detectPipelines } from '../src/pipelineDetection.js';
import { buildSelectedRoute, exportRoutePayload } from '../src/pipelineRouteSelection.js';
import { planRunTo } from '../src/runPlan.js';
import {
  normalizePipelineLastRuns, normalizePipelineRoutes, planRoutePayload, routeChoices, routeDiffersFromLastRun,
} from '../src/pipelineRouteState.js';

const dataset = nodeId => ({ type: 'dataset', nodeId, name: nodeId, datasetContent: { headers: ['text'], rows: [['a']] } });
const prompt = nodeId => ({ type: 'prompt', nodeId, name: nodeId, text: 'Read {text}', outputFormat: { returnShape: 'single', fields: [{ key: 'answer', type: 'str' }] } });
const run = nodeId => ({ type: 'run', nodeId, runName: nodeId, runInputToColumn: { text: 'text' } });
const process = nodeId => ({ type: 'process', nodeId, name: nodeId, dfCode: 'def process(df):\n    return df' });
const data = (fromId, toId, alias) => ({ type: 'data', fromId, toId, fromPort: 'result', ...(alias ? { alias } : {}) });
const edge = (fromId, toId) => ({ type: 'prompt-to-run', fromId, toId });

/** raw -> clean -> (p1/r1 or p2/r2): a Process, then a picker between two Prompt versions. */
function canvas() {
  return {
    nodes: [dataset('raw'), process('clean'), prompt('p1'), run('r1'), prompt('p2'), run('r2')],
    connections: [data('raw', 'clean', 'df'), edge('p1', 'r1'), data('clean', 'r1'), edge('p2', 'r2'), data('clean', 'r2')],
  };
}

test('a Run to here gives the compiler route of every upstream step', () => {
  const state = canvas();
  const { route, input_dataset_ids } = planRoutePayload(state, planRunTo(state, 'r2', {}, { mode: 'resume' }));
  assert.deepEqual(input_dataset_ids, ['raw']);
  assert.deepEqual(route, [
    { type: 'dataset', dataset_node_id: 'raw' },
    { type: 'process', process_node_id: 'clean' },
    { type: 'prompt', prompt_node_id: 'p2', run_node_id: 'r2' },
  ]);
});

test('picker choices are read back from a route and select the same route again', () => {
  const state = canvas();
  const [pipeline] = detectPipelines(state);
  const first = buildSelectedRoute(pipeline, new Map());
  const choices = routeChoices(first);
  assert.ok(Object.keys(choices).length >= 1);
  const [choiceId] = Object.entries(choices).find(([, value]) => value === 'r1') || [];
  assert.ok(choiceId, 'the Generate picker is one of the choices');
  const other = buildSelectedRoute(pipeline, new Map([[choiceId, 'r2']]));
  const restored = buildSelectedRoute(pipeline, new Map(Object.entries(routeChoices(other))));
  assert.deepEqual(exportRoutePayload(restored), exportRoutePayload(other));
  assert.ok(exportRoutePayload(other).some(item => item.run_node_id === 'r2'));
});

test('the chosen route differs from the last run only when the last run used a step it does not select', () => {
  const state = canvas();
  const [pipeline] = detectPipelines(state);
  const chosen = exportRoutePayload(buildSelectedRoute(pipeline, new Map()));
  const lastR1 = planRoutePayload(state, planRunTo(state, 'r1', {}, { mode: 'resume' })).route;
  const lastR2 = planRoutePayload(state, planRunTo(state, 'r2', {}, { mode: 'resume' })).route;
  const lastClean = planRoutePayload(state, planRunTo(state, 'clean', {}, { mode: 'resume' })).route;
  const usesR1 = chosen.some(item => item.run_node_id === 'r1');
  assert.equal(routeDiffersFromLastRun(usesR1 ? lastR1 : lastR2, chosen), false);
  assert.equal(routeDiffersFromLastRun(usesR1 ? lastR2 : lastR1, chosen), true);
  assert.equal(routeDiffersFromLastRun(lastClean, chosen), false);  // an earlier step of the same route
});

test('saved values are normalized and old projects have none', () => {
  assert.deepEqual(normalizePipelineRoutes(undefined), {});
  assert.deepEqual(normalizePipelineLastRuns(null), {});
  assert.deepEqual(normalizePipelineRoutes({ k: { choices: { a: 'x', b: 3 }, route: [{ type: 'process', process_node_id: 'c' }, { type: 'bogus' }] }, bad: 1 }),
    { k: { choices: { a: 'x' }, route: [{ type: 'process', process_node_id: 'c' }] } });
  const last = normalizePipelineLastRuns({ k: { route: [], runId: 'abc', at: 5, targetNodeId: 'r', input_dataset_ids: ['raw', 2] } });
  assert.deepEqual(last.k, { route: [], input_dataset_ids: ['raw'], runId: 'abc', at: 5, targetNodeId: 'r' });
  const roundTrip = JSON.parse(JSON.stringify(last));
  assert.deepEqual(normalizePipelineLastRuns(roundTrip), last);
});
