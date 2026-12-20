/**
 * A node's settings (NODE_SETTINGS_DESIGN_CN.md): what a Generate or an Optimize (Score node) runs with,
 * saved on the node and in the project. One form, shown inline in the Generate window and in the
 * settings window (openNodeSettingsDialog) that opens for a new node, a model change, or the Settings
 * button. Runs read only these values; Settings' "Defaults for new nodes" only prefill them.
 *
 * Generate: model (runCredentialId + runModel), runSettings {run_max_tokens, run_max_retries, run_params}.
 *   The parameters listed are those the model takes (GET /api/credentials/{id}/run-params, as Settings did);
 *   an empty one is not sent. A new node is prefilled by POST /api/node-settings/prefill (temperature 0 and
 *   seed 42 when the model takes them; Max tokens lowered to the model's output limit, with a note).
 * Optimize: model (reviewCredentialId + reviewModel), reviewMethod, reviewSettings (REVIEW_FIELDS).
 */

import { BACKEND_API_BASE } from './backendConfig.js';
import { mountModalDialog } from './modalDialog.js';
import { paramLabel } from './runParams.js';

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

export const RUN_FIELDS = [
  { key: 'run_max_tokens', label: 'Max tokens', type: 'int', min: 256, max: 131072 },
  { key: 'run_max_retries', label: 'Max retries on error', type: 'int', min: 0, max: 5 },
];

const DSPY = ['gepa', 'miprov2', 'bootstrap_fewshot', 'textgrad', 'copro', 'simba'];
/** Optimize settings, as Settings → Optimize listed them; `methods` limits a field to those methods. */
export const REVIEW_FIELDS = [
  { key: 'review_max_tokens', label: 'Max tokens', type: 'int', min: 256, max: 131072 },
  { key: 'review_max_failed_rows', label: 'Max failed inputs per Optimize', type: 'int', min: 1, max: 200, methods: DSPY },
  { key: 'gepa_max_iterations', label: 'GEPA max iterations', type: 'int', min: 4, max: 200, methods: ['gepa'] },
  { key: 'miprov2_num_trials', label: 'MIPROv2 trials', type: 'int', min: 4, max: 200, methods: ['miprov2'] },
  { key: 'bootstrap_fewshot_num_candidates', label: 'BootstrapFewShot candidates', type: 'int', min: 2, max: 100, methods: ['bootstrap_fewshot'] },
  { key: 'textgrad_num_steps', label: 'TextGrad steps', type: 'int', min: 2, max: 50, methods: ['textgrad'] },
  { key: 'copro_breadth', label: 'COPRO breadth', type: 'int', min: 2, max: 30, methods: ['copro'] },
  { key: 'copro_depth', label: 'COPRO depth', type: 'int', min: 1, max: 10, methods: ['copro'] },
  { key: 'simba_max_steps', label: 'SIMBA steps', type: 'int', min: 2, max: 40, methods: ['simba'] },
  { key: 'ape_rounds', label: 'APE rounds', type: 'int', min: 1, max: 50, methods: ['ape'] },
  { key: 'evoprompt_generations', label: 'EvoPrompt generations', type: 'int', min: 1, max: 50, methods: ['evoprompt'] },
  { key: 'engine_exploration', label: 'Exploration intensity', type: 'choice', choices: ['low', 'medium', 'high'], methods: ['annobio_engine_v2'] },
  { key: 'optimization_max_trials', label: 'Click-to-Optimize search size', type: 'int', min: 4, max: 200, methods: ['annobio_engine_v2'] },
  { key: 'engine_few_shot', label: 'Enable few-shot optimization', type: 'bool', methods: ['annobio_engine_v2'] },
];

// ---------- Values (pure; tested) ----------

export function parseObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return { ...raw };
  try {
    const parsed = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}

/** A field's value from its text: {value} (null when blank), or {error}. */
export function readField(field, raw) {
  if (field.type === 'bool') return { value: raw === true };
  const text = String(raw ?? '').trim();
  if (!text) return { value: null };
  if (field.type === 'choice') return field.choices.includes(text) ? { value: text } : { error: `Choose one of ${field.choices.join(', ')}.` };
  const number = Number(text);
  const integer = field.type === 'int' || field.type === 'integer';
  if (!Number.isFinite(number) || (integer && !Number.isInteger(number))) return { error: integer ? 'Enter a whole number.' : 'Enter a number.' };
  if (number < field.min || number > field.max) return { error: `Must be between ${field.min} and ${field.max}.` };
  return { value: number };
}

/** Saved parameters the model does not list. */
export function unsupportedParams(params, specs) {
  const known = new Set((specs || []).map((spec) => spec.name));
  return Object.keys(params || {}).filter((name) => !known.has(name));
}

/** "gpt-4o · Max tokens 8192 · temperature 0, seed 42" (the run-confirmation line); '' without a model. */
export function runSettingsSummary(modelName, runSettings) {
  const settings = parseObject(runSettings);
  const params = Object.entries(settings.run_params || {}).map(([name, value]) => `${name} ${value}`);
  const parts = [modelName || 'no model', `Max tokens ${settings.run_max_tokens ?? 'default'}`];
  parts.push(params.length ? params.join(', ') : 'no generation parameters sent');
  return parts.join(' · ');
}

/** Copy of another node's settings: model and runSettings (run nodes) or reviewSettings + method. */
export function copiedSettings(source, kind) {
  if (kind === 'score') {
    return { credentialId: source.reviewCredentialId || '', model: source.reviewModel || '', method: source.reviewMethod || '', settings: parseObject(source.reviewSettings) };
  }
  return { credentialId: source.runCredentialId || '', model: source.runModel || '', settings: parseObject(source.runSettings) };
}

// ---------- Backend ----------

async function getJson(path, fallback) {
  try {
    const res = await fetch(`${BACKEND_API_BASE}${path}`);
    return res.ok ? await res.json() : fallback;
  } catch (_) {
    return fallback;
  }
}

const specCache = new Map();
export function loadParamSpecs(credentialId) {
  if (!credentialId) return Promise.resolve([]);
  if (!specCache.has(credentialId)) {
    specCache.set(credentialId, getJson(`/api/credentials/${encodeURIComponent(credentialId)}/run-params`, { params: [] })
      .then((data) => (Array.isArray(data?.params) ? data.params : [])));
  }
  return specCache.get(credentialId);
}

export async function loadCredentials() {
  const list = await getJson('/api/credentials', []);
  return Array.isArray(list) ? list : [];
}

/** POST /api/node-settings/prefill: {settings, notes, model, output_limit}. */
export async function prefillNodeSettings(type, credentialId, settings) {
  try {
    const res = await fetch(`${BACKEND_API_BASE}/api/node-settings/prefill`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type, credential_id: credentialId || '', settings: settings || {} }),
    });
    if (res.ok) return await res.json();
  } catch (_) {}
  return { settings: settings || {}, notes: [] };
}

// ---------- Form ----------

function fieldControl(field, value, id) {
  if (field.type === 'bool') {
    return `<label class="dataset-meta-label node-settings-check"><input type="checkbox" id="${id}" data-field="${field.key}"${value === true ? ' checked' : ''} /> ${escapeHtml(field.label)}</label>`;
  }
  const control = field.type === 'choice'
    ? `<select id="${id}" class="dataset-meta-input" data-field="${field.key}">
        <option value="">${field.placeholder || 'Default'}</option>
        ${field.choices.map((c) => `<option value="${escapeHtml(c)}"${c === value ? ' selected' : ''}>${escapeHtml(c)}</option>`).join('')}
      </select>`
    : `<input type="number" id="${id}" class="dataset-meta-input" data-field="${field.key}" min="${field.min}" max="${field.max}"
        step="${field.type === 'int' || field.type === 'integer' ? 1 : 'any'}" value="${escapeHtml(value ?? '')}" placeholder="${escapeHtml(field.placeholder || '')}" />`;
  const range = field.min != null ? ` (${field.min}–${field.max})` : '';
  return `<label class="dataset-meta-label" for="${id}">${escapeHtml(field.label)}${range}</label>${control}`;
}

function modelOptions(credentials, selectedId) {
  const known = credentials.some((c) => c.id === selectedId);
  return [`<option value="">Choose a model…</option>`,
    ...credentials.map((c) => `<option value="${escapeHtml(c.id)}"${c.id === selectedId ? ' selected' : ''}>${escapeHtml(c.model || c.llm || c.id)}${c.last_check_ok === true ? '' : ' (not tested)'}</option>`),
    ...(selectedId && !known ? [`<option value="${escapeHtml(selectedId)}" selected>Not on this computer</option>`] : []),
  ].join('');
}

/**
 * Mounts the settings form for a Generate ('run') or an Optimize ('score') node.
 * get(): {credentialId, model, method?, settings}; save({credentialId, model, method?, settings});
 * others: [{label, node (canvas-state form)}] to copy from; methods: [{id, label}] (score);
 * modelLocked: the model cannot change (the node has run). Returns {refresh, setDisabled}.
 */
export function mountNodeSettingsForm(container, { kind = 'run', get, save, others = [], methods = [], modelLocked = false }) {
  container.classList.add('node-settings-form');
  let credentials = [];
  let specs = [];
  let notes = [];
  let request = 0;
  let disabled = false;

  function current() {
    const value = get();
    return { credentialId: value.credentialId || '', model: value.model || '', method: value.method || '', settings: parseObject(value.settings) };
  }

  async function render() {
    const ticket = ++request;
    const state = current();
    [credentials, specs] = await Promise.all([loadCredentials(), kind === 'run' ? loadParamSpecs(state.credentialId) : Promise.resolve([])]);
    if (ticket !== request) return;
    const credential = credentials.find((c) => c.id === state.credentialId);
    const uid = `ns-${Math.random().toString(36).slice(2, 8)}`;
    let status = '';
    if (!state.credentialId) status = 'Choose a model first.';
    else if (!credential) status = `The credential this node uses${state.model ? ` (${state.model})` : ''} is not on this computer. Choose one, or add it in Settings → Credentials.`;
    const fields = kind === 'run' ? RUN_FIELDS : REVIEW_FIELDS.filter((f) => !f.methods || f.methods.includes(state.method || 'annobio_engine_v2'));
    const generalHtml = fields.map((field) => `<div class="defaults-field">${fieldControl(field, state.settings[field.key], `${uid}-${field.key}`)}<p class="node-settings-error" data-error-for="${field.key}" hidden></p></div>`).join('');
    let paramsHtml = '';
    if (kind === 'run') {
      const params = parseObject(state.settings.run_params);
      const unsupported = credential ? unsupportedParams(params, specs) : [];
      const paramFields = specs.map((spec) => {
        const field = { key: `param:${spec.name}`, label: paramLabel(spec).replace(/ \(.*\)$/, ''), type: spec.type === 'choice' ? 'choice' : spec.type, min: spec.min, max: spec.max, choices: spec.choices, placeholder: 'Not sent' };
        return `<div class="defaults-field" title="${escapeHtml(spec.help || '')}">${fieldControl(field, params[spec.name], `${uid}-p-${spec.name}`)}<p class="node-settings-error" data-error-for="param:${spec.name}" hidden></p></div>`;
      }).join('');
      paramsHtml = `<div class="node-settings-params">
          <p class="node-settings-subtitle">Generation parameters</p>
          ${!state.credentialId ? '<p class="settings-run-params__hint">Choose a model first: the parameters it takes are listed then.</p>'
            : !credential ? '<p class="settings-run-params__hint">Choose a credential to see the parameters its model takes.</p>'
              : specs.length ? '<p class="settings-run-params__hint">An empty field is not sent: the provider decides.</p>'
                : '<p class="settings-run-params__hint">This model lists no generation parameters it takes.</p>'}
          ${unsupported.map((name) => `<p class="run-detail-param-unsupported" data-unsupported="${escapeHtml(name)}"><span>${escapeHtml(name)} = ${escapeHtml(String(params[name]))}: this model does not take it, so a run would be refused.</span><button type="button" class="btn btn-secondary btn-sm node-settings-remove">Remove</button></p>`).join('')}
          ${paramFields ? `<div class="defaults-row">${paramFields}</div>` : ''}
        </div>`;
    }
    const methodHtml = kind === 'score' ? `<div class="defaults-field defaults-field--full">
        <label class="dataset-meta-label" for="${uid}-method">Method</label>
        <select id="${uid}-method" class="dataset-meta-input node-settings-method">
          ${methods.map((m) => `<option value="${escapeHtml(m.id)}"${m.id === state.method ? ' selected' : ''}>${escapeHtml(m.label || m.id)}</option>`).join('')}
        </select></div>` : '';
    const copyHtml = others.length ? `<div class="node-settings-copy">
        <label class="dataset-meta-label" for="${uid}-copy">Copy settings from</label>
        <select id="${uid}-copy" class="dataset-meta-input node-settings-copy-select"><option value="">Another node…</option>
          ${others.map((o, i) => `<option value="${i}">${escapeHtml(o.label)}</option>`).join('')}</select>
      </div>` : '';
    container.innerHTML = `
      <div class="defaults-field defaults-field--full">
        <label class="dataset-meta-label" for="${uid}-model">Model</label>
        <select id="${uid}-model" class="dataset-meta-input node-settings-model"${modelLocked ? ' disabled title="This node has run, so its model is fixed. Add a new node to use another model."' : ''}>${modelOptions(credentials, state.credentialId)}</select>
        ${status ? `<p class="node-settings-status">${escapeHtml(status)}</p>` : ''}
      </div>
      ${methodHtml}
      <div class="defaults-row">${generalHtml}</div>
      ${paramsHtml}
      ${notes.map((note) => `<p class="node-settings-note">${escapeHtml(note)}</p>`).join('')}
      ${copyHtml}`;
    bind();
    if (disabled) setDisabled(true);
  }

  function readAll() {
    const state = current();
    const settings = { ...state.settings };
    let ok = true;
    container.querySelectorAll('[data-field]').forEach((el) => {
      const key = el.dataset.field;
      const isParam = key.startsWith('param:');
      const field = isParam
        ? (() => { const spec = specs.find((s) => s.name === key.slice(6)); return { type: spec.type === 'choice' ? 'choice' : spec.type, min: spec.min, max: spec.max, choices: spec.choices }; })()
        : [...RUN_FIELDS, ...REVIEW_FIELDS].find((f) => f.key === key);
      const { value, error } = readField(field, field.type === 'bool' ? el.checked : el.value);
      const errorEl = container.querySelector(`[data-error-for="${key}"]`);
      if (errorEl) { errorEl.textContent = error || ''; errorEl.hidden = !error; }
      if (error) { ok = false; return; }
      if (isParam) {
        const params = { ...parseObject(settings.run_params) };
        if (value == null) delete params[key.slice(6)];
        else params[key.slice(6)] = value;
        settings.run_params = params;
      } else if (value == null) delete settings[key];
      else settings[key] = value;
    });
    return ok ? settings : null;
  }

  async function changeModel(credentialId) {
    const credential = credentials.find((c) => c.id === credentialId);
    const state = current();
    const prefilled = credentialId ? await prefillNodeSettings(kind === 'score' ? 'score' : 'run', credentialId, state.settings) : { settings: state.settings, notes: [] };
    notes = prefilled.notes || [];
    save({ ...state, credentialId, model: credential ? (credential.model || credential.llm || '') : '', settings: prefilled.settings });
    await render();
  }

  function bind() {
    container.querySelector('.node-settings-model')?.addEventListener('change', (e) => { void changeModel(e.target.value); });
    container.querySelector('.node-settings-method')?.addEventListener('change', (e) => {
      save({ ...current(), method: e.target.value });
      void render();
    });
    container.querySelectorAll('[data-field]').forEach((el) => el.addEventListener('change', () => {
      const settings = readAll();
      if (settings) save({ ...current(), settings });
    }));
    container.querySelectorAll('.node-settings-remove').forEach((button) => button.addEventListener('click', () => {
      const name = button.closest('[data-unsupported]').dataset.unsupported;
      const state = current();
      const params = { ...parseObject(state.settings.run_params) };
      delete params[name];
      save({ ...state, settings: { ...state.settings, run_params: params } });
      void render();
    }));
    container.querySelector('.node-settings-copy-select')?.addEventListener('change', (e) => {
      const source = others[Number(e.target.value)];
      if (!source) return;
      const copied = copiedSettings(source.node, kind);
      const state = current();
      save({ ...state, ...(modelLocked ? {} : { credentialId: copied.credentialId, model: copied.model }), ...(kind === 'score' ? { method: copied.method } : {}), settings: copied.settings });
      notes = [`Copied from ${source.label}.`];
      void render();
    });
  }

  function setDisabled(flag) {
    disabled = flag;
    container.querySelectorAll('input, select, button').forEach((el) => {
      if (el.classList.contains('node-settings-model') && modelLocked) { el.disabled = true; return; }
      el.disabled = flag;
    });
  }

  void render();
  return { refresh: render, setDisabled, read: readAll };
}

/**
 * The settings window: the same form in a dialog. Closing keeps what is filled in; a node left without a
 * model is refused when it runs.
 */
export function openNodeSettingsDialog({ title, intro = '', onClose, ...formOptions }) {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay modal-overlay--node-settings';
  overlay.setAttribute('aria-labelledby', 'node-settings-title');
  overlay.innerHTML = `<div class="modal-panel modal-panel--node-settings">
      <div class="modal-header"><h2 class="modal-title" id="node-settings-title">${escapeHtml(title)}</h2>
        <button type="button" class="modal-close" aria-label="Close">×</button></div>
      <div class="modal-body">
        ${intro ? `<p class="settings-tab-intro">${escapeHtml(intro)}</p>` : ''}
        <div class="node-settings-host"></div>
        <div class="modal-footer-actions"><button type="button" class="btn btn-primary node-settings-done">Done</button></div>
      </div></div>`;
  const form = mountNodeSettingsForm(overlay.querySelector('.node-settings-host'), formOptions);
  const close = mountModalDialog(overlay, () => onClose?.());
  overlay.querySelector('.modal-close').addEventListener('click', close);
  overlay.querySelector('.node-settings-done').addEventListener('click', () => {
    if (form.read() === null) return;
    close();
  });
  return { close, form };
}
