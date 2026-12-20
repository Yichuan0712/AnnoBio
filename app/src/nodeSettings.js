/**
 * A node's settings as a request sends them (NODE_SETTINGS_DESIGN_CN.md). Each Generate and Optimize keeps
 * its model and settings on the node, set in its window's Model settings tab (nodeSettingsForm.js); a run
 * reads only them, with no Settings fallback.
 *
 * Node fields: model → runCredentialId / reviewCredentialId (with runModel / reviewModel, the model name,
 * used to find a credential on another computer), Optimize method → reviewMethodId, settings →
 * runSettings / reviewSettings (JSON, keyed by the backend settings names; sent as settings_overrides).
 */

function readOverrides(node, datasetKey) {
  try {
    const parsed = JSON.parse(node?.dataset?.[datasetKey] || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}

/** A Generate node's settings_overrides for POST /api/run, or undefined when it has none. */
export function runSettingsOverrides(node) {
  const o = readOverrides(node, 'runSettings');
  return Object.keys(o).length ? o : undefined;
}

/** An Optimize node's settings_overrides for POST /api/review/analyze, or undefined when it has none. */
export function reviewSettingsOverrides(node) {
  const o = readOverrides(node, 'reviewSettings');
  return Object.keys(o).length ? o : undefined;
}
