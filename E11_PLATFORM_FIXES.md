# E11 platform fixes

Branch `e11-platform-fixes`, based on 8ab21c0. Nothing is pushed. Every change is backward compatible:
a request, project or `.yc` file that does not use a new key behaves as before. Two exceptions are
listed in "Compatibility notes" at the end.

| Gap | Commits |
|---|---|
| 1. Per-node generation parameters | bde6196, c9be6e3 (app and Agent) |
| 2. Allowed values on output fields | b414ca5, c9be6e3 (app and Agent) |
| 3. Token usage and exact requests | 2b13d52, 0435011 |
| 4. Run route in the project | 556b366 |

## 1. Per-node generation parameters

A Generate node can set `run_params` in `settings_overrides` (the node's `runSettings.run_params`).
Each key is merged over the model's own `run_params` from Settings, and the node's value wins. This holds
in every run path:

- `/api/run`
- engine task hooks (review, verify)
- the Pipeline runner (compiled `runSettings.run_params`)
- the exported Python project (`MODEL_CONFIG["params"]`, used by both the litellm and openrouter clients)

Accepted keys: `temperature`, `top_p`, `top_k`, `min_p`, `seed`, `presence_penalty`,
`frequency_penalty`, `repetition_penalty`, `reasoning_effort`. Values are checked by
`model_params.validate_run_params`.

**Supported-parameter check.** When the credential's supported parameters are known (its catalog list,
or a hosted builtin), a parameter it does not take is refused before any call:

- `/api/run` returns 400.
- A Pipeline start fails with an `UNSUPPORTED_RUN_PARAM` diagnostic.

When support is unknown (custom endpoint, empty list), the parameter is sent as given. The existing
behaviour then applies: a parameter the provider rejects is dropped.

```json
POST /api/run
{"credential_id": "cred", "samples": [...], "output_schema": {...},
 "settings_overrides": {"run_params": {"temperature": 0, "seed": 1}}}
```

**Files:**
- `backend/model_settings.py` (`with_node_overrides`)
- `backend/main.py`
- `backend/pipeline_compile.py`
- `backend/pipeline_runner.py`
- `backend/pipeline_export.py`
- `backend/pipeline_export_spec.py`
- App: `app/src/agent/operations/changeSet.js` (`add_run` / `update` take `run_params`)
- Agent tool descriptions: `app/src/agent/tools/agentTools.js`

**Tests:**
- `backend/test_node_run_params.py` (16 tests)
- `backend/test_review_engine_hooks.py`: run_params is now accepted in `run_settings`, so the old
  assertion that it is rejected was replaced.
- `app/tests/agentNodeSettings.test.mjs`

**Limitation:** the canvas has no editor control for `run_params`. It is set through the Agent, the API
or the saved node.

## 2. Allowed values on output fields

`str` and `list_str` fields take one of two keys:

- `enum`: a fixed list of different strings.
- `enum_from_input`: the name of a Prompt input, else an input column. That row's cell gives the allowed
  values: a JSON array, or one value per line, else values separated by `;`, else by `,`.

The model gets a JSON Schema `enum`, built as a Literal type so that a single value does not become
`const`. A reply outside the list gets the usual correction turn. If it is still wrong, that row fails
with an error naming the allowed values. A row whose list is empty also fails.

```json
"output_schema": {"return_shape": "single", "fields": [
  {"key": "label", "type": "str", "enum": ["yes", "no", "unclear"]},
  {"key": "gene",  "type": "list_str", "enum_from_input": "candidate_genes"}]}
```

With `/api/run`, each sample carries its own list:

```json
"samples": [{"content": [...], "enum_values": {"gene": "BRCA1;TP53"}}]
```

The app's own Generate, verify and review runs now fill `enum_values` themselves (c9be6e3).

**Compile diagnostics:**
- `INVALID_OUTPUT_ENUM`: the allowed values are malformed.
- `MISSING_ENUM_SOURCE` (error): the named source is missing.
- `RUNTIME_ENUM_SOURCE` (warning): the column is only known at run time.

**Files:**
- `backend/run_output_schema.py`
- `backend/main.py`
- `backend/pipeline_compile.py`
- `backend/pipeline_runtime_adapters.py`
- `backend/task_row_runner.py`
- `backend/pipeline_export.py` (the generated module checks `enum`)
- `backend/review_dspy_shared.py`
- `app/src/runInputBuilder.js`
- `app/src/workflowCanvasRuntime.js`
- `app/src/workflowCanvas.js`
- `app/src/workflowNodeFactories.js`
- `app/src/review*.js`
- `app/src/agent/operations/changeSet.js`

**Tests:**
- `backend/test_output_enum.py` (17 tests)
- `app/tests/outputFieldLimits.test.mjs`
- `app/tests/agentNodeSettings.test.mjs`

**Limitations:**
- DSPy optimizers use only the fixed `enum`.
- Providers cap the size of an `enum` (OpenAI strict mode), so very long lists can be refused by the
  provider.
- The canvas field editor has no control for allowed values. They are set through the Agent, the API or
  the saved node, and existing fields keep them when edited.

## 3. Token usage and exact requests

Every model call is recorded with:

- prompt, completion and total tokens;
- cached tokens, when the provider reports them;
- the model id;
- the exact request: model, messages, max_tokens, response_format, tools, tool_choice and the
  parameters.

Requests never contain the API key, the api_base or headers. Base64 data URLs in them are replaced by
their size and sha256. The calls of a failed row are kept too, including correction turns.

**Where usage and requests appear:**
- `GET /api/run/result/{id}`: `row_usage` (per row) and `usage` (the total).
- `GET /api/run/requests/{run_id}?include_requests=true|false`: every call, read from
  `DATA_DIR/run_requests/<run_id>.jsonl`.
- Pipeline status: `jobs[].usage` and `jobs[].row_usage` (live while a job runs), plus the run's
  `usage`.
- `GET /api/pipeline/runs/{run_id}/calls?project_id=&job_id=&include_requests=`: read from the run's
  `calls/<job>.jsonl`.

Usage shape: `{calls, prompt_tokens, completion_tokens, total_tokens, cached_tokens?, model}`.

**Files:**
- `backend/llm_usage.py` (new)
- `backend/llm.py`
- `backend/main.py`
- `backend/pipeline_runtime_adapters.py`
- `backend/pipeline_runner.py`

**Tests:** `backend/test_run_usage.py` (9 tests)

**Limitations:**
- `task_row_runner` (engine task rows) does not record usage.
- Request files are append-only and never pruned, like the run results.
- The app does not display usage yet; it is available in the API responses.

## 4. Run route in the project

The project now records, per Pipeline (keyed by its `nameKey`, like `pipelineNames`), two routes in the
canvas state:

- `pipelineRoutes`: the Pipeline panel's picker choices and the compiler route they select. They are
  restored into the pickers when the panel opens.
- `pipelineLastRuns`: the route of the last Run to here of any of its steps (every upstream step), with
  the Executions record id, time, target node and input dataset ids.

Both are saved with the project, merged on project merge, and carried in the `.yc` file, because the
canvas state is exported as it is.

**What the app shows.** Each Pipeline card shows "Last run: <time> · <first 8 characters of the run
id>". It adds **differs from last run** when the chosen route uses a step the last run did not.

**API side:**
- `POST /api/pipeline/runs` (and revision runs) stores the request's `route` and `input_dataset_ids` in
  `run.json`. The run status and `GET .../definition` return them.
- For a web project, the same route is also stored as `lastPipelineRun` in `project.json`. It is
  exported in the `.yc` bundle and restored on import.
- `GET /api/projects/{id}/run-route` returns:

```json
{"project_id": "...",
 "pipelines": [{"name_key": "...", "name": "Main", "route": [...], "choices": {...},
                "last_run": {"route": [...], "input_dataset_ids": ["raw"], "runId": "...",
                             "at": 1766100000000, "targetNodeId": "r"}}],
 "last_pipeline_run": {"route": [...], "input_dataset_ids": ["raw"], "run_id": "...", "at": 1766100000.0},
 "suggested": {"route": [...], "input_dataset_ids": ["raw"]}}
```

`suggested` is the newest recorded run, else the only Pipeline's chosen route. To run a freshly
imported project the same way, pass the project's state with
`POST /api/pipeline/runs {project_id, canvas_state, route: suggested.route, input_dataset_ids: suggested.input_dataset_ids}`.

Old projects and old `.yc` files have none of these keys. The endpoint then returns empty values.

**Files:**
- `app/src/pipelineRouteState.js` (new)
- `app/src/pipelineOverviewModal.js`
- `app/src/workflowCanvas.js`
- `app/src/projectAssets.js`
- `app/src/modals.css`
- `backend/project_store.py`
- `backend/main.py`
- `backend/pipeline_runner.py`

**Tests:**
- `backend/test_run_route.py` (7 tests)
- `app/tests/pipelineRouteState.test.mjs` (4 tests)

**Limitations:**
- The card label was not checked in a browser: the worktree has no `node_modules`, so the UI changes
  were only syntax-checked and unit-tested.
- Desktop project bundles carry the keys inside the canvas state. `lastPipelineRun` is web-only.

## Docs

- `backend/agent/guides/prompt-design.md`: allowed values, `run_params`, usage and requests.
- `backend/agent/guides/export-and-share.md`: the route in the project file and `run-route`.
- `app/src/agent/tools/agentTools.js`: field `enum` / `enum_from_input`, and `run_params` on
  `add_run` / `update`.

## Tests run

Backend: interpreter `Prompt-Studio-DBL/backend/.venv` (used read-only), with
`ANNOBIO_DATA_DIR=C:\CursorProjects\_av2_data\tests`, run from the repo root:

```
python -m unittest backend.test_<every module>
```

- Before (8ab21c0): 371 tests, 1 failure.
- After: 420 tests, 1 failure.

The one failure is the same in both runs and was left as it is:
`test_pipeline_runner.test_llm_resume_only_retries_failed_rows`.

App, run from `app`:

```
node --test tests/*.test.mjs
```

596 tests: 594 passed, 0 failed, 2 skipped.

Running `node --test tests/` without the file glob fails before any test runs, because the `xlsx`
package is missing from this worktree. That is the same at the base commit.

No live server was started and no paid model calls were made: all tests use fakes.

## Compatibility notes

Two changes affect existing behaviour:

- `/api/run` and Pipeline starts now refuse a node parameter the model is known not to take.
- The review task hooks now accept `run_settings.run_params`.

New data files appear under `DATA_DIR/run_requests/` and under each Pipeline run's `calls/` directory.
