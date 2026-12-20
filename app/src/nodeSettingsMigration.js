/**
 * Projects saved before node settings (NODE_SETTINGS_DESIGN_CN.md): when one opens, the backend
 * (POST /api/node-settings/migrate) writes the Settings values its Generate and Score nodes used to read
 * into the nodes that have none, and the canvas shows once what was written.
 */

const LABELS = {
  model: 'model', method: 'method', run_max_tokens: 'Max tokens', run_max_retries: 'Max retries',
  run_params: 'generation parameters', review_max_tokens: 'Max tokens', review_max_failed_rows: 'failed-row limit',
};

function valueText(key, value, modelName) {
  if (key === 'model') return modelName(value);
  if (key === 'run_params') {
    const entries = Object.entries(value || {});
    return entries.length ? entries.map(([name, v]) => `${name} ${v}`).join(', ') : 'none';
  }
  return String(value);
}

/** The notice's lines: one per node, "Generate "X": model gpt-4o, Max tokens 2048, ...". */
export function migrationNoticeLines(written, modelName = (id) => id) {
  return (written || []).map((item) => {
    const kind = item.type === 'score' ? 'Evaluate' : 'Generate';
    const parts = Object.entries(item.values || {})
      .map(([key, value]) => `${LABELS[key] || key} ${valueText(key, value, modelName)}`);
    return `${kind} "${item.name}": ${parts.join(', ')}`;
  });
}

export function migrationNoticeText(written, modelName) {
  const lines = migrationNoticeLines(written, modelName);
  if (!lines.length) return '';
  return ['Settings now live on each node, so this project runs the same on any computer. These values came from Settings and are now saved in the nodes:', '', ...lines.map((line) => `• ${line}`), '', 'Undo, or close without saving, to keep the project file unchanged.'].join('\n');
}

/** Writes a migrated node's settings (canvas state form) onto its DOM node's dataset. */
export function applyNodeSettings(element, node) {
  if (!element || !node) return;
  const set = (key, value) => {
    if (value == null || value === '') delete element.dataset[key];
    else element.dataset[key] = typeof value === 'string' ? value : JSON.stringify(value);
  };
  if (node.type === 'run') {
    set('runCredentialId', node.runCredentialId);
    set('runSettings', node.runSettings);
    if (node.runModel) set('runModel', node.runModel);
  } else if (node.type === 'score') {
    set('reviewCredentialId', node.reviewCredentialId);
    set('reviewMethod', node.reviewMethod);
    set('reviewSettings', node.reviewSettings);
    if (node.reviewModel) set('reviewModel', node.reviewModel);
  }
}
