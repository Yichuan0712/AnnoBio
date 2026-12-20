/**
 * Connects the node settings form (nodeSettingsForm.js) to a canvas node: reads and writes its dataset
 * (NODE_SETTINGS_DESIGN_CN.md §5.1). A Generate's settings show in its window's Model settings tab; an
 * Optimize's in its window's Model settings tab, editable until it starts. The canvas registers its state
 * access with setNodeSettingsContext.
 */

import { mountNodeSettingsForm, parseObject, prefillNodeSettings } from './nodeSettingsForm.js';
import { BACKEND_API_BASE } from './backendConfig.js';

let context = { getCanvasState: () => ({ nodes: [] }), emitChanged: () => {} };
export function setNodeSettingsContext(next) { context = { ...context, ...next }; }

/** Dataset keys by kind. The Optimize (promptReview) node keeps the keys it already used: reviewMethodId. */
const KEYS = {
  run: { credential: 'runCredentialId', model: 'runModel', settings: 'runSettings', method: '' },
  review: { credential: 'reviewCredentialId', model: 'reviewModel', settings: 'reviewSettings', method: 'reviewMethodId' },
};

export function kindOf(node) {
  if (node?.classList?.contains('workflow-node--prompt-review') || node?.dataset?.nodeType === 'promptReview') return 'review';
  return 'run';
}

/** An Optimize has started once it has a result (saved when it starts) or an interrupted task. */
export function optimizeStarted(node) {
  const d = node?.dataset || {};
  return !!String(d.reviewResult || '').trim() || d.reviewInterrupted === '1';
}

/** A Generate keeps the model it started with (as the Agent's rule): fixed once it has run or has results. */
export function modelIsFixed(node) {
  const d = node?.dataset || {};
  if (kindOf(node) === 'review') return optimizeStarted(node);
  let results = [];
  try { results = JSON.parse(d.runResults || '[]'); } catch (_) {}
  return (Array.isArray(results) && results.length > 0) || d.runCompleted === '1' || d.runResumable === '1'
    || !!(d.historyRecordId || '').trim() || !!(d.historyStaleRecordId || '').trim();
}

function binding(node) {
  const kind = kindOf(node);
  const k = KEYS[kind];
  const set = (key, value) => {
    if (value == null || value === '' || (typeof value === 'object' && !Object.keys(value).length)) delete node.dataset[key];
    else node.dataset[key] = typeof value === 'string' ? value : JSON.stringify(value);
  };
  return {
    kind,
    // The form's kind: 'score' is the Optimize settings form (REVIEW_FIELDS, method).
    formKind: kind === 'review' ? 'score' : 'run',
    get: () => ({
      credentialId: (node.dataset[k.credential] || '').trim(),
      model: (node.dataset[k.model] || '').trim(),
      method: k.method ? (node.dataset[k.method] || '').trim() : '',
      settings: parseObject(node.dataset[k.settings]),
    }),
    save: ({ credentialId, model, method, settings }) => {
      set(k.credential, credentialId);
      set(k.model, model);
      if (k.method) set(k.method, method);
      node.dataset[k.settings] = JSON.stringify(settings || {});
      context.emitChanged();
    },
  };
}

let methodsCache = null;
async function reviewMethods() {
  if (!methodsCache) {
    methodsCache = fetch(`${BACKEND_API_BASE}/api/review/methods`).then((res) => (res.ok ? res.json() : null))
      .then((data) => (Array.isArray(data?.methods) ? data.methods.map((m) => ({ id: m.id, label: m.label || m.name || m.id })) : []))
      .catch(() => []);
  }
  return methodsCache;
}

/** Fills what a node is missing from Settings' defaults for new nodes (and its model's prefill). */
export async function prefillNode(node) {
  const b = binding(node);
  const state = b.get();
  const result = await prefillNodeSettings(b.formKind, state.credentialId, state.settings);
  b.save({ ...state, ...(result.model && !state.model ? { model: result.model } : {}),
    ...(b.kind === 'review' && !state.method && result.method ? { method: result.method } : {}), settings: result.settings });
  return result.notes || [];
}

/** The inline form (the Generate window's and the unstarted Optimize window's Model settings tab). */
export async function mountNodeSettings(container, node, { modelLocked = modelIsFixed(node), collapsible = false, onRender = null, onChange = null } = {}) {
  const b = binding(node);
  const save = onChange ? (value) => { b.save(value); onChange(b.get()); } : b.save;
  return mountNodeSettingsForm(container, { kind: b.formKind, get: b.get, save, methods: b.kind === 'review' ? await reviewMethods() : [], modelLocked, collapsible, onRender });
}
