/**
 * A Generate node's own generation parameters (temperature, seed, ...): saved in the node's runSettings as
 * run_params and sent as settings_overrides.run_params, where each one overrides its model's value from
 * Settings → Generate (backend model_settings.with_node_overrides). An empty field keeps the model's value.
 * Which parameters a model takes comes from GET /api/credentials/{id}/run-params, as in Settings
 * (runParams.js); the backend refuses one the model is known not to take when the run starts.
 */

import { paramLabel, paramValue } from './runParams.js';

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

/** The node's saved runSettings object ({} when it has none or it does not parse). */
export function readRunSettings(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}

/** The node's own run_params ({name: value}). */
export function nodeRunParams(raw) {
  const params = readRunSettings(raw).run_params;
  return params && typeof params === 'object' && !Array.isArray(params) ? { ...params } : {};
}

/**
 * runSettings with run_params exactly `values` (nulls and blanks left out; an empty run_params is removed),
 * other settings kept; null when nothing is left, so the node's runSettings is removed.
 */
export function withNodeRunParams(raw, values) {
  const { run_params: _old, ...rest } = readRunSettings(raw);
  const params = Object.fromEntries(Object.entries(values || {}).filter(([, value]) => value != null && value !== ''));
  const next = Object.keys(params).length ? { ...rest, run_params: params } : rest;
  return Object.keys(next).length ? next : null;
}

/** Saved parameters this model does not list (the run would be refused while they stay). */
export function unsupportedRunParams(params, specs) {
  const known = new Set((specs || []).map((spec) => spec.name));
  return Object.keys(params || {}).filter((name) => !known.has(name));
}

/**
 * Draws the Generation parameters section into `container` and returns { read(), setDisabled(flag) }.
 * specs: the model's parameters; values: the node's own; modelValues: the model's from Settings (shown
 * as placeholders). onChange(values) gets every field's value (null when blank) plus kept unsupported ones
 * removed only when the user removes them.
 */
export function renderNodeRunParams(container, { specs, values, modelValues = {}, open = false, onChange, onToggle }) {
  const unsupported = unsupportedRunParams(values, specs);
  const fieldHtml = (specs || []).map((spec) => {
    const id = `run-detail-param-${spec.name}`;
    const own = values?.[spec.name] ?? '';
    const inherited = modelValues?.[spec.name];
    // Short enough for the narrow settings column: the model's value from Settings, else "Default".
    const placeholder = inherited != null ? `${inherited} (model)` : 'Default';
    const control = spec.type === 'choice'
      ? `<select id="${id}" class="credentials-select dataset-meta-input" data-param="${escapeHtml(spec.name)}">
          <option value="">${escapeHtml(placeholder)}</option>
          ${spec.choices.map((choice) => `<option value="${escapeHtml(choice)}"${choice === own ? ' selected' : ''}>${escapeHtml(choice)}</option>`).join('')}
        </select>`
      : `<input type="number" id="${id}" class="dataset-meta-input" data-param="${escapeHtml(spec.name)}"
          min="${spec.min}" max="${spec.max}" step="${spec.type === 'integer' ? 1 : 'any'}"
          placeholder="${escapeHtml(placeholder)}" value="${escapeHtml(String(own))}" />`;
    return `<div class="defaults-field" title="${escapeHtml(spec.help || '')}">
        <label class="dataset-meta-label" for="${id}">${escapeHtml(paramLabel(spec))}</label>
        ${control}
      </div>`;
  }).join('');
  const unsupportedHtml = unsupported.map((name) => `<p class="run-detail-param-unsupported" data-unsupported="${escapeHtml(name)}">
      <span>${escapeHtml(name)} = ${escapeHtml(String(values[name]))}: this model does not take it, so a run would be refused.</span>
      <button type="button" class="btn btn-secondary btn-sm run-detail-param-remove">Remove</button>
    </p>`).join('');
  const empty = !(specs || []).length
    ? `<p class="settings-run-params__hint">This model lists no generation parameters it takes${unsupported.length ? '' : ', so it uses its own'}.</p>` : '';
  container.innerHTML = `<details class="settings-run-params__details"${open ? ' open' : ''}>
      <summary class="settings-run-params__summary">Generation parameters <span class="settings-run-params__count"></span></summary>
      ${(specs || []).length ? `<p class="settings-run-params__hint">For this Generate only. An empty field uses the model's setting from Settings → Generate.</p>` : ''}
      ${empty}${unsupportedHtml}
      ${fieldHtml ? `<div class="defaults-row">${fieldHtml}</div>` : ''}
    </details>`;
  const removed = new Set();

  function read() {
    const out = {};
    for (const spec of specs || []) {
      const field = container.querySelector(`[data-param="${spec.name}"]`);
      out[spec.name] = field ? paramValue(spec, field.value) : null;
    }
    for (const name of unsupported) out[name] = removed.has(name) ? null : values[name];
    return out;
  }
  function renderCount() {
    const count = Object.values(read()).filter((value) => value != null).length;
    const label = container.querySelector('.settings-run-params__count');
    if (label) label.textContent = count ? `· ${count} set` : '';
  }
  const details = container.querySelector('details');
  details.addEventListener('toggle', () => onToggle?.(details.open));
  details.addEventListener('input', renderCount);
  details.addEventListener('change', (event) => {
    if (!event.target.matches('[data-param]')) return;
    renderCount();
    onChange?.(read());
  });
  container.querySelectorAll('.run-detail-param-remove').forEach((button) => {
    button.addEventListener('click', () => {
      const row = button.closest('[data-unsupported]');
      removed.add(row.dataset.unsupported);
      row.remove();
      renderCount();
      onChange?.(read());
    });
  });
  renderCount();
  return {
    read,
    setDisabled(flag) { container.querySelectorAll('input, select, button').forEach((el) => { el.disabled = flag; }); },
  };
}
