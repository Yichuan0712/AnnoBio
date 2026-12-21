/**
 * What a node's settings can hold and how a new node is filled (NODE_SETTINGS_DESIGN_CN.md), shared by the
 * settings form (nodeSettingsForm.js) and the Agent's changes (agent/operations/changeSet.js). The rules
 * match backend/node_settings.py (prefill_run_settings / prefill_review_settings). Pure.
 */

export const RUN_NODE_DEFAULTS = { run_max_tokens: 8192, run_max_retries: 2 };
export const REVIEW_NODE_DEFAULTS = {
  review_max_tokens: 32768, review_max_failed_rows: 30, optimization_max_trials: 40, engine_exploration: 'low',
  engine_few_shot: true, gepa_max_iterations: 15, miprov2_num_trials: 10, bootstrap_fewshot_num_candidates: 10,
  textgrad_num_steps: 6, copro_breadth: 6, copro_depth: 3, simba_max_steps: 8, ape_rounds: 1, evoprompt_generations: 10,
};
/** Sent by a new Generate when its model takes them (the author's decision: replayable by default). */
export const PREFILL_RUN_PARAMS = { temperature: 0, seed: 42 };
export const DEFAULT_REVIEW_METHOD = 'annobio_engine_v2';

export const RUN_FIELDS = [
  { key: 'run_max_tokens', label: 'Max tokens', type: 'int', min: 256, max: 131072 },
  { key: 'run_max_retries', label: 'Max retries on error', type: 'int', min: 0, max: 5 },
  // How the Generate asks for structured output (backend llm_structured.NODE_MODES): blank = automatic, the first
  // the model accepts. Strict schema decoding (json_schema, tool) can change what a model answers; json_object
  // and prompt send the schema as text after the prompt; text sends the prompt alone and the whole reply is the
  // value of the Prompt's one text output field (One row, one text field only).
  {
    key: 'run_structured_mode', label: 'Structured output', type: 'choice', full: true,
    choices: ['json_schema', 'tool', 'json_object', 'prompt', 'text'], placeholder: 'Automatic',
    // What the dropdown shows for each value, and the line under it saying what the choice sends.
    choiceLabels: {
      '': 'Automatic (the strictest way the model accepts)',
      json_schema: 'Strict schema: replies can only fit the output fields',
      tool: 'Tool call: the output fields as a forced function call',
      json_object: 'JSON reply, output fields described after the prompt',
      prompt: 'Output fields described after the prompt',
      text: 'Prompt as written, whole reply as the one text field',
    },
    choiceHelp: {
      '': 'Uses the strictest way the model accepts, usually Strict schema. Strict decoding can change what a model answers: to match a published method, choose how it asked.',
      json_schema: 'The model can only produce a reply that fits the output fields (the provider enforces it while it writes). Reliable shape, but it can change what the model lists.',
      tool: 'The model is made to call a function whose arguments are the output fields.',
      json_object: 'The output fields are described in text after the prompt, and the model must reply with JSON.',
      prompt: 'The output fields are described in text after the prompt and the reply is read as JSON. Nothing is enforced, as when a method asks for its format in words.',
      text: 'The prompt is sent exactly as written, with nothing added, and the whole reply becomes the output. For a method whose prompt sets its own reply format, read by a later Process. Only for a Prompt with one row and one text field.',
    },
  },
  // Text sent as a system message of its own before the prompt (backend llm_structured.check_system_prompt), as
  // written: {placeholders} are not filled. Blank sends none. The role can change what a model answers, so a
  // method whose code sends a system message is matched by sending the same text here.
  {
    key: 'run_system_prompt', label: 'System prompt', type: 'textarea', full: true, rows: 4, maxLength: 100000,
    placeholder: 'None: only the prompt is sent',
    help: 'Sent as a separate system message before the prompt, exactly as written ({placeholders} are not filled). Use it when the method you are matching sends a system message: the same words in the prompt can get different answers.',
  },
];

const DSPY = ['gepa', 'miprov2', 'bootstrap_fewshot', 'textgrad', 'copro', 'simba'];
/** Optimize settings, as Settings → Optimize lists them; `methods` limits a field to those methods. */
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
  { key: 'engine_exploration', label: 'Exploration intensity', type: 'choice', choices: ['low', 'medium', 'high'], methods: [DEFAULT_REVIEW_METHOD] },
  { key: 'optimization_max_trials', label: 'Click-to-Optimize search size', type: 'int', min: 4, max: 200, methods: [DEFAULT_REVIEW_METHOD] },
  { key: 'engine_few_shot', label: 'Enable few-shot optimization', type: 'bool', methods: [DEFAULT_REVIEW_METHOD] },
];

export function parseObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return { ...raw };
  try {
    const parsed = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}

/** A field's value from its text (or a value): {value} (null when blank), or {error}. */
export function readField(field, raw) {
  if (field.type === 'bool') return typeof raw === 'boolean' ? { value: raw } : { error: 'Must be true or false.' };
  if (field.type === 'textarea') {  // kept exactly as written; blank (or only spaces) is not set
    const written = String(raw ?? '');
    if (!written.trim()) return { value: null };
    return field.maxLength && written.length > field.maxLength ? { error: `At most ${field.maxLength.toLocaleString('en-US')} characters.` } : { value: written };
  }
  const text = String(raw ?? '').trim();
  if (!text) return { value: null };
  if (field.type === 'choice') return field.choices.includes(text) ? { value: text } : { error: `Choose one of ${field.choices.join(', ')}.` };
  const number = Number(text);
  const integer = field.type === 'int' || field.type === 'integer';
  if (!Number.isFinite(number) || (integer && !Number.isInteger(number))) return { error: integer ? 'Enter a whole number.' : 'Enter a number.' };
  if (number < field.min || number > field.max) return { error: `Must be between ${field.min} and ${field.max}.` };
  return { value: number };
}

const builtIn = (value, fallback) => (value != null && typeof value === typeof fallback ? value : fallback);

/**
 * A new Generate's runSettings: what it has, then Max tokens / Max retries from Settings' defaults for new
 * nodes, Max tokens lowered to the model's output limit (with a note), then temperature 0 / seed 42 when the
 * model takes them (only when it has no run_params yet and its parameters are known). {settings, notes}.
 */
export function prefillRunSettings(current, defaults = {}, { supported = null, outputLimit = null } = {}) {
  const settings = parseObject(current);
  const notes = [];
  for (const [key, fallback] of Object.entries(RUN_NODE_DEFAULTS)) {
    if (settings[key] == null) settings[key] = Number.isInteger(defaults[key]) ? defaults[key] : fallback;
  }
  if (outputLimit && settings.run_max_tokens > outputLimit) {
    notes.push(`Max tokens lowered from ${settings.run_max_tokens} to ${outputLimit}, the model's output limit.`);
    settings.run_max_tokens = Math.max(256, outputLimit);
  }
  if (!('run_params' in settings) && Array.isArray(supported)) {
    settings.run_params = Object.fromEntries(Object.entries(PREFILL_RUN_PARAMS).filter(([name]) => supported.includes(name)));
  }
  return { settings, notes };
}

/** A new Optimize's reviewSettings: what it has, then Settings' defaults for new nodes, then the built-in values. */
export function prefillReviewSettings(current, defaults = {}) {
  const settings = parseObject(current);
  for (const [key, fallback] of Object.entries(REVIEW_NODE_DEFAULTS)) {
    if (settings[key] == null) settings[key] = builtIn(defaults[key], fallback);
  }
  return settings;
}

/**
 * An Optimize node (as saved in the canvas state) has started once it has a result (saved when it starts),
 * an interrupted task or a running one. Before that its settings can change; after, they are its record.
 */
export function optimizeNodeStarted(node) {
  return !!String(node?.reviewResult || '').trim() || node?.reviewInterrupted === true || node?.reviewPending === true;
}
