/**
 * Tested models (credentials whose Test passed in Settings → Credentials). Create Generate has no picker
 * beside it any more: the new node's settings window asks for the model (soleTestedModel preselects it
 * when there is only one). fillModelPicker stays for any picker that still lists them.
 */

import { BACKEND_API_BASE } from './backendConfig.js';

async function fetchJson(path, fallback) {
  try {
    const res = await fetch(`${BACKEND_API_BASE}${path}`);
    return res.ok ? await res.json() : fallback;
  } catch (_) {
    return fallback;
  }
}

function escapeHtml(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Tested credentials, in Settings order. */
export function testedModels(credentials) {
  return (Array.isArray(credentials) ? credentials : []).filter((c) => c?.id && c.last_check_ok === true);
}

/** The first preferred id that is offered, else the first offered model, else ''. */
export function pickInitialModel(models, preferredIds) {
  const offered = new Set(models.map((c) => c.id));
  return preferredIds.map((id) => String(id || '').trim()).find((id) => offered.has(id)) || models[0]?.id || '';
}

/**
 * Fills `select` with the tested models and selects the first of `preferredIds` it offers, else the first.
 * With no tested model the picker is disabled (the node's settings window then asks for one).
 */
export async function fillModelPicker(select, { preferredIds = [] } = {}) {
  if (!select) return;
  const credentials = await fetchJson('/api/credentials', []);
  const models = testedModels(credentials);
  if (!models.length) {
    select.innerHTML = '<option value="">No tested models</option>';
    select.disabled = true;
    select.title = 'Add or test a model in Settings → Credentials';
    return;
  }
  select.innerHTML = models
    .map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.model || c.llm || c.id)}</option>`)
    .join('');
  select.disabled = false;
  select.value = pickInitialModel(models, preferredIds);
  const syncTitle = () => { select.title = select.selectedOptions[0]?.textContent || ''; };
  syncTitle();
  select.addEventListener('change', syncTitle);
}

/** The id of the only tested model on this computer, or '' when there are none or several. */
export async function soleTestedModel() {
  const models = testedModels(await fetchJson('/api/credentials', []));
  return models.length === 1 ? models[0].id : '';
}

/** The picked credential id, or '' when the picker offers none. */
export function pickedModel(select) {
  return select && !select.disabled ? String(select.value || '').trim() : '';
}
