/**
 * Connects the node settings form (nodeSettingsForm.js) to a canvas node: reads and writes its dataset,
 * lists the other nodes of the same kind to copy from, and opens the settings window when a node needs it
 * (NODE_SETTINGS_DESIGN_CN.md §5.1). The canvas registers its state access with setNodeSettingsContext.
 */

import { mountNodeSettingsForm, openNodeSettingsDialog, parseObject, prefillNodeSettings } from './nodeSettingsForm.js';
import { BACKEND_API_BASE } from './backendConfig.js';

let context = { getCanvasState: () => ({ nodes: [] }), emitChanged: () => {} };
export function setNodeSettingsContext(next) { context = { ...context, ...next }; }

const KEYS = {
  run: { credential: 'runCredentialId', model: 'runModel', settings: 'runSettings', name: 'runName', label: 'Generate' },
  score: { credential: 'reviewCredentialId', model: 'reviewModel', settings: 'reviewSettings', name: 'scoreName', label: 'Evaluate' },
};

export function kindOf(node) {
  if (node?.classList?.contains('workflow-node--score') || node?.dataset?.nodeType === 'score') return 'score';
  return 'run';
}

/** A Generate keeps the model it started with (as the Agent's rule): fixed once it has run or has results. */
export function modelIsFixed(node) {
  const d = node?.dataset || {};
  if (kindOf(node) !== 'run') return false;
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
    get: () => ({
      credentialId: (node.dataset[k.credential] || '').trim(),
      model: (node.dataset[k.model] || '').trim(),
      method: (node.dataset.reviewMethod || '').trim(),
      settings: parseObject(node.dataset[k.settings]),
    }),
    save: ({ credentialId, model, method, settings }) => {
      set(k.credential, credentialId);
      set(k.model, model);
      if (kind === 'score') set('reviewMethod', method);
      node.dataset[k.settings] = JSON.stringify(settings || {});
      context.emitChanged();
    },
    others: () => (context.getCanvasState().nodes || [])
      .filter((n) => n.type === kind && n.nodeId !== node.dataset.nodeId && (n[k.credential] || n[k.settings]))
      .map((n) => ({ label: `${k.label} "${n[k.name] || n.nodeId}"`, node: n })),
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
  const result = await prefillNodeSettings(b.kind, state.credentialId, state.settings);
  b.save({ ...state, ...(result.model && !state.model ? { model: result.model } : {}),
    ...(b.kind === 'score' && !state.method && result.method ? { method: result.method } : {}), settings: result.settings });
  return result.notes || [];
}

/** The inline form (Generate window). */
export async function mountNodeSettings(container, node, { modelLocked = modelIsFixed(node), collapsible = false, onRender = null } = {}) {
  const b = binding(node);
  return mountNodeSettingsForm(container, { kind: b.kind, get: b.get, save: b.save, others: b.others(), methods: b.kind === 'score' ? await reviewMethods() : [], modelLocked, collapsible, onRender });
}

/** The settings window for a node; `prefill` first fills what it is missing. */
export async function openNodeSettings(node, { prefill = false, intro = '', onClose, onConfirm, confirmLabel, cancelLabel, requireModel } = {}) {
  if (!node) return null;
  if (prefill) await prefillNode(node);
  const b = binding(node);
  const name = node.dataset[KEYS[b.kind].name] || node.querySelector?.('.workflow-node__title')?.textContent || '';
  return openNodeSettingsDialog({
    title: b.kind === 'score' ? `Optimize settings: ${name}` : `Generate settings: ${name}`,
    intro: intro || (b.kind === 'score'
      ? 'What this Evaluate\'s Optimize runs with. Saved in the node and the project, so it runs the same on any computer.'
      : 'What this Generate runs with. Saved in the node and the project, so it runs the same on any computer.'),
    kind: b.kind, get: b.get, save: b.save, others: b.others(), methods: b.kind === 'score' ? await reviewMethods() : [],
    modelLocked: modelIsFixed(node),
    onClose, onConfirm, confirmLabel, cancelLabel, requireModel,
  });
}
