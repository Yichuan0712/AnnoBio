/**
 * Workflow canvas (node-based editor surface).
 * Listens for workflow:add-prompt-node to add prompt nodes.
 * Edges use stable node ids and a type field for future extensibility.
 */

import { fieldAllowedValues } from './outputFieldEnum.js';
import { generateDisplayName } from './nodeLabels.js';
import { canonicalJson } from './runHistorySignature.js';
import { openPromptDetailModal } from './promptDetailModal.js';
import { extractInputFields } from './promptText.js';
import { openRunDetailModal, deriveOutputFields } from './runDetailModal.js';
import { openProcessDetailModal } from './processDetailModal.js';
import {
  getNextRowIndex,
  mergeResumeResults,
  embedInputRow,
  processApiResults,
  countCompletedInputRows,
  markEmptyOutputAsError,
} from './runResumeUtils.js';
import { normalizeUnicodeDashesForDisplay, formatResultOutputColumnLabel } from './displayTextNormalize.js';
import { openReviewDetailModal } from './reviewDetailModal.js';
import {
  allocNextReviewSuggestionId,
  ensureReviewResultIds,
  ensureSuggestionObjectId,
  normalizeSuggestionIdsToDisplayOrder,
  parseNumericSuggestionId,
  syncReviewSuggestionSeqNext,
} from './reviewSuggestionIds.js';
import { computeGreedyRunToGtPairing, flattenScoreRules } from './scoreRunGtPairing.js';
import {
  parseScoreMappingBundle,
  serializeScoreMappingBundle,
  emptyScoreRuleGroup,
  scoreBundleRootsForEmbeddingWalk,
} from './scoreMappingBundle.js';
import {
  openScoreDetailModal,
  runReviewFromScore,
  runReviewStart,
  getScoreExportData,
  SCORE_GT_ROW_INDEX_COLUMN,
  canonicalizeMatchFlags,
  getMatchFlags,
  legacyMatchTypeWasContains,
  migrateLegacyMatchType,
  normalizeForMatch,
  numericPairMatches,
  stringsMatchContains,
  stringsMatchSemanticAlign,
  prefetchEmbeddingCosineMap,
  embeddingPairMatches,
  isValidRunOutputForScoreRow,
  buildScoreResultDescriptorsInRunOrder,
  attachInputMatchedUnpairedGtDescriptors,
  buildScoreTableGtColumns,
  buildCodeMatchRunToGt,
  buildCodeMatchTableData,
} from './scoreDetailModal.js';
import { openSamplerDetailModal } from './samplerDetailModal.js';
import { openDatasetDetailModal } from './datasetDetailModal.js';
import { enrichInspectScoreResultWithComparisonRows, inspectWorkflowNode } from './agent/canvas/workflowNodeInspector.js';
import { createWorkflowCanvasNames } from './workflowCanvasNames.js';
import { createWorkflowNodeFactories, formatSamplerDescription, formatSamplerSettings } from './workflowNodeFactories.js';
import { ADD_INPUT_PORT, applyPortOp, checkConnect, checkDisconnect, edgeEndpoints, LINEAGE_PORT, nodePorts, portTitles, unconnectedProcessInputs } from './nodePorts.js';
import { applyPortTitles, centerWithin, findPortDot, renderNodePorts } from './workflowNodePorts.js';
import { attachPortDrag } from './workflowPortDrag.js';
import { attachContextMenuDismissal } from './workflowContextMenu.js';
import { createWorkflowCanvasRuntime } from './workflowCanvasRuntime.js';
import { DATASET_BORDER_COLORS, nodeBaseColor, nodeDisplayColor, normalizeNodeColor, nextNodeColorIndex } from './workflowNodeColors.js';
import { openNodeColorPicker } from './nodeColorPicker.js';
import { dependencyColorSources, dependentNodeVisualColors } from './workflowDependencyColors.js';
import { showAlert, showConfirm, showSelect } from './alertModal.js';
import { openAgentWindowModal } from './agentWindowModal.js';
import { detectPipelines } from './pipelineDetection.js';
import { normalizePipelineNames } from './pipelineNames.js';
import { buildSelectedRoute } from './pipelineRouteSelection.js';
import { pipelineStepNodeIds, showPipelineOverviewModal } from './pipelineOverviewModal.js';
import { normalizePipelineLastRuns, normalizePipelineRoutes, planRoutePayload, sameJson } from './pipelineRouteState.js';
import { outputFieldLimits } from './runInputBuilder.js';
import { addUsage, cleanUsage, readUsage } from './runUsage.js';
import { applyNodeSettings, migrationNoticeText } from './nodeSettingsMigration.js';
import { openNodeSettings, setNodeSettingsContext } from './nodeSettingsBinding.js';
import { applyCredentialUpdates, mappedNodeUpdates, missingCredentials, openCredentialMappingDialog } from './nodeCredentialMapping.js';
import { createWorkspacePanels } from './workspacePanels.js';
import { setLogPanelAvailable, subscribeAppErrors } from './appErrors.js';
import { mountBackendLogPanel } from './backendLogPanel.js';
import { hasNodeExecution, nodeExecutionIdentity, registerNodeJob, registerNodeStop, stopNodeExecution } from './nodeExecutionControl.js';
import { mountPromptOptimizationPanel } from './promptOptimizationPanel.js';
import { iconGitCompareArrows, iconLayoutPanel, iconLayoutSidebarRight, iconBottomPanel, iconAgentAssistant } from './icons.js';
import { runSettingsOverrides, reviewSettingsOverrides } from './nodeSettings.js';
import { BACKEND_API_BASE } from './backendConfig.js';
import { DatasetContentMap, cloneCell, cloneDatasetContent, displayCell, isAssetCell } from './datasetContent.js';
import { sampleSourceIndices, samplerQuota } from './samplerQuota.js';
import { openDatasetDiffModal } from './datasetDiffModal.js';
import { resolveDataframeProcessCode } from './processCode.js';
import { buildDefaultProcessCode } from './processSampleCode.js';
import { detectProcessOutputs, runProcessCode, waitForProcessJob } from './processRunClient.js';
import { runScoreCode } from './scoreCodeRunClient.js';
import { codeHashOf, effectiveProcessOutputs, parseProcessOutputPorts } from './processOutputPorts.js';
import { CANVAS_VERSION } from './canvasFormat.js';
import {
  DATA_EDGE, RESULT_PORT, processInputAliases, processInputBindings, processPrimarySource, processRequiredInputs,
  runInputSource, setProcessInputs, setProcessPrimarySource, setRunInputSource,
  sourceKey, stepInputEdges, stepInputWaitingMessage, stepSourceLabel,
} from './stepInputs.js';
import { stepOutputTable } from './stepOutputs.js';
import { readSavedFrom, savedFromLabel, savedProcessOutputs, savedRunOutput, scoreSavedFrom } from './savedDatasets.js';
import { inputMenuItems, outputMenuItems } from './outputMenu.js';
import { getCurrentProjectId } from './currentProject.js';
import { analysisInputKeys } from './runAnalysisHistory.js';
import { runEvaluation, evaluationPayload, optimizationSourceIsEarlier, optimizationApplyBlockReason } from './evaluationHistory.js';
import { contentLocks } from './contentLocks.js';
import { isTaskLocked, taskLockedIds } from './runTaskLocks.js';
import { planRunTo, runMenuItems, RUN_ACTION_LABELS } from './runPlan.js';
import { runTo } from './runTo.js';
import { openRunPlanDialog } from './runPlanDialog.js';
import { endInterruptedRecords, executionResumeOptions, loadExecutionRecords, newExecutionRecord, saveExecutionRecords, updateExecutionRecord } from './executionRecords.js';
import { mountExecutionsPanel } from './executionsPanel.js';
import { installAgentBridge } from './agentBridge/bridgeTools.js';

/** Same backend as Run/Review (embeddings API). */
const SCORE_BACKEND_BASE = BACKEND_API_BASE;

/** The Generate's own model; '' when it has none (there is no default model: NODE_SETTINGS_DESIGN_CN.md). */
async function resolveRunCredentialId(runNode) {
  return (runNode?.dataset?.runCredentialId || '').trim();
}

/** The Evaluate's own Optimize model (or the one picked for this Optimize); '' when it has none. */
async function resolveReviewCredentialId(scoreNode, preferredCredentialId = '') {
  return String(preferredCredentialId || '').trim() || (scoreNode?.dataset?.reviewCredentialId || '').trim();
}

const MIN_CONTENT_PADDING = 200;
const REVIEW_STREAM_PLAN_PCT = 4;
const REVIEW_STREAM_DIAG_END_PCT = 24;
const REVIEW_STREAM_SUGGESTIONS_PCT = 26;
const REVIEW_STREAM_DATA_PCT = 28;
/** Minimum canvas content size (width, height) so there is plenty of room to work and zoom. */
const MIN_CANVAS_WIDTH = 4000;
const MIN_CANVAS_HEIGHT = 2600;

/** Edge type for prompt �?prompt (e.g. "new version" link). Add more types here as needed. */
const EDGE_TYPE_PROMPT_TO_PROMPT = 'prompt-to-prompt';
/** Edge type for source dataset → sampler. */
const EDGE_TYPE_DATASET_TO_SAMPLER = 'dataset-to-sampler';
/** Edge type for sampler → dataset (sampled output). */
const EDGE_TYPE_SAMPLER_TO_DATASET = 'sampler-to-dataset';
/** Edge type for dataset → dataset (e.g. "version of" link). */
const EDGE_TYPE_DATASET_TO_DATASET = 'dataset-to-dataset';
/** Edge type for prompt → run (run/test this prompt). */
const EDGE_TYPE_PROMPT_TO_RUN = 'prompt-to-run';
/** Read-only visual edge for the Dataset selected as a Score's ground truth. */
const EDGE_TYPE_GROUND_TRUTH_TO_SCORE = 'ground-truth-to-score';
/** Edge type for run → score (compare result with ground truth). */
const EDGE_TYPE_RUN_TO_SCORE = 'run-to-score';
/** Edge type for score → prompt review (LLM analyzes results and suggests prompt changes). */
const EDGE_TYPE_SCORE_TO_PROMPT_REVIEW = 'score-to-prompt-review';
const EDGE_TYPE_PROMPT_REVIEW_TO_PROMPT = 'prompt-review-to-prompt';
/** Drawn from a saved Dataset's `savedFrom` (savedDatasets.js), never stored. */
const EDGE_TYPE_SAVED_FROM = 'saved-from';

const DEFAULT_SCORE_MATCH_FLAGS = {
  semanticAlign: false,
  embeddingSimilarity: false,
  contains: false,
  ignoreCase: false,
  ignoreSymbols: false,
  ignoreWhitespace: false,
  numericMode: 'exact',
  numericAbsEpsilon: 0,
  numericRelEpsilon: 0,
  numericDecimalPlaces: 2,
};

/** Normalize score mapping to rules: [ { outputKey, gtColumns, matchType, matchFlags } ]. Migrate from old groups/flat format. */
function normalizeScoreMappingToRules(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return [];
  const first = arr[0];
  if (first && typeof first === 'object' && Array.isArray(first.gtColumns)) {
    return arr.map((r) => {
      const raw = r.matchType || 'exact';
      const baseF = r.matchFlags && typeof r.matchFlags === 'object' ? r.matchFlags : {};
      return {
        outputKey: r.outputKey || '',
        gtColumns: Array.isArray(r.gtColumns) ? r.gtColumns.filter(Boolean) : [],
        matchType: migrateLegacyMatchType(raw),
        matchFlags: {
          ...DEFAULT_SCORE_MATCH_FLAGS,
          ...baseF,
          contains: !!(baseF.contains || legacyMatchTypeWasContains(raw)),
        },
      };
    }).filter((r) => r.outputKey || r.gtColumns.length > 0);
  }
  const pairs = [];
  if (first && first.outputKey !== undefined && !first.rules) {
    arr.forEach((r) => {
      pairs.push({ outputKey: r.outputKey || '', gtColumn: r.gtColumn || '', matchType: r.matchType || 'exact' });
    });
  } else if (first && first.rules) {
    arr.forEach((g) => {
      (g.rules || []).forEach((r) => {
        pairs.push({ outputKey: r.outputKey || '', gtColumn: r.gtColumn || '', matchType: r.matchType || 'exact' });
      });
    });
  } else {
    return [];
  }
  const byKey = {};
  pairs.forEach((p) => {
    const raw = p.matchType || 'exact';
    if (!byKey[p.outputKey]) {
      byKey[p.outputKey] = {
        outputKey: p.outputKey,
        gtColumns: [],
        matchType: migrateLegacyMatchType(raw),
        anyContains: false,
      };
    }
    if (legacyMatchTypeWasContains(raw)) byKey[p.outputKey].anyContains = true;
    byKey[p.outputKey].matchType = migrateLegacyMatchType(raw);
    if (p.gtColumn && !byKey[p.outputKey].gtColumns.includes(p.gtColumn)) byKey[p.outputKey].gtColumns.push(p.gtColumn);
  });
  return Object.values(byKey)
    .filter((r) => r.outputKey || r.gtColumns.length > 0)
    .map((r) => ({
      outputKey: r.outputKey,
      gtColumns: r.gtColumns,
      matchType: r.matchType,
      matchFlags: { ...DEFAULT_SCORE_MATCH_FLAGS, contains: r.anyContains },
    }));
}

function ensureScoreGroupOps(data, children) {
  const n = (children || []).length;
  const len = Math.max(0, n - 1);
  if (Array.isArray(data.ops) && data.ops.length >= len) {
    return data.ops.slice(0, len).map((o) => o === 'OR' ? 'OR' : 'AND');
  }
  const defaultOp = data.op === 'OR' ? 'OR' : 'AND';
  return Array(len).fill(defaultOp);
}

/** Parse scoreMapping to tree root (group). Legacy array -> root with AND group of rules. */
function parseScoreMappingToTree(data) {
  if (!data) return { type: 'group', ops: [], children: [] };
  if (data.type === 'group' && Array.isArray(data.children)) {
    const children = data.children.map((c) => (c && c.type === 'group')
      ? normalizeScoreGroupChild(c)
      : normalizeScoreChild(c));
    const ops = ensureScoreGroupOps(data, children);
    return { type: 'group', ops, children };
  }
  const rules = normalizeScoreMappingToRules(Array.isArray(data) ? data : []);
  const children = rules.map((r) => ({
    type: 'rule',
    outputKey: r.outputKey || '',
    gtColumns: (r.gtColumns || []).slice(),
    matchType: migrateLegacyMatchType(r.matchType || 'exact'),
    matchFlags: { ...DEFAULT_SCORE_MATCH_FLAGS, ...(r.matchFlags && typeof r.matchFlags === 'object' ? r.matchFlags : {}) },
  }));
  const ops = Array(Math.max(0, children.length - 1)).fill('AND');
  return { type: 'group', ops, children };
}

function normalizeScoreGroupChild(c) {
  const children = (c.children || []).map((ch) => (ch && ch.type === 'group') ? normalizeScoreGroupChild(ch) : normalizeScoreChild(ch));
  const ops = ensureScoreGroupOps(c, children);
  return { type: 'group', ops, children };
}

function normalizeScoreChild(c) {
  if (!c || c.type === 'rule') {
    const rawMt = (c && c.matchType) || 'exact';
    const f = { ...DEFAULT_SCORE_MATCH_FLAGS, ...((c && c.matchFlags && typeof c.matchFlags === 'object') ? c.matchFlags : {}) };
    if (legacyMatchTypeWasContains(rawMt)) f.contains = true;
    const leaf = {
      type: 'rule',
      outputKey: (c && c.outputKey) || '',
      gtColumns: Array.isArray(c && c.gtColumns) ? c.gtColumns.filter(Boolean) : [],
      matchType: migrateLegacyMatchType(rawMt),
      matchFlags: canonicalizeMatchFlags(f),
    };
    return leaf;
  }
  return normalizeScoreGroupChild(c);
}

/** Flatten tree to array of rules (depth-first) for expected display. */
function flattenScoreTreeToRules(node) {
  if (!node) return [];
  if (node.type === 'rule') return [node];
  if (node.type === 'group' && Array.isArray(node.children)) {
    return node.children.flatMap(flattenScoreTreeToRules);
  }
  return [];
}

/** Evaluate tree node for run row i vs GT row j. */
function evaluateScoreNode(node, runRowIndex, gtRowIndex, resultsByIndex, runWs, outputFields, gtContent, getRunValue, getGtValue) {
  if (!node) return false;
  if (node.type === 'rule') {
    const runResult = resultsByIndex.get(runRowIndex) || null;
    const runVal = getRunValue(runResult, node.outputKey, runRowIndex, runWs, outputFields);
    const gtVals = (node.gtColumns || []).map((col) => getGtValue(gtContent, gtRowIndex, col));
    return gtVals.some((g) => g === runVal);
  }
  if (node.type === 'group' && Array.isArray(node.children)) {
    if (node.children.length === 0) return false;
    const ops = node.ops || Array(Math.max(0, node.children.length - 1)).fill('AND');
    let r = evaluateScoreNode(node.children[0], runRowIndex, gtRowIndex, resultsByIndex, runWs, outputFields, gtContent, getRunValue, getGtValue);
    for (let i = 1; i < node.children.length; i++) {
      const next = evaluateScoreNode(node.children[i], runRowIndex, gtRowIndex, resultsByIndex, runWs, outputFields, gtContent, getRunValue, getGtValue);
      r = (ops[i - 1] === 'OR') ? (r || next) : (r && next);
    }
    return r;
  }
  return false;
}

/**
 * Build comparison rows for Review API: same logic as score detail (getRunValue, getGtValue, computeMatchPerRow).
 * `runInput` is the table the Generate read (stepInputs.js); `datasetContentByNodeId` supplies the ground truth.
 */
async function buildReviewComparisonRows(scoreNode, runNode, datasetContentByNodeId, promptText = '', runInput = null, evaluationState = null) {
  if ((scoreNode?.dataset?.scoreActiveMatchMode || 'rules') === 'code') {
    return buildReviewComparisonRowsFromCodeMatch(scoreNode, runNode, datasetContentByNodeId, promptText, runInput);
  }
  const toCompareStr = (v) => {
    if (v === null || v === undefined) return '';
    if (typeof v === 'string') return v.trim();
    if (Array.isArray(v)) return v.map((x) => toCompareStr(x)).join(', ').trim();
    return displayCell(v).trim();
  };
  const getRunValue = (runResult, outputKey, runWs, outputFields) => {
    const displayIdx = runResult?.row_index ?? 0;
    const inputRowIdx = runResult?.input_row_index ?? runResult?.row_index ?? 0;
    if (outputKey === '#' || outputKey === '[#]') return toCompareStr(displayIdx);
    const keyStr = String(outputKey || '').trim();
    if (!keyStr) return '';
    const isBracket = keyStr.startsWith('[') && keyStr.endsWith(']');
    if (isBracket) {
      const header = keyStr.slice(1, -1).trim();
      const rows = runWs.rows || [];
      const headers = runWs.headers || [];
      const colIdx = headers.findIndex((h) => String(h).trim() === header);
      if (colIdx >= 0 && rows[inputRowIdx]) return toCompareStr(rows[inputRowIdx][colIdx]);
      return '';
    }
    if (runResult?.output && typeof runResult.output === 'object' && keyStr in runResult.output) return toCompareStr(runResult.output[keyStr]);
    if (runResult?.error) return toCompareStr(runResult.error);
    return '';
  };
  const getGtValue = (gtContent, rowIndex, columnName) => {
    if (String(columnName).trim() === SCORE_GT_ROW_INDEX_COLUMN) {
      if (typeof rowIndex !== 'number' || rowIndex < 0) return '';
      return toCompareStr(rowIndex);
    }
    const headers = gtContent.headers || [];
    const rows = gtContent.rows || [];
    const colIdx = headers.findIndex((h) => String(h).trim() === String(columnName).trim());
    if (colIdx >= 0 && rows[rowIndex]) return toCompareStr(rows[rowIndex][colIdx]);
    return '';
  };
  const getGtValueForDisplay = (gtContent, rowIndex, columnName) => {
    if (String(columnName).trim() === SCORE_GT_ROW_INDEX_COLUMN) {
      if (typeof rowIndex !== 'number' || rowIndex < 0) return '';
      return String(rowIndex + 1);
    }
    return getGtValue(gtContent, rowIndex, columnName);
  };
  let reviewEmbeddingCosineMap = new Map();
  const ruleMatchesRow = (rule, runRowIndex, gtRowIndex, resultsByIndex, runWs, outputFields, gtContent) => {
    const key = canonicalJson([rule, runRowIndex, gtRowIndex]);
    if (evaluationState?.ruleDecisions && Object.hasOwn(evaluationState.ruleDecisions, key)) return evaluationState.ruleDecisions[key];
    if (!rule || rule.type !== 'rule') return false;
    const runResult = resultsByIndex.get(runRowIndex) || null;
    const runValRaw = getRunValue(runResult, rule.outputKey, runWs, outputFields);
    const gtValsRaw = (rule.gtColumns || []).map((col) => getGtValue(gtContent, gtRowIndex, col));
    const matchType = migrateLegacyMatchType(rule.matchType);
    const flags = getMatchFlags(rule);
    if (matchType === 'numeric') {
      const runNorm = normalizeForMatch(runValRaw, flags, true);
      return gtValsRaw.some((g) => {
        const gtNorm = normalizeForMatch(g, flags, true);
        return numericPairMatches(runNorm, gtNorm, flags);
      });
    }
    if (matchType === 'exact' && flags.embeddingSimilarity) {
      return gtValsRaw.some((g) => embeddingPairMatches(runValRaw, g, reviewEmbeddingCosineMap));
    }
    if (matchType === 'exact' && flags.semanticAlign) {
      return gtValsRaw.some((g) => stringsMatchSemanticAlign(runValRaw, g));
    }
    const runVal = normalizeForMatch(runValRaw, flags, false);
    return gtValsRaw.some((g) => {
      const gtVal = normalizeForMatch(g, flags, false);
      if (matchType === 'exact') {
        if (flags.contains) return stringsMatchContains(runVal, gtVal);
        return runVal === gtVal;
      }
      return runVal === gtVal;
    });
  };
  let inputRoot = emptyScoreRuleGroup();
  let outputRoot = emptyScoreRuleGroup();
  try {
    const raw = scoreNode.dataset.scoreMapping || '{}';
    const b = parseScoreMappingBundle(typeof raw === 'string' ? raw : JSON.stringify(raw));
    inputRoot = b.inputRoot;
    outputRoot = b.outputRoot;
  } catch (_) {}
  let results = [];
  let outputFields = [];
  try {
    results = JSON.parse(runNode.dataset.runResults || '[]');
    outputFields = JSON.parse(runNode.dataset.runOutputFields || '[]');
  } catch (_) {}
  const gtId = (scoreNode.dataset.scoreGroundTruthId || '').trim();
  const runWs = runInput;
  const gtContent = gtId ? datasetContentByNodeId.get(gtId) : null;
  const runWsSafe = runWs ? { headers: runWs.headers || [], rows: runWs.rows || [] } : { headers: [], rows: [] };
  const gtSafe = gtContent ? { headers: gtContent.headers || [], rows: gtContent.rows || [] } : { headers: [], rows: [] };
  let runInputToColumn = {};
  try {
    const rawMap = runNode.dataset.runInputToColumn || '{}';
    const parsedMap = JSON.parse(rawMap);
    if (parsedMap && typeof parsedMap === 'object') runInputToColumn = parsedMap;
  } catch (_) {}
  const promptPlaceholderNames = extractInputFields(promptText);
  const hdrsForPrompt = runWsSafe.headers || [];

  /** Keys = `{placeholder}` names in prompt order; values = substituted cell text (Generate node mapping). */
  function rowInputAsPromptPlaceholders(inpIdx) {
    const wsRow = runWsSafe.rows && runWsSafe.rows[inpIdx] ? runWsSafe.rows[inpIdx] : [];
    const out = {};
    for (const name of promptPlaceholderNames) {
      const col = String(runInputToColumn[name] || '').trim();
      if (!col) {
        out[name] = '';
        continue;
      }
      const colIdx = hdrsForPrompt.findIndex((h) => String(h).trim() === col);
      const val = colIdx >= 0 ? (wsRow[colIdx] ?? '') : '';
      out[name] = cloneCell(val);
    }
    return out;
  }

  let excludedFromScoring = {};
  try {
    excludedFromScoring = JSON.parse(scoreNode.dataset.scoreRowExcludedFromScoring || '{}');
  } catch (_) {}

  const rulesFlat = [...flattenScoreRules(inputRoot), ...flattenScoreRules(outputRoot)];
  const gtColsUsed = buildScoreTableGtColumns(rulesFlat, gtSafe);

  const gtRows = gtSafe.rows || [];
  const resultsForScore = (results || []).filter((r) => r);
  const validDedupedResults = resultsForScore.filter((r) => isValidRunOutputForScoreRow(r, outputFields));
  const outputKeysForBundleInference = (outputFields || []).map((f) => String(f.key || '').trim()).filter(Boolean);

  function emptyRowInputPlaceholders() {
    const out = {};
    for (const name of promptPlaceholderNames) out[name] = '';
    return out;
  }
  const inputIndicesWithValidRun = new Set(
    validDedupedResults.map((r) =>
      typeof r.input_row_index === 'number' && !Number.isNaN(r.input_row_index) ? r.input_row_index : r.row_index,
    ),
  );

  const resultsByIndex = new Map();
  (validDedupedResults || []).forEach((res) => { resultsByIndex.set(res.row_index, res); });

  const nonErrorResults = validDedupedResults || [];
  const runRowIndices = [...new Set(nonErrorResults.map((r) => r.row_index))];
  reviewEmbeddingCosineMap = new Map(evaluationState?.embeddingMap || []);
  if (!evaluationState && rulesFlat.some((r) => getMatchFlags(r).embeddingSimilarity)) {
    try {
      reviewEmbeddingCosineMap = await prefetchEmbeddingCosineMap(SCORE_BACKEND_BASE, {
        root: scoreBundleRootsForEmbeddingWalk(inputRoot, outputRoot),
        results: validDedupedResults,
        outputFields,
        runWs: runWsSafe,
        gtContent: gtSafe,
        getRunValue: (rr, ok, _rowIdx, ws, of) => getRunValue(rr, ok, ws, of),
        getGtValue,
      });
    } catch (_) {
      reviewEmbeddingCosineMap = new Map();
    }
  }
  const gtCount = gtRows.length;
  const maxRunRowIndex = runRowIndices.length ? Math.max(...runRowIndices) : -1;
  const getRunValueForPairingBand = (rr, ok, rowIdx, ws, of) => {
    if (ok === '#' || ok === '[#]') return toCompareStr(rowIdx);
    return getRunValue(rr, ok, ws, of);
  };
  const { runToGt } = computeGreedyRunToGtPairing({
    inputRoot,
    outputRoot,
    results: validDedupedResults,
    runWs: runWsSafe,
    gtContent: gtSafe,
    outputFields,
    ruleMatchesRow,
    getRunValue: getRunValueForPairingBand,
  });

  const gtToRun = new Array(gtCount).fill(-1);
  for (let ii = 0; ii < runToGt.length; ii++) {
    const jj = runToGt[ii];
    if (jj >= 0) gtToRun[jj] = ii;
  }

  function evaluateNodeLocal(node, runRowIndex, gtRowIndex) {
    if (!node) return false;
    if (node.type === 'rule') {
      return ruleMatchesRow(node, runRowIndex, gtRowIndex, resultsByIndex, runWsSafe, outputFields, gtSafe);
    }
    if (node.type === 'group' && Array.isArray(node.children)) {
      if (node.children.length === 0) return false;
      const ops = node.ops || Array(Math.max(0, node.children.length - 1)).fill('AND');
      let rr = evaluateNodeLocal(node.children[0], runRowIndex, gtRowIndex);
      for (let c = 1; c < node.children.length; c++) {
        const next = evaluateNodeLocal(node.children[c], runRowIndex, gtRowIndex);
        rr = (ops[c - 1] === 'OR') ? (rr || next) : (rr && next);
      }
      return rr;
    }
    return false;
  }

  /** Same descriptor order as scoreDetailModal.renderResults (unfiltered): run row_index order, then unmatched GT. */
  function treeMatchesPairLocal(rootTree, runRowIndex, gtRowIndex) {
    const leaves = flattenScoreRules(rootTree || emptyScoreRuleGroup());
    if (leaves.length === 0) return true;
    return evaluateNodeLocal(rootTree, runRowIndex, gtRowIndex);
  }
  const scoreDetailDescriptors = attachInputMatchedUnpairedGtDescriptors(
    buildScoreResultDescriptorsInRunOrder({
      runRowIndices,
      runToGt,
      gtToRun,
      gtRowsLength: gtCount,
      evaluateRunMatchesAnyGt: (i) => {
        for (let jj = 0; jj < gtCount; jj++) {
          if (treeMatchesPairLocal(inputRoot, i, jj) && treeMatchesPairLocal(outputRoot, i, jj)) return true;
        }
        return false;
      },
    }),
    {
      runRowIndices,
      runToGt,
      gtToRun,
      inputMatchesPairForRow: (i, jj) => treeMatchesPairLocal(inputRoot, i, jj),
    },
  );
  const scoreTableRowByKey = new Map();
  scoreDetailDescriptors.forEach((d, idx) => {
    const n = idx + 1;
    if (d.type === 'gt') scoreTableRowByKey.set(`gt:${d.j}`, n);
    else scoreTableRowByKey.set(`runOnly:${d.i}`, n);
  });

  const MATCH_TYPE_LABELS = { exact: 'String match', numeric: 'Numeric equality' };
  /** Output keys the model actually sees in JSON output (exclude #[], [worksheet col], etc.). */
  function isModelFacingOutputKey(key) {
    const k = String(key || '').trim();
    if (!k || k === '#' || k === '[#]') return false;
    if (k.startsWith('[') && k.endsWith(']') && k.length >= 2) return false;
    return true;
  }
  /** Expected string + comparison_types for ground-truth row index j (same as Score detail). */
  function expectedAndComparisonTypesForGt(gtIdxForRules) {
    const expectedParts = [];
    const comparisonTypes = [];
    if (gtIdxForRules < 0) {
      return { expected: '—', comparison_types: null, ground_truth_output: {} };
    }
    const groundTruthOutput = {};
    for (const rule of rulesFlat) {
      const outKey = String(rule.outputKey || '').trim();
      if (!isModelFacingOutputKey(outKey)) continue;
      const gtVals = (rule.gtColumns || []).map((col) => getGtValueForDisplay(gtSafe, gtIdxForRules, col));
      groundTruthOutput[outKey] = gtVals.length === 1
        ? (gtVals[0] == null ? '' : String(gtVals[0]))
        : gtVals.map((x) => (x == null ? '' : String(x))).join(' | ');
      expectedParts.push(`${outKey}: ${gtVals.join(' | ') || '—'}`);
      const mt = migrateLegacyMatchType(rule.matchType);
      let label = MATCH_TYPE_LABELS[mt] || rule.matchType || 'String match';
      if (mt === 'exact') {
        const fl = getMatchFlags(rule);
        if (fl.embeddingSimilarity) {
          label += ' · Semantic';
        } else if (fl.semanticAlign) {
          label += ' · Fuzzy text';
        } else {
          const normParts = [];
          if (fl.contains) normParts.push('Contains');
          if (fl.ignoreCase) normParts.push('Ignore case');
          if (fl.ignoreSymbols) normParts.push('Ignore symbols');
          if (fl.ignoreWhitespace) normParts.push('Ignore whitespace');
          if (normParts.length) label += ` (${normParts.join(', ')})`;
        }
      } else if (mt === 'numeric') {
        const fl = getMatchFlags(rule);
        if (fl.numericMode === 'abs') label += ` (abs ε≤${fl.numericAbsEpsilon})`;
        else if (fl.numericMode === 'rel') label += ` (rel≤${fl.numericRelEpsilon})`;
        else if (fl.numericMode === 'decimals') label += ` (${fl.numericDecimalPlaces} dp)`;
      }
      comparisonTypes.push(`${outKey}: ${label}`);
    }
    return {
      expected: expectedParts.length ? expectedParts.join('; ') : '—',
      comparison_types: comparisonTypes.length ? comparisonTypes : null,
      ground_truth_output: groundTruthOutput,
    };
  }

  function isPairMatchLocal(iRun, jGt) {
    if (iRun < 0 || jGt < 0) return false;
    if (!treeMatchesPairLocal(inputRoot, iRun, jGt)) return false;
    const outLeaves = flattenScoreRules(outputRoot || emptyScoreRuleGroup());
    if (outLeaves.length === 0) return true;
    return evaluateNodeLocal(outputRoot, iRun, jGt);
  }

  const rows = [];
  let outRowIdx = 0;
  for (const r of validDedupedResults) {
    const runR = r.row_index;
    const inpIdx = r.input_row_index ?? runR;
    const jPaired = runR >= 0 && runR < runToGt.length ? runToGt[runR] : -1;
    const modalKey = jPaired >= 0 ? String(jPaired) : `run:${runR}`;
    if (excludedFromScoring[modalKey]) continue;

    const runOutput = r?.output && typeof r.output === 'object' ? r.output : {};
    const gtIdxForRules = jPaired >= 0 ? jPaired : -1;
    const { expected, comparison_types, ground_truth_output } = expectedAndComparisonTypesForGt(gtIdxForRules);
    const isFullMatch = gtIdxForRules >= 0 && isPairMatchLocal(runR, gtIdxForRules);
    const row_input = inputIndicesWithValidRun.has(inpIdx) ? rowInputAsPromptPlaceholders(inpIdx) : emptyRowInputPlaceholders();
    const runRowIdx =
      typeof r.row_index === 'number' && !Number.isNaN(r.row_index) ? r.row_index : outRowIdx;
    const score_table_row = jPaired >= 0
      ? (scoreTableRowByKey.get(`gt:${jPaired}`) ?? null)
      : (scoreTableRowByKey.get(`runOnly:${runR}`) ?? null);
    rows.push({
      row_index: runRowIdx,
      input_row_index: inpIdx,
      matched: isFullMatch,
      run_output: runOutput,
      expected,
      comparison_types,
      ground_truth_output,
      row_input,
      gt_only: false,
      source_gt_row_index: jPaired >= 0 ? jPaired : null,
      score_table_row,
    });
    outRowIdx++;
  }

  /**
   * 0-based worksheet input index for an unpaired GT row, or null if unknown.
   * Tiered inference so real same-input rows still group (Phase 1 `in:{iri}`), without the old
   * “first run substring hit” that merged unrelated rows (e.g. #1 + #6).
   */
  function findInputRowIndexForUnpairedGt(gtJ) {
    const gtCells = [];
    for (const col of gtColsUsed) {
      const v = String(getGtValue(gtSafe, gtJ, col) || '').trim();
      if (v) gtCells.push(v);
    }
    if (gtCells.length === 0) return null;

    const wsRows = runWsSafe.rows || [];
    const cellsForRow = (ii) => (wsRows[ii] || []).map((c) => String(c ?? '').trim());

    const exactHitsForRow = (ii) => {
      const cells = cellsForRow(ii);
      return gtCells.reduce((n, gv) => n + (cells.some((c) => c === gv) ? 1 : 0), 0);
    };

    /** Unique row index with highest score, or null if tie or all zero. */
    const uniqueArgmaxRows = (scoreFn) => {
      let best = -1;
      const scores = [];
      for (let ii = 0; ii < wsRows.length; ii++) {
        const s = scoreFn(ii);
        scores.push(s);
        if (s > best) best = s;
      }
      if (best <= 0) return null;
      const winners = [];
      for (let ii = 0; ii < wsRows.length; ii++) {
        if (scores[ii] === best) winners.push(ii);
      }
      return winners.length === 1 ? winners[0] : null;
    };

    const exactWinner = uniqueArgmaxRows(exactHitsForRow);
    if (exactWinner != null) return exactWinner;

    const MIN_SUB = 4;
    const relaxedHit = (gv, cell) => {
      if (gv === cell) return true;
      if (gv.length < MIN_SUB && cell.length < MIN_SUB) return false;
      if (gv.length >= MIN_SUB && cell.includes(gv)) return true;
      if (cell.length >= MIN_SUB && gv.includes(cell)) return true;
      return false;
    };
    const relaxedHitsForRow = (ii) => {
      const cells = cellsForRow(ii);
      return gtCells.reduce((n, gv) => n + (cells.some((c) => relaxedHit(gv, c)) ? 1 : 0), 0);
    };
    const relaxedWinner = uniqueArgmaxRows(relaxedHitsForRow);
    if (relaxedWinner != null) return relaxedWinner;

    const valueSetForInput = (inp) => {
      const set = new Set();
      const wsRow = wsRows[inp] || [];
      for (const c of wsRow) {
        const t = String(c ?? '').trim();
        if (t) set.add(t);
      }
      for (const r of validDedupedResults) {
        const rInp = typeof r.input_row_index === 'number' && !Number.isNaN(r.input_row_index) ? r.input_row_index : r.row_index;
        if (rInp !== inp) continue;
        for (const k of outputKeysForBundleInference) {
          const rv = getRunValue(r, k, runWsSafe, outputFields);
          const t = String(rv ?? '').trim();
          if (t) set.add(t);
        }
      }
      return set;
    };

    const distinctInps = [
      ...new Set(
        validDedupedResults.map((r) =>
          typeof r.input_row_index === 'number' && !Number.isNaN(r.input_row_index) ? r.input_row_index : r.row_index,
        ),
      ),
    ];
    const allExactInBundle = (inp) => {
      const set = valueSetForInput(inp);
      return gtCells.every((gv) => set.has(gv));
    };
    const bundleMatches = distinctInps.filter((inp) => allExactInBundle(inp));
    if (bundleMatches.length === 1) return bundleMatches[0];

    return null;
  }

  /* GT rows with no paired run: synthetic comparison rows. Prefer same `input_row_index` as runnable rows when we can infer it. */
  let synthRow = maxRunRowIndex + 1;
  for (let j = 0; j < gtCount; j++) {
    if (gtToRun[j] >= 0) continue;
    if (excludedFromScoring[String(j)]) continue;
    const modalKey = String(j);
    const { expected, comparison_types, ground_truth_output } = expectedAndComparisonTypesForGt(j);
    const score_table_row = scoreTableRowByKey.get(`gt:${j}`) ?? null;
    const inpResolved = findInputRowIndexForUnpairedGt(j);
    const useInp = typeof inpResolved === 'number' && !Number.isNaN(inpResolved) ? inpResolved : null;
    const row_input =
      useInp != null
        ? (inputIndicesWithValidRun.has(useInp) ? rowInputAsPromptPlaceholders(useInp) : emptyRowInputPlaceholders())
        : null;
    rows.push({
      row_index: synthRow,
      input_row_index: useInp,
      matched: false,
      run_output: {},
      expected,
      comparison_types,
      ground_truth_output,
      row_input,
      gt_only: true,
      source_gt_row_index: j,
      score_table_row,
    });
    synthRow += 1;
  }

  return rows;
}

/**
 * Review payload for "Match by code" runs: sources from the persisted `node.dataset.scoreMatchResult`
 * (input_row/output_row/gt_row dicts already built when the run completed in scoreDetailModal.js)
 * instead of re-deriving pairing from rule trees. Row numbering matches the modal's own Results table
 * via buildCodeMatchRunToGt + the same descriptor helpers rule mode uses.
 */
async function buildReviewComparisonRowsFromCodeMatch(scoreNode, runNode, datasetContentByNodeId, promptText = '', runInput = null) {
  let lastResult = null;
  try {
    lastResult = JSON.parse(scoreNode.dataset.scoreMatchResult || 'null');
  } catch (_) {}
  if (!lastResult || !Array.isArray(lastResult.runRowIndices)) return [];
  const { runRowIndices, outcomes, runRows, gtRows } = lastResult;

  let results = [];
  try { results = JSON.parse(runNode.dataset.runResults || '[]'); } catch (_) {}
  const resultsByIndex = new Map();
  (results || []).forEach((r) => { if (r) resultsByIndex.set(r.row_index, r); });

  const runWs = runInput;
  const runWsSafe = runWs ? { headers: runWs.headers || [], rows: runWs.rows || [] } : { headers: [], rows: [] };

  let runInputToColumn = {};
  try {
    const parsed = JSON.parse(runNode.dataset.runInputToColumn || '{}');
    if (parsed && typeof parsed === 'object') runInputToColumn = parsed;
  } catch (_) {}
  const promptPlaceholderNames = extractInputFields(promptText);
  const hdrsForPrompt = runWsSafe.headers || [];
  function rowInputAsPromptPlaceholders(inpIdx) {
    const wsRow = runWsSafe.rows && runWsSafe.rows[inpIdx] ? runWsSafe.rows[inpIdx] : [];
    const out = {};
    for (const name of promptPlaceholderNames) {
      const col = String(runInputToColumn[name] || '').trim();
      if (!col) { out[name] = ''; continue; }
      const colIdx = hdrsForPrompt.findIndex((h) => String(h).trim() === col);
      const val = colIdx >= 0 ? (wsRow[colIdx] ?? '') : '';
      out[name] = cloneCell(val);
    }
    return out;
  }

  let excludedFromScoring = {};
  try { excludedFromScoring = JSON.parse(scoreNode.dataset.scoreRowExcludedFromScoring || '{}'); } catch (_) {}

  const matchCode = (scoreNode.dataset.scoreMatchCode || '').trim();
  const gtCount = gtRows.length;
  const runToGt = buildCodeMatchRunToGt(lastResult, gtCount);
  const gtToRun = new Array(gtCount).fill(-1);
  for (let i = 0; i < runToGt.length; i++) {
    if (runToGt[i] >= 0) gtToRun[runToGt[i]] = i;
  }

  const scoreDetailDescriptors = attachInputMatchedUnpairedGtDescriptors(
    buildScoreResultDescriptorsInRunOrder({
      runRowIndices,
      runToGt,
      gtToRun,
      gtRowsLength: gtCount,
      evaluateRunMatchesAnyGt: (i) => runToGt[i] >= 0,
    }),
    {
      runRowIndices,
      runToGt,
      gtToRun,
      inputMatchesPairForRow: (i, jj) => runToGt[i] === jj,
    },
  );
  const scoreTableRowByKey = new Map();
  scoreDetailDescriptors.forEach((d, idx) => {
    const n = idx + 1;
    if (d.type === 'gt') scoreTableRowByKey.set(`gt:${d.j}`, n);
    else scoreTableRowByKey.set(`runOnly:${d.i}`, n);
  });

  const rows = [];
  outcomes.forEach((outcome, k) => {
    const runR = runRowIndices[k];
    if (typeof runR !== 'number') return;
    const r = resultsByIndex.get(runR) || null;
    const inpIdx = r?.input_row_index ?? runR;
    const jPaired = outcome.ok && typeof outcome.matched_gt_index === 'number' ? outcome.matched_gt_index : -1;
    const modalKey = jPaired >= 0 ? String(jPaired) : `run:${runR}`;
    if (excludedFromScoring[modalKey]) return;

    const runOutput = (runRows[k] && runRows[k].output_row) || {};
    const matched = jPaired >= 0;
    const groundTruthOutput = matched ? ((gtRows[jPaired] && gtRows[jPaired].gt_row) || {}) : {};
    const expected = !outcome.ok
      ? `Error running match(): ${outcome.error || 'unknown error'}`
      : (matched
        ? 'Matched via custom code (see comparison_types for the match() function).'
        : 'No match (custom code) — see comparison_types for the match() function.');
    const comparison_types = matchCode ? [`Custom code:\n${matchCode}`] : null;
    const row_input = rowInputAsPromptPlaceholders(inpIdx);
    const score_table_row = jPaired >= 0
      ? (scoreTableRowByKey.get(`gt:${jPaired}`) ?? null)
      : (scoreTableRowByKey.get(`runOnly:${runR}`) ?? null);
    rows.push({
      row_index: r?.row_index ?? runR,
      input_row_index: inpIdx,
      matched,
      run_output: runOutput,
      expected,
      comparison_types,
      ground_truth_output: groundTruthOutput,
      row_input,
      gt_only: false,
      source_gt_row_index: jPaired >= 0 ? jPaired : null,
      score_table_row,
    });
  });

  // Ground-truth rows no run row matched: synthetic rows, same convention as rule mode -- but code
  // mode has no rule columns to infer a "same input row" grouping hint from, so row_input is unknown.
  let synthRow = (runRowIndices.length ? Math.max(...runRowIndices) : -1) + 1;
  for (let j = 0; j < gtCount; j++) {
    if (gtToRun[j] >= 0) continue;
    if (excludedFromScoring[String(j)]) continue;
    const score_table_row = scoreTableRowByKey.get(`gt:${j}`) ?? null;
    rows.push({
      row_index: synthRow,
      input_row_index: null,
      matched: false,
      run_output: {},
      expected: 'No matching run row (custom code).',
      comparison_types: matchCode ? [`Custom code:\n${matchCode}`] : null,
      ground_truth_output: (gtRows[j] && gtRows[j].gt_row) || {},
      row_input: null,
      gt_only: true,
      source_gt_row_index: j,
      score_table_row,
    });
    synthRow += 1;
  }

  return rows;
}

function canvasNormalizeNodeId(value) {
  return String(value || '').trim();
}

function buildDatasetContentMapFromCanvasNodes(nodes) {
  const map = new Map();
  for (const n of nodes || []) {
    if (!n || n.type !== 'dataset') continue;
    const id = canvasNormalizeNodeId(n.nodeId);
    const c = n.subsetContent || n.datasetContent;
    if (!id || !c || !Array.isArray(c.headers)) continue;
    map.set(id, { headers: c.headers, rows: Array.isArray(c.rows) ? c.rows : [] });
  }
  return map;
}

function scoreRawToFakeScoreNode(scoreRaw) {
  const sm = scoreRaw?.scoreMapping;
  const mappingStr = sm && typeof sm === 'object' ? JSON.stringify(sm) : (typeof sm === 'string' ? sm : '{}');
  const ex = scoreRaw?.scoreRowExcludedFromScoring;
  const exStr = ex == null ? '' : (typeof ex === 'string' ? ex : JSON.stringify(ex));
  return {
    dataset: {
      scoreMapping: mappingStr,
      scoreGroundTruthId: canvasNormalizeNodeId(scoreRaw?.scoreGroundTruthId),
      scoreRowExcludedFromScoring: exStr,
    },
  };
}

function runRawToFakeRunNode(runRaw) {
  const ric = runRaw?.runInputToColumn;
  const ricStr = typeof ric === 'string' ? ric : JSON.stringify(ric && typeof ric === 'object' ? ric : {});
  return {
    dataset: {
      runResults: runRaw?.runResults || '[]',
      runOutputFields: runRaw?.runOutputFields || '[]',
      runInputToColumn: ricStr,
    },
  };
}

function resolveLiveScoreComparisonContext(canvasState, scoreRaw) {
  const nodes = Array.isArray(canvasState?.nodes) ? canvasState.nodes : [];
  const connections = Array.isArray(canvasState?.connections) ? canvasState.connections : [];
  const scoreId = canvasNormalizeNodeId(scoreRaw?.nodeId);
  if (!scoreId) return null;

  const runEdge = connections.find(
    (c) => String(c?.type || '').trim() === 'run-to-score' && canvasNormalizeNodeId(c?.toId) === scoreId,
  );
  if (!runEdge) return null;

  const nodeById = new Map(nodes.map((n) => [canvasNormalizeNodeId(n?.nodeId), n]));
  const runRaw = nodeById.get(canvasNormalizeNodeId(runEdge.fromId));
  if (!runRaw || runRaw.type !== 'run') return null;

  const runId = canvasNormalizeNodeId(runRaw.nodeId);
  const promptEdge = connections.find(
    (c) => String(c?.type || '').trim() === 'prompt-to-run' && canvasNormalizeNodeId(c?.toId) === runId,
  );
  if (!promptEdge) return null;

  const promptRaw = nodeById.get(canvasNormalizeNodeId(promptEdge.fromId));
  if (!promptRaw || promptRaw.type !== 'prompt') return null;

  const gtId = canvasNormalizeNodeId(scoreRaw.scoreGroundTruthId);
  const wsId = runInputSource(canvasState, runId)?.nodeId || '';
  if (!gtId || !wsId) return null;

  const datasetMap = buildDatasetContentMapFromCanvasNodes(nodes);
  if (!datasetMap.has(gtId) || !datasetMap.has(wsId)) return null;

  const promptText = String(promptRaw.text || '');
  if (!promptText.trim()) return null;

  return {
    scoreEl: scoreRawToFakeScoreNode(scoreRaw),
    runEl: runRawToFakeRunNode(runRaw),
    runInput: datasetMap.get(wsId),
    datasetMap,
    promptText,
  };
}

/** Invisible stroke width for edge hit area (px). */
const EDGE_HIT_STROKE_WIDTH = 16;

/** Horizontal gap when placing a new node to the right of its parent (source → sampler, sampler → dataset, duplicate prompt). */
const NEW_NODE_OFFSET = 40;
/** Step between nodes placed on one spot (a second save of one output). */
const STACK_OFFSET = 24;

function generateNodeId() {
  return 'n_' + Date.now() + '_' + (Math.random() * 1e9 | 0);
}

export function buildWorkflowCanvas(root, options = {}) {
  const getCurrentProjectPath =
    options && typeof options.getCurrentProjectPath === 'function'
      ? options.getCurrentProjectPath
      : () => '';
  const isElectron = !!options.isElectron;
  const canvas = document.createElement('div');
  canvas.className = 'workflow-canvas';
  let projectLoading = options.projectLoading === true;
  let refreshEmptyState = () => {};
  function setProjectLoading(loading) {
    projectLoading = !!loading;
    canvas.setAttribute('aria-busy', String(projectLoading));
    refreshEmptyState();
  }
  setProjectLoading(projectLoading);

  const scrollWrapper = document.createElement('div');
  scrollWrapper.className = 'workflow-canvas__scroll';

  const zoomOuter = document.createElement('div');
  zoomOuter.className = 'workflow-canvas__zoom-outer';

  const scaleWrapper = document.createElement('div');
  scaleWrapper.className = 'workflow-canvas__scale';

  const contentInner = document.createElement('div');
  contentInner.className = 'workflow-canvas__inner';

  const edgesLayer = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  edgesLayer.setAttribute('class', 'workflow-canvas__edges');
  edgesLayer.setAttribute('width', '100%');
  edgesLayer.setAttribute('height', '100%');
  edgesLayer.setAttribute('preserveAspectRatio', 'none');

  const nodesLayer = document.createElement('div');
  nodesLayer.className = 'workflow-canvas__nodes';

  contentInner.appendChild(edgesLayer);
  contentInner.appendChild(nodesLayer);
  scaleWrapper.appendChild(contentInner);
  zoomOuter.appendChild(scaleWrapper);
  scrollWrapper.appendChild(zoomOuter);
  canvas.appendChild(scrollWrapper);

  let panStartScrollLeft = 0;
  let panStartScrollTop = 0;
  let panStartClientX = 0;
  let panStartClientY = 0;

  function onPanMove(e) {
    scrollWrapper.scrollLeft = panStartScrollLeft + (panStartClientX - e.clientX);
    scrollWrapper.scrollTop = panStartScrollTop + (panStartClientY - e.clientY);
  }
  function onPanEnd() {
    scrollWrapper.classList.remove('workflow-canvas__scroll--panning');
    document.removeEventListener('pointermove', onPanMove);
    document.removeEventListener('pointerup', onPanEnd);
    document.removeEventListener('pointercancel', onPanEnd);
  }

  // Marquee (box) select — Ctrl/Shift+drag on empty canvas, in place of the plain-drag pan above.
  // Tracked in plain viewport (client) coordinates throughout, compared against each node's own
  // getBoundingClientRect(): both are already in the same space, so no zoom/scroll math is needed
  // (unlike node dragging, which works in un-scaled canvas-content coordinates instead).
  const marqueeEl = document.createElement('div');
  marqueeEl.className = 'workflow-canvas__marquee';
  document.body.appendChild(marqueeEl);
  let marqueeStartX = 0;
  let marqueeStartY = 0;
  /** Selection as it stood before this marquee drag started — toggle mode diffs against this, not the live selection, so growing/shrinking the rectangle stays reversible. */
  let marqueeBaseline = new Set();
  /** @type {'add'|'toggle'} */
  let marqueeMode = 'add';

  function rectsIntersect(a, b) {
    return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  }

  function onMarqueeMove(e) {
    const rect = {
      left: Math.min(marqueeStartX, e.clientX),
      top: Math.min(marqueeStartY, e.clientY),
      right: Math.max(marqueeStartX, e.clientX),
      bottom: Math.max(marqueeStartY, e.clientY),
    };
    marqueeEl.style.left = `${rect.left}px`;
    marqueeEl.style.top = `${rect.top}px`;
    marqueeEl.style.width = `${rect.right - rect.left}px`;
    marqueeEl.style.height = `${rect.bottom - rect.top}px`;

    const hits = new Set();
    nodesLayer.querySelectorAll('.workflow-node').forEach((node) => {
      if (rectsIntersect(rect, node.getBoundingClientRect())) hits.add(node.dataset.nodeId);
    });
    const next = new Set(marqueeBaseline);
    hits.forEach((id) => {
      if (marqueeMode === 'toggle' && marqueeBaseline.has(id)) next.delete(id);
      else next.add(id);
    });
    selectedNodeIds = next;
    applySelectionVisuals();
  }
  function onMarqueeEnd() {
    marqueeEl.classList.remove('workflow-canvas__marquee--active');
    document.removeEventListener('pointermove', onMarqueeMove);
    document.removeEventListener('pointerup', onMarqueeEnd);
    document.removeEventListener('pointercancel', onMarqueeEnd);
  }
  function startMarqueeSelect(e) {
    marqueeStartX = e.clientX;
    marqueeStartY = e.clientY;
    marqueeBaseline = new Set(selectedNodeIds);
    marqueeMode = e.ctrlKey ? 'toggle' : 'add';
    marqueeEl.style.left = `${e.clientX}px`;
    marqueeEl.style.top = `${e.clientY}px`;
    marqueeEl.style.width = '0px';
    marqueeEl.style.height = '0px';
    marqueeEl.classList.add('workflow-canvas__marquee--active');
    document.addEventListener('pointermove', onMarqueeMove);
    document.addEventListener('pointerup', onMarqueeEnd, { once: true });
    document.addEventListener('pointercancel', onMarqueeEnd, { once: true });
  }

  scrollWrapper.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('.workflow-node, .workflow-canvas__zoom-toolbar, .workflow-edge--compare')) return;
    e.preventDefault();
    if (e.ctrlKey || e.shiftKey) {
      startMarqueeSelect(e);
      return;
    }
    clearSelection();
    panStartScrollLeft = scrollWrapper.scrollLeft;
    panStartScrollTop = scrollWrapper.scrollTop;
    panStartClientX = e.clientX;
    panStartClientY = e.clientY;
    scrollWrapper.classList.add('workflow-canvas__scroll--panning');
    document.addEventListener('pointermove', onPanMove);
    document.addEventListener('pointerup', onPanEnd, { once: true });
    document.addEventListener('pointercancel', onPanEnd, { once: true });
  });

  let zoomLevel = 1;
  const MIN_ZOOM = 0.5;
  const MAX_ZOOM = 2;
  const ZOOM_STEP = 0.05;

  function normalizeZoomLevel(value) {
    return typeof value === 'number' && Number.isFinite(value)
      ? Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, value))
      : 1;
  }

  function applyZoom() {
    scaleWrapper.style.transformOrigin = '0 0';
    scaleWrapper.style.transform = `scale(${zoomLevel})`;
  }

  let nodeCount = 0;
  let lastAutoNodeColorIndex = -1;
  const STAGGER = 36;
  /** @type {{ fromId: string, toId: string, type: string }[]} */
  let connections = [];

  /** @type {Set<string>} Multi-selected node ids — Ctrl/Shift+click or marquee-select (see startMarqueeSelect). */
  let selectedNodeIds = new Set();
  /** The node last shown by revealNode (Run tab, node windows, Agent); highlighted until deselected. */
  let locatedNodeId = '';
  /** The ports each node was last drawn with (refreshNodePorts), so unchanged nodes are left alone. */
  const drawnPorts = new WeakMap();
  /** The node under the pointer; its lines are highlighted like those of selected nodes. */
  let hoveredNodeId = '';

  function applySelectionVisuals() {
    // A located node keeps its highlight until the selection moves off it.
    if (locatedNodeId && !selectedNodeIds.has(locatedNodeId)) locatedNodeId = '';
    nodesLayer.querySelectorAll('.workflow-node').forEach((node) => {
      node.classList.toggle('workflow-node--selected', selectedNodeIds.has(node.dataset.nodeId));
      node.classList.toggle('workflow-node--located', node.dataset.nodeId === locatedNodeId);
    });
    syncActiveEdges();
  }

  /** Highlights the lines of the selected nodes and of the node under the pointer. */
  function syncActiveEdges() {
    const active = new Set(selectedNodeIds);
    if (hoveredNodeId) active.add(hoveredNodeId);
    edgesLayer.querySelectorAll('.workflow-edge').forEach((group) => {
      const touches = active.has(group.getAttribute('data-from-id')) || active.has(group.getAttribute('data-to-id'));
      group.classList.toggle('workflow-edge--active', touches);
    });
  }

  nodesLayer.addEventListener('pointerover', (e) => {
    const node = e.target.closest?.('.workflow-node');
    const id = node?.dataset.nodeId || '';
    if (id !== hoveredNodeId) {
      hoveredNodeId = id;
      syncActiveEdges();
    }
    // A port's hover text says what it reads or gives now, so it is written when the pointer arrives.
    if (node && e.target.closest('.workflow-node__port, .workflow-node__port-row')) {
      const state = liveInputState();
      const ports = nodePorts(state, id);
      if (ports) applyPortTitles(node, portTitles(state, id, ports));
    }
  });
  nodesLayer.addEventListener('pointerout', (e) => {
    const id = e.relatedTarget?.closest?.('.workflow-node')?.dataset.nodeId || '';
    if (id !== hoveredNodeId) {
      hoveredNodeId = id;
      syncActiveEdges();
    }
  });

  /** A point in the viewport as unscaled canvas coordinates. */
  function clientToCanvasPoint(clientX, clientY) {
    const rect = scrollWrapper.getBoundingClientRect();
    return {
      x: (clientX - rect.left + scrollWrapper.scrollLeft) / zoomLevel,
      y: (clientY - rect.top + scrollWrapper.scrollTop) / zoomLevel,
    };
  }

  /** The live canvas as the port rules read it (nodePorts.js): with History on, a Generate's inputs stay open. */
  function portState() {
    return { ...liveInputState(), historyVersion: historySession?.projectId && canvasHistoryVersion === 1 ? 1 : undefined };
  }

  /** A Prompt's input names, for the mapping a Generate keeps when it gets another Prompt. */
  function promptInputNames(prompt) {
    return extractInputFields(getPromptDataFromNode(getNodeById(prompt?.nodeId))?.text || '');
  }

  /** Where each node field a connection changes is kept on the node (nodePorts.js applyPortOp). */
  const PORT_FIELD_ATTRIBUTES = {
    runInputToColumn: 'runInputToColumn', scoreGroundTruthId: 'scoreGroundTruthId', scoreMapping: 'scoreMapping', dfCode: 'processDfCode',
  };

  /**
   * Carries out ops from nodePorts.js on the live canvas, as one change: one undo step, one History
   * sync. A new ground truth also tells the Score's listeners, as the Score window does.
   */
  function applyPortOps(ops) {
    const state = portState();
    let groundTruthChanged = false;
    for (const op of ops.filter(Boolean)) {
      for (const { nodeId, field, value } of applyPortOp(state, op, { promptInputs: promptInputNames })) {
        const node = getNodeById(nodeId);
        if (node && PORT_FIELD_ATTRIBUTES[field]) node.dataset[PORT_FIELD_ATTRIBUTES[field]] = value;
      }
      if (op.type === 'score-ground-truth') groundTruthChanged = true;
    }
    if (groundTruthChanged) document.dispatchEvent(new CustomEvent('workflow:score-ground-truth-changed'));
    document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
  }

  let closeNodeContextMenu = null;
  const portDrag = attachPortDrag({
    canvas, nodesLayer, edgesLayer, scrollWrapper,
    getState: portState,
    clientToCanvas: clientToCanvasPoint,
    applyOps: applyPortOps,
    showBranchMenu: (x, y, node, port) => showNodeContextMenu(x, y, node, { port }),
    // A line from an output let go over empty canvas offers new nodes on it, made where it was let go.
    showOutputMenu: (x, y, nodeId, port, onClose) => {
      const node = getNodeById(nodeId);
      return node ? showNodeContextMenu(x, y, node, { port, at: clientToCanvasPoint(x, y), onClose }) : null;
    },
    showInputMenu: (x, y, nodeId, inputPort, onClose) => {
      const node = getNodeById(nodeId);
      return node ? showNodeContextMenu(x, y, node, { inputPort, at: clientToCanvasPoint(x, y), onClose }) : null;
    },
    promptInputs: promptInputNames,
    onLayoutChange: () => { updateContentSize(); updateEdges(); },
  });

  /** A line that can be disconnected offers that on right-click; one that cannot says why. */
  edgesLayer.addEventListener('contextmenu', (e) => {
    const group = e.target.closest?.('.workflow-edge--disconnectable');
    if (!group) return;
    e.preventDefault();
    e.stopPropagation();
    const index = Number(group.getAttribute('data-edge-index'));
    const edge = index >= 0
      ? connections[index]
      : { type: group.getAttribute('data-edge-type'), fromId: group.getAttribute('data-from-id'), toId: group.getAttribute('data-to-id') };
    const state = portState();
    const ends = edgeEndpoints(state, edge);
    const result = ends && !ends.to.lineage ? checkDisconnect(state, ends.to) : null;
    if (!result?.ok) {
      if (result) portDrag.showTip(result.reason, e.clientX, e.clientY);
      return;
    }
    showEdgeContextMenu(e.clientX, e.clientY, () => applyPortOps([result.op]));
  });

  function showEdgeContextMenu(clientX, clientY, onDisconnect) {
    closeNodeContextMenu?.();
    document.querySelector('.workflow-node-context-menu')?.remove();
    const menu = document.createElement('div');
    menu.className = 'workflow-node-context-menu';
    menu.setAttribute('role', 'menu');
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'workflow-node-context-item';
    item.setAttribute('role', 'menuitem');
    item.textContent = 'Disconnect';
    item.addEventListener('click', (e) => {
      e.stopPropagation();
      menu.remove();
      onDisconnect();
    });
    menu.appendChild(item);
    document.body.appendChild(menu);
    const rect = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(clientX, window.innerWidth - rect.width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(clientY, window.innerHeight - rect.height - 8))}px`;
    const close = () => {
      menu.remove();
      document.removeEventListener('click', close);
      document.removeEventListener('contextmenu', close);
    };
    requestAnimationFrame(() => {
      document.addEventListener('click', close, { once: true });
      document.addEventListener('contextmenu', close, { once: true });
    });
  }

  function highlightPipelineNodes(nodeIds = []) {
    const highlightedIds = new Set((Array.isArray(nodeIds) ? nodeIds : [])
      .map((nodeId) => String(nodeId || '').trim())
      .filter(Boolean));
    nodesLayer.querySelectorAll('.workflow-node').forEach((node) => {
      node.classList.toggle(
        'workflow-node--pipeline-highlighted',
        highlightedIds.has(node.dataset.nodeId),
      );
    });
  }

  function focusPipelineNodes(nodeIds = []) {
    const nodes = nodeIds.map(getNodeById).filter(Boolean);
    if (!nodes.length) return;
    highlightPipelineNodes(nodeIds);
    const left = Math.min(...nodes.map((node) => parseFloat(node.style.left) || 0));
    const top = Math.min(...nodes.map((node) => parseFloat(node.style.top) || 0));
    const right = Math.max(...nodes.map((node) => (parseFloat(node.style.left) || 0) + node.offsetWidth));
    const bottom = Math.max(...nodes.map((node) => (parseFloat(node.style.top) || 0) + node.offsetHeight));
    scrollWrapper.scrollTo({
      left: Math.max(0, (left + right) / 2 * zoomLevel - scrollWrapper.clientWidth / 2),
      top: Math.max(0, (top + bottom) / 2 * zoomLevel - scrollWrapper.clientHeight / 2),
      behavior: 'smooth',
    });
  }

  function clearSelection() {
    if (selectedNodeIds.size === 0) return;
    selectedNodeIds = new Set();
    applySelectionVisuals();
  }

  function isNodeSelected(nodeId) {
    return selectedNodeIds.has(nodeId);
  }

  function getSelectedNodeIds() {
    return selectedNodeIds;
  }

  /** @param {'add'|'toggle'} mode */
  function toggleNodeSelection(nodeId, mode) {
    const next = new Set(selectedNodeIds);
    if (mode === 'toggle') {
      if (next.has(nodeId)) next.delete(nodeId); else next.add(nodeId);
    } else {
      next.add(nodeId);
    }
    selectedNodeIds = next;
    applySelectionVisuals();
  }

  /** @type {Map<string, { headers: string[], rows: string[][] }>} nodeId -> dataset content (imported or sampled) */
  const datasetContentByNodeId = new DatasetContentMap();

  /** Every image/PDF asset id any dataset node's asset cells currently reference — the "keep" set
   * for pruneUnusedImageAssets (see renderer.js): anything in the project's asset registry that
   * ISN'T in this set is safe to delete. */
  function getUsedAssetIds() {
    const ids = new Set();
    datasetContentByNodeId.forEach((content) => {
      (content.rows || []).forEach((row) => {
        row.forEach((cell) => {
          if (isAssetCell(cell)) cell.assetIds.forEach((id) => ids.add(id));
        });
      });
    });
    return Array.from(ids);
  }

  /** Whether a dataset node's content has any image/PDF cell with at least one asset — used to
   * warn on delete that undo can't bring the asset files back (unused assets are pruned on
   * autosave, which can happen before an undo, so a restored cell can end up pointing at deleted
   * files). */
  function nodeHasImageCells(nodeId) {
    const content = datasetContentByNodeId.get(nodeId);
    if (!content) return false;
    return (content.rows || []).some((row) =>
      row.some((cell) => isAssetCell(cell) && cell.assetIds && cell.assetIds.length > 0),
    );
  }

  const IMAGE_UNDO_WARNING =
    " It contains images or PDFs — undo can bring back the row, but not those files themselves, since unused assets are cleaned up automatically and may already be gone.";

  /** Pending Run jobs: nodeId -> runId. Poll backend and update Generate node when done. */
  const pendingRuns = new Map();
  const pendingProcesses = new Set();
  const pendingScoreMatches = new Set();
  const scoreControllers = new Map();
  const pendingRunHistoryRecords = new Map();
  async function persistRunHistoryProgress(nodeId, status, results, outputFields) {
    const record = pendingRunHistoryRecords.get(nodeId);
    if (!record || !historySession?.projectId || canvasHistoryVersion !== 1) return;
    const node = getNodeById(nodeId);
    const progress = Number(node?.querySelector('.workflow-node__run-progress')?.getAttribute('aria-valuenow') || 0);
    const updated = {
      ...record, status, updatedAt: new Date().toISOString(),
      summary: { ...record.summary, errorCount: results.filter((item) => item?.error).length },
      results: {
        runResults: results,
        runInputContent: JSON.parse(node.dataset.runInputContent || 'null'),
        runOutputFields: Array.isArray(outputFields) ? outputFields : [],
        runProgress: progress,
        ...(readUsage(node.dataset.runUsage) ? { runUsage: readUsage(node.dataset.runUsage) } : {}),
      },
    };
    await historySession.putRecord(updated);
    if (status === 'completed' || status === 'stopped' || status === 'failed') pendingRunHistoryRecords.delete(nodeId);
    else pendingRunHistoryRecords.set(nodeId, updated);
  }
  /** Pending Review jobs: reviewNodeId -> reviewId. Poll backend and update Review node when done (like Run). */
  const pendingReviews = new Map();
  /** Review nodes currently streaming (UI progress); used for delete-confirm "cancel job" messaging. */
  const pendingReviewNodeIds = new Set();
  function normalizeDatasetColorIndex(value) {
    if (!Array.isArray(DATASET_BORDER_COLORS) || DATASET_BORDER_COLORS.length === 0) return 0;
    const parsed = Number.parseInt(String(value ?? ''), 10);
    if (!Number.isFinite(parsed) || parsed < 0) return null;
    return parsed % DATASET_BORDER_COLORS.length;
  }
  function chooseAutomaticNodeColorIndex(avoidColor = '') {
    lastAutoNodeColorIndex = nextNodeColorIndex(
      nodesLayer.querySelectorAll('.workflow-node--dataset, .workflow-node--prompt'),
      lastAutoNodeColorIndex, avoidColor,
    );
    return lastAutoNodeColorIndex;
  }
  function allocateNodePosition(left, top) {
    const x = typeof left === 'number' ? left : 80 + (nodeCount % 5) * (280 + STAGGER);
    const y = typeof top === 'number' ? top : 80 + Math.floor(nodeCount / 5) * (120 + STAGGER);
    nodeCount += 1;
    return { left: x, top: y };
  }
  /** Where a node made from `anchor` goes: just right of it. A spot another node already holds
   * steps down-right, so stacked nodes stay visible. */
  function positionFrom(anchor) {
    let left = (parseFloat(anchor.style.left) || 0) + (anchor.offsetWidth || 280) + NEW_NODE_OFFSET;
    let top = parseFloat(anchor.style.top) || 0;
    const taken = Array.from(nodesLayer.querySelectorAll('.workflow-node'), (node) => [parseFloat(node.style.left) || 0, parseFloat(node.style.top) || 0]);
    while (taken.some(([x, y]) => Math.abs(x - left) < STACK_OFFSET && Math.abs(y - top) < STACK_OFFSET)) {
      left += STACK_OFFSET;
      top += STACK_OFFSET;
    }
    return { left, top };
  }
  function registerPendingReview(nodeId, reviewId) {
    if (nodeId && reviewId) pendingReviews.set(nodeId, reviewId);
  }
  function unregisterPendingReview(nodeId) {
    if (nodeId) pendingReviews.delete(nodeId);
  }
  const RUN_API_BASE = BACKEND_API_BASE;
  function registerPendingRun(nodeId, runId) {
    if (nodeId && runId) pendingRuns.set(nodeId, runId);
  }
  function unregisterPendingRun(nodeId) {
    // History needs the terminal cancelled payload to persist the partial result and stop state.
    if (nodeId && !(historySession?.projectId && canvasHistoryVersion === 1)) pendingRuns.delete(nodeId);
  }
  function setRunNodeProgress(node, completed, total) {
    const bar = node?.querySelector('.workflow-node__run-progress');
    if (!bar) return;
    const pct = total ? Math.min(100, Math.round((completed / total) * 100)) : 0;
    bar.style.width = pct + '%';
    bar.setAttribute('aria-valuenow', String(pct));
  }
  function setReviewNodeProgress(node, percent) {
    const bar = node?.querySelector('.workflow-node__review-progress');
    if (!bar) return;
    const pct = Math.min(100, Math.max(0, Math.round(percent)));
    bar.style.width = pct + '%';
    bar.setAttribute('aria-valuenow', String(pct));
    if (node) node.dataset.reviewProgress = String(pct);
  }
  /** Score在画布上为本地即时算分：仅当选好 Ground truth、至少一条有效 rule，且上游 Run 已有结果时显示100%。 */
  function setScoreNodeProgress(node, percent) {
    const bar = node?.querySelector('.workflow-node__score-progress');
    if (!bar) return;
    const pct = Math.min(100, Math.max(0, Math.round(percent)));
    bar.style.width = pct + '%';
    bar.setAttribute('aria-valuenow', String(pct));
    if (node) node.dataset.scoreProgress = String(pct);
  }
  function scoreNodeHasCompleteRules(scoreNode) {
    if (!scoreNode) return false;
    try {
      const raw = scoreNode.dataset.scoreMapping || '{}';
      const { inputRoot: ir, outputRoot: or } = parseScoreMappingBundle(typeof raw === 'string' ? raw : JSON.stringify(raw));
      const rules = [...flattenScoreRules(ir), ...flattenScoreRules(or)];
      return rules.some((r) => (r.outputKey || '').trim() && Array.isArray(r.gtColumns) && r.gtColumns.some((c) => String(c || '').trim()));
    } catch (_) {
      return false;
    }
  }
  /** "Match by code" has no rule tree -- a completed run (persisted by scoreDetailModal.js) is its own readiness signal. */
  function scoreNodeHasCodeMatchResult(scoreNode) {
    return !!(scoreNode && scoreNode.dataset && scoreNode.dataset.scoreMatchResult);
  }
  function scoreNodeIsReadyForScoring(scoreNode) {
    const gtId = (scoreNode?.dataset?.scoreGroundTruthId || '').trim();
    return !!gtId && (scoreNodeHasCompleteRules(scoreNode) || scoreNodeHasCodeMatchResult(scoreNode));
  }
  function syncScoreNodeProgressFromUpstreamRun(scoreNode) {
    if (!scoreNode || !scoreNode.classList.contains('workflow-node--score')) return;
    if (pendingScoreMatches.has(scoreNode.dataset.nodeId)) return;
    if (historySession?.projectId) {
      setScoreNodeProgress(scoreNode, scoreNode.dataset.historyRecordId && !scoreNode.dataset.historyStaleRecordId ? 100 : 0);
      return;
    }
    const runEdge = connections.find((c) => c.toId === scoreNode.dataset.nodeId && c.type === EDGE_TYPE_RUN_TO_SCORE);
    if (!runEdge) {
      setScoreNodeProgress(scoreNode, 0);
      return;
    }
    const runNode = getNodeById(runEdge.fromId);
    if (!runNode) {
      setScoreNodeProgress(scoreNode, 0);
      return;
    }
    let runResults = [];
    try {
      runResults = JSON.parse(runNode.dataset.runResults || '[]');
    } catch (_) {}
    const hasResults = Array.isArray(runResults) && runResults.length > 0;
    const ready = scoreNodeIsReadyForScoring(scoreNode);
    setScoreNodeProgress(scoreNode, hasResults && ready ? 100 : 0);
  }
  function syncScoreNodesProgressForRunId(runNodeId, results) {
    if (!runNodeId) return;
    const hasResults = Array.isArray(results) && results.length > 0;
    for (const c of connections) {
      if (c.fromId !== runNodeId || c.type !== EDGE_TYPE_RUN_TO_SCORE) continue;
      const scoreNode = getNodeById(c.toId);
      if (!scoreNode || !scoreNode.classList.contains('workflow-node--score')) continue;
      if (historySession?.projectId) { syncScoreNodeProgressFromUpstreamRun(scoreNode); continue; }
      const ready = scoreNodeIsReadyForScoring(scoreNode);
      setScoreNodeProgress(scoreNode, hasResults && ready ? 100 : 0);
    }
  }

  /** When true, run poll is stopped (app closing); do not start new API calls. */
  let runPollStopped = false;
  let jobPollBusy = false;

  /** Poll only runs that are already in pendingRuns (started in this session or restored when user opened Run modal). No by-node loop here; restore is done in runDetailModal when modal opens. */
  const runPollIntervalId = setInterval(async () => {
    if (runPollStopped || jobPollBusy) return;
    jobPollBusy = true;
    try {
    for (const [nodeId, runId] of pendingRuns) {
      if (runPollStopped) return;
      try {
        const res = await fetch(`${RUN_API_BASE}/api/run/result/${runId}`);
        const data = await res.json().catch(() => ({}));
        if (pendingRuns.get(nodeId) !== runId) continue;
        const node = getNodeById(nodeId);
        if (!node) {
          const record = pendingRunHistoryRecords.get(nodeId);
          if (record && historySession?.projectId && canvasHistoryVersion === 1) {
            await historySession.putRecord({ ...record, status: 'failed', updatedAt: new Date().toISOString(), error: 'The Generate node was removed while its job ran.' });
            pendingRunHistoryRecords.delete(nodeId);
          }
          pendingRuns.delete(nodeId);
          continue;
        }
        if (res.status === 404) {
          const record = pendingRunHistoryRecords.get(nodeId);
          if (record && historySession?.projectId && canvasHistoryVersion === 1) {
            await historySession.putRecord({
              ...record,
              status: 'stopped',
              updatedAt: new Date().toISOString(),
              error: 'The Generate was interrupted when the app closed. Resume to process the remaining rows.',
            });
            node.dataset.runResumable = '1';
            pendingRunHistoryRecords.delete(nodeId);
          }
          pendingRuns.delete(nodeId);
          document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
          continue;
        }
        const tracked = pendingRunHistoryRecords.get(nodeId);
        if (tracked && historySession?.projectId && canvasHistoryVersion === 1) {
          const current = await historySession.resolve(getCanvasState());
          if (current.currentRecordIds[nodeId] !== tracked.id) {
            await fetch(`${RUN_API_BASE}/api/run/cancel/${runId}`, { method: 'POST' }).catch(() => {});
            await historySession.putRecord({
              ...tracked, status: 'stopped', updatedAt: new Date().toISOString(),
              error: 'Inputs changed while this Generate was active.',
            });
            pendingRunHistoryRecords.delete(nodeId);
            pendingRuns.delete(nodeId);
            document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
            continue;
          }
        }
        if (res.status === 202) {
          let partialResults = data.results || [];
          let outputFields = data.output_fields;
          const startIndex = node.dataset.runResumeStartIndex != null ? parseInt(node.dataset.runResumeStartIndex, 10) : 0;
          const totalRows = node.dataset.runResumeTotalRows != null ? parseInt(node.dataset.runResumeTotalRows, 10) : (data.total || 0);
          let content = null;
          try {
            const raw = node.dataset.runInputContent;
            if (raw) content = JSON.parse(raw);
          } catch (_) {}
          if (startIndex > 0 && node.dataset.runResumeExistingResults) {
            try {
              const existing = JSON.parse(node.dataset.runResumeExistingResults);
              partialResults = mergeResumeResults(existing, partialResults, startIndex, content);
            } catch (_) {
              partialResults = mergeResumeResults([], partialResults, startIndex, content);
            }
          } else {
            partialResults = embedInputRow(partialResults, content);
          }
          partialResults = markEmptyOutputAsError(partialResults);
          if (!Array.isArray(outputFields) || outputFields.length === 0) {
            const promptEdge = connections.find((c) => c.toId === node.dataset.nodeId && c.type === EDGE_TYPE_PROMPT_TO_RUN);
            const promptNode = promptEdge ? getNodeById(promptEdge.fromId) : null;
            let schemaFields = [];
            if (promptNode) {
              try {
                const raw = promptNode.dataset.promptOutputFormat || '[]';
                schemaFields = JSON.parse(raw);
                if (!Array.isArray(schemaFields)) schemaFields = [];
              } catch (_) {}
            }
            outputFields = deriveOutputFields(partialResults || [], schemaFields);
          }
          if (Array.isArray(partialResults) && Array.isArray(outputFields)) {
            const inputRowsCompleted = (startIndex || 0) + (data.completed ?? 0);
            const total = totalRows || data.total || inputRowsCompleted;
            setRunNodeProgress(node, inputRowsCompleted, total);
            if (node.style.borderColor) {
              const bar = node.querySelector('.workflow-node__run-progress');
              if (bar && !bar.style.background) bar.style.background = node.style.borderColor;
            }
            node.dataset.runResults = JSON.stringify(partialResults);
            await persistRunHistoryProgress(nodeId, 'running', partialResults, outputFields);
            document.dispatchEvent(new CustomEvent('workflow:run-results-updated', { detail: { nodeId, results: partialResults, outputFields, isComplete: false } }));
            document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
          }
          continue;
        }
        if (res.status !== 200) continue;
        if (data.status === 'done' || data.status === 'cancelled') {
          let results = data.results || [];
          let outputFields = data.output_fields || [];
          const startIndex = node.dataset.runResumeStartIndex != null ? parseInt(node.dataset.runResumeStartIndex, 10) : 0;
          const totalRows = node.dataset.runResumeTotalRows != null ? parseInt(node.dataset.runResumeTotalRows, 10) : (data.total || 0);
          let content = null;
          try {
            const raw = node.dataset.runInputContent;
            if (raw) content = JSON.parse(raw);
          } catch (_) {}
          if (startIndex > 0 && node.dataset.runResumeExistingResults) {
            try {
              const existing = JSON.parse(node.dataset.runResumeExistingResults);
              results = mergeResumeResults(existing, results, startIndex, content);
            } catch (_) {
              results = mergeResumeResults([], results, startIndex, content);
            }
            delete node.dataset.runResumeStartIndex;
            delete node.dataset.runResumeExistingResults;
            delete node.dataset.runResumeTotalRows;
          } else {
            results = embedInputRow(results, content);
          }
          results = markEmptyOutputAsError(results);
          if (!Array.isArray(outputFields) || outputFields.length === 0) {
            const promptEdge = connections.find((c) => c.toId === node.dataset.nodeId && c.type === EDGE_TYPE_PROMPT_TO_RUN);
            const promptNode = promptEdge ? getNodeById(promptEdge.fromId) : null;
            let schemaFields = [];
            if (promptNode) {
              try {
                const raw = promptNode.dataset.promptOutputFormat || '[]';
                schemaFields = JSON.parse(raw);
                if (!Array.isArray(schemaFields)) schemaFields = [];
              } catch (_) {}
            }
            outputFields = deriveOutputFields(results, schemaFields);
          }
          const total = totalRows || data.total || countCompletedInputRows(results);
          const inputRowsCompleted = data.status === 'done'
            ? total
            : Math.min(total, startIndex + (data.completed ?? countCompletedInputRows(results)));
          setRunNodeProgress(node, inputRowsCompleted, total);
          if (data.status === 'done') {
            node.dataset.runCompleted = '1';
            delete node.dataset.runResumable;
          } else {
            delete node.dataset.runCompleted;
            node.dataset.runResumable = '1';
          }
          // Token usage of these results: a resumed part adds to the earlier part's (runUsage.js).
          const usage = startIndex > 0 ? addUsage(node.dataset.runUsage, data.usage) : cleanUsage(data.usage);
          if (usage) node.dataset.runUsage = JSON.stringify(usage);
          else delete node.dataset.runUsage;
          if (data.status === 'done' && data.error && results.length === 0) {
            results = [{ row_index: 0, output: null, error: data.error }];
            outputFields = [];
            node.dataset.runResults = JSON.stringify(results);
          } else {
            node.dataset.runResults = JSON.stringify(results);
          }
          await persistRunHistoryProgress(nodeId, data.status === 'done' ? 'completed' : 'stopped', results, outputFields);
          document.dispatchEvent(new CustomEvent('workflow:run-results-updated', { detail: { nodeId, results, outputFields, isComplete: true, cancelled: data.status === 'cancelled', error: data.error || '' } }));
          pendingRuns.delete(nodeId);
          document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
        }
      } catch (_) {}
    }
    for (const [reviewNodeId, reviewId] of pendingReviews) {
      try {
        const res = await fetch(`${RUN_API_BASE}/api/review/result/${reviewId}`);
        const data = await res.json().catch(() => ({}));
        const node = getNodeById(reviewNodeId);
        if (!node) {
          pendingReviews.delete(reviewNodeId);
          continue;
        }
        const events = data.events || [];
        if (res.status === 202) {
          processReviewEvents(reviewNodeId, events);
          continue;
        }
        if (res.status !== 200) continue;
        processReviewEvents(reviewNodeId, events);
        if (data.error) {
          alert(data.error || 'Optimize failed.');
        }
        if (data.status === 'done' || data.status === 'cancelled') {
          pendingReviews.delete(reviewNodeId);
          pendingReviewNodeIds.delete(reviewNodeId);
          document.dispatchEvent(new CustomEvent('workflow:review-stream-ended', { detail: { reviewNodeId } }));
          document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
        }
      } catch (_) {}
    }
    } finally {
      jobPollBusy = false;
    }
  }, 2000);

  function processReviewEvents(reviewNodeId, events) {
    const node = getNodeById(reviewNodeId);
    if (!node) return;
    let streamSaved = {};
    try {
      streamSaved = JSON.parse(node.dataset.reviewResult || '{}');
    } catch (_) {}
    const promptText = typeof streamSaved.promptText === 'string' ? streamSaved.promptText : '';
    streamSaved = {
      ...streamSaved,
      summary: streamSaved.summary || '',
      suggestions: streamSaved.suggestions || [],
      data_refinement: streamSaved.data_refinement || [],
      row_diagnostics: Array.isArray(streamSaved.row_diagnostics) ? streamSaved.row_diagnostics : [],
      promptText,
      workingText: promptText,
      reviewProgress: streamSaved.reviewProgress || 0,
      run_results: streamSaved.run_results || [],
      comparison_rows: streamSaved.comparison_rows || [],
      /** True once all Phase‑1 diagnosis_row events are done (before clustering / suggestions). Drives Issue analysis footer. */
      diagnosisComplete: streamSaved.diagnosisComplete === true,
    };
    let diagnosisTotal = 0;
    let diagnosisDone = 0;
    for (const ev of events) {
      if (ev.type === 'error') {
        pendingReviews.delete(reviewNodeId);
        pendingReviewNodeIds.delete(reviewNodeId);
        document.dispatchEvent(new CustomEvent('workflow:review-stream-ended', { detail: { reviewNodeId } }));
        alert(ev.detail || 'Optimize failed.');
        return;
      }
      if (ev.type === 'plan') {
        const dt = ev.diagnosis_total != null ? Math.max(0, parseInt(ev.diagnosis_total, 10)) : 0;
        diagnosisTotal = dt;
        diagnosisDone = 0;
        const planReviewNode = getNodeById(reviewNodeId);
        let planStages = [];
        try {
          planStages = JSON.parse(planReviewNode?.dataset.reviewStages || '[]');
        } catch (_) {}
        streamSaved = {
          ...streamSaved,
          summary: ev.summary || '',
          suggestions: [],
          data_refinement: [],
          row_diagnostics: [],
          stage_log: [],
          streamComplete: false,
          diagnosisComplete: dt === 0,
          reviewProgress: REVIEW_STREAM_PLAN_PCT,
          review_method_id: planReviewNode?.dataset.reviewMethodId || '',
          review_stages: Array.isArray(planStages) ? planStages : [],
          supports_segment_optimization: planReviewNode?.dataset.supportsSegmentOptimization !== '0',
        };
        /* Poll replays all events from `plan` each tick; clearing lists without resetting the id cursor made
         * `allocNextReviewSuggestionId` continue from disk — # on cards crept up every poll. */
        streamSaved.review_suggestion_seq_next = 1;
        setReviewNodeProgress(getNodeById(reviewNodeId), REVIEW_STREAM_PLAN_PCT);
      } else if (ev.type === 'diagnosis_row') {
        diagnosisDone = ev.done != null ? parseInt(ev.done, 10) : diagnosisDone + 1;
        const total = ev.total != null ? parseInt(ev.total, 10) : diagnosisTotal;
        const diagSpan = REVIEW_STREAM_DIAG_END_PCT - REVIEW_STREAM_PLAN_PCT;
        const pct =
          total > 0
            ? REVIEW_STREAM_PLAN_PCT + Math.floor((diagSpan * diagnosisDone) / total)
            : Math.min(REVIEW_STREAM_DIAG_END_PCT, REVIEW_STREAM_PLAN_PCT + diagnosisDone * 4);
        setReviewNodeProgress(getNodeById(reviewNodeId), pct);
        streamSaved.reviewProgress = pct;
        if (ev.opinion && typeof ev.opinion === 'object') {
          const iid = ev.input_index != null ? parseInt(ev.input_index, 10) : NaN;
          if (!Number.isNaN(iid)) {
            const list = Array.isArray(streamSaved.row_diagnostics) ? streamSaved.row_diagnostics.slice() : [];
            const rowIndicesRaw = Array.isArray(ev.row_indices) ? ev.row_indices : [];
            const row_indices = rowIndicesRaw.map((x) => parseInt(x, 10)).filter((x) => !Number.isNaN(x));
            const entry = {
              input_index: iid,
              row_indices,
              card_title: String(ev.opinion.card_title || ''),
              issue_summary: String(ev.opinion.issue_summary || ''),
              rough_modification_opinion: String(ev.opinion.rough_modification_opinion || ''),
              problem_category_hint: String(ev.opinion.problem_category_hint || ''),
              gt_suspect_note: String(ev.opinion.gt_suspect_note || ''),
            };
            const idx = list.findIndex((x) => x && Number(x.input_index) === iid);
            if (idx >= 0) list[idx] = entry;
            else list.push(entry);
            list.sort((a, b) => Number(a.input_index) - Number(b.input_index));
            streamSaved.row_diagnostics = list;
          }
        }
        const totalForPhase1 = total > 0 ? total : diagnosisTotal;
        if (totalForPhase1 > 0 && diagnosisDone >= totalForPhase1) {
          streamSaved.diagnosisComplete = true;
        }
      } else if (ev.type === 'suggestions' && Array.isArray(ev.suggestions) && ev.suggestions.length) {
        const batch = ev.suggestions.map((s) =>
          s && typeof s === 'object'
            ? ensureSuggestionObjectId({ ...s, source: s.source || 'pipeline' }, streamSaved)
            : s
        );
        streamSaved.suggestions = (streamSaved.suggestions || []).concat(batch);
        setReviewNodeProgress(getNodeById(reviewNodeId), REVIEW_STREAM_SUGGESTIONS_PCT);
        streamSaved.reviewProgress = REVIEW_STREAM_SUGGESTIONS_PCT;
      } else if (ev.type === 'data_refinement' && Array.isArray(ev.data_refinement)) {
        streamSaved.data_refinement = ev.data_refinement.map((item) =>
          item && typeof item === 'object'
            ? ensureSuggestionObjectId({ ...item, source: item.source || 'pipeline' }, streamSaved)
            : item
        );
        setReviewNodeProgress(getNodeById(reviewNodeId), REVIEW_STREAM_DATA_PCT);
        streamSaved.reviewProgress = REVIEW_STREAM_DATA_PCT;
      } else if (ev.type === 'stage' && ev.stage_id) {
        /* Generic step event for review methods other than the built-in one (backend/review_methods.py). */
        const stageLog = Array.isArray(streamSaved.stage_log) ? streamSaved.stage_log.slice() : [];
        stageLog.push({
          stage_id: String(ev.stage_id),
          kind: String(ev.kind || 'note'),
          payload: ev.payload && typeof ev.payload === 'object' ? ev.payload : {},
        });
        streamSaved.stage_log = stageLog;
        /* Generic progress: place the latest-seen declared stage at an even fraction of the bar (no per-stage
         * item counts to weight by, unlike diagnosis_row above), reserving the tail for `done`. Never regresses
         * a percent already reached (e.g. by `plan`/`suggestions`), since events can arrive out of stage order. */
        const stages = Array.isArray(streamSaved.review_stages) ? streamSaved.review_stages : [];
        if (stages.length > 0) {
          const seenIds = new Set(stageLog.map((s) => s.stage_id));
          let lastSeenIdx = -1;
          stages.forEach((s, i) => {
            if (seenIds.has(String(s.id))) lastSeenIdx = Math.max(lastSeenIdx, i);
          });
          if (lastSeenIdx >= 0) {
            const pct = Math.min(95, Math.round(((lastSeenIdx + 1) / stages.length) * 90));
            const prevPct = Number.isFinite(streamSaved.reviewProgress) ? streamSaved.reviewProgress : 0;
            if (pct > prevPct) {
              setReviewNodeProgress(getNodeById(reviewNodeId), pct);
              streamSaved.reviewProgress = pct;
            }
          }
        }
      } else if (ev.type === 'done') {
        const finalizePct = 100;
        setReviewNodeProgress(getNodeById(reviewNodeId), finalizePct);
        streamSaved = {
          ...streamSaved,
          streamComplete: true,
          diagnosisComplete: true,
          reviewProgress: finalizePct,
        };
        normalizeSuggestionIdsToDisplayOrder(streamSaved);
      }
      ensureReviewResultIds(streamSaved);
      document.dispatchEvent(new CustomEvent('workflow:save-review-result', { detail: { reviewNodeId, data: streamSaved } }));
    }
  }

  /** On app close: stop polling and tell backend to cancel every pending run/review. Sync XHR so the request is sent before process exits (sendBeacon does not wait). */
  function shutdownRunPoll() {
    runPollStopped = true;
    clearInterval(runPollIntervalId);
    const runIds = Array.from(pendingRuns.values());
    for (const runId of runIds) {
      try {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `${RUN_API_BASE}/api/run/cancel/${runId}`, false);
        xhr.setRequestHeader('Content-Type', 'application/json');
        xhr.send('{}');
      } catch (_) {}
    }
    const reviewIds = Array.from(pendingReviews.values());
    for (const reviewId of reviewIds) {
      try {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `${RUN_API_BASE}/api/review/cancel/${reviewId}`, false);
        xhr.setRequestHeader('Content-Type', 'application/json');
        xhr.send('{}');
      } catch (_) {}
    }
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('beforeunload', shutdownRunPoll);
    window.addEventListener('pagehide', shutdownRunPoll);
  }

  function getNodeList() {
    return Array.from(nodesLayer.querySelectorAll('.workflow-node--prompt'));
  }

  function getNodeById(nodeId) {
    if (!nodeId) return null;
    return nodesLayer.querySelector(`[data-node-id="${nodeId}"]`) || null;
  }

  function getOutgoingEdgesFromNode(nodeId) {
    if (!nodeId) return [];
    // A Dataset read by a Generate is reported as a Dataset selection (isDatasetPickedByRunOrScore), not as
    // downstream; a Generate or Process read by another step is downstream.
    const fromDataset = getNodeById(nodeId)?.classList.contains('workflow-node--dataset');
    return connections.filter((c) => c.fromId === nodeId
      && !(fromDataset && c.type === DATA_EDGE && getNodeById(c.toId)?.classList.contains('workflow-node--run')));
  }

  /**
   * The live canvas as the input layer reads it (stepInputs.js, stepOutputs.js; docs/design/
   * DATA_FLOW_DESIGN.md §3.3, §3.7): each node's id, type and name, with the live `connections`
   * array, which stepInputs.js edits in place. Contents and results are read from a node only when
   * a function asks for them.
   */
  function liveInputState() {
    const parsedAttr = (value, fallback) => { try { return JSON.parse(value || ''); } catch (_) { return fallback; } };
    const nodes = Array.from(nodesLayer.querySelectorAll('.workflow-node'), (el) => {
      const nodeId = el.dataset.nodeId || '';
      if (el.classList.contains('workflow-node--dataset')) {
        return {
          nodeId, type: 'dataset', name: el.dataset.datasetName || el.dataset.subsetName || '',
          get datasetContent() { return datasetContentByNodeId.get(nodeId); },
          get savedFrom() { return el.dataset.savedFrom; },
        };
      }
      if (el.classList.contains('workflow-node--process')) {
        return {
          nodeId, type: 'process', name: el.dataset.processName || 'Process',
          processPending: pendingProcesses.has(nodeId), processResumable: el.dataset.processResumable === '1' || undefined,
          dfCode: el.dataset.processDfCode || '', code: el.dataset.processCode || '',
          historyRecordId: el.dataset.historyRecordId || undefined,
          historyStaleRecordId: el.dataset.historyStaleRecordId || undefined,
          get processOutputPorts() { return el.dataset.processOutputPorts; },
          get dfResults() { return el.dataset.processDfResults || el.dataset.processResults; },
        };
      }
      if (el.classList.contains('workflow-node--run')) {
        return {
          nodeId, type: 'run', runName: el.dataset.runName || '',
          runCompleted: el.dataset.runCompleted || undefined, runPending: pendingRuns.has(nodeId),
          runInputToColumn: el.dataset.runInputToColumn || '',
          runResumable: el.dataset.runResumable === '1' || undefined, historyRecordId: el.dataset.historyRecordId || undefined,
          historyStaleRecordId: el.dataset.historyStaleRecordId || undefined,
          get runResults() { return el.dataset.runResults; },
          get runInputContent() { return el.dataset.runInputContent; },
        };
      }
      if (el.classList.contains('workflow-node--prompt')) {
        return { nodeId, type: 'prompt', name: el.dataset.promptName || '', get outputFormat() { return parsedAttr(el.dataset.promptOutputFormat, []); } };
      }
      if (el.classList.contains('workflow-node--score')) {
        return {
          nodeId, type: 'score', scoreName: (el.querySelector('.workflow-node__title')?.textContent || '').trim(),
          scoreGroundTruthId: el.dataset.scoreGroundTruthId || '', scoreMapping: el.dataset.scoreMapping || '',
        };
      }
      if (el.classList.contains('workflow-node--sampler')) {
        return { nodeId, type: 'sampler', name: el.dataset.samplerName || '', sourceNodeId: el.dataset.sourceNodeId || '' };
      }
      return { nodeId, type: el.dataset.nodeType || '', name: (el.querySelector('.workflow-node__title')?.textContent || '').trim() };
    });
    return { nodes, connections };
  }
  function readRunInputSource(runNode) {
    return runNode ? runInputSource(liveInputState(), runNode.dataset.nodeId) : null;
  }
  function writeRunInputSource(runNode, source) {
    if (runNode) setRunInputSource(liveInputState(), runNode.dataset.nodeId, source);
  }
  function readProcessPrimarySource(processNode) {
    return processNode ? processPrimarySource(liveInputState(), processNode.dataset.nodeId) : null;
  }
  function writeProcessPrimarySource(processNode, source) {
    setProcessPrimarySource(liveInputState(), processNode.dataset.nodeId, source);
  }
  function readProcessInputAliases(processNode) {
    return processInputAliases(liveInputState(), processNode.dataset.nodeId);
  }
  function readProcessInputBindings(processNode, code, primaryId) {
    return processInputBindings(liveInputState(), processNode.dataset.nodeId, { code, primaryId });
  }
  function writeProcessInputs(processNode, value) {
    setProcessInputs(liveInputState(), processNode.dataset.nodeId, value);
  }

  /**
   * What a Generate reads (stepOutputs.js): `{ source, table, errorRowCount }`, or `{ source, waiting,
   * message }` while its input has no complete result yet.
   */
  function readRunInput(runNode) {
    const state = liveInputState();
    const source = runNode ? runInputSource(state, runNode.dataset.nodeId) : null;
    const output = stepOutputTable(state, source);
    return output.waiting
      ? { source, waiting: output.waiting, message: source ? stepInputWaitingMessage(state, source, output.waiting) : '' }
      : { source, ...output };
  }

  /** The table a Generate reads, or null when it has no input or its input has no result yet. */
  function readRunInputTable(runNode) {
    return readRunInput(runNode).table || null;
  }

  async function loadEvaluationRecord(nodeId, { currentOnly = false, reconcile = true } = {}) {
    if (!historySession?.projectId) return null;
    if (reconcile) await reconcileHistory();
    const node = getNodeById(nodeId);
    const id = node?.dataset.historyRecordId || (!currentOnly && node?.dataset.historyStaleRecordId);
    if (!id) return null;
    const record = await historySession.storage.loadRecord(historySession.projectId, id);
    return record?.evaluationVersion === 1 && record.nodeId === nodeId && record.status === 'completed' ? record : null;
  }

  async function getEvaluationPayload(nodeId, { recordId = '', currentOnly = true } = {}) {
    const session = historySession;
    const record = recordId && session?.projectId
      ? await session.storage.loadRecord(session.projectId, recordId)
      : await loadEvaluationRecord(nodeId, { currentOnly });
    if (!record || record.nodeId !== nodeId) throw new Error('Run Evaluate to create a current evaluation before creating Optimize.');
    return evaluationPayload(record);
  }

  async function runScoreNode(nodeId, { signal, onProgress } = {}) {
    const node = getNodeById(nodeId);
    if (!node?.classList.contains('workflow-node--score')) throw new Error('Evaluate node was not found.');
    if (pendingScoreMatches.has(nodeId) || hasNodeExecution(nodeId)) throw new Error('Evaluate is already running.');
    const session = historySession;
    await reconcileHistory();
    if (session !== historySession || !getNodeById(nodeId)) throw new Error('The open project changed. Run Evaluate again.');
    if (pendingScoreMatches.has(nodeId) || hasNodeExecution(nodeId)) throw new Error('Evaluate is already running.');
    pendingScoreMatches.add(nodeId);
    const controller = new AbortController();
    scoreControllers.set(nodeId, controller);
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const release = registerNodeStop(nodeId, abort);
    let rulesProgressTotal = 0;
    node.dataset.scoreMatchAgentRunning = '1';
    setScoreNodeProgress(node, 0);
    document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
    try {
      const record = await runEvaluation(session, getCanvasState(), nodeId, async inputs => {
        const score = document.createElement('div'), run = document.createElement('div');
        Object.assign(score.dataset, { scoreGroundTruthId: inputs.groundTruthId,
          scoreMapping: JSON.stringify(inputs.mapping), scoreMatchCode: inputs.matchCode,
          scoreActiveMatchMode: inputs.activeMatchMode, scoreRowExcludedFromScoring: JSON.stringify(inputs.exclusions || {}) });
        Object.assign(run.dataset, { runResults: JSON.stringify(inputs.runResults), runOutputFields: JSON.stringify(inputs.outputFields),
          runInputToColumn: JSON.stringify(inputs.runMapping) });
        let matchResult = null, table = null, evaluationState;
        if (inputs.activeMatchMode === 'code') {
          matchResult = await runScoreCode({ code: inputs.matchCode, results: inputs.runResults, outputFields: inputs.outputFields,
            input: inputs.input, groundTruth: inputs.groundTruth.content, signal: controller.signal, onProgress: (completed, total) => {
              setScoreNodeProgress(node, total ? completed / total * 100 : 0); onProgress?.(completed, total);
            } });
          score.dataset.scoreMatchResult = JSON.stringify(matchResult);
          const runToGt = buildCodeMatchRunToGt(matchResult, inputs.groundTruth.content.rows.length);
          const excluded = inputs.exclusions || {};
          const included = matchResult.runRowIndices.filter(i => !excluded[runToGt[i] >= 0 ? String(runToGt[i]) : `run:${i}`]);
          const tp = included.filter(i => runToGt[i] >= 0).length;
          const gtCount = inputs.groundTruth.content.rows.filter((_, j) => !excluded[String(j)]).length;
          const precision = included.length ? tp / included.length * 100 : 0;
          const recall = gtCount ? tp / gtCount * 100 : 0;
          evaluationState = { runToGt, metrics: { precision, recall, f1: precision + recall ? 2 * precision * recall / (precision + recall) : 0, matched: tp } };
        } else {
          table = await getScoreExportData({ node: score,
            getRunResults: () => ({ results: inputs.runResults, outputFields: inputs.outputFields }),
            getRunWorkingSetContent: () => inputs.input, getGroundTruthContent: () => inputs.groundTruth.content,
            getGroundTruthHeaders: () => inputs.groundTruth.content.headers, captureEvaluationState: true,
            signal: controller.signal, onProgress: (completed, total, stage) => {
              rulesProgressTotal = total;
              setScoreNodeProgress(node, total ? Math.min(99, completed / total * 100) : 0);
              node.querySelector('.workflow-node__score-progress')?.setAttribute('aria-valuetext', `${stage}: ${completed}/${total}`);
              onProgress?.(completed, total);
            } });
          if (!table) throw new Error('Add at least one evaluation rule before running Evaluate.');
          evaluationState = table.evaluationState;
        }
        if (controller.signal.aborted && !matchResult) throw new DOMException('Aborted', 'AbortError');
        const comparisonRows = await buildReviewComparisonRows(score, run, new Map([[inputs.groundTruthId, inputs.groundTruth.content]]), inputs.prompt.text, inputs.input, evaluationState);
        return { scoreMatchResult: matchResult, table: table ? { headers: table.headers, rows: table.rows } : null,
          evaluationState, metrics: evaluationState.metrics, comparisonRows, wasCancelled: matchResult?.wasCancelled || false };
      }, { signal: controller.signal });
      if (session !== historySession || !getNodeById(nodeId)) return record.results.scoreMatchResult || record.results;
      if (record.status === 'completed') {
        node.dataset.historyRecordId = record.id;
        delete node.dataset.historyStaleRecordId;
        if (record.results.scoreMatchResult) node.dataset.scoreMatchResult = JSON.stringify(record.results.scoreMatchResult);
        delete node.dataset.scoreMatchError;
        delete node.dataset.scoreMatchInterrupted;
      }
      await reconcileHistory();
      if (record.status === 'completed' && rulesProgressTotal) onProgress?.(rulesProgressTotal, rulesProgressTotal);
      return record.results.scoreMatchResult || record.results;
    } catch (error) {
      if (controller.signal.aborted || error.name === 'AbortError') {
        node.dataset.scoreMatchInterrupted = '1';
        delete node.dataset.scoreMatchError;
      } else node.dataset.scoreMatchError = error.message || String(error);
      throw error;
    } finally {
      release(); signal?.removeEventListener('abort', abort);
      delete node.dataset.scoreMatchAgentRunning;
      if (scoreControllers.get(nodeId) === controller) { scoreControllers.delete(nodeId); pendingScoreMatches.delete(nodeId); }
      syncScoreNodeProgressFromUpstreamRun(node);
      node.querySelector('.workflow-node__score-progress')?.removeAttribute('aria-valuetext');
      document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
      document.dispatchEvent(new CustomEvent('workflow:score-results-updated', { detail: { nodeId } }));
    }
  }

  /**
   * The table each input of a Process gives it to run with (processRequiredInputs plus
   * stepOutputs.js). Throws the reason when an input has no complete result yet.
   */
  function readProcessExecutionInputs(processNode, code) {
    const state = liveInputState();
    // A parameter of the code with no input connected (an empty port, nodePorts.js) would fail in Python.
    const unconnected = unconnectedProcessInputs(state, processNode.dataset.nodeId, code);
    if (unconnected.length) throw new Error(unconnectedInputsMessage(unconnected));
    return processRequiredInputs(state, processNode.dataset.nodeId, { code }).bindings.map((binding) => {
      const output = stepOutputTable(state, binding);
      if (output.waiting) throw new Error(stepInputWaitingMessage(state, binding, output.waiting));
      return { ...binding, content: output.table };
    });
  }

  /** Why a Process with empty input ports cannot run (nodePorts.js unconnectedProcessInputs). */
  function unconnectedInputsMessage(aliases) {
    const one = aliases.length === 1;
    return `${aliases.join(', ')} ${one ? 'is' : 'are'} not connected. Drag an output onto ${one ? 'that port' : 'those ports'} on the canvas, or remove ${one ? 'the parameter' : 'the parameters'} from the code.`;
  }

  /** The sources a Generate or Process reads now, on `state`. */
  function stepNodeInputs(state, stepNode) {
    const id = stepNode?.dataset?.nodeId || '';
    if (stepNode?.classList.contains('workflow-node--run')) return [runInputSource(state, id)].filter(Boolean);
    const code = resolveDataframeProcessCode({ dfCode: stepNode?.dataset?.processDfCode, code: stepNode?.dataset?.processCode });
    return processRequiredInputs(state, id, { code }).bindings;
  }

  /**
   * What a Generate or Process window says about its inputs (docs/design/DATA_FLOW_DESIGN.md §3.7):
   * `waiting`, why it cannot run yet (empty when it can).
   */
  function readStepInputStatus(stepNode) {
    const state = liveInputState();
    let waiting = '';
    for (const source of stepNodeInputs(state, stepNode)) {
      const output = stepOutputTable(state, source);
      if (output.waiting && !waiting) {
        waiting = output.waiting === 'missing-port' || output.waiting === 'stale' || source.kind === 'dataset'
          ? stepInputWaitingMessage(state, source, output.waiting)
          : `Waiting for upstream results from "${stepSourceLabel(state, { ...source, port: RESULT_PORT })}".`;
      }
    }
    return { waiting };
  }

  /** The color a source is shown with: a Dataset's own, or the border its step has now. */
  function sourceColor(source) {
    const node = getNodeById(source?.nodeId);
    if (!node) return '';
    if (source.kind === 'dataset') return nodeDisplayColor(node);
    return node.style.borderColor || '';
  }

  /** How a node's window names a source it reads: Run by its own title, other sources by stepSourceLabel. */
  function describeSource(source) {
    const runNode = source?.kind === 'run' ? getNodeById(source.nodeId) : null;
    const label = runNode
      ? generateDisplayName(runNode.dataset.runName || runNode.querySelector('.workflow-node__title')?.textContent)
      : stepSourceLabel(liveInputState(), source);
    return { label, color: sourceColor(source) };
  }

  /**
   * A Process's inputs as its window lists them: df and each parameter of `code` (the window's code,
   * which may not be saved yet), with the source connected to each (nodePorts.js).
   */
  function readProcessInputRows(processNode, code) {
    const state = liveInputState();
    const nodeId = processNode.dataset.nodeId;
    const live = state.nodes.find((item) => item.nodeId === nodeId);
    if (live) live.dfCode = code;
    return (nodePorts(state, nodeId)?.inputs || []).filter((input) => input.id !== ADD_INPUT_PORT).map((input) => ({
      alias: input.id,
      nodeId: input.source?.nodeId || '',
      ...(input.source ? describeSource(input.source) : { label: '', color: '' }),
    }));
  }

  /** Shows a node on the canvas: selects it and scrolls it into the middle (a window's link to a source). */
  function revealNode(nodeId) {
    const node = getNodeById(nodeId);
    if (!node) return;
    selectedNodeIds = new Set([nodeId]);
    locatedNodeId = nodeId;
    applySelectionVisuals();
    const left = parseFloat(node.style.left) || 0;
    const top = parseFloat(node.style.top) || 0;
    scrollWrapper.scrollTo({
      left: Math.max(0, (left + node.offsetWidth / 2) * zoomLevel - scrollWrapper.clientWidth / 2),
      top: Math.max(0, (top + node.offsetHeight / 2) * zoomLevel - scrollWrapper.clientHeight / 2),
      behavior: 'smooth',
    });
  }

  /** The table `source` gives now (stepOutputs.js), or why it has none: `{ table }` or `{ waiting, message }`. */
  function readSourceOutput(source) {
    if (!source?.nodeId) return { waiting: 'no-result', message: '' };
    const state = liveInputState();
    const output = stepOutputTable(state, source);
    return output.waiting ? { ...output, message: stepInputWaitingMessage(state, source, output.waiting) } : output;
  }

  function isDatasetPickedByRunOrScore(datasetNodeId) {
    if (!datasetNodeId) return false;
    const usedByRun = Array.from(nodesLayer.querySelectorAll('.workflow-node--run')).some(
      (n) => readRunInputSource(n)?.nodeId === datasetNodeId,
    );
    const usedByScore = Array.from(nodesLayer.querySelectorAll('.workflow-node--score')).some(
      (n) => (n.dataset.scoreGroundTruthId || '').trim() === datasetNodeId,
    );
    return usedByRun || usedByScore;
  }

  /**
   * @param {string} nodeId
   * @param {'prompt'|'sampler'|'dataset'|'run'|'score'|'promptReview'|''} kind
   * @returns {{ blocked: boolean, reason?: 'downstream'|'dataset_ref' }}
   */
  function getWorkflowNodeDeleteBlockReason(nodeId, kind) {
    if (getOutgoingEdgesFromNode(nodeId).length > 0) {
      return { blocked: true, reason: 'downstream' };
    }
    if (kind === 'dataset' && isDatasetPickedByRunOrScore(nodeId)) {
      return { blocked: true, reason: 'dataset_ref' };
    }
    return { blocked: false };
  }

  /**
   * @param {string} nodeId
   * @param {'prompt'|'sampler'|'dataset'|'run'|'score'|'promptReview'|''} kind
   * @param {() => void} doDelete
   */
  async function handleWorkflowNodeDeleteClick(nodeId, kind, doDelete) {
    const block = getWorkflowNodeDeleteBlockReason(nodeId, kind);
    if (block.blocked) {
      if (block.reason === 'downstream') {
        showAlert(
          'This node is connected to downstream node(s). Remove or disconnect those nodes first.',
          { title: 'Cannot delete node' },
        );
      } else {
        showAlert(
          'This dataset is selected by one or more Run or Evaluate nodes. Clear the selection in those nodes before deleting.',
          { title: 'Cannot delete dataset' },
        );
      }
      return;
    }
    const runBusy = kind === 'run' && pendingRuns.has(nodeId);
    const reviewBusy =
      kind === 'promptReview' && (pendingReviews.has(nodeId) || pendingReviewNodeIds.has(nodeId));
    let msg = 'Delete this node? You can undo this with Ctrl+Z.';
    if (runBusy || reviewBusy) {
      msg =
        "Delete this node? A job is still running on it; deleting will cancel that run or review on the server — that part can't be undone.";
    }
    if (nodeHasImageCells(nodeId)) {
      msg += IMAGE_UNDO_WARNING;
    }
    const ok = await showConfirm(msg, { title: 'Delete node', confirmText: 'Delete' });
    if (!ok) return;
    doDelete();
  }

  function getNodeKind(node) {
    if (node.classList.contains('workflow-node--dataset')) return 'dataset';
    if (node.classList.contains('workflow-node--sampler')) return 'sampler';
    if (node.classList.contains('workflow-node--process')) return 'process';
    if (node.classList.contains('workflow-node--run')) return 'run';
    if (node.classList.contains('workflow-node--score')) return 'score';
    if (node.classList.contains('workflow-node--prompt-review')) return 'promptReview';
    return 'prompt';
  }

  /**
   * Same rule as getWorkflowNodeDeleteBlockReason, except a reference from another node that's
   * ALSO being deleted in this batch doesn't count as blocking — only a reference from outside
   * the batch does. Used by deleteSelectedNodes() so selecting a connected pair (e.g. a Prompt and
   * its Run) and deleting them together doesn't get blocked by their own connection to each other.
   * @param {Set<string>} batchIds
   */
  function getWorkflowNodeDeleteBlockReasonForBatch(nodeId, kind, batchIds) {
    const outsideOutgoing = getOutgoingEdgesFromNode(nodeId).filter((c) => !batchIds.has(c.toId));
    if (outsideOutgoing.length > 0) return { blocked: true, reason: 'downstream' };
    if (kind === 'dataset') {
      const usedByRun = Array.from(nodesLayer.querySelectorAll('.workflow-node--run')).some(
        (n) => readRunInputSource(n)?.nodeId === nodeId && !batchIds.has(n.dataset.nodeId),
      );
      const usedByScore = Array.from(nodesLayer.querySelectorAll('.workflow-node--score')).some(
        (n) => (n.dataset.scoreGroundTruthId || '').trim() === nodeId && !batchIds.has(n.dataset.nodeId),
      );
      if (usedByRun || usedByScore) return { blocked: true, reason: 'dataset_ref' };
    }
    return { blocked: false };
  }

  /** Delete every currently-selected node in one confirm + one undo step. Falls back to the
   * single-node path (with its existing messaging) when only one node is selected. */
  async function deleteSelectedNodes() {
    const ids = Array.from(selectedNodeIds);
    if (ids.length === 0) return;
    if (ids.length === 1) {
      const node = getNodeById(ids[0]);
      if (!node) return;
      const kind = getNodeKind(node);
      await handleWorkflowNodeDeleteClick(ids[0], kind, () => {
        removeConnectionsInvolvingNodeId(ids[0]);
        node.remove();
        selectedNodeIds.delete(ids[0]);
        updateContentSize();
        updateEdges();
        document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
      });
      return;
    }

    const batchIds = new Set(ids);
    const deletable = [];
    let blockedCount = 0;
    ids.forEach((id) => {
      const node = getNodeById(id);
      if (!node) return;
      const kind = getNodeKind(node);
      const block = getWorkflowNodeDeleteBlockReasonForBatch(id, kind, batchIds);
      if (block.blocked) blockedCount += 1;
      else deletable.push({ id, node, kind });
    });

    if (deletable.length === 0) {
      showAlert(
        "None of the selected nodes can be deleted — they're all still referenced by nodes outside the selection.",
        { title: 'Cannot delete' },
      );
      return;
    }

    const anyBusy = deletable.some(
      ({ id, kind }) =>
        (kind === 'run' && pendingRuns.has(id)) ||
        (kind === 'promptReview' && (pendingReviews.has(id) || pendingReviewNodeIds.has(id))),
    );
    let msg = `Delete ${deletable.length} node${deletable.length > 1 ? 's' : ''}? You can undo this with Ctrl+Z.`;
    if (anyBusy) {
      msg = `Delete ${deletable.length} node${deletable.length > 1 ? 's' : ''}? Some have a job still running; deleting them will cancel that run or review on the server — that part can't be undone.`;
    }
    if (deletable.some(({ id }) => nodeHasImageCells(id))) {
      msg += IMAGE_UNDO_WARNING;
    }
    if (blockedCount > 0) {
      msg += ` (${blockedCount} other selected node${blockedCount > 1 ? 's' : ''} can't be deleted — still referenced outside the selection — and will be left alone.)`;
    }
    const ok = await showConfirm(msg, { title: 'Delete nodes', confirmText: 'Delete' });
    if (!ok) return;

    deletable.forEach(({ id, node }) => {
      removeConnectionsInvolvingNodeId(id);
      node.remove();
      selectedNodeIds.delete(id);
    });
    applySelectionVisuals();
    updateContentSize();
    updateEdges();
    document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
  }

  /**
   * Generate next dataset name: SourceName SamplerName N (N increments per sampler; spaces between parts).
   * @param {string} samplerNodeId
   * @returns {string}
   */
  function findNextWorkingDatasetName(samplerNodeId) {
    const samplerNode = getNodeById(samplerNodeId);
    const sourceNode = samplerNode?.dataset?.sourceNodeId ? getNodeById(samplerNode.dataset.sourceNodeId) : null;
    const sourceName = (sourceNode?.dataset?.datasetName ?? sourceNode?.dataset?.subsetName ?? '').trim() || 'Dataset';
    const samplerName = (samplerNode?.dataset?.samplerName ?? '').trim() || 'Sample';
    const base = `${sourceName} ${samplerName}`;
    const datasetNodes = nodesLayer.querySelectorAll('.workflow-node--dataset');
    let maxN = 0;
    const prefix = base + ' ';
    for (const n of datasetNodes) {
      if (n.dataset.samplerNodeId !== samplerNodeId) continue;
      const name = (n.dataset.datasetName || n.dataset.subsetName || '').trim();
      if (!name.startsWith(prefix)) continue;
      const numStr = name.slice(prefix.length).trim();
      const num = parseInt(numStr, 10);
      if (Number.isFinite(num) && num >= 1 && String(num) === numStr) maxN = Math.max(maxN, num);
    }
    return `${base} ${maxN + 1}`;
  }

  /**
   * True if the sampler has any subset (dataset) nodes that were sampled from it.
   * @param {string} samplerNodeId
   * @returns {boolean}
   */
  function hasSampledDatasets(samplerNodeId) {
    if (!samplerNodeId) return false;
    return sampledOutputsForSampler(samplerNodeId).length > 0;
  }

  function getNodeIndex(node) {
    return getNodeList().indexOf(node);
  }

  function isRunNameAlreadyUsedForPrompt(nameToCheck, excludeRunNodeId = null) {
    const promptEdge = connections.find((c) => c.toId === excludeRunNodeId && c.type === EDGE_TYPE_PROMPT_TO_RUN);
    if (!promptEdge) return false;
    return isRunNameAlreadyUsedForPromptNodeId(nameToCheck, promptEdge.fromId, excludeRunNodeId);
  }

  function sampledOutputsForSampler(samplerNodeId) {
    const outputs = [];
    nodesLayer.querySelectorAll('.workflow-node--dataset').forEach((dsNode) => {
      if ((dsNode.dataset.samplerNodeId || '') !== samplerNodeId) return;
      // Dataset versions keep their Sampler origin for provenance, but are not new pulls.
      if (!connections.some((edge) => edge.type === EDGE_TYPE_SAMPLER_TO_DATASET
        && edge.fromId === samplerNodeId && edge.toId === dsNode.dataset.nodeId)) return;
      const content = datasetContentByNodeId.get(dsNode.dataset.nodeId);
      let sourceRowIds;
      try {
        if (dsNode.dataset.sampledSourceRowIds) sourceRowIds = JSON.parse(dsNode.dataset.sampledSourceRowIds);
      } catch (_) {}
      outputs.push({ rows: content?.rows || [], sourceRowIds });
    });
    return outputs;
  }

  function updateSamplerProgress(samplerNode) {
    const progress = samplerNode.querySelector('.workflow-node__sample-progress');
    if (!progress) return;
    if (samplerNode.dataset.samplerSamplingType !== 'without-replacement') {
      progress.hidden = true;
      return;
    }
    const source = datasetContentByNodeId.get(samplerNode.dataset.sourceNodeId);
    const quota = samplerQuota(source, sampledOutputsForSampler(samplerNode.dataset.nodeId),
      samplerNode.dataset.samplerSampleSizeType || 'ratio', Number(samplerNode.dataset.samplerSampleSize || 100));
    const visible = !!source?.rows?.length && quota.total > 0;
    progress.hidden = !visible;
    if (!visible) return;
    const completed = Math.min(quota.completed, quota.total);
    const value = Math.round(completed * 100 / quota.total);
    progress.style.width = `${value}%`;
    progress.setAttribute('aria-valuenow', String(completed));
    progress.setAttribute('aria-valuemax', String(quota.total));
    progress.setAttribute('aria-valuetext', `${completed} of ${quota.total} samples created`);
  }

  function prepareSampledDatasetFromSampler({
    samplerNodeId = '',
    name = '',
    notes = '',
    left,
    top,
  } = {}) {
    const normalizedSamplerNodeId = String(samplerNodeId || '').trim();
    if (!normalizedSamplerNodeId) {
      throw new Error('Sampler node id is required.');
    }
    const samplerNode = getNodeById(normalizedSamplerNodeId);
    if (!samplerNode || !samplerNode.classList.contains('workflow-node--sampler')) {
      throw new Error('Sampler node was not found.');
    }

    const sourceNodeId = samplerNode.dataset.sourceNodeId;
    const sourceContent = sourceNodeId ? datasetContentByNodeId.get(sourceNodeId) : null;
    if (!sourceContent?.headers?.length || !Array.isArray(sourceContent.rows)) {
      throw new Error('Sampler source dataset has no available content.');
    }

    const samplingType = samplerNode.dataset.samplerSamplingType || 'without-replacement';
    const datasetHeaders = sourceContent.headers.slice();
    const indices = sampleSourceIndices(sourceContent, sampledOutputsForSampler(normalizedSamplerNodeId), {
      samplingType,
      rowSpec: samplerNode.dataset.samplerRowSpec || '',
      sampleSizeType: samplerNode.dataset.samplerSampleSizeType || 'ratio',
      sampleSize: Number(samplerNode.dataset.samplerSampleSize || 100),
    });
    const datasetRows = indices.map((index) => sourceContent.rows[index].map(cloneCell));
    const sampledSourceRowIds = samplingType === 'without-replacement'
      ? indices.map((index) => sourceContent.rowIds[index]) : undefined;

    const position = positionFrom(samplerNode);
    return {
      sourceNodeId: String(sourceNodeId || '').trim(),
      datasetHeaders,
      datasetRows,
      datasetColumnTypes: sourceContent.columnTypes?.slice(),
      datasetRowIds: datasetRows.map(() => crypto.randomUUID()),
      sampledSourceRowIds,
      datasetName: (name && name.trim()) ? name.trim() : findNextWorkingDatasetName(normalizedSamplerNodeId),
      datasetNotes: notes || formatSamplerDescription(samplerNode),
      startLeft: typeof left === 'number' ? left : position.left,
      startTop: typeof top === 'number' ? top : position.top,
    };
  }

  /**
   * Draw a single edge into SVG group g. Override per edge type for different visuals/anchors.
   * @param {SVGGElement} g
   * @param {{ fromId: string, toId: string, type: string }} edge
   * @param {number} edgeIndex - index in connections (for data-edge-index / future click)
   */
  const RUN_NODE_FALLBACK_HEIGHT = 40;
  const EDGE_CURVE_MIN_VERTICAL_DELTA = 96;
  const EDGE_CURVE_SLOPE_THRESHOLD = 0.75;
  const EDGE_NODE_CLEARANCE = 12;
  // Tried in order, so an earlier ratio wins ties: the midpoint is the default and the outer
  // ones are only reached when nodes sit in the way.
  const EDGE_CORRIDOR_RATIOS = [0.5, 0.35, 0.65, 0.2, 0.8];

  /**
   * Measure every node once per repaint. updateEdges() runs on every pointer move while a node is
   * dragged, so the corridor search must not re-query and re-measure the DOM for each edge.
   */
  function collectNodeBoxes() {
    return Array.from(nodesLayer.querySelectorAll('.workflow-node')).map((node) => {
      const left = parseFloat(node.style.left) || 0;
      const top = parseFloat(node.style.top) || 0;
      return {
        node,
        left,
        top,
        right: left + (node.offsetWidth || 0),
        bottom: top + (node.offsetHeight || 0),
      };
    });
  }

  function findOpenEdgeCorridor(startX, startY, endX, endY, fromNode, toNode, nodeBoxes) {
    const top = Math.min(startY, endY);
    const bottom = Math.max(startY, endY);

    let bestX = startX + (endX - startX) * EDGE_CORRIDOR_RATIOS[0];
    let bestCollisions = Infinity;
    for (const ratio of EDGE_CORRIDOR_RATIOS) {
      const x = startX + (endX - startX) * ratio;
      let collisions = 0;
      for (const box of nodeBoxes) {
        if (box.node === fromNode || box.node === toNode) continue;
        const overlapsVerticalSpan = box.bottom + EDGE_NODE_CLEARANCE >= top
          && box.top - EDGE_NODE_CLEARANCE <= bottom;
        const blocksCorridor = x >= box.left - EDGE_NODE_CLEARANCE
          && x <= box.right + EDGE_NODE_CLEARANCE;
        if (overlapsVerticalSpan && blocksCorridor) collisions += 1;
      }
      if (collisions === 0) return x;
      if (collisions < bestCollisions) {
        bestCollisions = collisions;
        bestX = x;
      }
    }
    return bestX;
  }

  /**
   * Keep ordinary left-to-right connections straight. When an edge is steep or bends back
   * toward the left, use a pronounced S curve with horizontal tangents at both nodes so its
   * source and destination remain visually unambiguous. The central corridor prefers open
   * space between unrelated nodes.
   */
  function getEdgeGeometry(startX, startY, endX, endY, fromNode, toNode, nodeBoxes) {
    const deltaX = endX - startX;
    const deltaY = endY - startY;
    const shouldCurve = deltaX <= 0
      || (Math.abs(deltaY) >= EDGE_CURVE_MIN_VERTICAL_DELTA
        && Math.abs(deltaY) > Math.abs(deltaX) * EDGE_CURVE_SLOPE_THRESHOLD);

    if (!shouldCurve) {
      return {
        tagName: 'line',
        attributes: { x1: startX, y1: startY, x2: endX, y2: endY },
        labelPoint: { x: (startX + endX) / 2, y: (startY + endY) / 2 },
      };
    }

    if (deltaX > 0) {
      const corridorX = findOpenEdgeCorridor(startX, startY, endX, endY, fromNode, toNode, nodeBoxes);
      const middleY = startY + deltaY / 2;
      return {
        tagName: 'path',
        labelPoint: { x: corridorX, y: middleY },
        attributes: {
          d: `M ${startX} ${startY} C ${corridorX} ${startY}, ${corridorX} ${startY}, ${corridorX} ${middleY} C ${corridorX} ${endY}, ${corridorX} ${endY}, ${endX} ${endY}`,
          fill: 'none',
        },
      };
    }

    const handleLength = Math.min(240, Math.max(96, Math.abs(deltaX) * 0.4, Math.abs(deltaY) * 0.35));
    return {
      tagName: 'path',
      labelPoint: { x: (startX + endX) / 2, y: (startY + endY) / 2 },
      attributes: {
        d: `M ${startX} ${startY} C ${startX + handleLength} ${startY}, ${endX - handleLength} ${endY}, ${endX} ${endY}`,
        fill: 'none',
      },
    };
  }

  function createEdgeShape(geometry) {
    const shape = document.createElementNS('http://www.w3.org/2000/svg', geometry.tagName);
    Object.entries(geometry.attributes).forEach(([name, value]) => {
      shape.setAttribute(name, String(value));
    });
    return shape;
  }

  function renderEdge(g, edge, edgeIndex, nodeBoxes, state) {
    const fromNode = getNodeById(edge.fromId);
    const toNode = getNodeById(edge.toId);
    if (!fromNode || !toNode) return;

    // A line joins the dots of the ports it connects (nodePorts.js, workflowNodePorts.js).
    const ends = edgeEndpoints(state, edge);
    const start = portPoint(fromNode, ends?.from, 'right');
    const end = portPoint(toNode, ends?.to, 'left');
    const geometry = getEdgeGeometry(start.x, start.y, end.x, end.y, fromNode, toNode, nodeBoxes);
    const isDatasetVersionEdge = edge.type === EDGE_TYPE_DATASET_TO_DATASET;
    const canCompare = !edge.derived && (
      edge.type === EDGE_TYPE_PROMPT_TO_PROMPT || edge.type === EDGE_TYPE_PROMPT_REVIEW_TO_PROMPT || isDatasetVersionEdge
    );
    const compareLabel = isDatasetVersionEdge ? 'Compare dataset versions' : 'Compare prompt versions';
    const edgeGroup = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    edgeGroup.setAttribute('class', canCompare ? 'workflow-edge workflow-edge--compare' : 'workflow-edge');
    edgeGroup.setAttribute('data-edge-type', edge.type || '');
    edgeGroup.setAttribute('data-edge-index', String(edgeIndex));
    edgeGroup.setAttribute('data-from-id', String(edge.fromId));
    edgeGroup.setAttribute('data-to-id', String(edge.toId));
    if (ends && !ends.to.lineage) edgeGroup.setAttribute('data-to-port', ends.to.portId);
    // An input that can be changed by dragging can also be disconnected from its line (step 3).
    const disconnectable = !!ends && !ends.to.lineage && DISCONNECTABLE_EDGE_TYPES.has(edge.type);
    if (disconnectable) edgeGroup.classList.add('workflow-edge--disconnectable');
    g.appendChild(edgeGroup);

    // Every line has the same generous hover target, including fixed inputs and lineage lines.
    const hitLine = createEdgeShape(geometry);
    hitLine.setAttribute('stroke', 'transparent');
    hitLine.setAttribute('stroke-width', String(EDGE_HIT_STROKE_WIDTH));
    hitLine.setAttribute('class', 'workflow-edge-hit');
    edgeGroup.appendChild(hitLine);

    if (canCompare) {
      edgeGroup.setAttribute('role', 'button');
      edgeGroup.setAttribute('tabindex', '0');
      edgeGroup.setAttribute('aria-label', compareLabel);
      const title = document.createElementNS('http://www.w3.org/2000/svg', 'title');
      title.textContent = compareLabel;
      edgeGroup.appendChild(title);
    }

    const line = createEdgeShape(geometry);
    line.setAttribute('class', 'workflow-edge-line');
    line.setAttribute('stroke', 'var(--text-muted)');
    line.setAttribute('stroke-width', '2');
    line.setAttribute('pointer-events', 'none');
    if (edge.type === EDGE_TYPE_SAVED_FROM) {
      // Where the Dataset came from (DATA_FLOW_DESIGN.md §5.1), using its provenance ports.
      line.classList.add('workflow-edge--saved-from');
      line.setAttribute('aria-label', edge.label);
      const title = document.createElementNS('http://www.w3.org/2000/svg', 'title');
      title.textContent = edge.label;
      edgeGroup.appendChild(title);
      edgeGroup.appendChild(line);
      return;
    }
    if (edge.derived) {
      line.classList.add('workflow-edge--derived');
      line.setAttribute('data-derived', 'true');
      line.setAttribute('aria-label', 'Selected ground truth dataset');
    } else if (edge.type === DATA_EDGE) {
      const missing = missingBranch(edge, fromNode);
      line.setAttribute('aria-label', missing ? `Branch "${edge.fromPort}" is not returned by this Process` : 'Selected input');
      if (missing) {
        // The branch is gone (design §3.4): the line stays, dashed, on the branch's temporary dot
        // (nodePorts.js missingOutputPorts), and its reader cannot run.
        line.classList.add('workflow-edge--missing-branch');
        const title = document.createElementNS('http://www.w3.org/2000/svg', 'title');
        title.textContent = `Branch "${edge.fromPort}" is not returned by this Process`;
        edgeGroup.appendChild(title);
      }
    }
    edgeGroup.appendChild(line);

    if (canCompare) {
      const label = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      label.setAttribute('class', 'workflow-edge-compare-label');
      label.setAttribute('transform', `translate(${geometry.labelPoint.x}, ${geometry.labelPoint.y})`);
      const background = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      background.setAttribute('class', 'workflow-edge-compare-label__bg');
      background.setAttribute('r', '12');
      const icon = iconGitCompareArrows(14);
      icon.setAttribute('x', '-7');
      icon.setAttribute('y', '-7');
      label.append(background, icon);
      edgeGroup.appendChild(label);
    }
  }

  /** Lines into inputs that dragging can change; right-clicking one offers Disconnect when its rules allow it. */
  const DISCONNECTABLE_EDGE_TYPES = new Set([DATA_EDGE, 'prompt-to-run', EDGE_TYPE_GROUND_TRUTH_TO_SCORE]);

  /**
   * Where a line meets `node`: the centre of the dot for `end` (nodePorts.js edgeEndpoints), or the
   * middle of the header's edge when the node has no such dot (a branch the Process no longer returns).
   */
  function portPoint(node, end, side) {
    const left = parseFloat(node.style.left) || 0;
    const top = parseFloat(node.style.top) || 0;
    const dot = findPortDot(node, end, side);
    if (dot) {
      const center = centerWithin(dot, node);
      return { x: left + center.x, y: top + center.y };
    }
    const headerHeight = node.querySelector('.workflow-node__header')?.offsetHeight || RUN_NODE_FALLBACK_HEIGHT;
    return { x: left + (side === 'right' ? node.offsetWidth : 0), y: top + headerHeight / 2 };
  }

  /** Whether a data connection reads a branch its Process is known not to return. */
  function missingBranch(edge, fromNode) {
    if (!fromNode?.classList.contains('workflow-node--process')) return false;
    const outputs = effectiveProcessOutputs({
      detected: fromNode.dataset.processOutputPorts,
      dfResults: fromNode.dataset.processDfResults || fromNode.dataset.processResults,
    });
    return outputs.source !== 'none' && !outputs.dynamic && !outputs.ports.includes(edge.fromPort || RESULT_PORT);
  }

  /** Build read-only edges from node fields: a selected ground truth, and where a saved Dataset came from. */
  function getDerivedDataFlowEdges() {
    const derived = [];
    const seen = new Set(connections.map((edge) => `${edge.type}:${edge.fromId}:${edge.toId}`));
    const add = (fromId, toId, type, extra = {}) => {
      if (!fromId || !toId || !getNodeById(fromId) || !getNodeById(toId)) return;
      const key = `${type}:${fromId}:${toId}`;
      if (seen.has(key)) return;
      seen.add(key);
      derived.push({ fromId, toId, type, derived: true, ...extra });
    };

    let state = null;
    nodesLayer.querySelectorAll('.workflow-node--dataset').forEach((datasetNode) => {
      const savedFrom = readSavedFrom(datasetNode.dataset.savedFrom);
      if (!savedFrom?.nodeId || !getNodeById(savedFrom.nodeId)) return;
      state ??= liveInputState();
      add(savedFrom.nodeId, datasetNode.dataset.nodeId, EDGE_TYPE_SAVED_FROM, { label: savedFromLabel(state, savedFrom) });
    });
    nodesLayer.querySelectorAll('.workflow-node--score').forEach((scoreNode) => {
      add(
        String(scoreNode.dataset.scoreGroundTruthId || '').trim(),
        String(scoreNode.dataset.nodeId || '').trim(),
        EDGE_TYPE_GROUND_TRUTH_TO_SCORE,
      );
    });
    return derived;
  }

  function syncNodeDependencyColors() {
    const nodeById = new Map(Array.from(nodesLayer.querySelectorAll('.workflow-node'))
      .map((node) => [node.dataset.nodeId, node]));
    nodeById.forEach((node) => {
      if (node.classList.contains('workflow-node--dataset')) {
        node.style.borderColor = nodeDisplayColor(node);
      } else if (node.classList.contains('workflow-node--prompt')) {
        node.style.borderColor = nodeDisplayColor(node);
      }
      if (!['sampler', 'process', 'run', 'score', 'promptReview'].includes(node.dataset.nodeType)) return;
      const { datasetIds, promptId } = dependencyColorSources(node, nodeById, connections);
      const dataColors = datasetIds.map((id) => nodeById.get(id))
        .filter((sourceNode) => sourceNode?.classList.contains('workflow-node--dataset'))
        .map((sourceNode) => nodeDisplayColor(sourceNode))
        .filter(Boolean);
      const promptNode = nodeById.get(promptId);
      const promptColor = promptNode?.classList.contains('workflow-node--prompt')
        ? nodeDisplayColor(promptNode)
        : '';
      const { borderColor, dataColor } = dependentNodeVisualColors(dataColors, promptColor);
      node.style.borderColor = borderColor;
      const progressBar = node.querySelector('.workflow-node__run-progress, .workflow-node__sample-progress, .workflow-node__score-progress, .workflow-node__review-progress, .workflow-node__process-progress');
      if (progressBar) progressBar.style.background = dataColor || '';
    });
  }

  /**
   * Draws the ports (nodePorts.js) of every node whose ports changed: what it reads, its outputs and
   * branches, its lineage dots. Returns whether any node was redrawn, which can change its height.
   */
  function refreshNodePorts() {
    const state = liveInputState();
    let changed = false;
    nodesLayer.querySelectorAll('.workflow-node').forEach((node) => {
      const ports = nodePorts(state, node.dataset.nodeId);
      if (!ports) return;
      const key = JSON.stringify(ports);
      if (drawnPorts.get(node) === key) return;
      drawnPorts.set(node, key);
      renderNodePorts(node, ports);
      changed = true;
    });
    return changed;
  }

  function updateEdges() {
    // A node added without a canvas change yet gets its ports before lines are drawn to them.
    if (Array.from(nodesLayer.children).some((el) => el.classList.contains('workflow-node') && !drawnPorts.has(el))) refreshNodePorts();
    const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    g.setAttribute('pointer-events', 'none');
    const nodeBoxes = collectNodeBoxes();
    const state = liveInputState();
    // Automatic dependency lines sit behind explicit, user-managed workflow edges.
    getDerivedDataFlowEdges().forEach((edge) => renderEdge(g, edge, -1, nodeBoxes, state));
    connections.forEach((edge, i) => renderEdge(g, edge, i, nodeBoxes, state));
    // The line being dragged (workflowPortDrag.js) has its own group and stays.
    edgesLayer.querySelector(':scope > g:not(.workflow-port-drag)')?.remove();
    edgesLayer.insertBefore(g, edgesLayer.querySelector(':scope > g.workflow-port-drag'));
    syncActiveEdges();
  }

  function getPromptDataFromNode(node) {
    if (!node) return null;
    let outputFormat = { returnShape: 'single', fields: [] };
    try {
      const raw = JSON.parse(node.dataset.promptOutputFormat || '[]');
      const fields = (Array.isArray(raw) ? raw : []).map((o) => ({ key: o.key || '', type: o.type || 'str', description: o.description ?? '', examples: o.examples || [], allowNone: o.allowNone === true, ...fieldAllowedValues(o) }));
      outputFormat = { returnShape: node.dataset.promptOutputReturnShape || 'single', fields };
    } catch (_) {}
    return {
      name: node.dataset.promptName || '',
      note: node.dataset.promptNote || '',
      text: node.dataset.promptText || '',
      outputFormat,
    };
  }

  function serializePromptToDiffText(data) {
    const lines = ['## Prompt', String(data.text || '').trim() || '(empty)', ''];
    lines.push('## Output schema');
    const of = data.outputFormat || {};
    lines.push('Return shape: ' + (of.returnShape || 'single'));
    const fields = of.fields || [];
    if (fields.length === 0) {
      lines.push('(no fields)');
    } else {
      fields.forEach((f) => {
        const ex = Array.isArray(f.examples) ? f.examples : [];
        const type = f.type || 'str';
        const allowNone = f.allowNone === true ? 'yes' : 'no';
        const exStr = ex.map((e) => {
          if (Array.isArray(e)) {
            return type === 'list_str'
              ? '[' + e.map((el) => '"' + String(el ?? '').replace(/"/g, '\\"') + '"').join(', ') + ']'
              : '[' + e.join(', ') + ']';
          }
          return type === 'str' ? '"' + String(e ?? '').replace(/"/g, '\\"') + '"' : String(e);
        }).join('; ');
        lines.push('Field: ' + (f.key || '').trim() + ' | ' + type + ' | ' + (f.description || '').trim() + ' | Allow None: ' + allowNone + ' | ' + exStr);
      });
    }
    return lines.join('\n');
  }

  /** Line-based LCS diff. Returns { type: 'remove'|'add'|'unchanged', line, oldNum?, newNum? }[]. */
  function lineDiff(oldText, newText) {
    const a = (oldText || '').split('\n');
    const b = (newText || '').split('\n');
    const m = a.length;
    const n = b.length;
    const dp = Array(m + 1).fill(null).map(() => Array(n + 1).fill(0));
    for (let i = 1; i <= m; i++) {
      for (let j = 1; j <= n; j++) {
        dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
      }
    }
    const result = [];
    let i = m;
    let j = n;
    while (i > 0 || j > 0) {
      if (i > 0 && j > 0 && a[i - 1] === b[j - 1]) {
        result.unshift({ type: 'unchanged', line: a[i - 1], oldNum: i, newNum: j });
        i--;
        j--;
      } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
        result.unshift({ type: 'add', line: b[j - 1], newNum: j });
        j--;
      } else {
        result.unshift({ type: 'remove', line: a[i - 1], oldNum: i });
        i--;
      }
    }
    return result;
  }

  function openPromptDiffModal(fromData, toData, fromName, toName) {
    let bodyHtml;
    if (!fromData || !toData) {
      bodyHtml = '<p class="prompt-detail-placeholder">One or both nodes are missing. Cannot compare.</p>';
    } else {
      const oldText = serializePromptToDiffText(fromData);
      const newText = serializePromptToDiffText(toData);
      const diffLines = lineDiff(oldText, newText);
      bodyHtml = '<div class="prompt-diff-view"><table class="prompt-diff-table"><colgroup><col class="diff-col-old-num"><col class="diff-col-old-content"><col class="diff-col-new-num"><col class="diff-col-new-content"></colgroup><thead><tr><th colspan="2" class="diff-th-old">Before</th><th colspan="2" class="diff-th-new">After</th></tr></thead><tbody>' +
        diffLines.map((item) => {
          const cls = 'diff-line diff-' + item.type;
          const oldNum = item.type === 'add' ? '' : (item.oldNum || '');
          const newNum = item.type === 'remove' ? '' : (item.newNum || '');
          const lineEsc = escapeHtml(item.line || ' ');
          const oldCell = item.type === 'add' ? '<td class="diff-line-num diff-old-num"></td><td class="diff-line-content diff-old-content"></td>' : '<td class="diff-line-num diff-old-num">' + oldNum + '</td><td class="diff-line-content diff-old-content">' + lineEsc + '</td>';
          const newCell = item.type === 'remove' ? '<td class="diff-line-num diff-new-num"></td><td class="diff-line-content diff-new-content"></td>' : '<td class="diff-line-num diff-new-num">' + newNum + '</td><td class="diff-line-content diff-new-content">' + lineEsc + '</td>';
          return '<tr class="' + cls + '">' + oldCell + newCell + '</tr>';
        }).join('') +
        '</tbody></table></div>';
    }
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'edge-detail-title');
    overlay.innerHTML = `
      <div class="modal-panel modal-panel--edge-detail">
        <div class="modal-header">
          <h2 id="edge-detail-title" class="modal-title">${escapeHtml(fromName)} → ${escapeHtml(toName)}</h2>
          <button type="button" class="modal-close" aria-label="Close">×</button>
        </div>
        <div class="modal-body modal-body--diff">
          ${bodyHtml}
        </div>
      </div>
    `;
    overlay.querySelector('.modal-close').addEventListener('click', () => {
      overlay.remove();
      document.body.style.overflow = '';
    });
    document.body.style.overflow = 'hidden';
    document.body.appendChild(overlay);
  }

  function openEdgeDetailModal(edge) {
    const fromNode = getNodeById(edge.fromId);
    const toNode = getNodeById(edge.toId);
    const fromData = fromNode ? getPromptDataFromNode(fromNode) : null;
    const toData = toNode ? getPromptDataFromNode(toNode) : null;
    const fromName = (fromData && fromData.name.trim()) || 'Prompt';
    const toName = (toData && toData.name.trim()) || 'Prompt';
    openPromptDiffModal(fromData, toData, fromName, toName);
  }

  function openReviewToPromptEdgeDetailModal(edge) {
    const reviewNode = getNodeById(edge.fromId);
    const toNode = getNodeById(edge.toId);
    if (!reviewNode || !toNode) return;
    const scoreToReview = connections.find((c) => c.toId === reviewNode.dataset.nodeId && c.type === EDGE_TYPE_SCORE_TO_PROMPT_REVIEW);
    const scoreNode = scoreToReview ? getNodeById(scoreToReview.fromId) : null;
    const runEdge = scoreNode ? connections.find((c) => c.toId === scoreNode.dataset.nodeId && c.type === EDGE_TYPE_RUN_TO_SCORE) : null;
    const runNode = runEdge ? getNodeById(runEdge.fromId) : null;
    const promptEdge = runNode ? connections.find((c) => c.toId === runNode.dataset.nodeId && c.type === EDGE_TYPE_PROMPT_TO_RUN) : null;
    const sourcePromptNode = promptEdge ? getNodeById(promptEdge.fromId) : null;
    const fromData = sourcePromptNode ? getPromptDataFromNode(sourcePromptNode) : null;
    const toData = toNode ? getPromptDataFromNode(toNode) : null;
    const fromName = (fromData && fromData.name.trim()) || 'Prompt';
    const toName = (toData && toData.name.trim()) || 'Prompt';
    openPromptDiffModal(fromData, toData, fromName, toName);
  }

  function openDatasetEdgeDetailModal(edge) {
    const contentOf = (node) => (node ? datasetContentByNodeId.get(node.dataset.nodeId) || null : null);
    const nameOf = (node) => (node?.dataset.datasetName || node?.dataset.subsetName || '').trim() || 'Dataset';
    const fromNode = getNodeById(edge.fromId);
    const toNode = getNodeById(edge.toId);
    openDatasetDiffModal({
      before: contentOf(fromNode),
      after: contentOf(toNode),
      fromName: nameOf(fromNode),
      toName: nameOf(toNode),
    });
  }

  function onEdgesLayerClick(e) {
    const edgeGroup = e.target.closest?.('.workflow-edge--compare');
    if (!edgeGroup) return;
    const edge = connections[Number(edgeGroup.getAttribute('data-edge-index'))];
    if (!edge) return;
    e.preventDefault();
    e.stopPropagation();
    if (edge.type === EDGE_TYPE_PROMPT_TO_PROMPT) {
      openEdgeDetailModal(edge);
    } else if (edge.type === EDGE_TYPE_PROMPT_REVIEW_TO_PROMPT) {
      openReviewToPromptEdgeDetailModal(edge);
    } else if (edge.type === EDGE_TYPE_DATASET_TO_DATASET) {
      openDatasetEdgeDetailModal(edge);
    }
  }

  edgesLayer.addEventListener('click', onEdgesLayerClick);
  edgesLayer.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') onEdgesLayerClick(e);
  });

  function updateContentSize() {
    const nodes = nodesLayer.querySelectorAll('.workflow-node');
    const viewportW = scrollWrapper.clientWidth || 800;
    const viewportH = scrollWrapper.clientHeight || 600;
    const minW = Math.max(viewportW, MIN_CANVAS_WIDTH);
    const minH = Math.max(viewportH, MIN_CANVAS_HEIGHT);
    let maxRight = 0;
    let maxBottom = 0;
    nodes.forEach((n) => {
      const left = parseFloat(n.style.left) || 0;
      const top = parseFloat(n.style.top) || 0;
      maxRight = Math.max(maxRight, left + (n.offsetWidth || 0));
      maxBottom = Math.max(maxBottom, top + (n.offsetHeight || 0));
    });
    const width = Math.max(minW, maxRight + MIN_CONTENT_PADDING);
    const height = Math.max(minH, maxBottom + MIN_CONTENT_PADDING);
    contentInner.style.width = `${width}px`;
    contentInner.style.height = `${height}px`;
    nodesLayer.style.width = `${width}px`;
    nodesLayer.style.minHeight = `${height}px`;
    scaleWrapper.style.width = `${width}px`;
    scaleWrapper.style.height = `${height}px`;
    zoomOuter.style.width = `${width * zoomLevel}px`;
    zoomOuter.style.height = `${height * zoomLevel}px`;
  }

  function clampCanvasPosition(value) {
    const normalized = Number(value);
    if (!Number.isFinite(normalized)) return 0;
    return Math.max(0, normalized);
  }

  function setNodeCanvasPosition(node, left, top) {
    if (!node) return;
    node.style.left = `${clampCanvasPosition(left)}px`;
    node.style.top = `${clampCanvasPosition(top)}px`;
  }

  function markNodeAsAgentCreated(node) {
    if (!node) return;
    node.dataset.nodeOrigin = 'agent';
    node.classList.add('workflow-node--agent-created');
  }

  function escapeRegex(value) {
    return String(value == null ? '' : value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  const {
    isPromptNameAlreadyUsed,
    isDatasetNameAlreadyUsed,
    findUniqueDatasetExportName,
    isSamplerNameAlreadyUsedForSource,
    getNextDefaultSamplerName,
    findUniqueSamplerName,
    isRunNameAlreadyUsedForPromptNodeId,
    isReviewNameAlreadyUsedForScoreNodeId,
    findUniqueReviewName,
    findUniquePromptName,
    findUniqueWorkingDatasetName,
    findNextWorkingDatasetVersionName,
  } = createWorkflowCanvasNames({
    nodesLayer,
    getNodeList,
    getConnections: () => connections,
    getNodeById,
    EDGE_TYPE_PROMPT_TO_RUN,
    EDGE_TYPE_SCORE_TO_PROMPT_REVIEW,
  });

  const {
    createPromptNode,
    createDatasetNode,
    createSamplerNode,
    createRunNode,
    createScoreNode,
    createPromptReviewNode,
    createProcessNode,
  } = createWorkflowNodeFactories({
    generateNodeId,
    allocateNodePosition,
    setNodeCanvasPosition,
    scrollWrapper,
    nodesLayer,
    getZoomLevel: () => zoomLevel,
    clientToCanvasPoint,
    updateContentSize,
    updateEdges,
    emitCanvasChanged: () => document.dispatchEvent(new CustomEvent('workflow:canvas-changed')),
    showNodeContextMenu,
    handleWorkflowNodeDeleteClick,
    removeConnectionsInvolvingNodeId,
    getNodeById,
    getConnections: () => connections,
    datasetContentByNodeId,
    readRunInputSource,
    writeRunInputSource,
    readRunInput,
    readRunInputTable,
    describeSource,
    readProcessInputRows,
    revealNode,
    readSourceOutput,
    readStepInputStatus,
    sourceColor,
    readProcessPrimarySource,
    writeProcessPrimarySource,
    readProcessInputBindings,
    readProcessInputAliases,
    writeProcessInputs,
    openPromptDetailModal,
    openRunDetailModal,
    startRunNode: (options) => startRunNode(options),
    runToHere: (nodeId, options) => runToHere(nodeId, options),
    loadStaleRecord: (nodeId) => loadStaleRecord(nodeId),
    runScoreNode: (nodeId, options) => runScoreNode(nodeId, options),
    resumeReviewNode: (nodeId) => resumeReviewNode(nodeId),
    applyReviewSuggestions: (options) => applyReviewSuggestions(options),
    openSamplerDetailModal,
    openDatasetDetailModal,
    openScoreDetailModal,
    openReviewDetailModal,
    openProcessDetailModal,
    runProcessNode: (nodeId, options) => runProcessNode(nodeId, options),
    showAlert,
    escapeHtml,
    extractInputFields,
    deriveOutputFields,
    formatResultOutputColumnLabel,
    buildReviewComparisonRows,
    getEvaluationPayload,
    loadEvaluationRecord,
    resolveRunCredentialId,
    resolveReviewCredentialId,
    askNodeSettings: (node) => askNodeSettings(node),
    runReviewStart,
    DATASET_BORDER_COLORS,
    normalizeDatasetColorIndex,
    chooseAutomaticNodeColorIndex,
    hasSampledDatasets,
    registerPendingRun,
    unregisterPendingRun,
    pendingRuns,
    getHistoryForNode,
    isContentLocked,
    pendingReviews,
    pendingReviewNodeIds,
    registerPendingReview,
    unregisterPendingReview,
    RUN_API_BASE,
    NEW_NODE_OFFSET,
    isPromptNameAlreadyUsed,
    isRunNameAlreadyUsedForPrompt: isRunNameAlreadyUsedForPromptNodeId,
    toggleNodeSelection,
    isNodeSelected,
    clearSelection,
    getSelectedNodeIds,
  });

  const {
    addPromptNode,
    startRunNode,
    addScoreNode,
    updateScoreNode,
    updateScoreRowSelection,
    addPromptReviewNode,
    createAndRunReviewNode,
    resumeReviewNode,
    optimizeSuggestion,
    verifyReviewSuggestions,
    acceptReviewSuggestions,
    applyReviewSuggestions,
    addDatasetNode,
    addSamplerNode,
    importPubmedDataset,
    importClinicaltrialsDataset,
    importPreprintDataset,
    importChemblDataset,
  } = createWorkflowCanvasRuntime({
    extractInputFields,
    deriveOutputFields,
    getNextRowIndex,
    mergeResumeResults,
    embedInputRow,
    processApiResults,
    countCompletedInputRows,
    markEmptyOutputAsError,
    parseScoreMappingBundle,
    serializeScoreMappingBundle,
    flattenScoreRules,
    runReviewStart,
    DATASET_BORDER_COLORS,
    RUN_API_BASE,
    NEW_NODE_OFFSET,
    getNodeById,
    getConnections: () => connections,
    datasetContentByNodeId,
    readRunInputSource,
    readRunInput,
    readRunInputTable,
    readSourceOutput,
    readStepInputStatus,
    sourceColor,
    readProcessPrimarySource,
    writeProcessPrimarySource,
    readProcessInputBindings,
    readProcessInputAliases,
    createPromptNode,
    createScoreNode,
    createDatasetNode,
    createSamplerNode,
    createPromptReviewNode,
    updateContentSize,
    updateEdges,
    syncScoreNodeProgressFromUpstreamRun,
    setRunNodeProgress,
    setReviewNodeProgress,
    registerPendingRun,
    pendingRuns,
    pendingRunHistoryRecords,
    getHistorySession: () => historySession?.projectId && canvasHistoryVersion === 1 ? historySession : null,
    getCanvasState,
    reconcileHistory,
    reconcileRunHistory,
    resolveRunCredentialId,
    resolveReviewCredentialId,
    askNodeSettings: (node) => askNodeSettings(node),
    pendingReviewNodeIds,
    pendingReviews,
    registerPendingReview,
    findUniquePromptName,
    isPromptNameAlreadyUsed,
    getPromptDataFromNode,
    findUniqueWorkingDatasetName,
    isDatasetNameAlreadyUsed,
    isSamplerNameAlreadyUsedForSource,
    getNextDefaultSamplerName,
    findUniqueSamplerName,
    findUniqueReviewName,
    buildReviewComparisonRows,
    getEvaluationPayload,
    loadEvaluationRecord,
    escapeRegex,
    markNodeAsAgentCreated,
    setNodeCanvasPosition,
    emitCanvasChanged: () => document.dispatchEvent(new CustomEvent('workflow:canvas-changed')),
    emitRunResultsUpdated: (detail) => document.dispatchEvent(new CustomEvent('workflow:run-results-updated', { detail })),
    emitSaveReviewResult: (detail) => document.dispatchEvent(new CustomEvent('workflow:save-review-result', { detail })),
  });

  const canvasControlsStack = document.createElement('div');
  canvasControlsStack.className = 'workflow-canvas__controls-stack';

  // The panel toggles sit in the top bar (topBar.js places them: left of the window controls on
  // desktop, left of the account avatar on web) but live here, beside the panels they control.
  const panelToggles = document.createElement('div');
  panelToggles.className = 'top-bar-panel-toggles';
  panelToggles.hidden = true;
  panelToggles.innerHTML = `
    <button type="button" class="top-bar-panel-toggle" aria-controls="workspace-pipeline"><span class="top-bar-panel-toggle__icon" aria-hidden="true"></span></button>
    <button type="button" class="top-bar-panel-toggle" aria-controls="workspace-agent"><span class="top-bar-panel-toggle__icon" aria-hidden="true"></span></button>
  `;
  const [currentPipelineBtn, agentAssistantBtn] = panelToggles.querySelectorAll('.top-bar-panel-toggle');
  const [pipelineToggleIcon, agentToggleIcon] = panelToggles.querySelectorAll('.top-bar-panel-toggle__icon');
  // Desktop uses window-layout icons whose panel region fills in while open (syncPanelButtons).
  // Web keeps one bottom-dock and one Agent chat icon; an open panel's button is drawn pressed
  // (.top-bar--web .is-open, topBar.css).
  if (!isElectron) {
    pipelineToggleIcon.replaceChildren(iconBottomPanel(18));
    agentToggleIcon.replaceChildren(iconAgentAssistant(18));
  }
  // Uncaught errors land in the bottom panel's Log tab (desktop); this keeps them noticeable
  // while that panel is collapsed or showing another tab.
  const panelErrorBadge = document.createElement('span');
  panelErrorBadge.className = 'top-bar-panel-toggle__badge';
  panelErrorBadge.hidden = true;
  currentPipelineBtn.appendChild(panelErrorBadge);
  currentPipelineBtn.addEventListener('click', () => workspacePanels.toggle('pipeline'));
  agentAssistantBtn.addEventListener('click', () => workspacePanels.toggle('agent'));
  let panelProjectPath = '';
  let agentMountGeneration = 0;
  let pendingAgentMount = false;
  const agentHistoryDeletionPreviews = new Map();
  function getAgentPipelineSelections() {
    const current = workspacePanels.pipelineHost.querySelector('.pipeline-overview-overlay');
    if (current?.getPipelineSelections) return current.getPipelineSelections().map((item) => ({ ...item, source: 'panel' }));
    return detectPipelines(getCanvasState()).map((pipeline, index) => ({
      name: pipeline.name, nameKey: pipeline.nameKey,
      id: String(pipeline?.id || `pipeline-index-${index}`),
      index,
      route: buildSelectedRoute(pipeline, new Map()),
      nodeIds: [...new Set((pipeline.steps || []).flatMap((step) => [step.processNodeId,
        ...(step.versions || []).flatMap((version) => version.runNodeIds || [])]).filter(Boolean))],
      source: 'default',
    }));
  }
  /** The canvas as the Agent's tools see it: the built-in Agent panel and the Local Agent Bridge share it. */
  function agentWorkspace() {
    return {
        hasProject: () => Boolean(getCurrentProjectPath()),
        projectStorage: isElectron ? 'file' : 'server',
        getCurrentProjectPath,
        createProject: (request) => (agentProjectCreator
          ? agentProjectCreator(request)
          : Promise.resolve({ status: 'failed', error: 'Creating a project is not available here.' })),
        getCanvasState,
        inspectNode,
        // run_to runs through here, so the Agent's runs are in Executions too.
        runPlanned: (nodeId, options) => runPlanned(nodeId, { ...options, source: 'agent' }),
        getScoreComparisonRows,
        getEvaluationPayload,
        // What Save to workspace in the Evaluate window saves: the table of its displayed History record.
        getScoreSaveTable: async (nodeId) => {
          const record = await loadEvaluationRecord(nodeId);
          const results = record?.results || {};
          const table = results.table || (results.scoreMatchResult ? buildCodeMatchTableData(results.scoreMatchResult) : null);
          return table ? { headers: table.headers, rows: table.rows, recordId: record.id,
            stale: record.id !== getNodeById(nodeId)?.dataset.historyRecordId } : null;
        },
        getSelectedNodeIds: () => [...selectedNodeIds],
        getPipelineSelections: getAgentPipelineSelections,
        renamePipeline: (pipelineId, name) => {
          const pipeline = detectPipelines(getCanvasState()).find(item => item.id === pipelineId);
          if (!pipeline) throw new Error('That Pipeline is no longer on the canvas.');
          return renamePipeline(pipeline.nameKey, name);
        },
        getAssetProjectId: getCurrentProjectId,
        extractInputFields,
        applyCanvasState: applyAgentCanvasState,
        getContentLocks: getContentLocksForCanvas,
        previewHistorySelection: planHistorySelectionForCanvas,
        applyHistorySelection: async (recordId) => {
          const plan = await planHistorySelectionForCanvas(recordId);
          applyAgentCanvasState(plan.state, { highlightNodeIds: plan.changedNodeIds });
          return plan;
        },
        previewHistoryDeletion: async (recordId) => {
          const session = historySession;
          if (!session?.projectId || canvasHistoryVersion !== 1) throw new Error('History is not available for this project.');
          const plan = await session.planDelete(recordId, getCanvasState(), { runningNodeIds: [...pendingRuns.keys(), ...pendingProcesses, ...pendingScoreMatches] });
          agentHistoryDeletionPreviews.set(recordId, { projectId: session.projectId, ids: plan.ids });
          return plan;
        },
        applyHistoryDeletion: async (recordId) => {
          const session = historySession;
          const preview = agentHistoryDeletionPreviews.get(recordId);
          if (!session?.projectId || !preview || preview.projectId !== session.projectId) throw new Error('Preview this history deletion again.');
          const plan = await session.delete(recordId, getCanvasState(), { runningNodeIds: [...pendingRuns.keys(), ...pendingProcesses, ...pendingScoreMatches] }, preview.ids);
          agentHistoryDeletionPreviews.delete(recordId);
          document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
          return plan;
        },
        highlightNodes: highlightPipelineNodes,
        startRunNode,
        stopRunNode,
        runProcessNode,
        runScoreNode,
        createAndRunReviewNode,
        resumeReviewNode,
        optimizeSuggestion,
        stopNodeTask,
        getNodeTaskIdentity: (nodeId) => nodeExecutionIdentity(nodeId) || (pendingRuns.get(nodeId) ? `run:${pendingRuns.get(nodeId)}`
          : pendingReviews.get(nodeId) ? `review:${pendingReviews.get(nodeId)}` : null),
        stopReviewNode,
        verifyReviewSuggestions,
    };
  }
  // Local Agent Bridge (desktop only): local coding agents call the Agent's tools on this canvas
  // (docs/design/LOCAL_AGENT_BRIDGE_DESIGN.md). Off until the user enables it in Settings > External agent.
  if (isElectron) installAgentBridge(agentWorkspace);
  function mountAgentPanel() {
    if (pendingAgentMount || workspacePanels.agentHost.querySelector('.agent-window-overlay')) return;
    pendingAgentMount = true;
    const generation = agentMountGeneration;
    openAgentWindowModal({
      projectPath: getCurrentProjectPath(),
      host: workspacePanels.agentHost,
      onClose: () => { workspacePanels.collapse('agent'); agentAssistantBtn.focus(); },
      isCurrent: () => generation === agentMountGeneration,
      workspace: agentWorkspace(),
    }).catch((error) => {
      if (generation === agentMountGeneration) {
        showAlert(error?.message || 'Could not open Agent Assistant.', { title: 'Agent Assistant' });
      }
    }).finally(() => {
      if (generation === agentMountGeneration) pendingAgentMount = false;
    });
  }

  /**
   * Call after the open project changes, so the docks show its pipelines and chats. Both platforms
   * also show the docks without a project; those Agent chats are stored apart from every project.
   * @param {{adoptAgentConversationId?: string}} [options] set when the Agent's create_project made
   *   this project: that chat moves into it and its turn carries on, instead of the dock being remounted
   * @returns {Promise<void>|undefined} the move, when there is one
   */
  function syncProjectPanels({ adoptAgentConversationId = '' } = {}) {
    const projectPath = String(getCurrentProjectPath() || '');
    panelToggles.hidden = false;
    let adoption;
    if (projectPath !== panelProjectPath) {
      const agentOverlay = workspacePanels.agentHost.querySelector('.agent-window-overlay');
      if (adoptAgentConversationId && !panelProjectPath && agentOverlay?.adoptProject) {
        adoption = agentOverlay.adoptProject(projectPath, adoptAgentConversationId);
      } else {
        agentMountGeneration += 1;
        pendingAgentMount = false;
        agentOverlay?.destroyAgentWindow?.();
      }
      panelProjectPath = projectPath;
      workspacePanels.pipelineHost.querySelector('.pipeline-overview-overlay')?.destroyPipelineOverview?.();
      if (!isElectron) workspacePanels.show('agent');
    }
    workspacePanels.setEnabled(true);
    return adoption;
  }

  // Set by renderer.js, which owns the open project: makes a project for the Agent's create_project.
  let agentProjectCreator = null;
  function setAgentProjectCreator(creator) {
    agentProjectCreator = creator;
  }

  const zoomToolbar = document.createElement('div');
  zoomToolbar.className = 'workflow-canvas__zoom-toolbar';
  zoomToolbar.setAttribute('role', 'toolbar');
  zoomToolbar.setAttribute('aria-label', 'Canvas zoom');
  zoomToolbar.innerHTML = `
    <button type="button" class="workflow-canvas__zoom-btn" data-zoom="out" aria-label="Zoom out"><span class="workflow-canvas__zoom-btn-symbol">−</span></button>
    <span class="workflow-canvas__zoom-label" aria-live="polite">100%</span>
    <button type="button" class="workflow-canvas__zoom-btn" data-zoom="in" aria-label="Zoom in"><span class="workflow-canvas__zoom-btn-symbol">+</span></button>
  `;
  const zoomLabelEl = zoomToolbar.querySelector('.workflow-canvas__zoom-label');
  function updateZoomLabel() {
    zoomLabelEl.textContent = Math.round(zoomLevel * 100) + '%';
  }
  function changeZoomLevel(value) {
    const next = normalizeZoomLevel(value);
    if (next === zoomLevel) return;
    zoomLevel = next;
    applyZoom();
    updateContentSize();
    updateZoomLabel();
    document.dispatchEvent(new CustomEvent('workflow:viewport-changed'));
  }
  zoomToolbar.querySelector('[data-zoom="out"]').addEventListener('click', () => {
    changeZoomLevel(zoomLevel - ZOOM_STEP);
  });
  zoomToolbar.querySelector('[data-zoom="in"]').addEventListener('click', () => {
    changeZoomLevel(zoomLevel + ZOOM_STEP);
  });

  canvasControlsStack.appendChild(zoomToolbar);
  canvas.appendChild(canvasControlsStack);

  scrollWrapper.addEventListener('wheel', (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const delta = e.deltaY > 0 ? -ZOOM_STEP : ZOOM_STEP;
    changeZoomLevel(zoomLevel + delta);
  }, { passive: false });

  requestAnimationFrame(() => {
    applyZoom();
    updateContentSize();
    updateZoomLabel();
  });

  function removeConnectionsInvolvingNodeId(id) {
    connections = connections.filter((c) => c.fromId !== id && c.toId !== id);
  }

  async function copyTextToClipboard(text) {
    const s = String(text ?? '');
    if (!s) return false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(s);
        return true;
      }
    } catch (_) {}
    try {
      const ta = document.createElement('textarea');
      ta.value = s;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch (_) {
      return false;
    }
  }

  /**
   * The node's right-click menu. `port` (a Process branch, from clicking its label) shows only the
   * items that start a step on that branch.
   */
  /**
   * A node's right-click menu. With `port`, only what can be started on that output: a Process
   * branch's menu, or the menu shown when a line from the output is let go over empty canvas; `at`
   * is then where the new node goes (canvas coordinates).
   */
  function showNodeContextMenu(clientX, clientY, node, { port, inputPort, at, onClose } = {}) {
    closeNodeContextMenu?.();
    const existing = document.querySelector('.workflow-node-context-menu');
    if (existing) existing.remove();

    const isDataset = node.dataset.nodeType === 'dataset';
    const isSampler = node.dataset.nodeType === 'sampler';
    const isRun = node.dataset.nodeType === 'run';
    const isScore = node.dataset.nodeType === 'score';
    const isPromptReview = node.dataset.nodeType === 'promptReview';
    const isProcess = node.dataset.nodeType === 'process';
    const isPortMenu = port !== undefined || inputPort !== undefined;
    const menu = document.createElement('div');
    menu.className = 'workflow-node-context-menu';
    menu.setAttribute('role', 'menu');
    // New nodes on this node's output (outputMenu.js), offered before it has a result where they can run later.
    const menuState = getCanvasState();
    const outputItems = inputPort !== undefined ? inputMenuItems(menuState, node.dataset.nodeId, inputPort)
      : outputMenuItems(menuState, node.dataset.nodeId, port !== undefined ? { port } : {});
    const stepItemsHtml = outputItems.map((item) => `<button type="button" class="workflow-node-context-item" data-action="${item.action}" data-port="${escapeHtml(item.source.port)}" data-create-type="${item.createType || ''}" title="${escapeAttr(item.disabledReason || '')}" role="menuitem" ${item.disabled ? 'disabled' : ''}>${escapeHtml(item.label)}</button>`).join('');
    if (isPortMenu && !outputItems.length) {
      onClose?.();
      return null;
    }
    const menuGroup = (label, items) => items.trim() ? `
      <div class="workflow-node-context-group" role="group" aria-label="${label}">
        <div class="workflow-node-context-group-title" aria-hidden="true">${label}</div>
        ${items}
      </div>` : '';
    const nextStepItems = stepItemsHtml;
    let manageItems = '';
    if (!isPortMenu && isRun) {
      manageItems = '<button type="button" class="workflow-node-context-item" data-action="edit-run-name" role="menuitem">Edit name</button>';
    } else if (!isPortMenu && isScore) {
      manageItems = '<button type="button" class="workflow-node-context-item" data-action="edit-score-name" role="menuitem">Edit name</button>';
    } else if (!isPortMenu && isPromptReview) {
      manageItems = '<button type="button" class="workflow-node-context-item" data-action="edit-review-name" role="menuitem">Edit name</button>';
    } else if (!isPortMenu && isDataset) {
      manageItems = `
        <button type="button" class="workflow-node-context-item" data-action="duplicate-working-dataset" role="menuitem">Duplicate this dataset</button>
        <button type="button" class="workflow-node-context-item" data-action="edit-dataset-name-description" role="menuitem">Edit name & description</button>
      `;
    } else if (!isPortMenu && isSampler) {
      manageItems = '<button type="button" class="workflow-node-context-item" data-action="edit-sampler-name" role="menuitem">Edit name</button>';
    } else if (!isPortMenu && isProcess) {
      manageItems = `
        <button type="button" class="workflow-node-context-item" data-action="duplicate-process" role="menuitem">Duplicate this process</button>
        <button type="button" class="workflow-node-context-item" data-action="edit-process-name" role="menuitem">Edit name</button>
      `;
    } else if (!isPortMenu) {
      manageItems = `
        <button type="button" class="workflow-node-context-item" data-action="duplicate" role="menuitem">Duplicate this prompt</button>
        <button type="button" class="workflow-node-context-item" data-action="edit-name-description" role="menuitem">Edit name & description</button>
      `;
    }

    if (!isPortMenu && (isDataset || node.dataset.nodeType === 'prompt')) {
      manageItems += '<button type="button" class="workflow-node-context-item" data-action="change-color" role="menuitem">Change color</button>';
    }
    if (!isPortMenu) {
      manageItems += '<button type="button" class="workflow-node-context-item" data-action="copy-name" role="menuitem">Copy name</button>';
    }
    let runItems = '';
    if (!isPortMenu && (isRun || isProcess)) {
      runItems = runMenuItems(getCanvasState(), node.dataset.nodeId, { isLocked: isTaskLocked })
        .map(({ action, label, blocked }) => `<button type="button" class="workflow-node-context-item" data-action="${action}" role="menuitem"${blocked ? ` disabled title="${escapeAttr(blocked)}"` : ''}>${label}</button>`).join('');
    }
    menu.innerHTML = menuGroup('Run', runItems) + menuGroup(inputPort !== undefined ? 'Create input' : 'Next steps', nextStepItems) + menuGroup('Manage node', manageItems);
    /** The output an output item starts from. */
    const outputSource = (button) => ({ nodeId: node.dataset.nodeId, port: button.dataset.port || RESULT_PORT, kind: isRun ? 'run' : isProcess ? 'process' : 'dataset' });

    function duplicateNode(isNewVersion = false) {
      const left = parseFloat(node.style.left) || 0;
      const top = parseFloat(node.style.top) || 0;
      const width = node.offsetWidth || 280;
      const height = node.offsetHeight || 80;
      let outputFormat = { returnShape: 'single', fields: [] };
      try {
        const raw = JSON.parse(node.dataset.promptOutputFormat || '[]');
        const fields = (Array.isArray(raw) ? raw : []).map((o) => ({ key: o.key || '', type: o.type || 'str', description: o.description ?? '', examples: o.examples || [], allowNone: o.allowNone === true, ...fieldAllowedValues(o) }));
        outputFormat = { returnShape: node.dataset.promptOutputReturnShape || 'single', fields };
      } catch (_) {}
      const uniqueName = findUniquePromptName(node.dataset.promptName || '', isNewVersion);
      const newNode = createPromptNode({
        name: uniqueName,
        note: node.dataset.promptNote || '',
        text: node.dataset.promptText || '',
        outputFormat,
        ...(isNewVersion ? { avoidColor: nodeBaseColor(node) } : {
          colorIndex: normalizeDatasetColorIndex(node.dataset.promptColorIndex),
          color: normalizeNodeColor(node.dataset.nodeColor),
        }),
        left: isNewVersion ? left + width + NEW_NODE_OFFSET : left,
        top: isNewVersion ? top : top + height + NEW_NODE_OFFSET,
      });
      updateContentSize();
      document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
      return newNode;
    }

    const actions = {
      'change-color': () => {
        openNodeColorPicker({
          color: nodeBaseColor(node),
          onReset: () => {
            if (getNodeById(node.dataset.nodeId) !== node) return;
            if (node.dataset.nodeColor) {
              delete node.dataset.nodeColor;
              document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
            }
            return nodeBaseColor(node);
          },
          onApply: (color) => {
            if (getNodeById(node.dataset.nodeId) !== node) return;
            if (nodeBaseColor(node) === color) return;
            node.dataset.nodeColor = color;
            document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
          },
        });
      },
      'create-input': async (button) => {
        const dfCode = button.dataset.createType === 'process' ? buildDefaultProcessCode([]) : '';
        const codeHash = dfCode ? await codeHashOf(dfCode) : '';
        // Check before creating anything: stale menus must not leave an unattached node behind.
        const current = getCanvasState();
        const choice = inputMenuItems(current, node.dataset.nodeId, inputPort)
          .find(item => item.createType === button.dataset.createType);
        if (!choice || choice.disabled) throw new Error(choice?.disabledReason || 'This input is no longer available.');
        let created;
        if (choice.createType === 'dataset') created = getNodeById(addDatasetNode({ name: 'Dataset', headers: [], rows: [] }).nodeId);
        else if (choice.createType === 'prompt') created = getNodeById(addPromptNode({ name: 'Prompt', text: '' }).nodeId);
        else if (choice.createType === 'run') created = newRunNode();
        else {
          created = createProcessNode({ title: 'Process', dfCode,
            outputPorts: { ports: [RESULT_PORT], dynamic: false, error: '', codeHash } });
        }
        const sourcePort = choice.createType === 'prompt' ? 'prompt' : RESULT_PORT;
        const connect = checkConnect(getCanvasState(), { nodeId: created.dataset.nodeId, portId: sourcePort }, { nodeId: node.dataset.nodeId, portId: inputPort });
        if (!connect.ok) throw new Error(connect.reason);
        if (at) {
          const headerHeight = created.querySelector('.workflow-node__header')?.offsetHeight || RUN_NODE_FALLBACK_HEIGHT;
          setNodeCanvasPosition(created, Math.max(0, at.x - (created.offsetWidth || 274)), Math.max(0, at.y - headerHeight / 2));
        }
        applyPortOps([connect.op]);
      },
      'save-results-to-workspace': () => {
        if (node.dataset.nodeType === 'run') saveRunOutputAsDataset(node.dataset.nodeId, { at });
      },
      'process-save-to-workspace': () => {
        if (node.dataset.nodeType === 'process') saveProcessOutputAsDatasets(node.dataset.nodeId, {
          branch: port !== undefined && port !== LINEAGE_PORT ? port : undefined, at,
        });
      },
      'save-to-workspace-and-score': () => {
        if (node.dataset.nodeType !== 'run') return;
        document.dispatchEvent(new CustomEvent('workflow:add-score-node', { detail: { runNodeId: node.dataset.nodeId, at } }));
      },
      'score-add-review': async () => {
        if (node.dataset.nodeType !== 'score') return;
        const scoreNode = node;
        const workingSets = Array.from(nodesLayer.querySelectorAll('.workflow-node--dataset')).map((n) => {
          const id = n.dataset.nodeId || '';
          const content = datasetContentByNodeId.get(id);
          const color = nodeDisplayColor(n);
          return {
            nodeId: id,
            name: (n.dataset.datasetName || n.dataset.subsetName || '').trim() || 'Dataset',
            headers: content?.headers ? content.headers.slice() : [],
            color,
          };
        });
        const runEdge = connections.find((c) => c.toId === scoreNode.dataset.nodeId && c.type === EDGE_TYPE_RUN_TO_SCORE);
        const runNode = runEdge ? getNodeById(runEdge.fromId) : null;
        const promptEdge = runNode ? connections.find((c) => c.toId === runNode.dataset.nodeId && c.type === EDGE_TYPE_PROMPT_TO_RUN) : null;
        const promptNode = promptEdge ? getNodeById(promptEdge.fromId) : null;
        function getRunResultColumns() {
          if (!runNode) return [];
          const cols = [];
          cols.push({ key: '#', label: '#' });
          let outputFields = [];
          try {
            const raw = runNode.dataset.runOutputFields || '[]';
            const arr = JSON.parse(raw);
            outputFields = Array.isArray(arr) ? arr : [];
          } catch (_) {}
          outputFields.forEach((f) => cols.push({ key: f.key || '', label: formatResultOutputColumnLabel((f.display || f.key || '').trim() || f.key || '—') }));
          const wsContent = readRunInputTable(runNode);
          const wsHeaders = (wsContent && wsContent.headers) ? wsContent.headers.slice() : [];
          cols.push({ key: '[#]', label: 'Input: #' });
          wsHeaders.forEach((h) => {
            const headerText = String(h ?? '').trim() || ' ';
            cols.push({ key: `[${headerText}]`, label: `Input: ${headerText}` });
          });
          return cols;
        }
        function getGroundTruthHeaders(wsNodeId) {
          const c = datasetContentByNodeId.get(wsNodeId || '');
          return (c && c.headers) ? c.headers.slice() : [];
        }
        function getRunResults() {
          if (!runNode) return { results: [], outputFields: [] };
          let results = [];
          let outputFields = [];
          try {
            results = JSON.parse(runNode.dataset.runResults || '[]');
            outputFields = JSON.parse(runNode.dataset.runOutputFields || '[]');
          } catch (_) {}
          return { results: Array.isArray(results) ? results : [], outputFields: Array.isArray(outputFields) ? outputFields : [] };
        }
        function getRunWorkingSetContent() {
          const c = readRunInputTable(runNode);
          return c ? { headers: (c.headers || []).slice(), rows: (c.rows || []).map((r) => r.slice()) } : { headers: [], rows: [] };
        }
        function getGroundTruthContent(wsNodeId) {
          const c = datasetContentByNodeId.get(wsNodeId || '');
          if (!c) return { headers: [], rows: [] };
          return { headers: (c.headers || []).slice(), rows: (c.rows || []).map((r) => r.slice()) };
        }
        async function getReviewPayload() {
          if (!promptNode || !runNode || !scoreNode) return null;
          const promptText = promptNode.dataset.promptText || '';
          if (!promptText.trim()) return null;
          let runResults = [];
          let outputFields = [];
          try {
            runResults = JSON.parse(runNode.dataset.runResults || '[]');
            outputFields = JSON.parse(runNode.dataset.runOutputFields || '[]');
          } catch (_) {}
          let output_schema = null;
          try {
            const raw = JSON.parse(promptNode.dataset.promptOutputFormat || '[]');
            const fields = (Array.isArray(raw) ? raw : []).map((o) => ({
              key: o.key || '',
              type: o.type || 'str',
              description: o.description,
              allow_none: o.allowNone === true || o.allow_none === true,
              ...outputFieldLimits(o),
            })).filter((f) => (f.key || '').trim());
            if (fields.length > 0) {
              output_schema = {
                return_shape: promptNode.dataset.promptOutputReturnShape || 'single',
                fields,
              };
            }
          } catch (_) {}
          const comparison_rows = await buildReviewComparisonRows(scoreNode, runNode, datasetContentByNodeId, promptText, readRunInputTable(runNode));
          return {
            prompt: promptText,
            run_results: runResults,
            output_fields: outputFields,
            output_schema,
            comparison_rows,
            // Same request as the Score window's Review button.
            review_method: (scoreNode.dataset.reviewMethod || '').trim() || undefined,
            score_mapping: scoreNode.dataset.scoreMapping || undefined,
            settings_overrides: reviewSettingsOverrides(scoreNode),
          };
        }
        const credentialId = await resolveReviewCredentialId(scoreNode);
        if (!credentialId) {
          void openNodeSettings(scoreNode, { prefill: true, intro: 'Choose the model this Evaluate\'s Optimize uses, then optimize again.' });
          return;
        }
        const started = await runReviewFromScore({
          scoreNodeId: scoreNode.dataset.nodeId,
          getReviewPayload,
          credentialId,
          at,
        });
        if (!started) {
          showAlert('Could not start Optimize. Open Evaluate detail and ensure the prompt has text, Run has results, and ground truth is selected.', { title: 'Optimize' });
        }
      },
      'add-sampler': () => {
        if (node.dataset.nodeType !== 'dataset') return;
        const sourceNodeId = node.dataset.nodeId || '';
        const left = (parseFloat(node.style.left) || 0) + (node.offsetWidth || 280) + NEW_NODE_OFFSET;
        const top = parseFloat(node.style.top) || 0;
        const newNode = createSamplerNode({
          name: 'Sample',
          notes: '',
          left,
          top,
          sourceNodeId,
          samplingType: 'without-replacement',
          sampleSizeType: 'ratio',
          sampleSize: 100,
        });
        if (newNode?.dataset?.nodeId) {
          placeNewNodeAt(newNode, at);
          connections.push({
            fromId: sourceNodeId,
            toId: newNode.dataset.nodeId,
            type: EDGE_TYPE_DATASET_TO_SAMPLER,
          });
          updateEdges();
        }
        updateContentSize();
        document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
      },
      'create-working-dataset': () => {
        const samplerNodeId = node.dataset.nodeId || '';
        document.dispatchEvent(new CustomEvent('workflow:add-dataset-node', { detail: { samplerNodeId, at } }));
      },
      'run-this-prompt': () => newRunNode({ promptNode: node, at }),
      'run-prompt-on-output': (button) => newRunNode({ inputSource: outputSource(button), at }),
      'run-to-here': () => { void runToHere(node.dataset.nodeId); },
      'run-this-step': () => { void runToHere(node.dataset.nodeId, { mode: 'only' }); },
      'resume-this-step': () => { void runToHere(node.dataset.nodeId, { mode: 'resume-node' }); },
      'restart-to-here': () => { void runToHere(node.dataset.nodeId, { mode: 'restart' }); },
      'stop-node-run': () => {
        const active = executionRecords.find(record => activeExecutions.has(record.id)
          && record.steps.some(step => step.nodeId === node.dataset.nodeId));
        if (active) activeExecutions.get(active.id).abort();
        else void stopNodeTask(node.dataset.nodeId).catch(error => showAppAlert(String(error?.message || error), 'Stop'));
      },
      'process-output': (button) => newProcessNode({ inputSource: outputSource(button), at }),
      // A duplicate is a standalone node: no connections are copied (same for Datasets and Processes).
      duplicate: () => {
        duplicateNode(false);
      },
      'new-version': () => {
        const newNode = duplicateNode(true);
        if (newNode) {
          placeNewNodeAt(newNode, at);
          connections.push({
            fromId: node.dataset.nodeId,
            toId: newNode.dataset.nodeId,
            type: EDGE_TYPE_PROMPT_TO_PROMPT,
          });
          updateEdges();
          document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
        }
      },
      'edit-name-description': () => {
        openEditPromptNameModal(node);
      },
      'edit-dataset-name-description': () => {
        openEditDatasetNameModal(node);
      },
      'edit-run-name': () => {
        if (node.dataset.nodeType !== 'run') return;
        openEditNodeNameModal(node, {
          modalTitle: 'Edit Generate name',
          fieldLabel: 'Generate name',
          placeholder: 'Generate',
          getCurrentName: () => generateDisplayName(node.dataset.runName || node.querySelector('.workflow-node__title')?.textContent),
          onSave: (name) => {
            node.dataset.runName = name;
            const titleEl = node.querySelector('.workflow-node__title');
            if (titleEl) titleEl.textContent = generateDisplayName(name);
          },
        });
      },
      'edit-score-name': () => {
        if (node.dataset.nodeType !== 'score') return;
        openEditNodeNameModal(node, {
          modalTitle: 'Edit Scorecard name',
          fieldLabel: 'Scorecard name',
          placeholder: 'Evaluate',
          getCurrentName: () => (node.querySelector('.workflow-node__title')?.textContent || '').trim() || 'Evaluate',
          onSave: (name) => {
            const titleEl = node.querySelector('.workflow-node__title');
            if (titleEl) titleEl.textContent = name;
          },
        });
      },
      'score-save-to-workspace': async () => {
        if (node.dataset.nodeType !== 'score') return;
        const scoreNode = node;
        const runEdge = connections.find((c) => c.toId === scoreNode.dataset.nodeId && c.type === EDGE_TYPE_RUN_TO_SCORE);
        const runNode = runEdge ? getNodeById(runEdge.fromId) : null;
        function getRunResults() {
          if (!runNode) return { results: [], outputFields: [] };
          let results = [];
          let outputFields = [];
          try {
            results = JSON.parse(runNode.dataset.runResults || '[]');
            outputFields = JSON.parse(runNode.dataset.runOutputFields || '[]');
          } catch (_) {}
          return { results: Array.isArray(results) ? results : [], outputFields: Array.isArray(outputFields) ? outputFields : [] };
        }
        function getRunWorkingSetContent() {
          const c = readRunInputTable(runNode);
          return c ? { headers: (c.headers || []).slice(), rows: (c.rows || []).map((r) => r.slice()) } : { headers: [], rows: [] };
        }
        function getGroundTruthContent(wsNodeId) {
          const c = datasetContentByNodeId.get(wsNodeId || '');
          if (!c) return { headers: [], rows: [] };
          return { headers: (c.headers || []).slice(), rows: (c.rows || []).map((r) => r.slice()) };
        }
        function getGroundTruthHeaders(wsNodeId) {
          const c = datasetContentByNodeId.get(wsNodeId || '');
          return (c && c.headers) ? c.headers.slice() : [];
        }
        function getRunResultColumns() {
          if (!runNode) return [];
          const cols = [];
          cols.push({ key: '#', label: '#' });
          let outputFields = [];
          try {
            const raw = runNode.dataset.runOutputFields || '[]';
            const arr = JSON.parse(raw);
            outputFields = Array.isArray(arr) ? arr : [];
          } catch (_) {}
          outputFields.forEach((f) => cols.push({ key: f.key || '', label: formatResultOutputColumnLabel((f.display || f.key || '').trim() || f.key || '—') }));
          const wsContent = readRunInputTable(runNode);
          const wsHeaders = (wsContent && wsContent.headers) ? wsContent.headers.slice() : [];
          cols.push({ key: '[#]', label: 'Input: #' });
          wsHeaders.forEach((h) => cols.push({ key: `[${h}]`, label: `Input: ${h}` }));
          return cols;
        }
        const payload = await getScoreExportData({
          node: scoreNode,
          getRunResults,
          getRunWorkingSetContent,
          getGroundTruthContent,
          getGroundTruthHeaders,
          getRunResultColumns,
        });
        if (!payload || !payload.headers || !payload.rows) return;
        document.dispatchEvent(new CustomEvent('workflow:score-export-to-workspace', { detail: {
          scoreNodeId: scoreNode.dataset.nodeId,
          scoreName: (scoreNode.querySelector('.workflow-node__title')?.textContent || '').trim(),
          headers: payload.headers, rows: payload.rows,
          at,
        } }));
      },
      'review-export': () => {
        if (node.dataset.nodeType !== 'promptReview') return;
        try {
          const raw = (node.dataset.reviewResult || '').trim();
          if (!raw) return;
          const data = JSON.parse(raw);
          const text = typeof data.workingText === 'string' ? data.workingText : (data.promptText || '');
          if (!text.trim()) return;
          document.dispatchEvent(new CustomEvent('workflow:add-prompt-from-review', {
            detail: { text, afterReviewNodeId: node.dataset.nodeId, at },
          }));
        } catch (_) {}
      },
      'edit-review-name': () => {
        if (node.dataset.nodeType !== 'promptReview') return;
        openEditNodeNameModal(node, {
          modalTitle: 'Edit Optimize name',
          fieldLabel: 'Optimize name',
          placeholder: 'Optimize',
          getCurrentName: () => (node.querySelector('.workflow-node__title')?.textContent || '').trim() || 'Optimize',
          onSave: (name) => {
            node.dataset.promptReviewName = name;
            const titleEl = node.querySelector('.workflow-node__title');
            if (titleEl) titleEl.textContent = name;
          },
        });
      },
      'edit-sampler-name': () => {
        if (node.dataset.nodeType !== 'sampler') return;
        openEditNodeNameModal(node, {
          modalTitle: 'Edit Sample name',
          fieldLabel: 'Sample name',
          placeholder: 'Sample',
          getCurrentName: () => (node.dataset.samplerName || node.querySelector('.workflow-node__title')?.textContent || '').trim() || 'Sample',
          onSave: (name) => {
            node.dataset.samplerName = name;
            const titleEl = node.querySelector('.workflow-node__title');
            if (titleEl) titleEl.textContent = name;
          },
        });
      },
      // Same code, no inputs and no results: a standalone copy, which is how locked code is changed (contentLocks.js).
      'duplicate-process': () => {
        if (node.dataset.nodeType !== 'process') return;
        const base = (node.dataset.processName || 'Process').replace(/\s*\(Copy \d+\)$/, '').trim() || 'Process';
        const usedNames = new Set(Array.from(nodesLayer.querySelectorAll('.workflow-node--process'))
          .map((item) => (item.dataset.processName || '').trim()));
        let copyNumber = 1;
        while (usedNames.has(`${base} (Copy ${copyNumber})`)) copyNumber += 1;
        createProcessNode({
          left: parseFloat(node.style.left) || 0,
          top: (parseFloat(node.style.top) || 0) + (node.offsetHeight || 80) + NEW_NODE_OFFSET,
          title: `${base} (Copy ${copyNumber})`,
          dfCode: resolveDataframeProcessCode({ dfCode: node.dataset.processDfCode, code: node.dataset.processCode }),
          outputPorts: node.dataset.processOutputPorts,
        });
        updateContentSize();
        document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
      },
      'edit-process-name': () => {
        if (node.dataset.nodeType !== 'process') return;
        openEditNodeNameModal(node, {
          modalTitle: 'Edit Process name',
          fieldLabel: 'Process name',
          placeholder: 'Process',
          getCurrentName: () => (node.dataset.processName || node.querySelector('.workflow-node__title')?.textContent || '').trim() || 'Process',
          onSave: (name) => {
            node.dataset.processName = name;
            const titleEl = node.querySelector('.workflow-node__title');
            if (titleEl) titleEl.textContent = name;
          },
        });
      },
      'duplicate-working-dataset': () => {
        const left = parseFloat(node.style.left) || 0;
        const top = parseFloat(node.style.top) || 0;
        const height = node.offsetHeight || 80;
        const currentName = (node.dataset.datasetName || node.dataset.subsetName || '').trim() || 'Dataset';
        const newName = findUniqueWorkingDatasetName(currentName, false);
        const content = datasetContentByNodeId.get(node.dataset.nodeId);
        const headers = content?.headers ? content.headers.slice() : [];
        const rows = content?.rows ? content.rows.map((r) => r.slice()) : [];
        const samplerNode = node.dataset.samplerNodeId ? getNodeById(node.dataset.samplerNodeId) : null;
        const notes = (node.dataset.datasetNote ?? node.dataset.subsetNote ?? '').trim() || formatSamplerDescription(samplerNode);
        // Standalone copy: no incoming connections, and not counted as the Sampler's output.
        createDatasetNode({
          name: newName,
          notes,
          left,
          top: top + height + NEW_NODE_OFFSET,
          headers,
          rows,
        });
        updateContentSize();
        document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
      },
      'add-version-of-dataset': () => {
        const left = parseFloat(node.style.left) || 0;
        const top = parseFloat(node.style.top) || 0;
        const width = node.offsetWidth || 280;
        const currentName = (node.dataset.datasetName || node.dataset.subsetName || '').trim() || 'Dataset';
        const versionName = findNextWorkingDatasetVersionName(currentName, node.dataset.nodeId);
        const content = datasetContentByNodeId.get(node.dataset.nodeId);
        const headers = content?.headers ? content.headers.slice() : [];
        const rows = content?.rows ? content.rows.map((r) => r.slice()) : [];
        const samplerNodeId = node.dataset.samplerNodeId || '';
        const samplerNode = samplerNodeId ? getNodeById(samplerNodeId) : null;
        const notes = (node.dataset.datasetNote ?? node.dataset.subsetNote ?? '').trim() || formatSamplerDescription(samplerNode);
        const newNode = createDatasetNode({
          name: versionName,
          notes,
          left: left + width + NEW_NODE_OFFSET,
          top,
          samplerNodeId,
          headers,
          rows,
          columnTypes: content?.columnTypes,
          // Shared row IDs let the version-edge diff line rows up across edits.
          rowIds: content?.rowIds,
        });
        placeNewNodeAt(newNode, at);
        if (newNode?.dataset?.nodeId) {
          connections.push({
            fromId: node.dataset.nodeId,
            toId: newNode.dataset.nodeId,
            type: EDGE_TYPE_DATASET_TO_DATASET,
          });
          updateEdges();
        }
        updateContentSize();
        document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
      },
      'copy-name': async () => {
        const titleEl = node.querySelector('.workflow-node__title');
        const rawName = (titleEl?.textContent || '').trim();
        const name = rawName.replace(/\s+/g, ' ').trim() || 'Node';
        const ok = await copyTextToClipboard(name);
        if (!ok) {
          showAlert('Could not copy to clipboard.', { title: 'Copy' });
        }
      },
    };

    const close = attachContextMenuDismissal(menu, { onClose: () => {
      if (closeNodeContextMenu === close) closeNodeContextMenu = null;
      onClose?.();
    } });
    closeNodeContextMenu = close;
    let actionPending = false;
    menu.querySelectorAll('.workflow-node-context-item').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (btn.disabled || actionPending) return;
        actionPending = true;
        const action = btn.getAttribute('data-action');
        try {
          if (actions[action]) await actions[action](btn);
        } catch (error) {
          showAlert(error?.message || 'Could not complete this action.', { title: 'Node action' });
        } finally {
          close();
        }
      });
    });

    document.body.appendChild(menu);
    const rect = menu.getBoundingClientRect();
    const padding = 8;
    let left = clientX;
    let top = clientY;
    if (left + rect.width + padding > window.innerWidth) left = window.innerWidth - rect.width - padding;
    if (top + rect.height + padding > window.innerHeight) top = window.innerHeight - rect.height - padding;
    if (left < padding) left = padding;
    if (top < padding) top = padding;
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;

    return close;
  }

  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = normalizeUnicodeDashesForDisplay(String(str ?? ''));
    return div.innerHTML;
  }

  /** escapeHtml for an attribute value, which ends at a double quote. */
  function escapeAttr(str) {
    return escapeHtml(str).replace(/"/g, '&quot;');
  }

  /**
   * Open modal to edit a node's display name only (Run, Score, Review, Sample).
   * @param {HTMLElement} node - The workflow node
   * @param {{ modalTitle: string, fieldLabel: string, placeholder: string, getCurrentName: () => string, onSave: (name: string) => void }} options
   */
  function openEditNodeNameModal(node, { modalTitle, fieldLabel, placeholder, getCurrentName, onSave }) {
    const currentName = getCurrentName();
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay modal-overlay--edit-node-name';
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'edit-node-name-title');
    overlay.innerHTML = `
      <div class="modal-panel modal-panel--edit-node-name">
        <div class="modal-header">
          <h2 id="edit-node-name-title" class="modal-title">${escapeHtml(modalTitle)}</h2>
          <button type="button" class="modal-close" aria-label="Close">×</button>
        </div>
        <div class="modal-body">
          <div class="dataset-meta-wrap prompt-meta-wrap">
            <div class="dataset-meta-field">
              <label class="dataset-meta-label" for="edit-node-name-input">${escapeHtml(fieldLabel)}</label>
              <input type="text" id="edit-node-name-input" class="dataset-meta-input" placeholder="${escapeHtml(placeholder)}" value="${escapeHtml(currentName)}" aria-label="${escapeHtml(fieldLabel)}" />
            </div>
          </div>
          <div class="prompt-form-error prompt-modal-error edit-node-name-error" role="alert" aria-live="polite" hidden></div>
          <div class="prompt-actions">
            <button type="button" class="btn btn-secondary edit-node-name-cancel">Cancel</button>
            <button type="button" class="btn btn-secondary edit-node-name-save">Save</button>
          </div>
        </div>
      </div>
    `;
    const nameInput = overlay.querySelector('#edit-node-name-input');
    const errorEl = overlay.querySelector('.edit-node-name-error');

    function close() {
      overlay.remove();
      document.body.style.overflow = '';
    }

    overlay.querySelector('.modal-close').addEventListener('click', close);
    overlay.querySelector('.edit-node-name-cancel').addEventListener('click', close);
    overlay.querySelector('.edit-node-name-save').addEventListener('click', () => {
      const name = (nameInput?.value ?? '').trim() || placeholder;
      if (!name) {
        if (errorEl) {
          errorEl.textContent = `Please enter a ${fieldLabel.toLowerCase()}.`;
          errorEl.hidden = false;
        }
        return;
      }
      onSave(name);
      close();
      document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
    });

    document.body.style.overflow = 'hidden';
    document.body.appendChild(overlay);
    nameInput?.focus();
  }

  /**
   * Open modal to edit prompt node name and description (same layout as Add prompt step 1).
   * @param {HTMLElement} node - The prompt workflow node
   */
  function openEditPromptNameModal(node) {
    const currentName = (node.dataset.promptName || '').trim() || '';
    const currentNote = (node.dataset.promptNote || '').trim() || '';
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay modal-overlay--edit-prompt-name';
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'edit-prompt-name-title');
    overlay.innerHTML = `
      <div class="modal-panel modal-panel--prompt modal-panel--edit-prompt-name" data-add-prompt-step="1">
        <div class="modal-header">
          <h2 id="edit-prompt-name-title" class="modal-title">Edit name & description</h2>
          <button type="button" class="modal-close" aria-label="Close">×</button>
        </div>
        <div class="modal-body">
          <div class="prompt-main">
            <div class="prompt-step prompt-step-1">
              <div class="dataset-meta-wrap prompt-meta-wrap">
                <div class="dataset-meta-field">
                  <label class="dataset-meta-label" for="edit-prompt-name-input">Prompt name</label>
                  <input type="text" id="edit-prompt-name-input" class="dataset-meta-input" placeholder="My prompt" value="${escapeHtml(currentName)}" />
                </div>
                <div class="dataset-meta-field">
                  <label class="dataset-meta-label" for="edit-prompt-note-input">Prompt description</label>
                  <textarea id="edit-prompt-note-input" class="dataset-meta-input dataset-meta-textarea" rows="3" placeholder="What it does">${escapeHtml(currentNote)}</textarea>
                </div>
              </div>
              <div class="prompt-form-error prompt-modal-error edit-prompt-name-error" role="alert" aria-live="polite" hidden></div>
              <div class="prompt-actions">
                <button type="button" class="btn btn-secondary edit-prompt-name-cancel">Cancel</button>
                <button type="button" class="btn btn-secondary edit-prompt-name-save">Save</button>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;
    const nameInput = overlay.querySelector('#edit-prompt-name-input');
    const noteInput = overlay.querySelector('#edit-prompt-note-input');
    const errorEl = overlay.querySelector('.edit-prompt-name-error');

    function close() {
      overlay.remove();
      document.body.style.overflow = '';
    }

    function showError(msg) {
      if (errorEl) {
        errorEl.textContent = msg;
        errorEl.hidden = false;
      }
    }

    function clearError() {
      if (errorEl) {
        errorEl.textContent = '';
        errorEl.hidden = true;
      }
    }

    overlay.querySelector('.modal-close').addEventListener('click', close);
    overlay.querySelector('.edit-prompt-name-cancel').addEventListener('click', close);
    overlay.querySelector('.edit-prompt-name-save').addEventListener('click', () => {
      const name = (nameInput?.value ?? '').trim();
      const note = (noteInput?.value ?? '').trim();
      if (!name) {
        showError('Please enter a prompt name.');
        return;
      }
      if (!note) {
        showError('Please enter a prompt description.');
        return;
      }
      if (isPromptNameAlreadyUsed(name, node.dataset.nodeId || undefined)) {
        showError('This prompt name is already used on the canvas. Please choose another.');
        return;
      }
      node.dataset.promptName = name;
      node.dataset.promptNote = note;
      const titleEl = node.querySelector('.workflow-node__title');
      if (titleEl) titleEl.textContent = name;
      const ariaLabel = node.getAttribute('aria-label');
      if (ariaLabel != null) node.setAttribute('aria-label', `Prompt node: ${name}`);
      let bodyEl = node.querySelector('.workflow-node__body');
      if (note) {
        if (!bodyEl) {
          bodyEl = document.createElement('div');
          bodyEl.className = 'workflow-node__body';
          node.classList.remove('workflow-node--no-body');
          node.appendChild(bodyEl);
        }
        bodyEl.innerHTML = `<span class="workflow-node__note">${escapeHtml(note)}</span>`;
      } else {
        if (bodyEl) bodyEl.remove();
        node.classList.add('workflow-node--no-body');
      }
      close();
      document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
    });

    nameInput?.addEventListener('input', clearError);
    noteInput?.addEventListener('input', clearError);

    document.body.style.overflow = 'hidden';
    document.body.appendChild(overlay);
    nameInput?.focus();
  }

  /**
   * Open modal to edit dataset (subset) node name and description (same layout as Add dataset step 1).
   * @param {HTMLElement} node - The subset workflow node
   */
  function openEditDatasetNameModal(node) {
    const currentName = (node.dataset.datasetName || node.dataset.subsetName || '').trim() || '';
    const currentNote = (node.dataset.datasetNote ?? node.dataset.subsetNote ?? '').trim() || '';
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay modal-overlay--edit-dataset-name';
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'edit-dataset-name-title');
    overlay.innerHTML = `
      <div class="modal-panel modal-panel--dataset modal-panel--edit-dataset-name" data-add-dataset-step="1">
        <div class="modal-header">
          <h2 id="edit-dataset-name-title" class="modal-title">Edit name & description</h2>
          <button type="button" class="modal-close" aria-label="Close">×</button>
        </div>
        <div class="modal-body modal-body--dataset">
          <div class="dataset-add-main">
            <div class="dataset-add-step dataset-add-step-1">
              <div class="dataset-meta-wrap prompt-meta-wrap">
                <div class="dataset-meta-field">
                  <label class="dataset-meta-label" for="edit-dataset-name-input">Dataset name</label>
                  <input type="text" id="edit-dataset-name-input" class="dataset-meta-input" placeholder="My dataset" value="${escapeHtml(currentName)}" />
                </div>
                <div class="dataset-meta-field">
                  <label class="dataset-meta-label" for="edit-dataset-notes-input">Dataset description</label>
                  <textarea id="edit-dataset-notes-input" class="dataset-meta-input dataset-meta-textarea" rows="3" placeholder="What this dataset is for">${escapeHtml(currentNote)}</textarea>
                </div>
              </div>
              <div class="prompt-form-error prompt-modal-error edit-dataset-name-error" role="alert" aria-live="polite" hidden></div>
              <div class="prompt-actions">
                <button type="button" class="btn btn-secondary edit-dataset-name-cancel">Cancel</button>
                <button type="button" class="btn btn-secondary edit-dataset-name-save">Save</button>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;
    const nameInput = overlay.querySelector('#edit-dataset-name-input');
    const notesInput = overlay.querySelector('#edit-dataset-notes-input');
    const errorEl = overlay.querySelector('.edit-dataset-name-error');

    function close() {
      overlay.remove();
      document.body.style.overflow = '';
    }

    function showError(msg) {
      if (errorEl) {
        errorEl.textContent = msg;
        errorEl.hidden = false;
      }
    }

    function clearError() {
      if (errorEl) {
        errorEl.textContent = '';
        errorEl.hidden = true;
      }
    }

    overlay.querySelector('.modal-close').addEventListener('click', close);
    overlay.querySelector('.edit-dataset-name-cancel').addEventListener('click', close);
    overlay.querySelector('.edit-dataset-name-save').addEventListener('click', () => {
      const name = (nameInput?.value ?? '').trim();
      const notes = (notesInput?.value ?? '').trim();
      if (!name) {
        showError('Dataset name is required.');
        return;
      }
      if (!notes) {
        showError('Dataset description is required.');
        return;
      }
      if (isDatasetNameAlreadyUsed(name, node.dataset.nodeId || undefined)) {
        showError('This dataset name is already used on the canvas. Please choose another.');
        return;
      }
      node.dataset.datasetName = name;
      node.dataset.datasetNote = notes;
      const titleEl = node.querySelector('.workflow-node__title');
      if (titleEl) titleEl.textContent = name;
      if (node.getAttribute('aria-label') != null) node.setAttribute('aria-label', `Dataset node: ${name}`);
      const samplerNodeId = node.dataset.samplerNodeId;
      const samplerNode = samplerNodeId ? getNodeById(samplerNodeId) : null;
      const bodyText = (notes || '').trim() || formatSamplerDescription(samplerNode) || '';
      const bodyEl = node.querySelector('.workflow-node__dataset-desc');
      if (bodyEl) bodyEl.innerHTML = bodyText ? `<span class="workflow-node__note">${escapeHtml(bodyText)}</span>` : '<span class="workflow-node__note-placeholder">No description.</span>';
      close();
      document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
    });

    nameInput?.addEventListener('input', clearError);
    notesInput?.addEventListener('input', clearError);

    document.body.style.overflow = 'hidden';
    document.body.appendChild(overlay);
    nameInput?.focus();
  }

  /**
   * Show an in-app alert dialog (replaces window.alert). Appends to document.body.
   * @param {string} message - Body text
   * @param {string} [title='Message'] - Dialog title
   */
  function showAppAlert(message, title = 'Message') {
    const overlay = document.createElement('div');
    overlay.className = 'app-alert-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'app-alert-title');
    overlay.innerHTML = `
      <div class="app-alert-dialog">
        <p id="app-alert-title" class="app-alert-dialog-title">${escapeHtml(title)}</p>
        <p class="app-alert-dialog-message">${escapeHtml(message)}</p>
        <div class="app-alert-dialog-btns">
          <button type="button" class="btn btn-secondary app-alert-ok">OK</button>
        </div>
      </div>
    `;
    const remove = () => overlay.remove();
    overlay.querySelector('.app-alert-ok').addEventListener('click', remove);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) remove(); });
    document.body.appendChild(overlay);
  }

  document.addEventListener('workflow:add-prompt-node', (e) => {
    const { name = '', note = '', text = '', outputFormat, left, top } = e.detail || {};
    addPromptNode({ name, note, text, outputFormat, left, top, ensureUniqueName: false });
  });

  document.addEventListener('workflow:score-export-to-workspace', (e) => {
    const { scoreNodeId = '', scoreName = '', headers, rows, at, recordId } = e.detail || {};
    if (!Array.isArray(headers) || !Array.isArray(rows)) return;
    const baseName = (scoreName && scoreName.trim()) ? scoreName.trim() + ' comparison' : 'Evaluate comparison';
    const datasetName = findUniqueDatasetExportName(baseName);
    const notes = `Exported from Evaluate "${(scoreName && scoreName.trim()) ? scoreName.trim() : 'Evaluate'}". Model outputs vs ground truth comparison.`;
    document.dispatchEvent(new CustomEvent('workflow:add-dataset-node', {
      detail: { name: datasetName, notes, headers, rows, at, savedFrom: scoreSavedFrom(scoreNodeId, recordId || currentScoreRecordId(scoreNodeId)) },
    }));
  });

  /** The Score's record for the inputs it has now, if its result has been recorded. */
  function currentScoreRecordId(scoreNodeId) {
    const selected = getNodeById(scoreNodeId)?.dataset.historyRecordId;
    if (selected) return selected;
    const key = historyAnalysisKeys.get(`score:${scoreNodeId}`);
    if (!key?.signature || !historySession?.projectId) return '';
    return [...historySession.index.records].reverse().find((entry) => entry.kind === 'score'
      && entry.nodeId === scoreNodeId && entry.signature === key.signature)?.id || '';
  }

  /** Save results of a Generate: the table its readers get, as a new Dataset beside it (savedDatasets.js). */
  function saveRunOutputAsDataset(runNodeId, { name = '', left, top, at } = {}) {
    let saved;
    try {
      saved = savedRunOutput(getCanvasState(), runNodeId);
    } catch (error) {
      showAppAlert(error?.message || 'Could not save the results.', 'Cannot create dataset');
      return null;
    }
    document.dispatchEvent(new CustomEvent('workflow:add-dataset-node', { detail: {
      name: findUniqueDatasetExportName(name || saved.name), notes: saved.notes, ...saved.table, savedFrom: saved.savedFrom, left, top, at,
    } }));
    return saved;
  }

  /** Save a Process result beside it: the opened branch in its detail view, all branches from its menu. */
  function saveProcessOutputAsDatasets(processNodeId, options = {}) {
    const processNode = getNodeById(processNodeId);
    let saved;
    try {
      saved = savedProcessOutputs(getCanvasState(), processNodeId, options);
    } catch (error) {
      showAppAlert(error?.message || 'Could not save the output.', 'Cannot create dataset');
      return;
    }
    const left = (parseFloat(processNode.style.left) || 0) + (processNode.offsetWidth || 160) + NEW_NODE_OFFSET;
    const top = parseFloat(processNode.style.top) || 0;
    saved.forEach((output, index) => {
      document.dispatchEvent(new CustomEvent('workflow:add-dataset-node', { detail: {
        name: findUniqueDatasetExportName(output.name), notes: output.notes, ...output.table, savedFrom: output.savedFrom,
        left, top: top + index * 132,
        at: options.at ? { x: options.at.x, y: options.at.y + index * 132 } : undefined,
      } }));
    });
  }

  // The Generate and Process windows save through the same functions as the context menu.
  document.addEventListener('workflow:save-run-output', (e) => saveRunOutputAsDataset(e.detail?.runNodeId || ''));
  document.addEventListener('workflow:save-process-output', (e) => saveProcessOutputAsDatasets(e.detail?.processNodeId || '', {
    branch: e.detail?.branch, snapshot: e.detail?.snapshot,
  }));

  document.addEventListener('workflow:add-dataset-node', (e) => {
    // savedFrom: the step a saved Dataset comes from (savedDatasets.js); it is placed beside that step.
    const { name = '', notes = '', headers, rows, columnTypes, rowIds, left: detailLeft, top: detailTop, samplerNodeId = '', savedFrom = null, colorIndex: detailColorIndex, at } = e.detail || {};
    const VISIBLE_PADDING = 40;
    let startLeft = typeof detailLeft === 'number' ? detailLeft : (scrollWrapper.scrollLeft + VISIBLE_PADDING);
    let startTop = typeof detailTop === 'number' ? detailTop : (scrollWrapper.scrollTop + VISIBLE_PADDING);
    let datasetHeaders = Array.isArray(headers) ? headers.slice() : [];
    let datasetRows = Array.isArray(rows) ? rows.map((r) => r.slice()) : [];
    let datasetColumnTypes = Array.isArray(columnTypes) ? columnTypes.slice() : undefined;
    let datasetRowIds = Array.isArray(rowIds) ? rowIds.slice() : undefined;
    let sampledSourceRowIds;
    let datasetName = (name && name.trim()) ? name.trim() : '';
    let datasetNotes = notes || '';

    const anchor = getNodeById(readSavedFrom(savedFrom)?.nodeId || '');
    if (anchor && typeof detailLeft !== 'number') {
      ({ left: startLeft, top: startTop } = positionFrom(anchor));
    }

    if (samplerNodeId) {
      try {
        const prepared = prepareSampledDatasetFromSampler({
          samplerNodeId,
          name: datasetName,
          notes: datasetNotes,
          left: detailLeft,
          top: detailTop,
        });
        startLeft = prepared.startLeft;
        startTop = prepared.startTop;
        datasetHeaders = prepared.datasetHeaders;
        datasetRows = prepared.datasetRows;
        datasetColumnTypes = prepared.datasetColumnTypes;
        datasetRowIds = prepared.datasetRowIds;
        sampledSourceRowIds = prepared.sampledSourceRowIds;
        datasetName = prepared.datasetName;
        datasetNotes = prepared.datasetNotes;
      } catch (error) {
        showAppAlert(
          error instanceof Error ? error.message : 'Could not create dataset from sampler.',
          'Cannot create dataset'
        );
        return;
      }
    } else {
      datasetName = datasetName || findUniqueWorkingDatasetName('Dataset', false);
    }

    const newNode = addDatasetNode({
      name: datasetName,
      notes: datasetNotes,
      left: startLeft,
      top: startTop,
      samplerNodeId: samplerNodeId || '',
      savedFrom,
      colorIndex: detailColorIndex,
      headers: datasetHeaders,
      rows: datasetRows,
      columnTypes: datasetColumnTypes,
      rowIds: datasetRowIds,
      sampledSourceRowIds,
      ensureUniqueName: false,
    });
    if (at && newNode?.nodeId) {
      placeNewNodeAt(getNodeById(newNode.nodeId), at);
      updateContentSize();
      updateEdges();
      document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
    }
    if (samplerNodeId && newNode?.nodeId) {
      connections.push({
        fromId: samplerNodeId,
        toId: newNode.nodeId,
        type: EDGE_TYPE_SAMPLER_TO_DATASET,
      });
      updateEdges();
      document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
    }
  });

  /** Where a node created on its own (not from a source node) appears: the visible top left. */
  function visibleNodePosition() {
    return { left: scrollWrapper.scrollLeft + 40, top: scrollWrapper.scrollTop + 40 };
  }
  /**
   * Puts a node just made from a dragged line where the line was let go (`at`, canvas coordinates):
   * its left edge and the middle of its header at that point. Without `at` it stays where it was made.
   */
  function placeNewNodeAt(node, at) {
    if (!node || !at) return;
    const headerHeight = node.querySelector('.workflow-node__header')?.offsetHeight || RUN_NODE_FALLBACK_HEIGHT;
    setNodeCanvasPosition(node, at.x, at.y - headerHeight / 2);
  }

  function besideNode(sourceNode) {
    return {
      left: (parseFloat(sourceNode.style.left) || 0) + (sourceNode.offsetWidth || 280) + NEW_NODE_OFFSET,
      top: parseFloat(sourceNode.style.top) || 0,
    };
  }

  /**
   * Adds a Process. Its inputs are connected on the canvas; started from a Dataset or a step's output
   * (`inputSource`), it begins with that one as df, beside it. `open` opens its window, as when it is
   * added from the top bar.
   */
  function newProcessNode({ inputSource = null, open = false, at = null } = {}) {
    const sourceNode = inputSource?.nodeId ? getNodeById(inputSource.nodeId) : null;
    const processNode = createProcessNode({ ...(sourceNode ? besideNode(sourceNode) : visibleNodePosition()), title: 'Process' });
    placeNewNodeAt(processNode, at);
    if (processNode?.dataset?.nodeId && sourceNode) {
      writeProcessInputs(processNode, { primary: inputSource, inputs: [{ ...inputSource, alias: 'df' }] });
      updateEdges();
    }
    updateContentSize();
    document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
    if (open) processNode?.click();
    return processNode;
  }

  /**
   * Adds a Generate. Its Prompt and input are connected on the canvas; started from a Prompt or from a
   * step's output (`inputSource`), it begins with that one connected, beside it.
   */
  function newRunNode({ promptNode = null, inputSource = null, open = false, at = null } = {}) {
    const fromPrompt = promptNode?.dataset?.nodeType === 'prompt' || promptNode?.classList?.contains('workflow-node--prompt');
    const sourceNode = inputSource?.nodeId ? getNodeById(inputSource.nodeId) : null;
    const anchor = fromPrompt ? promptNode : sourceNode;
    const runNode = createRunNode({ ...(anchor ? besideNode(anchor) : visibleNodePosition()), title: 'Generate' });
    placeNewNodeAt(runNode, at);
    if (runNode?.dataset?.nodeId && sourceNode) {
      writeRunInputSource(runNode, inputSource);
      updateEdges();
    }
    if (runNode?.dataset?.nodeId && fromPrompt) {
      connections.push({
        fromId: promptNode.dataset.nodeId,
        toId: runNode.dataset.nodeId,
        type: EDGE_TYPE_PROMPT_TO_RUN,
      });
      updateEdges();
    }
    updateContentSize();
    if (runNode) runNode.dataset.settingsAsked = '1';
    document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
    if (open) runNode?.click();
    if (runNode) runNode.dataset.settingsAsked = '';
    void askNodeSettings(runNode);
    return runNode;
  }

  // `inputSource` ({ nodeId, port }) starts the step on that output; `sourceNodeId` names a Dataset.
  document.addEventListener('workflow:add-process-node', (e) => {
    const sourceNodeId = e.detail?.sourceNodeId || '';
    const inputSource = e.detail?.inputSource || (sourceNodeId ? { nodeId: sourceNodeId, port: RESULT_PORT } : null);
    newProcessNode({ inputSource, open: e.detail?.open === true });
  });
  document.addEventListener('workflow:add-run-node', (e) => {
    const promptNodeId = e.detail?.promptNodeId || '';
    newRunNode({ promptNode: promptNodeId ? getNodeById(promptNodeId) : null, inputSource: e.detail?.inputSource || null, open: e.detail?.open === true });
  });

  document.addEventListener('workflow:add-sampler-node', (e) => {
    const { sourceNodeId = '', colorIndex, name: nameParam, samplingType = 'without-replacement', sampleSizeType = 'ratio', sampleSize = 100, rowSpec = '' } = e.detail || {};
    const name = (nameParam && nameParam.trim()) ? nameParam.trim() : 'Sample';
    let left, top;
    const sourceNode = sourceNodeId ? getNodeById(sourceNodeId) : null;
    if (sourceNode) {
      left = (parseFloat(sourceNode.style.left) || 0) + (sourceNode.offsetWidth || 280) + NEW_NODE_OFFSET;
      top = parseFloat(sourceNode.style.top) || 0;
    }
    const newNode = createSamplerNode({ name, notes: '', left, top, sourceNodeId, colorIndex, samplingType, sampleSizeType, sampleSize, rowSpec });
    if (sourceNodeId && newNode?.dataset?.nodeId) {
      connections.push({
        fromId: sourceNodeId,
        toId: newNode.dataset.nodeId,
        type: EDGE_TYPE_DATASET_TO_SAMPLER,
      });
      updateEdges();
    }
    updateContentSize();
    document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
  });

  document.addEventListener('workflow:add-score-node', (e) => {
    const runNodeId = e.detail?.runNodeId || '';
    const runNode = runNodeId ? getNodeById(runNodeId) : null;
    if (!runNode || !runNode.classList.contains('workflow-node--run')) return;
    const left = (parseFloat(runNode.style.left) || 0) + (runNode.offsetWidth || 280) + NEW_NODE_OFFSET;
    const top = parseFloat(runNode.style.top) || 0;
    const scoreNode = createScoreNode({ left, top, title: 'Evaluate' });
    placeNewNodeAt(scoreNode, e.detail?.at);
    if (scoreNode?.dataset?.nodeId) {
      connections.push({
        fromId: runNodeId,
        toId: scoreNode.dataset.nodeId,
        type: EDGE_TYPE_RUN_TO_SCORE,
      });
      updateEdges();
      const gtId = (scoreNode.dataset.scoreGroundTruthId || '').trim();
      if (gtId) {
        const wsNode = getNodeById(gtId);
        if (wsNode && wsNode.classList.contains('workflow-node--dataset')) {
          const color = nodeDisplayColor(wsNode);
          const bar = scoreNode.querySelector('.workflow-node__score-progress');
          if (bar) bar.style.background = color;
        }
      }
    }
    updateContentSize();
    document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
    void askNodeSettings(scoreNode);  // its Optimize settings
  });

  document.addEventListener('workflow:add-prompt-review-node', (e) => {
    const scoreNodeId = e.detail?.scoreNodeId || '';
    try {
      const created = addPromptReviewNode({
        scoreNodeId,
        name: e.detail?.name,
        left: Number.isFinite(Number(e.detail?.left)) ? Number(e.detail.left) : undefined,
        top: Number.isFinite(Number(e.detail?.top)) ? Number(e.detail.top) : undefined,
        ensureUniqueName: e.detail?.ensureUniqueName === true,
        reviewCredentialId: e.detail?.reviewCredentialId,
        evaluateRecordId: e.detail?.evaluateRecordId,
        evaluateNodeId: e.detail?.evaluateNodeId,
        reviewMethodId: e.detail?.reviewMethodId,
        reviewSettings: e.detail?.reviewSettings,
      });
      if (!e.detail) e.detail = {};
      e.detail.reviewNodeId = created.reviewNodeId;
      e.detail.registerPendingReview = registerPendingReview;
      if (e.detail.at) {
        placeNewNodeAt(getNodeById(created.reviewNodeId), e.detail.at);
        updateEdges();
      }
    } catch (_) {}
  });

  document.addEventListener('workflow:review-stream-started', (e) => {
    const id = e.detail?.reviewNodeId;
    if (id) {
      pendingReviewNodeIds.add(id);
      const node = getNodeById(id);
      if (node) delete node.dataset.reviewInterrupted;
    }
  });
  document.addEventListener('workflow:review-stream-ended', (e) => {
    const id = e.detail?.reviewNodeId;
    if (id) {
      pendingReviewNodeIds.delete(id);
      unregisterPendingReview(id);
      const node = getNodeById(id);
      if (node) {
        let complete = false;
        try { complete = JSON.parse(node.dataset.reviewResult || '{}')?.streamComplete === true; } catch (_) {}
        if (complete) delete node.dataset.reviewInterrupted;
        else node.dataset.reviewInterrupted = '1';
      }
      document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
    }
  });

  document.addEventListener('workflow:review-progress', (e) => {
    const reviewNodeId = e.detail?.reviewNodeId;
    const percent = e.detail?.percent;
    if (!reviewNodeId || percent == null) return;
    const reviewNode = getNodeById(reviewNodeId);
    if (!reviewNode || !reviewNode.classList.contains('workflow-node--prompt-review')) return;
    setReviewNodeProgress(reviewNode, percent);
    document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
  });

  document.addEventListener('workflow:run-results-updated', (e) => {
    const runNodeId = e.detail?.nodeId;
    const results = e.detail?.results;
    if (!runNodeId) return;
    syncScoreNodesProgressForRunId(runNodeId, results);
  });

  document.addEventListener('workflow:canvas-changed', () => {
    nodesLayer.querySelectorAll('.workflow-node--sampler').forEach((sampler) => {
      const summary = sampler.querySelector('.workflow-node__sampler-settings .workflow-node__note');
      if (summary) summary.textContent = formatSamplerSettings(sampler);
      updateSamplerProgress(sampler);
    });
    nodesLayer.querySelectorAll('.workflow-node--score').forEach((sn) => syncScoreNodeProgressFromUpstreamRun(sn));
    syncNodeDependencyColors();
    refreshNodePorts();
    updateEdges();
  });
  document.addEventListener('workflow:refresh-node-colors', syncNodeDependencyColors);
  document.addEventListener('workflow:score-ground-truth-changed', () => {
    refreshNodePorts();
    updateEdges();
  });

  document.addEventListener('workflow:save-review-result', (e) => {
    const reviewNodeId = e.detail?.reviewNodeId;
    const data = e.detail?.data;
    if (!reviewNodeId || data === undefined) return;
    const reviewNode = getNodeById(reviewNodeId);
    if (!reviewNode || !reviewNode.classList.contains('workflow-node--prompt-review')) return;
    try {
      let toWrite = typeof data === 'string' ? (() => { try { return JSON.parse(data); } catch (_) { return null; } })() : data;
      if (!toWrite || typeof toWrite !== 'object') return;
      ensureReviewResultIds(toWrite);
      const existingRaw = (reviewNode.dataset.reviewResult || '').trim();
      let existing = null;
      if (existingRaw) {
        try {
          existing = JSON.parse(existingRaw);
        } catch (_) {}
      }
      if (existingRaw && Array.isArray(toWrite.suggestions) && existing && typeof existing === 'object' && Array.isArray(existing.suggestions)) {
        const merged = { ...toWrite };
        if (typeof existing.workingText === 'string') merged.workingText = existing.workingText;
        const existSug = existing.suggestions;
        merged.suggestions = (toWrite.suggestions || []).map((s, i) => {
          const next = { ...s };
          const nextNum = parseNumericSuggestionId(next.suggestion_id);
          const prevById =
            nextNum != null
              ? existSug.find((p) => parseNumericSuggestionId(p?.suggestion_id) === nextNum)
              : null;
          const prev = prevById || existSug[i];
          if (prev && prev.applied === true) next.applied = true;
          if (nextNum == null) {
            const prevNum = prev ? parseNumericSuggestionId(prev.suggestion_id) : null;
            next.suggestion_id = prevNum != null ? prevNum : allocNextReviewSuggestionId(merged);
          } else {
            next.suggestion_id = nextNum;
          }
          return next;
        });
        syncReviewSuggestionSeqNext(merged);
        toWrite = merged;
      }
      reviewNode.dataset.reviewResult = JSON.stringify(toWrite);
      if (toWrite.reviewProgress != null) {
        setReviewNodeProgress(reviewNode, toWrite.reviewProgress);
      }
      document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
    } catch (_) {}
  });

  /** Non-default review methods report their id + declared stages once at job start (backend/review_methods.py); stashed on the node dataset for generic stage-progress calc (see the `stage` branch in the review event loop). */
  document.addEventListener('workflow:review-method-info', (e) => {
    const { reviewNodeId, reviewMethodId, reviewStages, supportsSegmentOptimization } = e.detail || {};
    const reviewNode = getNodeById(reviewNodeId);
    if (!reviewNode) return;
    reviewNode.dataset.reviewMethodId = reviewMethodId || '';
    reviewNode.dataset.supportsSegmentOptimization = supportsSegmentOptimization === false ? '0' : '1';
    try {
      reviewNode.dataset.reviewStages = JSON.stringify(Array.isArray(reviewStages) ? reviewStages : []);
    } catch (_) {
      reviewNode.dataset.reviewStages = '[]';
    }
    document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
  });

  document.addEventListener('workflow:add-prompt-from-review', (e) => {
    const { text = '', afterReviewNodeId, afterScoreNodeId, at } = e.detail || {};
    if (!String(text).trim()) return;
    applyReviewSuggestions({
      reviewNodeId: afterReviewNodeId,
      scoreNodeId: afterScoreNodeId,
      text,
      ensureUniqueName: true,
    }).then(created => {
      if (at) {
        placeNewNodeAt(getNodeById(created.nodeId), at);
        updateContentSize();
        updateEdges();
        document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
      }
    }).catch(error => showAppAlert(String(error?.message || error), 'Optimize'));
  });

  let canvasHistoryVersion = null;
  /** Desktop: which file owns this project's Pipeline runs (currentProject.js pipelineOwnerFor); saved, never edited. */
  let pipelineOwner = null;
  let pipelineNames = {};
  // Each Pipeline's chosen route and the route of its last run (pipelineRouteState.js), saved with the project.
  let pipelineRoutes = {};
  let pipelineLastRuns = {};
  // 1: Generate / Score settings live on the nodes (NODE_SETTINGS_DESIGN_CN.md); null: an older project,
  // migrated once right after it opens (migrateNodeSettings).
  let nodeSettingsVersion = 1;
  let historySession = null;
  let historyAnalysisKeys = new Map();
  let historyRevision = 0;
  document.addEventListener('workflow:canvas-changed', () => { historyRevision += 1; });

  setNodeSettingsContext({
    getCanvasState: () => getCanvasState(),
    emitChanged: () => document.dispatchEvent(new CustomEvent('workflow:canvas-changed')),
  });
  /*
   * The settings window opens by itself for a Generate the user adds, and for one the user first
   * connects a Prompt to while it has no settings yet (NODE_SETTINGS_DESIGN_CN.md §5.1); never for a
   * node the Agent made (it writes the settings itself).
   */
  let settingsWindowOpen = false;
  async function askNodeSettings(node) {
    if (!node || settingsWindowOpen || node.dataset.nodeOrigin === 'agent') return;
    settingsWindowOpen = true;
    node.dataset.settingsAsked = '1';
    try {
      await openNodeSettings(node, { prefill: true, onClose: () => { settingsWindowOpen = false; } });
    } catch (error) {
      settingsWindowOpen = false;
      console.warn('Could not open the node settings:', error);
    }
  }
  // Generates with a Prompt connected when the project loaded or last changed: only a new connection asks.
  let knownPromptRuns = new Set();
  const promptRunIds = () => new Set(connections.filter((c) => c.type === EDGE_TYPE_PROMPT_TO_RUN).map((c) => c.toId));
  document.addEventListener('workflow:canvas-changed', () => {
    const promptRuns = promptRunIds();
    const added = [...promptRuns].filter((id) => !knownPromptRuns.has(id));
    knownPromptRuns = promptRuns;
    if (nodeSettingsVersion !== 1 || settingsWindowOpen) return;
    const pending = added.map((id) => getNodeById(id)).find((node) => node?.classList.contains('workflow-node--run')
      && !node.dataset.runSettings && node.dataset.settingsAsked !== '1' && node.dataset.nodeOrigin !== 'agent');
    if (pending) void askNodeSettings(pending);
  });

  function getCanvasState() {
    const nodeEls = Array.from(nodesLayer.querySelectorAll('.workflow-node'));
    const nodes = nodeEls.map((node) => {
      const left = parseFloat(node.style.left) || 0;
      const top = parseFloat(node.style.top) || 0;
      const nodeId = node.dataset.nodeId || '';
      if (node.classList.contains('workflow-node--dataset')) {
        const content = datasetContentByNodeId.get(nodeId);
        return {
          type: 'dataset',
          nodeId,
          left,
          top,
          name: node.dataset.datasetName || node.dataset.subsetName || '',
          note: node.dataset.datasetNote ?? node.dataset.subsetNote ?? '',
          samplerNodeId: node.dataset.samplerNodeId || '',
          sampledSourceRowIds: node.dataset.sampledSourceRowIds ? JSON.parse(node.dataset.sampledSourceRowIds) : undefined,
          savedFrom: readSavedFrom(node.dataset.savedFrom) || undefined,
          colorIndex: node.dataset.datasetColorIndex != null ? parseInt(node.dataset.datasetColorIndex, 10) : undefined,
          color: normalizeNodeColor(node.dataset.nodeColor) || undefined,
          datasetContent: content ? cloneDatasetContent(content) : undefined,
          nodeOrigin: (node.dataset.nodeOrigin || '').trim() || undefined,
        };
      }
      if (node.classList.contains('workflow-node--sampler')) {
        const samplingType = node.dataset.samplerSamplingType || 'without-replacement';
        const out = {
          type: 'sampler',
          nodeId,
          left,
          top,
          name: node.dataset.samplerName || '',
          note: node.dataset.samplerNote || '',
          sourceNodeId: node.dataset.sourceNodeId || '',
          colorIndex: node.dataset.samplerColorIndex != null ? parseInt(node.dataset.samplerColorIndex, 10) : undefined,
          samplingType,
        };
        if ((node.dataset.nodeOrigin || '').trim()) out.nodeOrigin = node.dataset.nodeOrigin.trim();
        if (samplingType === 'specify-rows') {
          out.rowSpec = (node.dataset.samplerRowSpec || '').trim();
        } else {
          out.sampleSizeType = node.dataset.samplerSampleSizeType || 'ratio';
          out.sampleSize = node.dataset.samplerSampleSize != null ? parseInt(node.dataset.samplerSampleSize, 10) : 100;
        }
        return out;
      }
      if (node.classList.contains('workflow-node--process')) {
        const dfCode = resolveDataframeProcessCode({
          dfCode: node.dataset.processDfCode,
          code: node.dataset.processCode,
        });
        const out = {
          type: 'process',
          nodeId,
          left,
          top,
          name: node.dataset.processName || 'Process',
          dfCode: dfCode || undefined,
          activeMode: 'df',
          processOutputPorts: parseProcessOutputPorts(node.dataset.processOutputPorts) || undefined,
          dfResults: node.dataset.processDfResults || node.dataset.processResults || undefined,
          processPending: pendingProcesses.has(nodeId),
          processResumable: node.dataset.processResumable === '1' || undefined,
          historyRecordId: node.dataset.historyRecordId || undefined,
          historySelectionSignature: node.dataset.historySelectionSignature || undefined,
          historyStaleRecordId: node.dataset.historyStaleRecordId || undefined,
        };
        if ((node.dataset.nodeOrigin || '').trim()) out.nodeOrigin = node.dataset.nodeOrigin.trim();
        return out;
      }
      if (node.classList.contains('workflow-node--run')) {
        const bar = node.querySelector('.workflow-node__run-progress');
        let pct = bar ? parseInt(bar.getAttribute('aria-valuenow') || '0', 10) : 0;
        const runName = (node.dataset.runName || '').trim() || node.querySelector('.workflow-node__title')?.textContent?.trim() || 'Generate';
        let runResults = node.dataset.runResults || undefined;
        if (runResults) {
          try {
            let results = JSON.parse(runResults);
            if (Array.isArray(results) && node.dataset.runInputContent) {
              let content = null;
              try {
                content = JSON.parse(node.dataset.runInputContent);
              } catch (_) {}
              results = embedInputRow(results, content);
              runResults = JSON.stringify(results);
            }
          } catch (_) {}
        }
        const out = {
          type: 'run',
          nodeId,
          left,
          top,
          runName,
          runCredentialId: (node.dataset.runCredentialId || '').trim() || undefined,
          runInputToColumn: node.dataset.runInputToColumn || undefined,
          runSettings: runSettingsOverrides(node),
          runModel: (node.dataset.runModel || '').trim() || undefined,
          runResults,
          runOutputFields: node.dataset.runOutputFields || undefined,
          runCompleted: node.dataset.runCompleted || undefined,
          runInputContent: node.dataset.runInputContent || undefined,
          runPending: pendingRuns.has(nodeId),
          runResumable: node.dataset.runResumable === '1' || undefined,
          runUsage: readUsage(node.dataset.runUsage) || undefined,
          historyRecordId: node.dataset.historyRecordId || undefined,
          historySelectionSignature: node.dataset.historySelectionSignature || undefined,
          historyStaleRecordId: node.dataset.historyStaleRecordId || undefined,
        };
        if ((node.dataset.nodeOrigin || '').trim()) out.nodeOrigin = node.dataset.nodeOrigin.trim();
        if (pct <= 0 && node.dataset.runResults && node.dataset.runInputContent) {
          try {
            const results = JSON.parse(node.dataset.runResults);
            const content = JSON.parse(node.dataset.runInputContent);
            const totalInputRows = Array.isArray(content?.rows) ? content.rows.length : 0;
            if (Array.isArray(results) && results.length > 0 && totalInputRows > 0) {
              const completed = countCompletedInputRows(results);
              pct = Math.min(99, Math.round((completed / totalInputRows) * 100));
            }
          } catch (_) {}
        }
        if (pct > 0) out.runProgress = pct;
        if (node.dataset.runOutputBracketCollapsed === '1') out.runOutputBracketCollapsed = true;
        return out;
      }
      if (node.classList.contains('workflow-node--score')) {
        const scoreName = node.querySelector('.workflow-node__title')?.textContent?.trim() || 'Evaluate';
        const scoreGroundTruthId = (node.dataset.scoreGroundTruthId || '').trim() || undefined;
        let scoreMapping;
        try {
          const raw = node.dataset.scoreMapping || '{}';
          const { inputRoot: irS, outputRoot: orS } = parseScoreMappingBundle(typeof raw === 'string' ? raw : JSON.stringify(raw));
          const rules = [...flattenScoreRules(irS), ...flattenScoreRules(orS)];
          const hasRules = rules.some((r) => (r.outputKey || '').trim() && Array.isArray(r.gtColumns) && r.gtColumns.some((c) => String(c || '').trim()));
          scoreMapping = hasRules ? JSON.parse(serializeScoreMappingBundle(irS, orS)) : undefined;
        } catch (_) {}
        const reviewResult = (node.dataset.reviewResult || '').trim();
        const reviewCredentialId = (node.dataset.reviewCredentialId || '').trim() || undefined;
        const reviewMethod = (node.dataset.reviewMethod || '').trim() || undefined;
        const scoreRowExcludedFromScoring = (node.dataset.scoreRowExcludedFromScoring || '').trim();
        let scoreRowExcludedFromScoringObj;
        try {
          scoreRowExcludedFromScoringObj = scoreRowExcludedFromScoring ? JSON.parse(scoreRowExcludedFromScoring) : undefined;
        } catch (_) {}
        const out = {
          type: 'score',
          nodeId,
          left,
          top,
          scoreName,
          scoreGroundTruthId,
          scoreMapping,
          scoreRowExcludedFromScoring: scoreRowExcludedFromScoringObj,
          historyRecordId: node.dataset.historyRecordId || undefined,
          historyStaleRecordId: node.dataset.historyStaleRecordId || undefined,
          reviewResult: reviewResult || undefined,
          reviewCredentialId,
          reviewMethod,
          reviewSettings: reviewSettingsOverrides(node),
          reviewModel: (node.dataset.reviewModel || '').trim() || undefined,
        };
        if ((node.dataset.nodeOrigin || '').trim()) out.nodeOrigin = node.dataset.nodeOrigin.trim();
        if (node.dataset.scoreOutputBracketCollapsed === '1') out.scoreOutputBracketCollapsed = true;
        if (node.dataset.scoreGtBracketCollapsed === '1') out.scoreGtBracketCollapsed = true;
        if (node.dataset.scoreTableRulesColumnFilter === '1') out.scoreTableRulesColumnFilter = true;
        if ((node.dataset.scoreMatchCode || '').trim()) out.scoreMatchCode = node.dataset.scoreMatchCode;
        if (node.dataset.scoreActiveMatchMode === 'code') out.scoreActiveMatchMode = 'code';
        if ((node.dataset.scoreMatchResult || '').trim()) out.scoreMatchResult = node.dataset.scoreMatchResult;
        if ((node.dataset.scoreMatchError || '').trim()) out.scoreMatchError = node.dataset.scoreMatchError;
        if (pendingScoreMatches.has(nodeId) || node.dataset.scoreMatchUiRunning === '1') out.scoreMatchPending = true;
        if (node.dataset.scoreMatchInterrupted === '1') out.scoreMatchInterrupted = true;
        return out;
      }
      if (node.classList.contains('workflow-node--prompt-review')) {
        const promptReviewName = node.querySelector('.workflow-node__title')?.textContent?.trim() || 'Optimize';
        const reviewResult = (node.dataset.reviewResult || '').trim();
        const bar = node.querySelector('.workflow-node__review-progress');
        const pct = bar ? parseInt(bar.getAttribute('aria-valuenow') || '0', 10) : (node.dataset.reviewProgress != null ? parseInt(node.dataset.reviewProgress, 10) : 0);
        const out = {
          type: 'promptReview',
          nodeId,
          left,
          top,
          promptReviewName,
          reviewResult: reviewResult || undefined,
          reviewMethodId: node.dataset.reviewMethodId || undefined,
          reviewCredentialId: (node.dataset.reviewCredentialId || '').trim() || undefined,
          evaluateRecordId: node.dataset.evaluateRecordId || undefined,
          evaluateNodeId: node.dataset.evaluateNodeId || undefined,
          reviewSourceEarlier: node.dataset.reviewSourceEarlier === '1',
          reviewSettings: node.dataset.reviewSettings || undefined,
        };
        if ((node.dataset.nodeOrigin || '').trim()) out.nodeOrigin = node.dataset.nodeOrigin.trim();
        if (pct > 0) out.reviewProgress = pct;
        if (pendingReviews.has(nodeId) || pendingReviewNodeIds.has(nodeId)) out.reviewPending = true;
        if (node.dataset.reviewInterrupted === '1') out.reviewInterrupted = true;
        return out;
      }
      let outputFormat = [];
      try {
        const raw = JSON.parse(node.dataset.promptOutputFormat || '[]');
        const fields = (Array.isArray(raw) ? raw : []).map((o) => ({ key: o.key || '', type: o.type || 'str', description: o.description ?? '', examples: o.examples || [], allowNone: o.allowNone === true, ...fieldAllowedValues(o) }));
        const returnShape = node.dataset.promptOutputReturnShape || 'single';
        outputFormat = { returnShape, fields };
      } catch (_) {
        outputFormat = { returnShape: 'single', fields: [] };
      }
      return {
        type: 'prompt',
        nodeId,
        left,
        top,
        name: node.dataset.promptName || '',
        note: node.dataset.promptNote || '',
        colorIndex: normalizeDatasetColorIndex(node.dataset.promptColorIndex) ?? undefined,
        color: normalizeNodeColor(node.dataset.nodeColor) || undefined,
        text: node.dataset.promptText || '',
        outputFormat,
        optimizationMethodId: node.dataset.optimizationMethodId || undefined,
        nodeOrigin: (node.dataset.nodeOrigin || '').trim() || undefined,
      };
    });
    return {
      version: CANVAS_VERSION, ...(canvasHistoryVersion === 1 ? { historyVersion: 1 } : {}), ...(pipelineOwner ? { pipelineOwner } : {}),
      zoomLevel, nodes, connections: connections.slice(),
      ...(nodeSettingsVersion === 1 ? { nodeSettingsVersion: 1 } : {}),
      ...(Object.keys(pipelineNames).length ? { pipelineNames: { ...pipelineNames } } : {}),
      ...(Object.keys(pipelineRoutes).length ? { pipelineRoutes: structuredClone(pipelineRoutes) } : {}),
      ...(Object.keys(pipelineLastRuns).length ? { pipelineLastRuns: structuredClone(pipelineLastRuns) } : {}),
    };
  }

  /** `opened`: a project being opened or imported (not undo/redo): old settings move into the nodes, missing credentials are mapped. */
  function loadCanvasState(state, { opened = false } = {}) {
    const list = state?.nodes;
    if (!Array.isArray(list)) return;
    closeNodeContextMenu?.();
    portDrag.cancel();
    historyRevision += 1;
    canvasHistoryVersion = state.historyVersion === 1 ? 1 : null;
    pipelineNames = normalizePipelineNames(state.pipelineNames);
    pipelineRoutes = normalizePipelineRoutes(state.pipelineRoutes);
    pipelineLastRuns = normalizePipelineLastRuns(state.pipelineLastRuns);
    nodeSettingsVersion = state.nodeSettingsVersion === 1 || !list.some((n) => n?.type === 'run' || n?.type === 'score') ? 1 : null;
    pipelineOwner = state.pipelineOwner?.id ? { at: String(state.pipelineOwner.at || ''), id: String(state.pipelineOwner.id) } : null;
    zoomLevel = normalizeZoomLevel(state.zoomLevel);
    applyZoom();
    updateZoomLabel();
    nodesLayer.innerHTML = '';
    nodeCount = 0;
    const createdNodes = [];
    list.forEach((n) => {
      if (n.type === 'dataset' || n.type === 'subset') {
        const content = n.datasetContent || n.subsetContent;
        const node = createDatasetNode({
          name: n.name || '',
          notes: n.note || '',
          left: n.left,
          top: n.top,
          nodeId: n.nodeId || n.id,
          samplerNodeId: n.samplerNodeId || '',
          sampledSourceRowIds: n.sampledSourceRowIds,
          savedFrom: n.savedFrom,
          colorIndex: n.colorIndex,
          color: n.color,
          headers: content?.headers,
          rows: content?.rows,
          columnTypes: content?.columnTypes,
          rowIds: content?.rowIds,
        });
        if (n.nodeOrigin === 'agent') markNodeAsAgentCreated(node);
        createdNodes.push(node);
      } else if (n.type === 'sampler') {
        const samplingType = n.samplingType || 'without-replacement';
        const node = createSamplerNode({
          name: n.name || '',
          notes: n.note || '',
          left: n.left,
          top: n.top,
          nodeId: n.nodeId || n.id,
          sourceNodeId: n.sourceNodeId || '',
          colorIndex: n.colorIndex,
          samplingType,
          sampleSizeType: n.sampleSizeType || 'ratio',
          sampleSize: n.sampleSize != null ? n.sampleSize : 100,
          rowSpec: (n.rowSpec || '').trim(),
        });
        if (n.nodeOrigin === 'agent') markNodeAsAgentCreated(node);
        createdNodes.push(node);
      } else if (n.type === 'process') {
        const dfCode = resolveDataframeProcessCode({ dfCode: n.dfCode, code: n.code });
        const node = createProcessNode({
          left: n.left,
          top: n.top,
          nodeId: n.nodeId || n.id,
          title: n.name || 'Process',
          dfCode,
          outputPorts: n.processOutputPorts,
        });
        if (n.nodeOrigin === 'agent') markNodeAsAgentCreated(node);
        if (n.dfResults || n.results) node.dataset.processDfResults = n.dfResults || n.results;
        if (n.historyRecordId) node.dataset.historyRecordId = n.historyRecordId;
        if (n.historySelectionSignature) node.dataset.historySelectionSignature = n.historySelectionSignature;
        if (n.historyStaleRecordId) node.dataset.historyStaleRecordId = n.historyStaleRecordId;
        if (n.processPending === true || n.processResumable === true) node.dataset.processResumable = '1';
        if (n.results || n.dfResults) {
          const bar = node.querySelector('.workflow-node__process-progress');
          if (bar) { bar.style.width = '100%'; bar.setAttribute('aria-valuenow', '100'); }
        }
        createdNodes.push(node);
      } else if (n.type === 'run') {
        const runNode = createRunNode({
          left: n.left,
          top: n.top,
          nodeId: n.nodeId || n.id,
          title: n.runName || 'Generate',
        });
        if (n.nodeOrigin === 'agent') markNodeAsAgentCreated(runNode);
        if (n.runName) runNode.dataset.runName = n.runName;
        if (n.runCredentialId) runNode.dataset.runCredentialId = n.runCredentialId;
        if (n.runInputToColumn) runNode.dataset.runInputToColumn = n.runInputToColumn;
        if (n.runSettings && typeof n.runSettings === 'object') runNode.dataset.runSettings = JSON.stringify(n.runSettings);
        if (n.runCompleted) runNode.dataset.runCompleted = n.runCompleted;
        if (n.runModel && typeof n.runModel === 'string') runNode.dataset.runModel = n.runModel;
        if (readUsage(n.runUsage)) runNode.dataset.runUsage = JSON.stringify(readUsage(n.runUsage));
        if (n.historyRecordId) runNode.dataset.historyRecordId = n.historyRecordId;
        if (n.historySelectionSignature) runNode.dataset.historySelectionSignature = n.historySelectionSignature;
        if (n.historyStaleRecordId) runNode.dataset.historyStaleRecordId = n.historyStaleRecordId;
        if (n.runResumable === true || n.runPending === true) runNode.dataset.runResumable = '1';
        if (n.runInputContent) runNode.dataset.runInputContent = n.runInputContent;
        if (n.runResults) {
          let results = [];
          try {
            results = JSON.parse(n.runResults);
            if (Array.isArray(results) && n.runInputContent) {
              let content = null;
              try {
                content = JSON.parse(n.runInputContent);
              } catch (_) {}
              results = embedInputRow(results, content);
            }
            runNode.dataset.runResults = Array.isArray(results) ? JSON.stringify(results) : n.runResults;
          } catch (_) {
            runNode.dataset.runResults = n.runResults;
          }
        }
        if (n.runProgress != null && n.runProgress >= 0 && n.runProgress <= 100) {
          setRunNodeProgress(runNode, n.runProgress, 100);
        } else if (n.runResults && n.runInputContent) {
          try {
            const results = JSON.parse(n.runResults);
            const content = typeof n.runInputContent === 'string' ? JSON.parse(n.runInputContent) : n.runInputContent;
            const totalInputRows = Array.isArray(content?.rows) ? content.rows.length : 0;
            if (Array.isArray(results) && results.length > 0 && totalInputRows > 0) {
              const completed = countCompletedInputRows(results);
              setRunNodeProgress(runNode, completed, totalInputRows);
            }
          } catch (_) {}
        }
        if (n.runOutputBracketCollapsed === true) runNode.dataset.runOutputBracketCollapsed = '1';
        createdNodes.push(runNode);
      } else if (n.type === 'assessment' || n.type === 'score') {
        const scoreNode = createScoreNode({
          left: n.left,
          top: n.top,
          nodeId: n.nodeId || n.id,
          title: n.scoreName || 'Evaluate',
        });
        if (n.nodeOrigin === 'agent') markNodeAsAgentCreated(scoreNode);
        if (n.scoreGroundTruthId) scoreNode.dataset.scoreGroundTruthId = n.scoreGroundTruthId;
        if (n.scoreMapping != null) {
          try {
            const raw = typeof n.scoreMapping === 'string' ? n.scoreMapping : JSON.stringify(n.scoreMapping);
            const { inputRoot: irL, outputRoot: orL } = parseScoreMappingBundle(raw);
            const rules = [...flattenScoreRules(irL), ...flattenScoreRules(orL)];
            const hasRules = rules.some((r) => (r.outputKey || '').trim() && Array.isArray(r.gtColumns) && r.gtColumns.some((c) => String(c || '').trim()));
            if (hasRules) scoreNode.dataset.scoreMapping = serializeScoreMappingBundle(irL, orL);
          } catch (_) {}
        }
        if (n.scoreRowExcludedFromScoring && typeof n.scoreRowExcludedFromScoring === 'object') {
          try {
            scoreNode.dataset.scoreRowExcludedFromScoring = JSON.stringify(n.scoreRowExcludedFromScoring);
          } catch (_) {}
        }
        if (n.reviewResult && typeof n.reviewResult === 'string') {
          scoreNode.dataset.reviewResult = n.reviewResult;
        }
        if (n.reviewCredentialId && typeof n.reviewCredentialId === 'string') {
          scoreNode.dataset.reviewCredentialId = n.reviewCredentialId;
        }
        if (n.reviewMethod && typeof n.reviewMethod === 'string') {
          scoreNode.dataset.reviewMethod = n.reviewMethod;
        }
        if (n.reviewSettings && typeof n.reviewSettings === 'object') scoreNode.dataset.reviewSettings = JSON.stringify(n.reviewSettings);
        if (n.reviewModel && typeof n.reviewModel === 'string') scoreNode.dataset.reviewModel = n.reviewModel;
        if (n.scoreOutputBracketCollapsed === true) scoreNode.dataset.scoreOutputBracketCollapsed = '1';
        if (n.scoreGtBracketCollapsed === true) scoreNode.dataset.scoreGtBracketCollapsed = '1';
        if (n.scoreTableRulesColumnFilter === true) scoreNode.dataset.scoreTableRulesColumnFilter = '1';
        if (n.scoreMatchCode && typeof n.scoreMatchCode === 'string') {
          scoreNode.dataset.scoreMatchCode = n.scoreMatchCode;
        }
        if (n.scoreActiveMatchMode === 'code') scoreNode.dataset.scoreActiveMatchMode = 'code';
        if (n.scoreMatchResult && typeof n.scoreMatchResult === 'string') {
          scoreNode.dataset.scoreMatchResult = n.scoreMatchResult;
        }
        if (n.scoreMatchError && typeof n.scoreMatchError === 'string') {
          scoreNode.dataset.scoreMatchError = n.scoreMatchError;
        }
        if (n.scoreMatchInterrupted === true) scoreNode.dataset.scoreMatchInterrupted = '1';
        if (n.historyRecordId) scoreNode.dataset.historyRecordId = n.historyRecordId;
        if (n.historyStaleRecordId) scoreNode.dataset.historyStaleRecordId = n.historyStaleRecordId;
        createdNodes.push(scoreNode);
      } else if (n.type === 'promptReview') {
        const promptReviewNode = createPromptReviewNode({
          left: n.left,
          top: n.top,
          nodeId: n.nodeId || n.id,
          title: n.promptReviewName || 'Optimize',
        });
        if (n.nodeOrigin === 'agent') markNodeAsAgentCreated(promptReviewNode);
        if (n.reviewMethodId) promptReviewNode.dataset.reviewMethodId = n.reviewMethodId;
        if (n.evaluateRecordId) promptReviewNode.dataset.evaluateRecordId = n.evaluateRecordId;
        if (n.evaluateNodeId) promptReviewNode.dataset.evaluateNodeId = n.evaluateNodeId;
        if (n.reviewSourceEarlier) promptReviewNode.dataset.reviewSourceEarlier = '1';
        if (n.reviewSettings) promptReviewNode.dataset.reviewSettings = typeof n.reviewSettings === 'string' ? n.reviewSettings : JSON.stringify(n.reviewSettings);
        if (typeof n.reviewCredentialId === 'string' && n.reviewCredentialId.trim()) promptReviewNode.dataset.reviewCredentialId = n.reviewCredentialId.trim();
        if (n.reviewResult && typeof n.reviewResult === 'string') {
          promptReviewNode.dataset.reviewResult = n.reviewResult;
        }
        if (n.reviewProgress != null && n.reviewProgress >= 0 && n.reviewProgress <= 100) {
          setReviewNodeProgress(promptReviewNode, n.reviewProgress);
        }
        if (n.reviewPending === true || n.reviewInterrupted === true) promptReviewNode.dataset.reviewInterrupted = '1';
        createdNodes.push(promptReviewNode);
      } else {
        const node = createPromptNode({
          name: n.name || '',
          note: n.note || '',
          colorIndex: n.colorIndex,
          color: n.color,
          text: typeof n.text === 'string' ? n.text : '',
          optimizationMethodId: n.optimizationMethodId || '',
          outputFormat: n.outputFormat,
          left: n.left,
          top: n.top,
          nodeId: n.nodeId || n.id,
        });
        if (n.nodeOrigin === 'agent') markNodeAsAgentCreated(node);
        createdNodes.push(node);
      }
    });
    // Refresh dataset node description: sampler desc or dataset notes (always show body)
    nodesLayer.querySelectorAll('.workflow-node--dataset').forEach((dsNode) => {
      const samplerNodeId = dsNode.dataset.samplerNodeId;
      const samplerNode = samplerNodeId ? getNodeById(samplerNodeId) : null;
      const samplerDesc = formatSamplerDescription(samplerNode);
      const notesTrimmed = (dsNode.dataset.datasetNote || dsNode.dataset.subsetNote || '').trim();
      const bodyText = notesTrimmed || samplerDesc || '';
      let bodyEl = dsNode.querySelector('.workflow-node__dataset-desc');
      if (!bodyEl) {
        bodyEl = document.createElement('div');
        bodyEl.className = 'workflow-node__body workflow-node__dataset-desc';
        dsNode.appendChild(bodyEl);
      }
      dsNode.classList.remove('workflow-node--no-body');
      bodyEl.innerHTML = bodyText ? `<span class="workflow-node__note">${escapeHtml(bodyText)}</span>` : '<span class="workflow-node__note-placeholder">No description.</span>';
    });
    // Normalize connections: support old { from, to } indices and new { fromId, toId, type }; drop edges whose nodes were removed (e.g. sampler)
    const rawConnections = Array.isArray(state.connections) ? state.connections : [];
    connections = rawConnections.map((c) => {
      if (c.fromId != null && c.toId != null) {
        let type = c.type || EDGE_TYPE_PROMPT_TO_PROMPT;
        if (type === 'run-to-assessment') type = EDGE_TYPE_RUN_TO_SCORE;
        if (type === 'score-to-prompt-review') type = EDGE_TYPE_SCORE_TO_PROMPT_REVIEW;
        if (type === 'prompt-review-to-prompt') type = EDGE_TYPE_PROMPT_REVIEW_TO_PROMPT;
        if (type === 'sampler-to-subset') type = EDGE_TYPE_SAMPLER_TO_DATASET;
        if (type === 'subset-to-subset') type = EDGE_TYPE_DATASET_TO_DATASET;
        // A data connection also carries the output it reads and, into a Process, the alias of the code.
        if (type === DATA_EDGE) return { type, fromId: c.fromId, fromPort: c.fromPort || RESULT_PORT, toId: c.toId, ...(c.alias ? { alias: c.alias } : {}) };
        return { fromId: c.fromId, toId: c.toId, type };
      }
      if (typeof c.from === 'number' && typeof c.to === 'number') {
        const fromNode = createdNodes[c.from];
        const toNode = createdNodes[c.to];
        if (fromNode?.dataset?.nodeId && toNode?.dataset?.nodeId) {
          return {
            fromId: fromNode.dataset.nodeId,
            toId: toNode.dataset.nodeId,
            type: EDGE_TYPE_PROMPT_TO_PROMPT,
          };
        }
      }
      return null;
    }).filter(Boolean).filter((c) => getNodeById(c.fromId) && getNodeById(c.toId));
    // Projects from before an Optimize kept its own model: it ran with its Evaluate's model, so
    // copy that over before the Evaluate's model can change (runAnalysisHistory.js keys on it).
    connections.forEach((c) => {
      if (c.type !== EDGE_TYPE_SCORE_TO_PROMPT_REVIEW) return;
      const reviewNode = getNodeById(c.toId);
      const scoreModel = (getNodeById(c.fromId)?.dataset.reviewCredentialId || '').trim();
      if (scoreModel && !(reviewNode.dataset.reviewCredentialId || '').trim()) reviewNode.dataset.reviewCredentialId = scoreModel;
    });
    nodesLayer.querySelectorAll('.workflow-node--score').forEach((scoreNode) => syncScoreNodeProgressFromUpstreamRun(scoreNode));
    nodesLayer.querySelectorAll('.workflow-node--sampler').forEach(updateSamplerProgress);
    refreshNodePorts();
    updateContentSize();
    syncNodeDependencyColors();
    updateEdges();
    getCanvasState();
    root.querySelector('.pipeline-overview-overlay')?.refreshPipelineOverview?.();
    scheduleProcessOutputSync();
    knownPromptRuns = promptRunIds();
    if (opened) {
      projectsOpened += 1;
      void migrateNodeSettings().then(() => mapNodeCredentials());
    }
  }

  function setOnCanvasChange(fn) {
    document.addEventListener('workflow:canvas-changed', fn);
  }

  function setHistorySession(session) {
    if (session !== historySession) {
      pendingRuns.clear();
      pendingRunHistoryRecords.clear();
      pendingProcesses.clear();
      for (const controller of scoreControllers.values()) controller.abort();
      scoreControllers.clear();
      pendingScoreMatches.clear();
    }
    historySession = session;
    historyAnalysisKeys = new Map();
  }

  async function recoverHistoryJobs() {
    const session = historySession;
    if (!session?.projectId || canvasHistoryVersion !== 1) return;
    const currentRecordIds = (await session.resolve(getCanvasState())).currentRecordIds;
    const running = session.index.records.filter((entry) => entry.status === 'running' && ['run', 'process'].includes(entry.kind));
    for (const entry of running) {
      if (session !== historySession) return;
      const record = await session.storage.loadRecord(session.projectId, entry.id);
      if (!record || record.status !== 'running') continue;
      const jobId = String(record.backendJobId || '').trim();
      if (!jobId) {
        await session.putRecord({ ...record, status: 'stopped', updatedAt: new Date().toISOString(), error: 'The app closed before the backend job ID was saved. Resume to run it again.' });
        const live = getNodeById(record.nodeId);
        if (live) {
          if (entry.kind === 'run') live.dataset.runResumable = '1';
          else live.dataset.processResumable = '1';
        }
        await reconcileHistory();
        document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
        continue;
      }
      const node = getNodeById(record.nodeId);
      if (!node) {
        await session.putRecord({ ...record, status: 'failed', updatedAt: new Date().toISOString(), error: 'The node for this job no longer exists.' });
        continue;
      }
      const current = currentRecordIds[record.nodeId] === record.id;
      if (entry.kind === 'run') {
        if (!current) {
          await fetch(`${RUN_API_BASE}/api/run/cancel/${jobId}`, { method: 'POST' }).catch(() => {});
          await session.putRecord({ ...record, status: 'stopped', updatedAt: new Date().toISOString(), error: 'Inputs changed before this Generate could be restored.' });
          continue;
        }
        pendingRunHistoryRecords.set(record.nodeId, record);
        registerPendingRun(record.nodeId, jobId);
        continue;
      }
      if (current) pendingProcesses.add(record.nodeId);
      void (async () => {
        try {
          const { outputs, cancelled } = await waitForProcessJob(jobId, { timeoutMs: 0 });
          const results = {
            outputs,
            statusText: cancelled ? 'Cancelled.' : `${Object.keys(outputs).length} branches returned.`,
          };
          await session.putRecord({
            ...record, status: cancelled ? 'stopped' : 'completed', updatedAt: new Date().toISOString(),
            summary: { ...record.summary, branchCount: Object.keys(outputs).length }, results: { dfResults: results },
          });
          if (session === historySession) {
            await reconcileHistory();
            document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
          }
        } catch (error) {
          try {
            const unavailable = Number(error?.status) === 404;
            await session.putRecord({
              ...record,
              status: unavailable ? 'stopped' : 'failed',
              updatedAt: new Date().toISOString(),
              error: unavailable
                ? 'The Process was interrupted when the app closed. Resume to run it again.'
                : String(error?.message || error),
            });
            if (unavailable && session === historySession) {
              const live = getNodeById(record.nodeId);
              if (live) live.dataset.processResumable = '1';
              await reconcileHistory();
              document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
            }
          } catch (saveError) { console.error('Could not save recovered Process failure', saveError); }
        } finally {
          if (session === historySession) {
            pendingProcesses.delete(record.nodeId);
            document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
          }
        }
      })();
    }
  }

  async function planHistorySelectionForCanvas(recordId) {
    if (!historySession?.projectId || canvasHistoryVersion !== 1) throw new Error('History is not available for this project.');
    return historySession.select(recordId, getCanvasState(), {
      runningNodeIds: [...pendingRuns.keys(), ...pendingProcesses],
    });
  }

  /** Results in History and sampled Dataset outputs both lock their source content. */
  async function getContentLocksForCanvas() {
    const state = getCanvasState();
    // A copy: the History session may cache its map.
    const locks = new Map(historySession?.projectId && canvasHistoryVersion === 1
      ? await historySession.contentLocks(state) : contentLocks([], state));
    // A run in progress holds its Prompts and Datasets too (runTaskLocks.js).
    for (const id of taskLockedIds()) if (!locks.get(id)?.length) locks.set(id, ['run-task']);
    return locks;
  }

  async function isContentLocked(nodeId) {
    if (!nodeId) return false;
    return !!(await getContentLocksForCanvas()).get(nodeId)?.length;
  }

  function getHistoryForNode(nodeId) {
    // No node means no History; a plain Dataset passes no source and must stay editable.
    if (!nodeId || !historySession?.projectId || canvasHistoryVersion !== 1) return null;
    return {
      loadCurrent: () => loadEvaluationRecord(nodeId, { reconcile: false }),
      loadRecord: id => historySession.storage.loadRecord(historySession.projectId, id),
      reconcile: () => getNodeById(nodeId)?.classList.contains('workflow-node--run')
        ? reconcileRunHistory(nodeId) : reconcileHistory(),
      loadEntries: async () => {
        let resolved;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          resolved = await reconcileHistory();
          if (!resolved?.stale) break;
        }
        if (resolved?.stale) throw new Error('Canvas changed while loading History. Try again.');
        return {
          entries: await historySession.displayEntriesForNode(nodeId, getCanvasState(), {
            currentRecordIds: resolved?.currentRecordIds || {},
          }),
          currentId: resolved?.currentRecordIds?.[nodeId] || '',
        };
      },
      select: async (recordId, closeModal) => {
        const otherDetails = [...document.querySelectorAll('.modal-overlay')].filter((el) =>
          el.querySelector('.modal-panel--run-detail, .modal-panel--process, .modal-panel--score-detail'));
        if (otherDetails.length > 1) throw new Error('Close other Generate, Process or Evaluate windows before switching History.');
        const staleDetails = [...document.querySelectorAll('.modal-overlay')].some((el) =>
          el.dataset.workingDatasetNodeId || (el.querySelector('.modal-panel--score-detail') && el.dataset.scoreNodeId !== nodeId));
        if (staleDetails) throw new Error('Close open Dataset and Evaluate windows before switching History.');
        const plan = await planHistorySelectionForCanvas(recordId);
        const changed = plan.changedNodeIds.map((id) => {
          const node = getNodeById(id);
          return node?.dataset?.nodeType === 'run' ? generateDisplayName(node.dataset.runName)
            : (node?.dataset?.datasetName || node?.dataset?.promptName || node?.dataset?.processName || id);
        });
        if (changed.length) {
          const message = `Switch to this history record and restore inputs on: ${changed.slice(0, 10).join(', ')}${changed.length > 10 ? `, and ${changed.length - 10} more` : ''}?`;
          if (!await showConfirm(message, { title: 'Switch History', confirmText: 'Switch' })) return;
        }
        closeModal?.();
        loadCanvasState(plan.state);
        document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
        getNodeById(nodeId)?.click();
      },
      delete: async (recordId) => {
        let resolved;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          resolved = await reconcileHistory();
          if (!resolved?.stale) break;
        }
        if (resolved?.stale) throw new Error('Canvas changed while preparing deletion. Try again.');
        const options = { runningNodeIds: [...pendingRuns.keys(), ...pendingProcesses] };
        const plan = await historySession.planDelete(recordId, getCanvasState(), options);
        const count = plan.records.length;
        const descendants = count > 1 ? ` This also deletes ${count - 1} dependent record${count === 2 ? '' : 's'}.` : '';
        const names = [...new Set(plan.records.map((record) => record.nodeId))];
        const affected = ` Affected nodes: ${names.slice(0, 8).join(', ')}${names.length > 8 ? `, and ${names.length - 8} more` : ''}.`;
        const approved = await showConfirm(`Delete this history record?${descendants}${affected} This cannot be undone.`, {
          title: 'Delete History', confirmText: `Delete ${count} record${count === 1 ? '' : 's'}`,
        });
        if (!approved) return false;
        await historySession.delete(recordId, getCanvasState(), options, plan.ids);
        document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
        return true;
      },
    };
  }

  async function reconcileHistory() {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const result = await reconcileHistoryOnce();
      if (!result?.stale) return result;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return { stale: true };
  }

  function runHistoryInputKey(state, nodeId) {
    const run = state.nodes.find((item) => item.nodeId === nodeId);
    const promptEdge = state.connections.find((edge) => edge.type === EDGE_TYPE_PROMPT_TO_RUN && edge.toId === nodeId);
    const prompt = state.nodes.find((item) => item.nodeId === promptEdge?.fromId);
    const input = runInputSource(state, nodeId);
    const upstream = state.nodes.find((item) => item.nodeId === input?.nodeId);
    // A step's output changes with the record its step currently shows.
    const source = upstream?.type === 'run' || upstream?.type === 'process'
      ? {
        upstreamRecordId: upstream.historyRecordId,
        upstreamState: [upstream.runCompleted, upstream.runPending, upstream.processPending, upstream.processResumable],
      }
      : { dataset: upstream };
    return JSON.stringify({
      input, mapping: run?.runInputToColumn,
      settings: run?.runSettings, credential: run?.runCredentialId,
      historyRecordId: run?.historyRecordId,
      promptId: promptEdge?.fromId, prompt, ...source,
    });
  }

  /**
   * Marks a Generate or Process whose input has no result yet (runHistoryResolver.js): it is shown faded,
   * naming what it waits for. Neither the attribute nor the tooltip is saved.
   */
  /** Its last result no longer matches its inputs (runHistoryResolver.js historyStaleRecordId). */
  function setHistoryStale(live, item) {
    if (item.historyStaleRecordId) live.dataset.historyStaleRecordId = item.historyStaleRecordId;
    else delete live.dataset.historyStaleRecordId;
    live.classList.toggle('workflow-node--stale', !!item.historyStaleRecordId);
    if (item.historyStaleRecordId && !item.waitingForUpstream) {
      live.title = 'Historical: its inputs changed since its last run. Open it to see the earlier result, or run it to update.';
    } else if (!item.waitingForUpstream && live.title.startsWith('Historical:')) live.removeAttribute('title');
  }

  /** The record a node's earlier result is in, while it needs updating; null otherwise. */
  async function loadStaleRecord(nodeId) {
    const id = getNodeById(nodeId)?.dataset.historyStaleRecordId;
    if (!id || !historySession?.projectId) return null;
    try {
      return await historySession.storage.loadRecord(historySession.projectId, id);
    } catch (_) {
      return null;
    }
  }

  function setWaitingForUpstream(live, item) {
    if (item.waitingForUpstream) {
      live.dataset.waitingForUpstream = '1';
      live.title = readStepInputStatus(live).waiting || 'Waiting for upstream results.';
    } else if (live.dataset.waitingForUpstream) {
      delete live.dataset.waitingForUpstream;
      live.removeAttribute('title');
    }
  }

  async function reconcileRunHistory(nodeId) {
    const session = historySession;
    if (!session?.projectId || canvasHistoryVersion !== 1) return null;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const before = getCanvasState();
      const inputKey = runHistoryInputKey(before, nodeId);
      const resolved = await session.resolve(before);
      if (session !== historySession) return null;
      if (inputKey !== runHistoryInputKey(getCanvasState(), nodeId)) continue;
      const item = resolved.state.nodes.find((entry) => entry.nodeId === nodeId && entry.type === 'run');
      const live = getNodeById(nodeId);
      if (!item || !live) return null;
      for (const key of ['runResults', 'runInputContent', 'runOutputFields', 'runCompleted']) {
        if (item[key] == null) delete live.dataset[key];
        else live.dataset[key] = item[key];
      }
      if (item.runResumable) live.dataset.runResumable = '1';
      else delete live.dataset.runResumable;
      if (item.historyRecordId) live.dataset.historyRecordId = item.historyRecordId;
      else delete live.dataset.historyRecordId;
      if (item.historySelectionSignature) live.dataset.historySelectionSignature = item.historySelectionSignature;
      else delete live.dataset.historySelectionSignature;
      setWaitingForUpstream(live, item);
      setHistoryStale(live, item);
      const progress = Number(item.runProgress || 0);
      const bar = live.querySelector('.workflow-node__run-progress');
      if (bar) { bar.style.width = `${progress}%`; bar.setAttribute('aria-valuenow', String(progress)); }
      updateEdges();
      document.dispatchEvent(new CustomEvent('workflow:history-resolved', { detail: resolved }));
      return resolved;
    }
    throw new Error('Run inputs changed while preparing history. Try again.');
  }

  async function reconcileHistoryOnce() {
    if (!historySession?.projectId || canvasHistoryVersion !== 1) return null;
    const session = historySession;
    const revision = historyRevision;
    const before = getCanvasState();
    const resolved = await session.resolve(before);
    const initialKeys = await analysisInputKeys(resolved.state, resolved.currentRecordIds);
    const priorKeys = historyAnalysisKeys;
    for (const node of before.nodes) {
      if (node.type !== 'promptReview' || !node.evaluateRecordId) continue;
      // A pinned Optimize key never follows live inputs. Inline saved results are safe to persist
      // on first load, while an absent inline cache must not overwrite the saved History result.
      const reviewKey = initialKeys.review.get(node.nodeId);
      if (reviewKey && node.reviewResult) {
        await session.saveAnalysis(node.nodeId, 'review', reviewKey, {
          reviewResult: node.reviewResult || null, reviewProgress: node.reviewProgress || 0,
        });
      }
    }
    const reviewKeys = (await analysisInputKeys(resolved.state, resolved.currentRecordIds)).review;
    for (const node of resolved.state.nodes) {
      if (node.type !== 'promptReview' || !node.evaluateRecordId) continue;
      const key = reviewKeys.get(node.nodeId);
      const saved = key ? await session.analysisRecord(node.nodeId, 'review', key.signature) : null;
      if (saved) {
        node.reviewResult = saved.results?.reviewResult || undefined;
        if (node.type === 'promptReview') node.reviewProgress = saved.results?.reviewProgress || 0;
      } else {
        delete node.reviewResult;
        if (node.type === 'promptReview') delete node.reviewProgress;
      }
    }
    if (revision !== historyRevision || session !== historySession) return { stale: true };
    const streamingReviewIds = new Set([...pendingReviews.keys(), ...pendingReviewNodeIds]);
    for (const item of resolved.state.nodes) {
      const live = getNodeById(item.nodeId);
      if (!live) continue;
      if (item.type === 'run') {
        for (const key of ['runResults', 'runInputContent', 'runOutputFields', 'runCompleted']) {
          if (item[key] == null) delete live.dataset[key];
          else live.dataset[key] = item[key];
        }
        const progress = Number(item.runProgress || 0);
        if (item.runResumable) live.dataset.runResumable = '1';
        else delete live.dataset.runResumable;
        if (item.historyRecordId) live.dataset.historyRecordId = item.historyRecordId;
        else delete live.dataset.historyRecordId;
        if (item.historySelectionSignature) live.dataset.historySelectionSignature = item.historySelectionSignature;
        else delete live.dataset.historySelectionSignature;
        setWaitingForUpstream(live, item);
        setHistoryStale(live, item);
        const bar = live.querySelector('.workflow-node__run-progress');
        if (bar) { bar.style.width = `${progress}%`; bar.setAttribute('aria-valuenow', String(progress)); }
      } else if (item.type === 'process') {
        if (item.dfResults == null) delete live.dataset.processDfResults;
        else live.dataset.processDfResults = item.dfResults;
        const progress = item.dfResults ? 100 : 0;
        if (item.processResumable) live.dataset.processResumable = '1';
        else delete live.dataset.processResumable;
        if (item.historyRecordId) live.dataset.historyRecordId = item.historyRecordId;
        else delete live.dataset.historyRecordId;
        if (item.historySelectionSignature) live.dataset.historySelectionSignature = item.historySelectionSignature;
        else delete live.dataset.historySelectionSignature;
        setWaitingForUpstream(live, item);
        setHistoryStale(live, item);
        const bar = live.querySelector('.workflow-node__process-progress');
        if (bar) { bar.style.width = `${progress}%`; bar.setAttribute('aria-valuenow', String(progress)); }
      } else if (item.type === 'score') {
        if (item.historyRecordId) live.dataset.historyRecordId = item.historyRecordId;
        else delete live.dataset.historyRecordId;
        setHistoryStale(live, item);
        if (item.scoreMatchResult == null) delete live.dataset.scoreMatchResult;
        else live.dataset.scoreMatchResult = item.scoreMatchResult;
        if (item.scoreMatchError == null) delete live.dataset.scoreMatchError;
        else live.dataset.scoreMatchError = item.scoreMatchError;
        if (item.scoreRowExcludedFromScoring == null) delete live.dataset.scoreRowExcludedFromScoring;
        else live.dataset.scoreRowExcludedFromScoring = JSON.stringify(item.scoreRowExcludedFromScoring);
        if (item.reviewResult == null) delete live.dataset.reviewResult;
        else live.dataset.reviewResult = item.reviewResult;
        syncScoreNodeProgressFromUpstreamRun(live);
      } else if (item.type === 'promptReview') {
        const scoreId = item.evaluateNodeId || resolved.state.connections.find(edge => edge.type === 'score-to-prompt-review' && edge.toId === item.nodeId)?.fromId;
        const score = resolved.state.nodes.find(node => node.nodeId === scoreId);
        const earlier = optimizationSourceIsEarlier(item, score);
        if (earlier) live.dataset.reviewSourceEarlier = '1'; else delete live.dataset.reviewSourceEarlier;
        live.classList.toggle('workflow-node--stale', earlier);
        if (earlier) live.title = optimizationApplyBlockReason(item, score);
        else if (live.title.startsWith('Historical:') || live.title === 'This optimization uses a different Evaluate History record.' || live.title === 'This optimization is based on an earlier evaluation.') live.removeAttribute('title');
        // The poller rebuilds a running Review from the live node; replacing it here would drop the
        // prompt text and comparison rows saved at start, leaving an empty Review window.
        if (streamingReviewIds.has(item.nodeId)) continue;
        if (item.reviewResult == null) delete live.dataset.reviewResult;
        else live.dataset.reviewResult = item.reviewResult;
        setReviewNodeProgress(live, Number(item.reviewProgress || 0));
        if (item.reviewInterrupted || item.reviewPending) live.dataset.reviewInterrupted = '1';
        else {
          let incomplete = false;
          try { incomplete = JSON.parse(item.reviewResult || '{}')?.streamComplete === false; } catch (_) {}
          if (incomplete) live.dataset.reviewInterrupted = '1';
          else delete live.dataset.reviewInterrupted;
        }
      }
    }
    historyAnalysisKeys = new Map([
      ...[...initialKeys.score].map(([id, key]) => [`score:${id}`, key]),
      ...[...reviewKeys].map(([id, key]) => [`review:${id}`, key]),
    ]);
    // A running Review keeps the key it started with, so its result is saved under the inputs it was made from.
    for (const id of streamingReviewIds) {
      if (priorKeys?.has(`review:${id}`)) historyAnalysisKeys.set(`review:${id}`, priorKeys.get(`review:${id}`));
    }
    refreshNodePorts();
    updateEdges();
    document.dispatchEvent(new CustomEvent('workflow:history-resolved', { detail: resolved }));
    return resolved;
  }

  /**
   * Replace the canvas with a state the Agent computed (agent/operations/changeSet.js) and the user
   * approved. One canvas-changed event follows the load, so the whole proposal is one undo step.
   */
  function applyAgentCanvasState(nextState, { highlightNodeIds = [] } = {}) {
    if (pendingScoreMatches.size) {
      throw new Error('Evaluate code matching is running. Wait for it to finish before applying changes.');
    }
    // A node's detail window keeps a reference to its element; rebuilding the canvas under it
    // would leave its edits writing to a detached node.
    // The Pipeline Run History window stays in the page, hidden, once the panel has opened; it holds
    // no node element either way.
    const openWindows = Array.from(document.querySelectorAll('.modal-overlay')).filter((el) => (
      !el.hidden && !['agent-window-overlay', 'pipeline-overview-overlay', 'pipeline-runs-overlay'].some((name) => el.classList.contains(name))
    ));
    if (openWindows.length) {
      throw new Error('A node window is open on the canvas. Close it, then apply the proposal again.');
    }
    // Runs and reviews in flight keep job bookkeeping on their elements that saved state leaves out
    // (resume offsets, stage lists); carry it over to the rebuilt elements.
    const carried = new Map();
    for (const id of new Set([...pendingRuns.keys(), ...pendingReviews.keys(), ...pendingReviewNodeIds])) {
      const el = getNodeById(id);
      if (el) carried.set(id, { ...el.dataset });
    }
    loadCanvasState(nextState);
    for (const [id, data] of carried) {
      const el = getNodeById(id);
      if (!el) continue;
      for (const [key, value] of Object.entries(data)) {
        if (!(key in el.dataset)) el.dataset[key] = value;
      }
    }
    document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
    highlightPipelineNodes(highlightNodeIds);
    if (highlightNodeIds.length) setTimeout(() => highlightPipelineNodes([]), 2500);
  }

  /**
   * Run a Process node's saved code (the Agent's run_nodes) and store its output on the node the way
   * its detail view does, so the node shows 100% and its branches can be saved as Datasets.
   */
  // The output branches each Process's code returns (processOutputPorts.js), detected by the backend
  // whenever the code changes, however it changed: window, Agent, undo, or opening a project. The
  // detection is stored with the code's hash, so unchanged code is never sent again. Storing it emits
  // no canvas change: that would make an undo step of whatever History reconciled in the meantime.
  // The next real change saves it, and a project opened without it detects again.
  const processOutputDetections = new Map(); // node id -> hash of the code being detected
  let processOutputSyncTimer = null;
  const processCodeOf = (node) => resolveDataframeProcessCode({ dfCode: node.dataset.processDfCode, code: node.dataset.processCode }) || '';
  async function syncProcessOutputPorts() {
    let changed = false;
    await Promise.all(Array.from(nodesLayer.querySelectorAll('.workflow-node--process'), async (node) => {
      const nodeId = node.dataset.nodeId;
      const hash = await codeHashOf(processCodeOf(node));
      if (parseProcessOutputPorts(node.dataset.processOutputPorts)?.codeHash === hash) return;
      if (processOutputDetections.get(nodeId) === hash) return;
      processOutputDetections.set(nodeId, hash);
      try {
        const detected = await detectProcessOutputs(processCodeOf(node));
        const live = getNodeById(nodeId);
        // Code edited while this was in flight: the sync that edit triggered detects the new code.
        if (!live || await codeHashOf(processCodeOf(live)) !== hash) return;
        live.dataset.processOutputPorts = JSON.stringify({
          ports: detected.ok ? detected.ports : [],
          dynamic: detected.ok && detected.dynamic === true,
          error: detected.ok ? '' : String(detected.error || 'Could not read the Process code.'),
          codeHash: hash,
        });
        changed = true;
      } catch (error) {
        // Backend unavailable: keep the last detection; the next canvas change tries again.
        console.warn('Could not detect Process outputs:', error);
      } finally {
        if (processOutputDetections.get(nodeId) === hash) processOutputDetections.delete(nodeId);
      }
    }));
    if (changed) {
      refreshNodePorts();
      updateEdges(); // the branch ports change the node's height
      // Not a canvas change (no undo step); the Pipeline still redraws its branches.
      document.dispatchEvent(new CustomEvent('workflow:process-outputs-changed'));
      // A reader of a branch that came or went says so without waiting for History to resolve again.
      nodesLayer.querySelectorAll('.workflow-node[data-waiting-for-upstream="1"]').forEach((node) => {
        node.title = readStepInputStatus(node).waiting || 'Waiting for upstream results.';
      });
    }
  }
  function scheduleProcessOutputSync() {
    clearTimeout(processOutputSyncTimer);
    processOutputSyncTimer = setTimeout(() => { void syncProcessOutputPorts(); }, 500);
  }
  document.addEventListener('workflow:canvas-changed', scheduleProcessOutputSync);

  async function runProcessNode(nodeId, { signal, onStarted, timeoutMs, fresh = false } = {}) {
    if (pendingProcesses.has(nodeId) || hasNodeExecution(nodeId)) throw new Error('Process is already running.');
    if (historySession?.projectId && canvasHistoryVersion === 1) {
      let sync;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        sync = await reconcileHistory();
        if (!sync?.stale) break;
      }
      if (sync?.stale) throw new Error('Canvas inputs changed while preparing Process history. Try again.');
    }
    const processNode = getNodeById(nodeId);
    if (!processNode?.classList.contains('workflow-node--process')) throw new Error('Process node was not found.');
    const code = resolveDataframeProcessCode({ dfCode: processNode.dataset.processDfCode, code: processNode.dataset.processCode });
    if (!code) throw new Error('The Process has no code.');
    const executionBindings = readProcessExecutionInputs(processNode, code);
    const session = historySession?.projectId && canvasHistoryVersion === 1 ? historySession : null;
    let record = session ? (await session.reserve(getCanvasState(), nodeId, { fresh })).record : null;
    if (record) {
      processNode.dataset.historyRecordId = record.id;
      delete processNode.dataset.processDfResults;
      delete processNode.dataset.processResults;
      await reconcileHistory();
    }
    pendingProcesses.add(nodeId);
    delete processNode.dataset.processResumable;
    document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
    const setProgress = (el, percent) => {
      const bar = el?.querySelector('.workflow-node__process-progress');
      if (!bar) return;
      bar.style.width = `${percent}%`;
      bar.setAttribute('aria-valuenow', String(percent));
    };
    setProgress(processNode, 0);
    let execution;
    const control = registerNodeJob(nodeId, async (jobId) => {
      const res = await fetch(`${RUN_API_BASE}/api/process/df/run/cancel/${jobId}`, { method: 'POST' });
      if (!res.ok) throw new Error('Could not stop Process.');
    });
    try {
      execution = await runProcessCode({
        code, bindings: executionBindings, signal, timeoutMs,
        onStarted: async (jobId) => {
          await control.started(jobId);
          if (record) {
            record = { ...record, backendJobId: jobId, updatedAt: new Date().toISOString() };
            await session.putRecord(record);
          }
          onStarted?.(jobId);
        },
      });
    } catch (error) {
      pendingProcesses.delete(nodeId);
      if (record) {
        record = { ...record, status: 'failed', updatedAt: new Date().toISOString(), error: String(error?.message || error) };
        await session.putRecord(record);
      }
      throw error;
    } finally { control.release(); }
    const { outputs, cancelled } = execution;
    // The canvas may have been rebuilt while the job ran (an applied proposal); write to the live node.
    const liveNode = getNodeById(nodeId);
    if (!liveNode) {
      pendingProcesses.delete(nodeId);
      if (record) await session.putRecord({ ...record, status: 'failed', updatedAt: new Date().toISOString(), error: 'The Process node was removed while it ran.' });
      throw new Error('The Process node was removed while it ran.');
    }
    const branchCount = Object.keys(outputs).length;
    const branchesText = `${branchCount} branch${branchCount === 1 ? '' : 'es'}`;
    liveNode.dataset.processDfResults = JSON.stringify({
      outputs,
      statusText: cancelled ? `Cancelled. ${branchesText} returned before stopping.` : `${branchesText} returned.`,
    });
    if (record) {
      record = {
        ...record, status: cancelled ? 'stopped' : 'completed', updatedAt: new Date().toISOString(),
        summary: { ...record.summary, branchCount },
        results: { dfResults: JSON.parse(liveNode.dataset.processDfResults) },
      };
      await session.putRecord(record);
    }
    if (cancelled) liveNode.dataset.processResumable = '1';
    else delete liveNode.dataset.processResumable;
    pendingProcesses.delete(nodeId);
    delete liveNode.dataset.processResults;
    setProgress(liveNode, 100);
    document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
    return { outputs, cancelled };
  }

  // ---------- Run to here (docs/design/RUN_TO_HERE_PLAN.md, runPlan.js, runTo.js) ----------

  /** Settings and the credentials that exist, for planning a run; plus each model's name for the plan. */
  async function loadRunPlanContext() {
    const [settings, credentials] = await Promise.all([
      fetch(`${RUN_API_BASE}/api/settings`).then((res) => (res.ok ? res.json() : {})).catch(() => ({})),
      fetch(`${RUN_API_BASE}/api/credentials`).then((res) => (res.ok ? res.json() : [])).catch(() => []),
    ]);
    const list = Array.isArray(credentials) ? credentials : [];
    return {
      settings: settings || {},
      credentialIds: new Set(list.map((credential) => credential.id)),
      modelLabels: new Map(list.map((credential) => [credential.id, credential.model || credential.llm || credential.id])),
    };
  }

  /**
   * Plan a single-node run, pipeline continuation, or fresh pipeline restart. Resume is a no-op
   * when every result is current. Restart always shows its plan and keeps previous History.
   * @param {{ single?: 'run'|'skip', onShowNode?: () => void, onlyThis?: boolean,
   *   mode?: 'only'|'resume'|'restart'|'resume-node', freshNodeIds?: string[] }} options single:
   *   when only this step needs running, 'run' runs it here and 'skip' returns { status: 'single' } so
   *   the window that asked runs it its own way. onShowNode: called before the plan shows a node on the
   *   canvas, so the window that asked can close instead of covering it. onlyThis is a legacy alias
   *   for mode: only. freshNodeIds carries unstarted work from an interrupted Restart.
   */
  async function runToHere(nodeId, { single = 'run', onShowNode, onlyThis = false, mode = onlyThis ? 'only' : 'resume', freshNodeIds = [] } = {}) {
    const title = RUN_ACTION_LABELS[mode] || 'Run';
    const projectId = getCurrentProjectId();
    await reconcileHistory();
    const context = await loadRunPlanContext();
    if (getCurrentProjectId() !== projectId) return { status: 'cancelled' };
    const planOptions = { mode, freshNodeIds };
    const plan = planRunTo(getCanvasState(), nodeId, context, planOptions);
    if (!plan.problems.length && plan.toRun === 0) return { status: 'completed', plan, steps: [] };
    const lone = !plan.problems.length && plan.toRun === 1 && plan.steps.at(-1)?.action !== 'reuse';
    if (lone && single === 'skip') return { status: 'single' };
    if (!lone || mode === 'restart') {
      const start = await openRunPlanDialog({
        plan,
        modelLabel: (id) => context.modelLabels.get(id) || id,
        showNode: (id) => { onShowNode?.(); revealNode(id); },
      });
      if (!start) return { status: 'cancelled' };
    }
    if (getCurrentProjectId() !== projectId) return { status: 'cancelled' };
    const task = await runPlanned(nodeId, { context, approvedPlan: plan, planOptions });
    if (task.status === 'failed') {
      const failed = task.steps.find((step) => step.status === 'failed');
      showAlert(task.error || failed?.message || `"${failed?.name}" failed.`, { title });
    }
    return task;
  }

  // ---------- Executions: one record per Run to here (executionRecords.js) ----------

  let executionRecords = [];
  let executionRecordsKey = null;
  let executionRecordsLoading = null;
  let executionRecordsSave = Promise.resolve();
  /** Record id → the AbortController of its run in this window. */
  const activeExecutions = new Map();
  let executionsPanel = null;

  /** The open project's records, loaded once per project; ones a closed app left running end as stopped. */
  function ensureExecutionRecords() {
    const key = getCurrentProjectId() || '';
    if (key === executionRecordsKey) return Promise.resolve(executionRecords);
    if (executionRecordsLoading?.key === key) return executionRecordsLoading.promise;
    const promise = (async () => {
      let records = [];
      try {
        records = await loadExecutionRecords(key);
      } catch (error) {
        console.error('Load run records:', error);
      }
      if ((getCurrentProjectId() || '') !== key) return executionRecords;
      const ended = endInterruptedRecords(records, new Set(activeExecutions.keys()), Date.now());
      executionRecords = ended.records;
      executionRecordsKey = key;
      executionRecordsLoading = null;
      if (ended.changed) persistExecutionRecords(key);
      executionsPanel?.refresh();
      return executionRecords;
    })();
    executionRecordsLoading = { key, promise };
    return promise;
  }

  function persistExecutionRecords(key) {
    const records = executionRecords;
    executionRecordsSave = executionRecordsSave
      .then(() => saveExecutionRecords(key, records))
      .catch((error) => console.error('Save run records:', error));
  }

  /** Adds or replaces a record of project `key`; ignored once another project is open. */
  function putExecutionRecord(key, record) {
    if (key !== executionRecordsKey) return;
    const index = executionRecords.findIndex((item) => item.id === record.id);
    executionRecords = index < 0 ? [...executionRecords, record]
      : executionRecords.map((item) => (item.id === record.id ? record : item));
    executionsPanel?.refresh();
    persistExecutionRecords(key);
  }

  /**
   * Runs the plan up to `nodeId` (runTo.js) and keeps its record in Executions from its first step.
   * A run refused before any step starts leaves no record. Used by Execute and the Agent's run_to.
   * @param {{ context: object, planOptions?: object, approvedPlan?: object, signal?: AbortSignal,
   *   source?: 'user'|'agent', onStep?: (step: object, task: object) => void }} options planOptions:
   *   as for planRunTo (Run this step, run again)
   */
  async function runPlanned(nodeId, { context, planOptions = {}, approvedPlan, signal, source = 'user', onStep } = {}) {
    await ensureExecutionRecords();
    const key = executionRecordsKey;
    let record = newExecutionRecord(planRunTo(getCanvasState(), nodeId, context, planOptions), {
      id: globalThis.crypto.randomUUID(), now: Date.now(), source,
    });
    rememberLastRunRoute(nodeId, record, context);
    const controller = new AbortController();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener('abort', () => controller.abort(), { once: true });
    activeExecutions.set(record.id, controller);
    let recorded = false;
    const update = (task, ended) => {
      record = updateExecutionRecord(record, task, { now: Date.now(), ended });
      recorded = true;
      putExecutionRecord(key, record);
    };
    const env = { getCanvasState, startRunNode, stopRunNode, runProcessNode, inspectNode };
    try {
      const task = await runTo(nodeId, env, {
        context, planOptions, approvedPlan, signal: controller.signal,
        onStep: (step, current) => {
          update(current, false);
          onStep?.(step, current);
        },
      });
      if (recorded) update(task, true);
      return task;
    } finally {
      activeExecutions.delete(record.id);
      executionsPanel?.refresh();
    }
  }

  /** Ask the backend to stop a Generate in flight; the run poll picks up the cancelled status. */
  async function stopRunNode(nodeId) {
    const runId = pendingRuns.get(nodeId);
    if (!runId) return;
    await fetch(`${RUN_API_BASE}/api/run/cancel/${runId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }).catch(() => {});
  }

  /** Ask the backend to stop a Review in flight. */
  async function stopReviewNode(nodeId) {
    await fetch(`${RUN_API_BASE}/api/review/cancel/by-node/${encodeURIComponent(nodeId)}`, { method: 'POST' }).catch(() => {});
  }

  async function stopNodeTask(nodeId) {
    if (await stopNodeExecution(nodeId)) return;
    const node = getNodeById(nodeId);
    const runId = pendingRuns.get(nodeId);
    let path;
    if (node?.dataset.nodeType === 'run' && runId) path = `/api/run/cancel/${encodeURIComponent(runId)}`;
    else if (pendingReviews.has(nodeId) || pendingReviewNodeIds.has(nodeId)) path = `/api/review/cancel/by-node/${encodeURIComponent(nodeId)}`;
    else throw new Error('That node has no active task to stop.');
    const res = await fetch(`${RUN_API_BASE}${path}`, { method: 'POST' });
    if (!res.ok) throw new Error('The cancellation request failed.');
  }

  /** A Score's comparison rows: the saved ones, or rebuilt from its live Run and ground truth. */
  async function getScoreComparisonRows(nodeId) {
    const record = await loadEvaluationRecord(nodeId);
    return record?.results?.comparisonRows || [];
  }

  /** The Agent's view of one node (agent/canvas/workflowNodeInspector.js) with live Score metrics. */
  async function inspectNode(nodeId, options = {}) {
    const history = historySession?.projectId && canvasHistoryVersion === 1
      ? await reconcileHistory() : null;
    const result = inspectWorkflowNode(getCanvasState(), nodeId, {
      ...options,
      extractInputFields,
      contentLocks: await getContentLocksForCanvas(),
    });
    if (result?.found && ['run', 'process', 'score'].includes(result.type) && history && !history.stale) {
      result.history = await historySession.displayEntriesForNode(nodeId, getCanvasState(), {
        currentRecordIds: history.currentRecordIds || {},
      });
      result.currentHistoryRecordId = history.currentRecordIds?.[nodeId] || null;
    }
    if (!result?.found || result.type !== 'score') return result;
    const enriched = enrichInspectScoreResultWithComparisonRows(result, await getScoreComparisonRows(nodeId));
    const evaluation = await loadEvaluationRecord(nodeId, { reconcile: false });
    if (evaluation) enriched.details.metrics = evaluation.results.metrics;
    return enriched;
  }

  // Web-only empty-canvas guidance: nothing here before pointed a new user at the top bar's
  // icons or the User Guide, so a brand-new (or freshly-opened, still-empty) project just looked
  // like a blank grid with no indication of what to do next. Desktop is untouched — its users
  // are assumed to already know the app. Driven by a MutationObserver on nodesLayer rather than
  // hooking every node-add/remove/load code path individually, so it stays correct regardless of
  // which of those (there are many: toolbar buttons, the agent, merge, project load) changed it.
  if (!isElectron) {
    const emptyState = document.createElement('div');
    emptyState.className = 'workflow-empty-state';
    emptyState.innerHTML = `
      <div class="workflow-empty-state__box">
        <p class="workflow-empty-state__title">Start your pipeline</p>
        <p class="workflow-empty-state__body">
          Describe your task to the Agent Assistant on the right and it will build the pipeline with you.
          Or add a Dataset and a Prompt from the top bar and connect them yourself.
        </p>
        <p class="workflow-empty-state__link">
          <a href="/guide" target="_blank" rel="noopener">Open the User Guide &rarr;</a>
        </p>
      </div>
    `;
    canvas.appendChild(emptyState);

    refreshEmptyState = () => {
      emptyState.hidden = projectLoading || nodesLayer.children.length > 0;
    };
    refreshEmptyState();
    new MutationObserver(refreshEmptyState).observe(nodesLayer, { childList: true });
  }

  let panelVisibility = { pipeline: false, agent: false };
  let appErrorCount = 0;
  let optimizationVisible = false;
  let optimizationPanel = null;
  function syncPanelButtons() {
    for (const [button, visible, label] of [
      [currentPipelineBtn, panelVisibility.pipeline, isElectron ? 'Toggle Panel' : 'Toggle bottom panel'],
      [agentAssistantBtn, panelVisibility.agent, isElectron ? 'Toggle Agent Side Bar' : 'Toggle Agent Assistant'],
    ]) {
      button.classList.toggle('is-open', visible);
      button.setAttribute('aria-expanded', String(visible));
      button.setAttribute('aria-label', label);
      button.title = label;
    }
    panelErrorBadge.hidden = !appErrorCount;
    panelErrorBadge.textContent = appErrorCount > 99 ? '99+' : String(appErrorCount);
    if (isElectron) {
      pipelineToggleIcon.replaceChildren(iconLayoutPanel(panelVisibility.pipeline));
      agentToggleIcon.replaceChildren(iconLayoutSidebarRight(panelVisibility.agent));
    }
  }
  /**
   * The route of this Run to here (every upstream step, as a resume plan lists them) becomes the last-run
   * route of each Pipeline that has this step, so the project says which route ran last.
   */
  function rememberLastRunRoute(nodeId, record, context) {
    try {
      const state = getCanvasState();
      const { route, input_dataset_ids } = planRoutePayload(state, planRunTo(state, nodeId, context, { mode: 'resume' }));
      if (!route.length) return;
      const entry = { route, input_dataset_ids, runId: record.id, at: record.createdAt, targetNodeId: nodeId };
      const keys = detectPipelines(state).filter(item => item.nameKey && pipelineStepNodeIds(item).has(nodeId)).map(item => item.nameKey);
      if (!keys.length) return;
      pipelineLastRuns = { ...pipelineLastRuns, ...Object.fromEntries(keys.map(key => [key, entry])) };
      document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
      root.querySelector('.pipeline-overview-overlay')?.refreshPipelineOverview?.();
    } catch (error) {
      console.warn('Could not record the last-run route:', error);
    }
  }
  function setPipelineRoute(nameKey, entry) {
    if (!nameKey || sameJson(pipelineRoutes[nameKey], entry)) return;
    pipelineRoutes = { ...pipelineRoutes, [nameKey]: entry };
    document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
  }
  /**
   * An older project (no nodeSettingsVersion): its Generate and Score nodes get the Settings values they
   * used to read, where they have none (backend node_settings.migrate_state), and a notice lists them once.
   */
  /*
   * Nodes using a credential this computer does not have: the mapping window (nodeCredentialMapping.js).
   * After the migration notice, if there was one; skipped if the canvas changed meanwhile.
   */
  let projectsOpened = 0;
  async function mapNodeCredentials() {
    const project = projectsOpened;
    try {
      const credentials = await fetch(`${BACKEND_API_BASE}/api/credentials`).then((res) => (res.ok ? res.json() : null)).catch(() => null);
      if (!Array.isArray(credentials) || project !== projectsOpened) return;
      const missing = missingCredentials(getCanvasState(), credentials);
      if (!missing.length) return;
      while (document.querySelector('.modal-overlay--alert') && project === projectsOpened) await new Promise((r) => setTimeout(r, 200));
      if (project !== projectsOpened) return;
      const result = await openCredentialMappingDialog(missing, credentials);
      if (project !== projectsOpened) return;
      // Only nodes that still use the missing credential (the user may have changed one meanwhile).
      const updates = mappedNodeUpdates(missing, result?.choices || {}, credentials);
      const stillMissing = new Set(missingCredentials(getCanvasState(), credentials).flatMap((entry) => entry.nodes.map((n) => n.nodeId)));
      applyCredentialUpdates(Object.fromEntries(Object.entries(updates).filter(([nodeId]) => stillMissing.has(nodeId))), getNodeById);
      document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
    } catch (error) {
      console.warn('Could not check the nodes\' credentials:', error);
    }
  }

  async function migrateNodeSettings() {
    if (nodeSettingsVersion === 1) return;
    const revision = historyRevision;
    try {
      const [response, credentials] = await Promise.all([
        fetch(`${BACKEND_API_BASE}/api/node-settings/migrate`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ state: getCanvasState() }),
        }),
        fetch(`${BACKEND_API_BASE}/api/credentials`).then((res) => (res.ok ? res.json() : [])).catch(() => []),
      ]);
      if (!response.ok || revision !== historyRevision || nodeSettingsVersion === 1) return;
      const { state, written } = await response.json();
      const modelOf = new Map((Array.isArray(credentials) ? credentials : []).map((c) => [c.id, c.model || c.llm || c.id]));
      for (const node of state?.nodes || []) {
        if (node.type === 'run' && node.runCredentialId && !node.runModel && modelOf.has(node.runCredentialId)) node.runModel = modelOf.get(node.runCredentialId);
        if (node.type === 'score' && node.reviewCredentialId && !node.reviewModel && modelOf.has(node.reviewCredentialId)) node.reviewModel = modelOf.get(node.reviewCredentialId);
        applyNodeSettings(getNodeById(node.nodeId), node);
      }
      nodeSettingsVersion = 1;
      document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
      const text = migrationNoticeText(written, (id) => modelOf.get(id) || id);
      if (text) showAlert(text, { title: 'Settings moved into the nodes' });
    } catch (error) {
      console.warn('Could not move Settings into the nodes:', error);
    }
  }

  function renamePipeline(nameKey, name) {
    const trimmed = String(name || '').trim();
    if (!trimmed) throw new Error('Enter a Pipeline name.');
    if (!detectPipelines(getCanvasState()).some(item => item.nameKey === nameKey)) {
      throw new Error('This Pipeline changed. Try renaming it again.');
    }
    if (pipelineNames[nameKey] === trimmed) return;
    pipelineNames = { ...pipelineNames, [nameKey]: trimmed };
    document.dispatchEvent(new CustomEvent('workflow:canvas-changed'));
  }
  const workspacePanels = createWorkspacePanels(root, canvas, ({ pipeline, agent, tab }) => {
    panelVisibility = { pipeline, agent };
    syncPanelButtons();
    if (pipeline) {
      showPipelineOverviewModal(() => detectPipelines(getCanvasState()), {
        host: workspacePanels.pipelineHost,
        getCanvasState,
        onRenamePipeline: renamePipeline,
        getRouteState: () => ({ routes: pipelineRoutes, lastRuns: pipelineLastRuns }),
        onRouteSelectionChange: setPipelineRoute,
        highlightCanvasNodes: highlightPipelineNodes,
        focusCanvasNodes: focusPipelineNodes,
      });
    }
    if (agent) mountAgentPanel();
    if (!pipeline || tab !== 'pipeline') highlightPipelineNodes([]);
    optimizationVisible = pipeline && tab === 'optimization';
    if (optimizationVisible) void optimizationPanel?.refresh();
    else optimizationPanel?.clearHighlight();
  }, {
    bottomTabs: [
      { id: 'pipeline', label: 'Pipeline' },
      // Id kept from "Prompt Version": the open tab is saved by id.
      { id: 'optimization', label: 'Prompt' },
      // Id kept from "Executions": the open tab is saved by id. Process steps are recorded here too.
      { id: 'executions', label: 'Run' },
      ...(isElectron ? [{ id: 'log', label: 'Log' }] : []),
    ],
    onCollapse: () => currentPipelineBtn.focus(),
    // On the web the Agent Assistant is the main way in, so it is open each time a workspace opens.
    openOnLoad: isElectron ? [] : ['agent'],
  });
  optimizationPanel = mountPromptOptimizationPanel(workspacePanels.tabHost('optimization'), {
    getCanvasState,
    focusCanvasNodes: focusPipelineNodes,
    comparePrompts: (fromId, toId) => openEdgeDetailModal({ fromId, toId }),
    highlightCanvasNodes: highlightPipelineNodes,
  });
  executionsPanel = mountExecutionsPanel(workspacePanels.tabHost('executions'), {
    getRecords: () => executionRecords,
    isActive: (recordId) => activeExecutions.has(recordId),
    onStop: (recordId) => activeExecutions.get(recordId)?.abort(),
    // Plans the target again: finished steps are reused, a stopped Run continues.
    onResume: (record) => {
      if (!getNodeById(record.targetNodeId)) {
        showAlert('That step is no longer on the canvas.', { title: 'Run' });
        return;
      }
      void runToHere(record.targetNodeId, executionResumeOptions(record));
    },
    revealNode,
  });
  document.addEventListener('workflow:project-changed', () => { void ensureExecutionRecords(); });
  void ensureExecutionRecords();
  // Rebuild visible families when names, version connections, rounds or Optimize methods change.
  let optimizationRefreshTimer = null;
  const scheduleOptimizationRefresh = () => {
    if (!optimizationVisible) return;
    clearTimeout(optimizationRefreshTimer);
    optimizationRefreshTimer = setTimeout(() => { void optimizationPanel.refresh(); }, 400);
  };
  document.addEventListener('workflow:canvas-changed', scheduleOptimizationRefresh);
  document.addEventListener('workflow:history-resolved', scheduleOptimizationRefresh);
  document.addEventListener('workflow:history-resolved', () => getCanvasState());
  if (isElectron) {
    mountBackendLogPanel(workspacePanels.tabHost('log'));
    // The bottom panel is there with or without a project, so errors always have its Log tab.
    setLogPanelAvailable(true);
    subscribeAppErrors((list) => {
      appErrorCount = list.length;
      workspacePanels.setTabBadge('log', list.length);
      syncPanelButtons();
    });
  }
  new ResizeObserver(() => updateContentSize()).observe(canvas);
  return {
    getCanvasState,
    inspectNode,
    setProjectLoading,
    addScoreNode,
    updateScoreNode,
    updateScoreRowSelection,
    createAndRunReviewNode,
    verifyReviewSuggestions,
    acceptReviewSuggestions,
    applyReviewSuggestions,
    startRunNode,
    stopRunNode,
    runProcessNode,
    stopReviewNode,
    addSamplerNode,
    addPromptNode,
    addDatasetNode,
    importPubmedDataset,
    importClinicaltrialsDataset,
    importPreprintDataset,
    importChemblDataset,
    loadCanvasState,
    setHistorySession,
    recoverHistoryJobs,
    reconcileHistory,
    setOnCanvasChange,
    syncProjectPanels,
    setAgentProjectCreator,
    panelToggles,
    isPromptNameAlreadyUsed,
    isDatasetNameAlreadyUsed,
    shutdownRunPoll,
    clearSelection,
    deleteSelectedNodes,
    getUsedAssetIds,
  };
}
