/**
 * A node's settings (NODE_SETTINGS_DESIGN_CN.md): what a Generate or an Optimize (Score node) runs with,
 * saved on the node and in the project. One form, shown inline in the Generate window and in the
 * settings window (openNodeSettingsDialog) that opens for a new node, a model change, or the Settings
 * button. Runs read only these values; the values in Settings → Generate / Optimize only prefill them.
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
import { REVIEW_FIELDS, RUN_FIELDS, parseObject, readField } from './nodeSettingsDefaults.js';

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

export { RUN_FIELDS, REVIEW_FIELDS, parseObject, readField };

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

/** "Model: gpt-4o-mini · Max tokens 1200 · Retries 1 · temperature 0 · seed 42" (the folded Generate settings). */
export function foldedRunSummary(modelName, runSettings) {
  const settings = parseObject(runSettings);
  const parts = [`Model: ${modelName || 'not chosen'}`];
  if (settings.run_max_tokens != null) parts.push(`Max tokens ${settings.run_max_tokens}`);
  if (settings.run_max_retries != null) parts.push(`Retries ${settings.run_max_retries}`);
  Object.entries(settings.run_params || {}).forEach(([name, value]) => parts.push(`${name} ${value}`));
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
 * others: no longer shown (there is no "Copy settings from"); methods: [{id, label}] (score);
 * modelLocked: the model cannot change (the node has run). collapsible: folds under "Model: <name>" (or "Model
 * settings" with no model) and an arrow (the Generate window; the summary shows on hover), open by itself while the model is missing or something needs fixing.
 * Returns {refresh, setDisabled}.
 */
export function mountNodeSettingsForm(container, { kind = 'run', get, save, others = [], methods = [], modelLocked = false, collapsible = false, onRender = null }) {
  container.classList.add('node-settings-form');
  let credentials = [];
  let specs = [];
  let notes = [];
  let request = 0;
  let disabled = false;
  let userOpen = null;  // set once the user folds or unfolds it; until then it follows needsAttention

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
      // The parameters appear once a model on this computer is chosen; no heading (the window is the Generate's settings).
      if (credential && (paramFields || unsupported.length)) {
        paramsHtml = `<div class="node-settings-params">
          ${unsupported.map((name) => `<p class="run-detail-param-unsupported" data-unsupported="${escapeHtml(name)}"><span>${escapeHtml(name)} = ${escapeHtml(String(params[name]))}: this model does not take it, so a run would be refused.</span><button type="button" class="btn btn-secondary btn-sm node-settings-remove">Remove</button></p>`).join('')}
          ${paramFields ? `<div class="defaults-row">${paramFields}</div><p class="settings-run-params__hint">An empty field is not sent: the provider decides.</p>` : ''}
        </div>`;
      }
    }
    const methodHtml = kind === 'score' ? `<div class="defaults-field defaults-field--full">
        <label class="dataset-meta-label" for="${uid}-method">Method</label>
        <select id="${uid}-method" class="dataset-meta-input node-settings-method">
          ${methods.map((m) => `<option value="${escapeHtml(m.id)}"${m.id === state.method ? ' selected' : ''}>${escapeHtml(m.label || m.id)}</option>`).join('')}
        </select></div>` : '';
    const bodyHtml = `
      <div class="defaults-field defaults-field--full">
        <label class="dataset-meta-label" for="${uid}-model">Model</label>
        <select id="${uid}-model" class="dataset-meta-input node-settings-model"${modelLocked ? ' disabled title="This node has run, so its model is fixed. Add a new node to use another model."' : ''}>${modelOptions(credentials, state.credentialId)}</select>
        ${status ? `<p class="node-settings-status">${escapeHtml(status)}</p>` : ''}
      </div>
      ${methodHtml}
      <div class="defaults-row">${generalHtml}</div>
      ${paramsHtml}
      ${notes.map((note) => `<p class="node-settings-note">${escapeHtml(note)}</p>`).join('')}
      `;
    const needsAttention = Boolean(status) || /run-detail-param-unsupported/.test(paramsHtml) || notes.length > 0;
    if (collapsible) {
      const open = userOpen ?? needsAttention;
      const summary = kind === 'run' ? foldedRunSummary(credential ? (credential.model || credential.llm) : state.model, state.settings) : '';
      container.innerHTML = `
        <button type="button" class="node-settings-fold dataset-meta-label" aria-expanded="${open}" title="${escapeHtml(summary)}">${escapeHtml(credential ? `Model: ${credential.model || credential.llm || credential.id}` : 'Model settings')}<span class="node-settings-fold__chevron" aria-hidden="true">${open ? '▾' : '▸'}</span></button>
        <div class="node-settings-body"${open ? '' : ' hidden'}>${bodyHtml}</div>`;
    } else {
      container.innerHTML = bodyHtml;
    }
    bind();
    if (disabled) setDisabled(true);
    onRender?.({ needsAttention });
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
    container.querySelector('.node-settings-fold')?.addEventListener('click', (e) => {
      const button = e.currentTarget;
      const body = container.querySelector('.node-settings-body');
      userOpen = body.hidden;
      body.hidden = !userOpen;
      button.setAttribute('aria-expanded', String(userOpen));
      button.querySelector('.node-settings-fold__chevron').textContent = userOpen ? '▾' : '▸';
    });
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
  }

  function setDisabled(flag) {
    disabled = flag;
    container.querySelectorAll('input, select, button').forEach((el) => {
      if (el.classList.contains('node-settings-fold')) return;  // folding stays possible while it runs
      if (el.classList.contains('node-settings-model') && modelLocked) { el.disabled = true; return; }
      el.disabled = flag;
    });
  }

  void render();
  return { refresh: render, setDisabled, read: readAll };
}

/**
 * The settings window: the same form in a dialog. Closing keeps what is filled in; a node left without a
 * model is refused when it runs. With onConfirm (Optimize prompt), the main button is confirmLabel
 * ("Start Optimize"), a cancelLabel button closes without it, and requireModel keeps the main button off
 * until a model is chosen.
 */
export function openNodeSettingsDialog({ title, intro = '', onClose, onConfirm = null, confirmLabel = 'Done', cancelLabel = '', requireModel = false, ...formOptions }) {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay modal-overlay--node-settings';
  overlay.setAttribute('aria-labelledby', 'node-settings-title');
  overlay.innerHTML = `<div class="modal-panel modal-panel--node-settings">
      <div class="modal-header"><h2 class="modal-title" id="node-settings-title">${escapeHtml(title)}</h2>
        <button type="button" class="modal-close" aria-label="Close">×</button></div>
      <div class="modal-body">
        ${intro ? `<p class="settings-tab-intro">${escapeHtml(intro)}</p>` : ''}
        <div class="node-settings-host"></div>
        <div class="modal-footer-actions">${cancelLabel ? `<button type="button" class="btn btn-secondary node-settings-cancel">${escapeHtml(cancelLabel)}</button>` : ''}<button type="button" class="btn btn-primary node-settings-done">${escapeHtml(confirmLabel)}</button></div>
      </div></div>`;
  const doneBtn = overlay.querySelector('.node-settings-done');
  const syncDone = () => {
    if (!requireModel) return;
    const hasModel = Boolean(String(formOptions.get()?.credentialId || '').trim());
    doneBtn.disabled = !hasModel;
    doneBtn.title = hasModel ? '' : 'Choose a model first';
  };
  const form = mountNodeSettingsForm(overlay.querySelector('.node-settings-host'), {
    ...formOptions,
    save(value) { formOptions.save(value); syncDone(); },
  });
  syncDone();
  const close = mountModalDialog(overlay, () => onClose?.());
  overlay.querySelector('.modal-close').addEventListener('click', close);
  overlay.querySelector('.node-settings-cancel')?.addEventListener('click', close);
  doneBtn.addEventListener('click', () => {
    if (form.read() === null) return;
    syncDone();
    if (doneBtn.disabled) return;
    close();
    onConfirm?.();
  });
  return { close, form };
}
