import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectWorkflowNode } from '../src/agent/canvas/workflowNodeInspector.js';
import { buildWorkspaceSummary } from '../src/agent/context/workspaceSummary.js';
import { ChangeSetError, planChangeSet } from '../src/agent/operations/changeSet.js';
import { upgradeCanvasState } from '../src/canvasFormat.js';
import { DATA_EDGE, RESULT_PORT, processInputAliases, validateStepInputs } from '../src/stepInputs.js';
import { extractInputFields } from '../src/promptText.js';


const canvas = () => upgradeCanvasState({
  nodes: [
    { type: 'dataset', nodeId: 'raw', name: 'Raw', datasetContent: { headers: ['text'], columnTypes: ['text'], rows: [['a']] } },
    { type: 'dataset', nodeId: 'gt', name: 'GT', datasetContent: { headers: ['answer'], columnTypes: ['text'], rows: [['A']] } },
    { type: 'prompt', nodeId: 'p', name: 'Extract', text: 'Read {text}',
      outputFormat: { returnShape: 'single', fields: [{ key: 'answer', type: 'str' }] } },
    { type: 'run', nodeId: 'r', runName: 'Run', runWorkingSetId: 'raw', runInputToColumn: JSON.stringify({ text: 'text' }) },
    { type: 'score', nodeId: 's', scoreName: 'Score', scoreGroundTruthId: 'gt' },
  ],
  connections: [{ fromId: 'p', toId: 'r', type: 'prompt-to-run' }, { fromId: 'r', toId: 's', type: 'run-to-score' }],
});
const plan = (operations) => planChangeSet(canvas(), operations, { extractInputFields });
const addRun = (extra = {}) => ({ op: 'add_run', ref: '$run', prompt: 'p', input: 'raw', input_mapping: { text: 'text' }, ...extra });

test('new Generate defaults avoid legacy default names without migrating stored node types or names', () => {
  const original = canvas();
  const before = structuredClone(original);
  const result = planChangeSet(original, [addRun()], { extractInputFields });
  const added = result.state.nodes.find((node) => node.nodeId === result.refs.$run);
  assert.equal(added.runName, 'Generate 2');
  assert.equal(added.type, 'run');
  assert.equal(result.state.nodes.find((node) => node.nodeId === 'r').runName, 'Run');
  assert.deepEqual(original, before);
  assert.equal(result.items[0].title, 'New Generate "Generate 2"');
});

// The Agent fills a new node's settings as the settings window does (no window), and says what it used.
test('a new Generate gets the defaults for new nodes; temperature 0 and seed 42 once its model is known', () => {
  const result = plan([addRun()]);
  const run = result.state.nodes.find((node) => node.nodeId === result.refs.$run);
  assert.equal(run.runCredentialId, undefined);
  assert.deepEqual(run.runSettings, { run_max_tokens: 8192, run_max_retries: 2 });
  assert.ok(result.items[0].lines.includes('Model: not set yet (it cannot run until one is chosen)'));
  assert.ok(result.items[0].lines.includes('Filled in: run_max_tokens, run_max_retries (defaults for new nodes)'));
  const models = new Map([['cred-a', { id: 'cred-a', provider: 'openai', model: 'gpt-4o-mini' }]]);
  const nodeDefaults = { settings: { run_max_tokens: 20000, run_max_retries: 1 }, modelInfo: new Map([['cred-a', { supported: ['temperature', 'seed'], outputLimit: 16384 }]]) };
  const picked = planChangeSet(canvas(), [addRun({ model: 'cred-a', run_max_retries: 3 })], { extractInputFields, models, nodeDefaults });
  const node = picked.state.nodes.find((item) => item.nodeId === picked.refs.$run);
  assert.equal(node.runModel, 'gpt-4o-mini');
  assert.deepEqual(node.runSettings, { run_max_retries: 3, run_max_tokens: 16384, run_params: { temperature: 0, seed: 42 } });
  const lines = picked.items[0].lines;
  assert.ok(lines.includes('Settings: Max tokens 16384 · Max retries 3 · temperature 0, seed 42'));
  assert.ok(lines.includes("Max tokens lowered from 20000 to 16384, the model's output limit."));
  assert.throws(() => plan([addRun({ run_max_tokens: 10 })]), /between 256 and 131072/);
});

test('the Agent changes a Generate\'s settings on request; a parameter its model does not take is refused', () => {
  const models = new Map([['cred-a', { id: 'cred-a', model: 'm' }]]);
  const nodeDefaults = { settings: {}, modelInfo: new Map([['cred-a', { supported: ['temperature'], outputLimit: null }]]) };
  const base = canvas();
  base.nodes.find((n) => n.nodeId === 'r').runCredentialId = 'cred-a';
  base.nodes.find((n) => n.nodeId === 'r').runSettings = { run_max_tokens: 4096, run_max_retries: 2, run_params: { temperature: 0 } };
  const changed = planChangeSet(base, [{ op: 'update', node: 'r', set: { run_max_tokens: 2048, run_params: { temperature: 0.5 } } }], { extractInputFields, models, nodeDefaults });
  assert.deepEqual(changed.state.nodes.find((n) => n.nodeId === 'r').runSettings, { run_max_tokens: 2048, run_max_retries: 2, run_params: { temperature: 0.5 } });
  assert.ok(changed.items[0].lines.includes('Settings: Max tokens 2048 · Max retries 2 · temperature 0.5'));
  assert.throws(() => planChangeSet(base, [{ op: 'update', node: 'r', set: { run_params: { seed: 1 } } }], { extractInputFields, models, nodeDefaults }), /does not take seed/);
});

test('an Optimize holds its own settings: the Agent changes them before it starts, never after or on the Evaluate', () => {
  const models = new Map([['cred-a', { id: 'cred-a', model: 'o3' }]]);
  const ctx = { extractInputFields, models, nodeDefaults: { settings: { default_review_method: 'gepa', review_max_tokens: 9000 } } };
  const base = canvas();
  base.nodes.push({ type: 'promptReview', nodeId: 'o', promptReviewName: 'Optimize', reviewSettings: JSON.stringify({ review_max_tokens: 32768 }) });
  base.connections.push({ fromId: 's', toId: 'o', type: 'score-to-prompt-review' });
  const changed = planChangeSet(base, [{ op: 'update', node: 'o', set: { optimize: { model: 'cred-a', method: 'miprov2', miprov2_num_trials: 20 } } }], ctx);
  const node = changed.state.nodes.find((n) => n.nodeId === 'o');
  assert.equal(node.reviewCredentialId, 'cred-a');
  assert.equal(node.reviewModel, 'o3');
  assert.equal(node.reviewMethodId, 'miprov2');
  const settings = JSON.parse(node.reviewSettings);
  assert.equal(settings.miprov2_num_trials, 20);
  assert.equal(settings.review_max_tokens, 32768);  // what it had stays
  assert.equal(settings.gepa_max_iterations, 15);  // what it lacked is prefilled
  assert.match(changed.items[0].lines.join('\n'), /Optimize settings: o3 · method miprov2 · miprov2_num_trials 20/);
  assert.throws(() => planChangeSet(base, [{ op: 'update', node: 'o', set: { optimize: { temperature: 1 } } }], ctx), /cannot set temperature/);
  // Started: its settings are the record of that run.
  const started = structuredClone(base);
  started.nodes.find((n) => n.nodeId === 'o').reviewResult = JSON.stringify({ streamComplete: true });
  assert.throws(() => planChangeSet(started, [{ op: 'update', node: 'o', set: { optimize: { method: 'gepa' } } }], ctx), /has already started/);
  // The Evaluate holds none.
  assert.throws(() => planChangeSet(base, [{ op: 'update', node: 's', set: { optimize: { model: 'cred-a' } } }], ctx), /belong to the Optimize node/);
  assert.throws(() => planChangeSet(base, [{ op: 'add_score', run: 'r', ground_truth: 'gt', comparison: [{ field: 'answer', ground_truth_columns: ['answer'] }], optimize: { model: 'cred-a' } }], ctx), /belong to the Optimize node/);
});

test('a Generate and a Process the Agent adds read their inputs through data connections', () => {
  const result = plan([addRun(), { op: 'add_process', ref: '$proc', primary_input: 'raw', code: 'def process(df, df_gt):\n    return df\n' }]);
  const { $run: run, $proc: proc } = result.refs;
  assert.deepEqual(result.state.connections.filter((edge) => edge.toId === run && edge.type === DATA_EDGE),
    [{ type: DATA_EDGE, fromId: 'raw', fromPort: RESULT_PORT, toId: run }]);
  assert.deepEqual(processInputAliases(result.state, proc), { raw: 'df', gt: 'df_gt' });
  assert.deepEqual(validateStepInputs(result.state), []);
  for (const node of result.state.nodes.filter((item) => [run, proc].includes(item.nodeId))) {
    assert.deepEqual(['runWorkingSetId', 'primaryDatasetId', 'datasetAliases'].filter((field) => field in node), []);
  }
});

test('the Agent sets a Generate model only through model, never credential_id or settings', () => {
  assert.throws(() => plan([addRun({ credential_id: 'cred-a' })]), ChangeSetError);
  assert.throws(() => plan([addRun({ settings: { run_concurrency: 2 } })]), ChangeSetError);
  assert.throws(() => plan([{ op: 'update', node: 'r', set: { credential_id: 'cred-a' } }]), /cannot set credential_id/);
  assert.throws(() => plan([{ op: 'update', node: 'r', set: { settings: { run_concurrency: 2 } } }]), /cannot set settings/);
});

test('the Agent cannot choose a review method on a Score', () => {
  assert.throws(() => plan([{ op: 'update', node: 's', set: { review_method: 'gepa' } }]), /cannot set review_method/);
  assert.throws(() => plan([{ op: 'add_score', run: 'r', ground_truth: 'gt', comparison: [{ field: 'answer', ground_truth_columns: ['answer'] }], review_method: 'gepa' }]), ChangeSetError);
});

test('inspect_node reports the settings a Generate sends and an Optimize\'s own settings', () => {
  const state = canvas();
  state.nodes.find((n) => n.nodeId === 'r').runSettings = { run_max_tokens: 4096, run_params: { seed: 42 } };
  state.nodes.find((n) => n.nodeId === 'r').runCredentialId = 'gone';
  state.nodes.find((n) => n.nodeId === 'r').runModel = 'gpt-4o';
  const run = inspectWorkflowNode(state, 'r', { extractInputFields }).details;
  assert.deepEqual(run.settings, { run_max_tokens: 4096, run_params: { seed: 42 } });
  assert.match(run.model, /not on this computer \(gpt-4o\)/);
  assert.equal(inspectWorkflowNode(state, 's', { extractInputFields }).details.optimize, undefined);
  state.nodes.push({ type: 'promptReview', nodeId: 'o', reviewMethodId: 'gepa', reviewSettings: JSON.stringify({ gepa_max_iterations: 7 }) });
  state.connections.push({ fromId: 's', toId: 'o', type: 'score-to-prompt-review' });
  const review = inspectWorkflowNode(state, 'o', { extractInputFields }).details;
  assert.deepEqual(review.settings, { model: 'none set (it cannot run until one is chosen)', method: 'gepa', limits: { gepa_max_iterations: 7 }, editable: true });
  assert.match(review.status, /not started/);
});

test('the summary lists pipelines as the Pipeline panel shows them', async () => {
  const node = (type, nodeId, extra = {}) => ({ type, nodeId, name: nodeId, ...extra });
  const edge = (fromId, toId, type) => ({ fromId, toId, type });
  const state = {
    nodes: [node('dataset', 'raw', { datasetContent: { headers: ['text'], rows: [['a']] } }),
      node('prompt', 'p'), node('prompt', 'p2'), node('process', 'clean'), node('process', 'trim'),
      node('run', 'r1', { runName: 'Run A', runWorkingSetId: 'raw' }), node('run', 'r2', { runName: 'Run B', runWorkingSetId: 'raw' })],
    connections: [edge('p', 'p2', 'prompt-to-prompt'), edge('p', 'r1', 'prompt-to-run'), edge('p2', 'r2', 'prompt-to-run'),
      edge('raw', 'clean', 'dataset-to-process'), edge('raw', 'trim', 'dataset-to-process')],
  };
  const summary = await buildWorkspaceSummary(upgradeCanvasState(state), { extractInputFields });
  const pipelines = summary.split('\n\n')[0];
  assert.doesNotMatch(pipelines, /Dataset/);
  assert.match(pipelines, /Pipeline 1 \[pipeline-1\] \(default route; Pipeline panel is not mounted\):\n {2}1\. Generate, a picker with 2 choices: "p2" \[p2\] by Generate "Run B" \[r2\] on "raw" \(default\); "p" \[p\] by Generate "Run A"/);
  assert.match(pipelines, /Pipeline 2 \[pipeline-2\].*:\n {2}1\. Process, a picker with 2 choices: "clean" \[clean\] reading "raw" \(default\); "trim"/);
  assert.match(summary, /"p2" \[p2\]: .*; new version of "p"/);
});

test('the summary distinguishes a branch directly feeding the shared Process from an unused branch', async () => {
  const state = {
    nodes: [{ type: 'dataset', nodeId: 'raw', name: 'Raw' },
      { type: 'process', nodeId: 'split', name: 'Split', processOutputPorts: JSON.stringify({ ports: ['direct', 'rewrite'], dynamic: false, error: '', codeHash: 'h' }) },
      { type: 'prompt', nodeId: 'p', name: 'Rewrite' }, { type: 'run', nodeId: 'r' }, { type: 'process', nodeId: 'join', name: 'Combine' }],
    connections: [{ type: 'data', fromId: 'raw', toId: 'split', fromPort: 'result', alias: 'df' },
      { type: 'data', fromId: 'split', toId: 'join', fromPort: 'direct', alias: 'df' },
      { type: 'data', fromId: 'split', toId: 'r', fromPort: 'rewrite' },
      { type: 'prompt-to-run', fromId: 'p', toId: 'r' },
      { type: 'data', fromId: 'r', toId: 'join', fromPort: 'result', alias: 'df_rewritten' }],
  };
  const summary = (await buildWorkspaceSummary(state, { extractInputFields })).split('\n\n')[0];
  assert.match(summary, /Branch 1:\n\s+1\. Direct connection to the next step/);
  assert.doesNotMatch(summary, /\(nothing\)/);
  assert.equal((summary.match(/Process: "Combine"/g) || []).length, 1);
});

test('the summary uses the panel selection and identifies Pipeline result provenance', async () => {
  const state = canvas();
  // A Dataset a Pipeline run added before steps connected directly, as the upgrade leaves it.
  state.nodes.push(upgradeCanvasState({ nodes: [{ type: 'dataset', nodeId: 'copy', name: 'Pipeline output',
    sourceRunNodeId: 'r', pipelineRunId: 'run-123', pipelineLogicalId: 'dataset:copy',
    datasetContent: { headers: ['answer'], rows: [['A']] } }], connections: [] }).nodes[0]);
  const selectedRoute = [{ kind: 'prompt', selectedValue: 'r', selectedOption: {
    kind: 'prompt', promptNodeId: 'p', promptName: 'Extract', runNodeId: 'r', runName: 'Run', inputDatasetNodeId: 'raw',
  }, options: [{ value: 'r', kind: 'prompt', promptNodeId: 'p', promptName: 'Extract', runNodeId: 'r', runName: 'Run', inputDatasetNodeId: 'raw' }] }];
  const summary = await buildWorkspaceSummary(state, { extractInputFields,
    pipelineSelections: [{ id: 'pipeline-1', source: 'panel', route: selectedRoute }] });
  assert.match(summary, /Pipeline 1 \[pipeline-1\] \(current panel selection\)/);
  assert.match(summary, /saved from Pipeline run run-123/);
  assert.deepEqual(inspectWorkflowNode(state, 'copy').details.producedBy, {
    kind: 'pipeline run result', pipelineRunId: 'run-123', nodeId: 'r', type: 'run', title: 'Generate',
  });
});

test('the summary names a version made by applying a Review', async () => {
  const state = canvas();
  state.nodes.push({ type: 'promptReview', nodeId: 'rev', promptReviewName: 'Review 1' },
    { type: 'prompt', nodeId: 'p2', name: 'Extract v2', text: '', outputFormat: { fields: [] } });
  state.connections.push({ fromId: 's', toId: 'rev', type: 'score-to-prompt-review' },
    { fromId: 'rev', toId: 'p2', type: 'prompt-review-to-prompt' });
  const summary = await buildWorkspaceSummary(state, { extractInputFields });
  assert.match(summary, /"Extract v2" \[p2\]: .*; made by applying Optimize "Review 1" of "Extract"/);
});

test('Agent names where a saved Dataset came from, also once that node is gone', async () => {
  const state = canvas();
  state.nodes.push(
    { type: 'dataset', nodeId: 'snapshot', name: 'Saved results', savedFrom: { kind: 'run', nodeId: 'r', port: 'result', recordId: 'rec' },
      datasetContent: { headers: ['answer'], rows: [['A']] } },
    { type: 'dataset', nodeId: 'orphan', name: 'Old output', savedFrom: { kind: 'process', nodeId: 'deleted', port: 'kept', recordId: '' },
      datasetContent: { headers: ['answer'], rows: [['A']] } },
  );
  const inspected = inspectWorkflowNode(state, 'snapshot');
  assert.deepEqual(inspected.details.producedBy, { kind: 'saved run results', nodeId: 'r', type: 'run', title: 'Generate' });
  assert.deepEqual(inspectWorkflowNode(state, 'r').details.savedAsDatasets, [{ nodeId: 'snapshot', type: 'dataset', title: 'Saved results' }]);
  assert.deepEqual(inspectWorkflowNode(state, 'orphan').details.producedBy, { kind: 'saved process output', sourceRemoved: true });
  const summary = await buildWorkspaceSummary(state, { extractInputFields });
  assert.match(summary, /"Saved results" \[snapshot\]: .*; saved results of Generate "Generate"/);
  assert.match(summary, /"Old output" \[orphan\]: .*; saved from a Process no longer on the canvas/);
});

test('Process code declares its inputs as parameters, each by the alias it already has', () => {
  const state = canvas();
  state.nodes.push(
    { type: 'dataset', nodeId: 'copy', name: 'GT (Copy 1)', datasetContent: { headers: ['answer'], rows: [['A']] } },
    { type: 'process', nodeId: 'merge', name: 'Merge', dfCode: 'def process(df, df_gt):\n    return df\n' },
  );
  // GT's own alias would be df_gt, but the copy already reads under it.
  state.connections.push({ type: DATA_EDGE, fromId: 'raw', fromPort: RESULT_PORT, toId: 'merge', alias: 'df' },
    { type: DATA_EDGE, fromId: 'copy', fromPort: RESULT_PORT, toId: 'merge', alias: 'df_gt' });
  const inputsAfter = (code) => {
    const result = planChangeSet(state, [{ op: 'update', node: 'merge', set: { code } }], { extractInputFields });
    return [processInputAliases(result.state, 'merge'), result.state.connections.filter((edge) => edge.toId === 'merge').map((edge) => edge.fromId).sort()];
  };
  assert.deepEqual(inputsAfter('def process(df, df_gt):\n    return df.join(df_gt)\n'), [{ raw: 'df', copy: 'df_gt' }, ['copy', 'raw']]);
  // Code written before parameters names the alias in its body only.
  assert.deepEqual(inputsAfter('def process(df):\n    return df.join(df_gt)\n'), [{ raw: 'df', copy: 'df_gt' }, ['copy', 'raw']]);
  assert.deepEqual(inputsAfter('def process(df):\n    return df\n'), [{ raw: 'df' }, ['raw']]);
});

test('the summary names a step input by the step it reads', async () => {
  const data = (fromId, toId, alias) => ({ type: DATA_EDGE, fromId, fromPort: RESULT_PORT, toId, ...(alias ? { alias } : {}) });
  const state = {
    nodes: [{ type: 'dataset', nodeId: 'raw', name: 'Raw', datasetContent: { headers: ['text'], rows: [['a']] } },
      { type: 'prompt', nodeId: 'p', name: 'Extract' }, { type: 'run', nodeId: 'r', runName: 'Run' },
      { type: 'process', nodeId: 'clean', name: 'Clean' }],
    connections: [{ fromId: 'p', toId: 'r', type: 'prompt-to-run' }, data('raw', 'r'), data('r', 'clean', 'df')],
  };
  const pipelines = (await buildWorkspaceSummary(state, { extractInputFields })).split('\n\n')[0];
  assert.match(pipelines, /1\. Generate: "Extract" \[p\] by Generate "Generate" \[r\] on "Raw"\n {2}2\. Process: "Clean" \[clean\] reading the output of "Extract"/);
});

test('a Generate can carry its own generation parameters and output fields their allowed values', () => {
  const added = plan([addRun({ run_params: { temperature: 0, seed: 7 } })]);
  const node = added.state.nodes.find((item) => item.nodeId === added.refs.$run);
  assert.deepEqual(node.runSettings, { run_params: { temperature: 0, seed: 7 }, run_max_tokens: 8192, run_max_retries: 2 });
  const updated = plan([{ op: 'update', node: 'r', set: { run_params: { top_p: 0.5 } } }]);
  assert.deepEqual(updated.state.nodes.find((item) => item.nodeId === 'r').runSettings.run_params, { top_p: 0.5 });
  const cleared = plan([{ op: 'update', node: 'r', set: { run_params: null } }]);
  assert.deepEqual(cleared.state.nodes.find((item) => item.nodeId === 'r').runSettings.run_params, {});
  assert.throws(() => plan([addRun({ run_params: { max_tokens: 5 } })]), ChangeSetError);
  const prompt = plan([{ op: 'add_prompt', ref: '$p', name: 'Pick', text: 'Pick from {text}', output: { return_shape: 'single', fields: [
    { key: 'label', type: 'str', description: 'yes or no', enum: ['yes', 'no'] },
    { key: 'gene', type: 'list_str', description: 'genes', enum_from_input: 'text' }] } }]);
  const fields = prompt.state.nodes.find((item) => item.nodeId === prompt.refs.$p).outputFormat.fields;
  assert.deepEqual(fields[0].enum, ['yes', 'no']);
  assert.equal(fields[1].enumFromInput, 'text');
  assert.throws(() => plan([{ op: 'add_prompt', ref: '$p', name: 'Bad', text: 'x {text}', output: { return_shape: 'single', fields: [
    { key: 'n', type: 'float', description: 'n', enum: ['1'] }] } }]), ChangeSetError);
});
