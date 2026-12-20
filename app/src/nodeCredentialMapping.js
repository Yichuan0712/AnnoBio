/**
 * Opening or importing a project whose nodes use a credential this computer does not have
 * (NODE_SETTINGS_DESIGN_CN.md §8): one window lists each missing credential by the model name the
 * project saved, with this computer's credentials to choose from; one with the same model name is
 * preselected. The node's settings stay as they are. "Choose later" leaves those nodes without a
 * model (they are refused when run, and their settings say to choose one). The project file keeps
 * only credential ids and model names, never keys.
 */

import { mountModalDialog } from './modalDialog.js';

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

const FIELDS = {
  run: { credential: 'runCredentialId', model: 'runModel', name: 'runName', label: 'Generate' },
  promptReview: { credential: 'reviewCredentialId', model: 'reviewModel', name: 'promptReviewName', label: 'Optimize' },
};

/** An Optimize still to start or to resume uses its model; a finished one only records it (not mapped). */
function usesModel(node) {
  if (node?.type !== 'promptReview') return true;
  if (node.reviewInterrupted === true || node.reviewPending === true) return true;
  if (!String(node.reviewResult || '').trim()) return true;
  try { return JSON.parse(node.reviewResult).streamComplete === false; } catch (_) { return false; }
}

const credentialModel = (c) => String(c?.model || c?.llm || '').trim();

/**
 * Credentials the nodes of `state` use that `credentials` does not have, one entry per credential:
 * {credentialId, model, nodes: [{nodeId, kind, name}]}. Pure.
 */
export function missingCredentials(state, credentials) {
  const known = new Set((credentials || []).map((c) => c.id));
  const byId = new Map();
  for (const node of state?.nodes || []) {
    const fields = FIELDS[node?.type];
    if (!fields || !usesModel(node)) continue;
    const credentialId = String(node[fields.credential] || '').trim();
    if (!credentialId || known.has(credentialId)) continue;
    const entry = byId.get(credentialId) || { credentialId, model: '', nodes: [] };
    entry.model ||= String(node[fields.model] || '').trim();
    entry.nodes.push({ nodeId: node.nodeId, kind: node.type, name: String(node[fields.name] || '').trim() || fields.label });
    byId.set(credentialId, entry);
  }
  return [...byId.values()];
}

/** The local credential preselected for a missing one: the first with the same model name (case aside), tested first. */
export function suggestedCredential(entry, credentials) {
  const model = String(entry?.model || '').toLowerCase();
  if (!model) return '';
  const same = (credentials || []).filter((c) => credentialModel(c).toLowerCase() === model);
  return (same.find((c) => c.last_check_ok === true) || same[0])?.id || '';
}

/**
 * What to write on each node: {nodeId: {kind, credentialId, model}} from {missingId: localId}
 * ('' = choose later: no model). Pure.
 */
export function mappedNodeUpdates(missing, choices, credentials) {
  const byId = new Map((credentials || []).map((c) => [c.id, c]));
  const updates = {};
  for (const entry of missing) {
    const chosen = String(choices?.[entry.credentialId] || '');
    const credential = byId.get(chosen);
    for (const node of entry.nodes) {
      updates[node.nodeId] = { kind: node.kind, credentialId: credential ? chosen : '', model: credential ? credentialModel(credential) : entry.model };
    }
  }
  return updates;
}

/** Writes mappedNodeUpdates onto canvas node elements. */
export function applyCredentialUpdates(updates, getNodeById) {
  for (const [nodeId, update] of Object.entries(updates)) {
    const element = getNodeById(nodeId);
    const fields = FIELDS[update.kind];
    if (!element || !fields) continue;
    if (update.credentialId) element.dataset[fields.credential] = update.credentialId;
    else delete element.dataset[fields.credential];
    if (update.model) element.dataset[fields.model] = update.model;
  }
}

/**
 * The window. Resolves with {choices} ({missingId: localId or ''}) on Use these models, or null for
 * Choose later (every missing one left without a model).
 */
export function openCredentialMappingDialog(missing, credentials) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay modal-overlay--node-settings modal-overlay--credential-mapping';
    overlay.setAttribute('aria-labelledby', 'credential-mapping-title');
    const options = (selected) => [`<option value="">Choose later</option>`,
      ...(credentials || []).map((c) => `<option value="${escapeHtml(c.id)}"${c.id === selected ? ' selected' : ''}>${escapeHtml(credentialModel(c) || c.id)}${c.last_check_ok === true ? '' : ' (not tested)'}</option>`)].join('');
    overlay.innerHTML = `<div class="modal-panel modal-panel--node-settings">
        <div class="modal-header"><h2 class="modal-title" id="credential-mapping-title">Choose models for this project</h2>
          <button type="button" class="modal-close" aria-label="Close">×</button></div>
        <div class="modal-body">
          <p class="settings-tab-intro">This project uses models whose credentials are not on this computer. Choose one of yours for each; the nodes' other settings stay as they are. A model left as "Choose later" is not run until you choose one in the node's settings.</p>
          <div class="credential-mapping-rows">
            ${missing.map((entry, i) => `<div class="defaults-field defaults-field--full credential-mapping-row">
                <label class="dataset-meta-label" for="credential-mapping-${i}">${escapeHtml(entry.model || 'Unknown model')}
                  <span class="credential-mapping-nodes">used by ${escapeHtml(entry.nodes.map((n) => `${FIELDS[n.kind].label} "${n.name}"`).join(', '))}</span></label>
                <select id="credential-mapping-${i}" class="dataset-meta-input" data-missing="${escapeHtml(entry.credentialId)}">${options(suggestedCredential(entry, credentials))}</select>
              </div>`).join('')}
          </div>
          ${(credentials || []).length ? '' : '<p class="node-settings-status">There are no credentials on this computer yet: add one in Settings → Credentials.</p>'}
          <div class="modal-footer-actions">
            <button type="button" class="btn btn-secondary credential-mapping-later">Choose later</button>
            <button type="button" class="btn btn-primary credential-mapping-use">Use these models</button>
          </div>
        </div></div>`;
    let result = null;
    const close = mountModalDialog(overlay, () => resolve(result));
    overlay.querySelector('.modal-close').addEventListener('click', close);
    overlay.querySelector('.credential-mapping-later').addEventListener('click', close);
    overlay.querySelector('.credential-mapping-use').addEventListener('click', () => {
      result = { choices: Object.fromEntries([...overlay.querySelectorAll('select[data-missing]')].map((s) => [s.dataset.missing, s.value])) };
      close();
    });
  });
}
