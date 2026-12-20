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
| 5. Settings on the nodes (NODE_SETTINGS_DESIGN_CN.md) | f632ac6, e057ffc, fdd1f22, f0c7d07, 44043e7, 1f4d89a |

## 1. Per-node generation parameters

A Generate node can set `run_params` in `settings_overrides` (the node's `runSettings.run_params`).
(Superseded by section 5: a run now sends only the node's own `run_params`, with nothing merged from
Settings.) This holds in every run path:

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

**Limitation (resolved in section 5):** the canvas had no editor control for `run_params`; the
Generate window's Settings now shows it.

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

## 5. Settings on the nodes

Design: `NODE_SETTINGS_DESIGN_CN.md` (author's decisions of 2026-12-19). Settings that change results live
on the node, are saved in the project and exported, and a run reads only them; Settings keeps credentials,
Python, concurrency, Agent, External agent, NCBI, debug and the defaults for new nodes.

| Milestone | Commit | What |
|---|---|---|
| M1 backend | f632ac6 | `node_settings.py`: runs read only the node (built-in values for what it leaves out; no Settings Max tokens, retries, params or default model; concurrency stays global). A Pipeline Generate without a model fails with `MISSING_MODEL`. Effective settings stored in each run (`effective_settings`). `POST /api/node-settings/prefill`, `POST /api/node-settings/migrate`; projects saved through the API with `nodeSettingsVersion: 1` are prefilled server-side. |
| M2 migration | e057ffc | A project saved before this is migrated once when opened: then-current Settings values (shared and per-model, default models) are written into nodes lacking them, with a one-time notice; undo or not saving keeps the file unchanged. |
| M3 UI | fdd1f22 | One settings form (`nodeSettingsForm.js`): model, Max tokens, Max retries, the generation parameters the model takes (blank = not sent); Optimize: model, method, Max tokens, limits, method params. Inline in the Generate window (always shown; "Choose a model first", "credential not on this computer"); a settings window opens for a new Generate, a Prompt first connected to a Generate, a new Evaluate and Optimize without a model (never for Agent-made nodes); Evaluate window "Optimize settings"; "Copy settings from" another node. Run plan lists each Generate's model, Max tokens and parameters. |
| M4 import | f0c7d07 | Opening/importing a project whose credentials are missing: one window per missing credential by model name, a same-name local credential preselected; "Choose later" leaves the nodes without a model. |
| M5 Settings page | 44043e7 | Default models and per-model Generate/Optimize values removed from the page (kept in the file for migration); "Defaults for new nodes" (Generate Max tokens, Max retries; Optimize method, Max tokens, failed-row limit, method params) with "Changing these does not affect existing nodes". |
| M6 Agent | 1f4d89a | `add_run` / `update` take `model`, `run_max_tokens`, `run_max_retries`, `run_params`; `add_score` / `update` take `optimize {...}`; filled as the window fills a new node, without a window; the apply result's `nodeSettings` and the tool descriptions make the Agent state the values it wrote or changed. Run/Optimize/verify jobs use only node values. |
| Node windows: Generate | 1eadabb | No settings popup for new nodes. The Prompt window's Create Generate makes the Generate (Settings defaults; the sole tested model, else none), prefills it and opens its Generate window, on Model settings while no model is set. Toolbar Create Generate does the same; other ways of adding one only prefill it. |
| Node windows: Optimize | 1d67d87 | Optimize settings live on the Optimize node (`reviewCredentialId`, `reviewModel`, `reviewMethodId`, `reviewSettings`). Optimize prompt creates an Optimize that has not started (bound to the current evaluation, prefilled from Settings → Optimize) and opens its window; the Model settings tab is the editable form with an Optimize button; Optimize starts it with the node's settings, then the tab is read-only and Issue analysis opens. The Evaluate holds no Optimize settings (old values stay, unused). Backend: API-saved states prefill unstarted Optimize nodes; the migration writes only Generates. Import mapping covers Optimize nodes still to start or resume. |
| Node windows: Agent | ad4fc80 | `run_nodes` `review` with `score` creates an Optimize with the job's `model` (required unless one model is tested), `method` and `settings` saved on it and starts it; `review` with `review` starts an unstarted one with its own settings; `update` `optimize {...}` only on an unstarted Optimize (a started one is refused). `add_score` / `update` on an Evaluate no longer take `optimize`. The card and result list model, method and limits. |
| Cleanup, layout | 567d055, 11abb90 | Unreachable code removed (settings popup, `openNodeSettingsDialog`, `copiedSettings`, `runReviewFromScore`, the add-prompt-review event). The Optimize button sits at the bottom right of the left column (the Generate window's Run row) and shows only on the Model settings tab of an unstarted Optimize. |

**Where each control is:**
- Prompt window → Create Generate: creates the Generate and opens its window (no popup, no model picker).
- Generate window: left column has two tabs, Inputs (Prompt input, Data input, column mapping) and Model settings (opens by itself while the model is missing or something needs fixing); Run at the bottom right.
- Evaluate window → results footer, "Optimize prompt": creates an Optimize node (not started) and opens its window. The Evaluate window has no Optimize settings.
- Optimize window → Model settings tab: before it starts, the editable form (model, method, Max tokens, the method's limits) and the Optimize button at the bottom right of the left column (off until a model is chosen, tooltip "Choose a model first"; shown only on this tab). After it starts: the read-only list of what it ran with. An unstarted Optimize stays on the canvas and reopens editable.
- Run plan / pipeline runs do not run Optimize nodes (unchanged).
- Settings → Generate: Max tokens, Max retries (fill in new Generates) and Concurrency (one value for every model). Settings → Optimize: the values that fill in new Optimize nodes. No headings, no model picker (e0adb77 follow-up).
- Project open/import → "Choose models for this project".

**Browser acceptance** (own servers on 9331–9334, a fake OpenAI-compatible endpoint on 9399 recording
request bodies only, outbound HTTPS blocked by a dead proxy; all stopped afterwards):
1. (M1–M7) New Generate from a Prompt → settings window → gpt-4o-mini prefilled with Max tokens 4000 (the Settings
   default), temperature 0, seed 42; Top P 0.9 added → Run. Request: `max_tokens 4000, temperature 0,
   seed 42, top_p 0.9`. Exported `.yc` (no keys inside) → imported into a second data directory with a
   different credential id → mapping window preselected the local gpt-4o-mini → Run again: the request body
   was identical (messages and schema included).
2. An old project (no `nodeSettingsVersion`) with old Settings (default model, shared retries 1, per-model
   Max tokens 6000 and temperature 0.3) → the notice listed "model gpt-4o-mini, Max tokens 6000, Max
   retries 1, generation parameters temperature 0.3", and those values were written into the node.
3. (Node windows) Prompt window → Create Generate → the Generate window opened on Model settings ("Choose a
   model first", Max tokens 4000 from Settings); choosing gpt-4o-mini added temperature 0 and seed 42.
   Evaluate (run on Generate results) → Optimize prompt → the Optimize window opened on an editable Model
   settings tab (method GEPA from Settings, model empty, Optimize off with "Choose a model first"). Closed and
   reopened: still editable. Chose gpt-4o-mini, method APE, APE rounds 3 → Optimize: the
   `/api/review/analyze` body carried that credential, `review_method: ape`, `ape_rounds: 3`; the tab became
   read-only and Issue analysis opened. The Optimize button sat at the bottom right and hid on the other tabs
   and after the start.

**Compatibility:** a run no longer reads Max tokens, retries, generation parameters or the default model
from Settings; a node without a model is refused. API clients saving an unmarked `canvas_state` run with
the built-in values (8192, 2, no parameters) until the project is opened in the app once.

## Docs

- `backend/agent/guides/prompt-design.md`: allowed values, `run_params`, usage and requests.
- `backend/agent/guides/export-and-share.md`: the route in the project file and `run-route`.
- `app/src/agent/tools/agentTools.js`: field `enum` / `enum_from_input`, and `run_params` on
  `add_run` / `update`; node settings fields and `optimize` (section 5).
- `backend/agent/guides/prompt-design.md`, `prompt-optimization.md`, `export-and-share.md`: settings on
  the nodes, defaults for new nodes, the mapping window and the migration (section 5); the node windows
  and Optimize settings on the Optimize node (`prompt-optimization.md` "Optimize methods").

## Tests run

Backend: interpreter `Prompt-Studio-DBL/backend/.venv` (used read-only), with
`ANNOBIO_DATA_DIR=C:\CursorProjects\_av2_data\tests`, run from the repo root:

```
python -m unittest backend.test_<every module>
```

- Before (8ab21c0): 371 tests, 1 failure.
- After sections 1–4: 420 tests, 1 failure.
- After section 5: 433 tests, 1 failure (also after the node windows).

The one failure is the same in both runs and was left as it is:
`test_pipeline_runner.test_llm_resume_only_retries_failed_rows`.

App, run from `app`:

```
node --test tests/*.test.mjs
```

After sections 1–4: 596 tests: 594 passed, 0 failed, 2 skipped. After section 5: 613 tests: 611 passed,
0 failed, 2 skipped. After the node windows: 612 tests: 610 passed, 0 failed, 2 skipped (the
settings-popup and copy tests went with that code; new tests cover Optimize settings on the node).

Running `node --test tests/` without the file glob fails before any test runs, because the `xlsx`
package is missing from this worktree. That is the same at the base commit.

No paid model calls were made: tests use fakes, and the section 5 browser checks used a local fake
endpoint on the scratch servers described above.

## Compatibility notes

Two changes affect existing behaviour:

- `/api/run` and Pipeline starts now refuse a node parameter the model is known not to take.
- The review task hooks now accept `run_settings.run_params`.

New data files appear under `DATA_DIR/run_requests/` and under each Pipeline run's `calls/` directory.
