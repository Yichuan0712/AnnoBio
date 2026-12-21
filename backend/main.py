from pathlib import Path
import base64
import asyncio
import concurrent.futures
import json
import os
import queue
import re
import subprocess
import sys
import threading
import time
import uuid
from typing import Any, List, Literal, Optional
from urllib.parse import unquote

import httpx
import hosted_model

# Ensure UTF-8 for subprocess / CLI starts (Electron also sets PYTHONUTF8 when spawning).
os.environ.setdefault("PYTHONUTF8", "1")
os.environ.setdefault("PYTHONIOENCODING", "utf-8")

from safe_stdio import ensure_console_utf8_windows, safe_print as _safe_print

ensure_console_utf8_windows()

# Prefer UTF-8 for stdio on Windows so prompts with U+2011 etc. do not raise on print().
if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except (OSError, ValueError, AttributeError):
        pass
if hasattr(sys.stderr, "reconfigure"):
    try:
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except (OSError, ValueError, AttributeError):
        pass

# ANSI codes for terminal highlight (all yellow; supported on Windows 10+ and Unix)
_HL = "\033[1;33m"   # bold yellow
_R = "\033[0m"       # reset
_SEP = "=" * 60      # unified separator for LLM prompt/output logs

from fastapi import Body, FastAPI, File, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import AliasChoices, BaseModel, ConfigDict, Field, field_validator, model_validator
from run_output_schema import (
    sanitize_field_name as _sanitize_field_name,
    build_output_model as _build_output_model,
    build_table_output_model as _build_table_output_model,
    check_output_enums as _check_output_enums,
    field_enum_source as _field_enum_source,
    parse_allowed_values as _parse_allowed_values,
    run_field_value_non_empty as _run_field_value_non_empty,
    run_structured_output_is_empty as _run_structured_output_is_empty,
)

from agent.source_search import (
    SourceSearchError,
    describe_sources as describe_agent_sources,
    search_source as search_agent_source,
)
from agent.system_prompt import (
    build_system_prompt as build_agent_system_prompt,
    list_guides as list_agent_guides,
    read_guide as read_agent_guide,
)
from agent.web_search_routes import router as agent_web_router
from llm import (
    chat as llm_chat,
    is_tools_unsupported_error,
    probe_tool_calling as llm_probe_tool_calling,
    remember_structured_mode as llm_remember_structured_mode,
    run_structured as llm_run_structured,
    stream_chat_with_tools as llm_stream_chat_with_tools,
    structured_mode_key as llm_structured_mode_key,
    supported_run_params as llm_supported_run_params,
    structured_modes as llm_structured_modes,
)
import llm_usage
from llm_structured import check_mode as check_structured_mode, check_system_prompt
from model_params import param_fields, validate_run_params
from model_settings import clean_model_settings, settings_for_model, validate_model_settings
import node_settings
from node_settings import REVIEW_NODE_DEFAULTS, RUN_NODE_DEFAULTS, review_settings_for, run_settings_for
from pipeline_export import PipelineExportError, build_pipeline_archive
from pipeline_runner import (
    PipelineCompileFailure,
    PipelineRunConflict,
    PipelineRunner,
    PipelineRunNotFound,
)
from provider_detect import detect_provider, verify_credential

from asset_store import router as asset_router, resolve_content
from project_store import (
    AgentConversationsSave,
    load_global_agent_conversations,
    router as project_router,
    save_global_agent_conversations,
)

app = FastAPI()
app.include_router(asset_router)
app.include_router(project_router)
# Nodes saved through PUT /api/projects/{id} get the same prefill as in the app (node_settings.py).
import project_store as _project_store  # noqa: E402
_project_store.STATE_PREFILL = lambda state: _prefill_state(state)
app.include_router(agent_web_router)

BACKEND_HOST = os.environ.get("PROMPT_STUDIO_BACKEND_HOST", "127.0.0.1")
BACKEND_PORT = int(os.environ.get("PROMPT_STUDIO_BACKEND_PORT", "8000"))
VITE_DEV_SERVER_PORT = int(os.environ.get("PROMPT_STUDIO_VITE_DEV_SERVER_PORT", "5173"))
VITE_DEV_SERVER_ORIGINS = [
    f"http://localhost:{VITE_DEV_SERVER_PORT}",
    f"http://127.0.0.1:{VITE_DEV_SERVER_PORT}",
]

# Allow CORS for the Electron renderer in dev mode. Vite moves to the next free port (5174, ...) when
# 5173 is taken, so any local dev-server port is accepted, not just the configured one; without this
# every renderer request is blocked and the app shows "Unable to load" with a healthy backend.
app.add_middleware(
    CORSMiddleware,
    allow_origins=VITE_DEV_SERVER_ORIGINS,
    allow_origin_regex=r"^http://(localhost|127\.0\.0\.1):\d+$",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.on_event("startup")
async def _seed_structured_modes_on_startup() -> None:
    _seed_structured_modes()


@app.on_event("startup")
async def _reconfigure_stdio_after_uvicorn() -> None:
    """Uvicorn may install StreamHandlers before our module-level reconfigure; fix Windows GBK consoles."""
    import logging

    def _recfg(stream) -> None:
        if stream is not None and hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except (OSError, ValueError, AttributeError):
                pass

    _recfg(sys.stdout)
    _recfg(sys.stderr)
    for log_name in ("uvicorn", "uvicorn.error", "uvicorn.access", ""):
        for handler in logging.getLogger(log_name).handlers:
            if isinstance(handler, logging.StreamHandler):
                _recfg(handler.stream)


# Credential storage path (not committed to git)
from data_dir import DATA_DIR  # backend/data, or ANNOBIO_DATA_DIR in installed desktop builds
CREDENTIALS_FILE = DATA_DIR / "credentials.json"
RUN_JOBS_FILE = DATA_DIR / "run_jobs.json"
# One JSONL file per Run job: each input row's model calls with the request as sent (llm_usage.py).
RUN_REQUESTS_DIR = DATA_DIR / "run_requests"
SETTINGS_FILE = DATA_DIR / "settings.json"
PUBMED_JOBS_FILE = DATA_DIR / "pubmed_jobs.json"
CLINICALTRIALS_JOBS_FILE = DATA_DIR / "clinicaltrials_jobs.json"
PREPRINT_JOBS_FILE = DATA_DIR / "preprint_jobs.json"
CHEMBL_JOBS_FILE = DATA_DIR / "chembl_jobs.json"
PROCESS_JOBS_FILE = DATA_DIR / "process_jobs.json"
MATCH_JOBS_FILE = DATA_DIR / "match_jobs.json"
PROCESS_DF_JOBS_FILE = DATA_DIR / "process_df_jobs.json"
PIPELINE_RUNS_DIR = DATA_DIR / "pipeline_runs"

DEFAULT_SETTINGS = {
    # No longer set in Settings (each Generate / Optimize has its own model, NODE_SETTINGS_DESIGN_CN.md);
    # kept so a project saved before that can take them into its nodes once (node_settings.migrate_state).
    "default_run_credential_id": "",
    "default_review_credential_id": "",
    # The Agent window's chat model (Settings → Agent).
    "default_agent_credential_id": "",
    # The Agent model's context window in tokens; 0 = auto (the model registries, else
    # AGENT_FALLBACK_CONTEXT_TOKENS). Sizes the chat history the Agent sends (/api/agent/context).
    "agent_context_tokens": 0,
    # Registered review method id (backend/review_methods.py); blank = registry default. Only prefills a
    # new Optimize node, which holds its own method (reviewMethodId, sent as review_method).
    "default_review_method": "",
    "run_max_tokens": 8192,
    "review_max_tokens": 32768,
    "run_max_retries": 2,
    # Rows within a single Run job processed concurrently (1-10).
    "run_concurrency": 4,
    # Cap: distinct worksheet inputs that have at least one unmatched Score comparison row (not raw row count).
    "review_max_failed_rows": 30,
    # Thompson-sampling trials per optimization run (4–200).
    "optimization_max_trials": 40,
    # AnnoBio Optimizer (default review method, review_engine_v2.py): exploration intensity low / medium / high
    # (failed inputs diagnosed and whole-prompt rewrites proposed per Optimize: 4/1, 8/2, 16/4; low = the formal
    # experiments), and whether to also optimize few-shot examples (the worked-example card).
    "engine_exploration": "low",
    "engine_few_shot": True,
    # GEPA reflective-evolution max iterations (4-200); kept separate from optimization_max_trials because
    # each GEPA iteration runs the task model against every targeted input, not just a suggestion's rows.
    "gepa_max_iterations": 15,
    # MIPROv2 trials (4-200); its own setting for the same reason gepa_max_iterations is separate from
    # optimization_max_trials — a different method, a different per-trial cost.
    "miprov2_num_trials": 10,
    # BootstrapFewShotWithRandomSearch candidate demo sets (2-100); own setting for the same reason.
    "bootstrap_fewshot_num_candidates": 10,
    # TextGrad textual-gradient-descent steps (2-50); own setting for the same reason.
    "textgrad_num_steps": 6,
    # COPRO breadth (instruction variants proposed per round, 2-30) and depth (rounds, 1-10); own
    # settings for the same reason gepa_max_iterations is separate from optimization_max_trials.
    "copro_breadth": 6,
    "copro_depth": 3,
    # SIMBA mini-batch introspection steps (2-40); own setting for the same reason.
    "simba_max_steps": 8,
    # APE search rounds and EvoPrompt generations (1-50; review_prompt_search.py). Defaults are the papers' own:
    # APE without iteration (1 round), EvoPrompt 10 generations.
    "ape_rounds": 1,
    "evoprompt_generations": 10,
    # Show Reset & Debug buttons on suggestion cards.
    "debug_mode": False,
    # Optional: raises PubMed E-utilities rate limit from 3/sec to 10/sec when set.
    "ncbi_api_key": "",
    # Optional: NCBI asks every E-utilities caller to identify a contact; falls back to a generic address when blank.
    "ncbi_email": "",
    # Python interpreter (system install or a venv) used by Process nodes to run user code.
    "python_path": "",
    # A model's own values for some of the settings above, by credential id (model_settings.py).
    "model_settings": {},
}


LEGACY_MODEL_PROVIDER_HINTS = {
    "gpt-5": "openai",
    "gpt-5-mini": "openai",
    "gpt-5-nano": "openai",
    "claude-opus-4-6": "anthropic",
    "claude-sonnet-4-6": "anthropic",
    "gemini-2.5-pro": "google",
    "gemini-2.5-flash": "google",
    "gemini-2.5-flash-lite": "google",
    "openai.gpt-oss-20b-1:0": "bedrock",
    "openai.gpt-oss-120b-1:0": "bedrock",
    "deepseek-chat": "deepseek",
    "deepseek-reasoner": "deepseek",
}

DEFAULT_BASE_URLS_BY_PROVIDER = {
    "deepseek": "https://api.deepseek.com",
}


def _log_backend_version():
    """Print on startup to confirm this file is loaded."""
    _safe_print(f"[backend] main.py loaded from: {Path(__file__).resolve()}")


_log_backend_version()


class CredentialCreate(BaseModel):
    """Not used for POST /api/credentials (we parse Request body by hand). Kept for OpenAPI docs only."""
    model: str = Field(..., description="LiteLLM model string, e.g. gpt-5 or anthropic/claude-sonnet-4-6")
    api_key: str = Field(..., min_length=1, description="API key")
    base_url: str | None = Field(default=None, description="Optional custom OpenAI-compatible base URL")

class SettingsPatch(BaseModel):
    """Partial settings update; only provided fields are updated."""
    default_run_credential_id: str | None = None
    default_review_credential_id: str | None = None
    default_agent_credential_id: str | None = None
    agent_context_tokens: int | None = Field(default=None, ge=0, le=2_000_000, description="0 = auto")
    default_review_method: str | None = None
    run_max_tokens: int | None = Field(default=None, ge=256, le=131072)
    review_max_tokens: int | None = Field(default=None, ge=256, le=131072)
    run_max_retries: int | None = Field(default=None, ge=0, le=5)
    run_concurrency: int | None = Field(default=None, ge=1, le=10)
    review_max_failed_rows: int | None = Field(
        default=None,
        ge=1,
        le=200,
        description="Cap Phase-1 review to this many distinct inputs that have at least one unmatched comparison row (not a raw comparison-row count).",
    )
    optimization_max_trials: int | None = Field(
        default=None,
        ge=4,
        le=200,
        description="Maximum Thompson-sampling trials per compositional optimization run (4–200).",
    )
    engine_exploration: Literal["low", "medium", "high"] | None = Field(
        default=None, description="AnnoBio Optimizer exploration intensity (failed inputs / rewrites: 4/1, 8/2, 16/4).")
    engine_few_shot: bool | None = Field(default=None, description="AnnoBio Optimizer: also optimize few-shot examples.")
    gepa_max_iterations: int | None = Field(
        default=None,
        ge=4,
        le=200,
        description="Maximum reflective-evolution iterations for the GEPA review method (4–200).",
    )
    miprov2_num_trials: int | None = Field(
        default=None,
        ge=4,
        le=200,
        description="Maximum trials for the MIPROv2 review method (4–200).",
    )
    bootstrap_fewshot_num_candidates: int | None = Field(
        default=None,
        ge=2,
        le=100,
        description="Candidate demo sets for the BootstrapFewShotWithRandomSearch review method (2–100).",
    )
    textgrad_num_steps: int | None = Field(
        default=None,
        ge=2,
        le=50,
        description="Textual-gradient-descent steps for the TextGrad review method (2–50).",
    )
    copro_breadth: int | None = Field(
        default=None,
        ge=2,
        le=30,
        description="Instruction variants proposed per round for the COPRO review method (2–30).",
    )
    copro_depth: int | None = Field(
        default=None,
        ge=1,
        le=10,
        description="Coordinate-ascent rounds for the COPRO review method (1–10).",
    )
    simba_max_steps: int | None = Field(
        default=None,
        ge=2,
        le=40,
        description="Mini-batch introspection steps for the SIMBA review method (2–40).",
    )
    ape_rounds: int | None = Field(default=None, ge=1, le=50, description="APE search rounds (1–50).")
    evoprompt_generations: int | None = Field(default=None, ge=1, le=50, description="EvoPrompt generations (1–50).")
    debug_mode: bool | None = None
    ncbi_api_key: str | None = None
    ncbi_email: str | None = None
    python_path: str | None = None
    # Replaces every model's own values at once; a model left out has none.
    model_settings: dict | None = None

    @field_validator("model_settings")
    @classmethod
    def check_model_settings(cls, value):
        return None if value is None else validate_model_settings(value)


# Settings a single Generate node / Review-capable Score node may override for its own jobs (Generate settings /
# Review settings dialogs); anything else in a request's settings_overrides is rejected. A Generate's
# "run_params" are its own generation parameters (model_params.py: temperature, seed, ...), merged over
# its model's run_params per parameter (model_settings.with_node_overrides).
# "run_structured_mode" is how it asks for structured output (llm_structured.MODES; absent = automatic).
# "run_system_prompt" is text sent as a system message before its prompt (absent = none).
RUN_SETTINGS_OVERRIDE_KEYS = frozenset({"run_max_tokens", "run_max_retries", "run_concurrency", "run_params",
                                        "run_structured_mode", "run_system_prompt"})
REVIEW_SETTINGS_OVERRIDE_KEYS = frozenset({
    "review_max_tokens",
    "review_max_failed_rows",
    "optimization_max_trials",
    "engine_exploration",
    "engine_few_shot",
    "gepa_max_iterations",
    "miprov2_num_trials",
    "bootstrap_fewshot_num_candidates",
    "textgrad_num_steps",
    "copro_breadth",
    "copro_depth",
    "simba_max_steps",
    "ape_rounds",
    "evoprompt_generations",
})


def _validate_settings_overrides(overrides: dict | None, allowed: frozenset) -> dict:
    """Same ranges as SettingsPatch; None/missing keys mean "use the global setting"."""
    if not overrides:
        return {}
    unknown = sorted(set(overrides) - allowed)
    if unknown:
        raise ValueError(f"Unsupported settings override: {', '.join(unknown)}")
    overrides = dict(overrides)
    params = overrides.pop("run_params", None)
    mode = check_structured_mode(overrides.pop("run_structured_mode", None))
    system_prompt = check_system_prompt(overrides.pop("run_system_prompt", None))
    patch = SettingsPatch(**overrides)
    out = {k: v for k, v in patch.model_dump().items() if k in allowed and v is not None}
    if mode:
        out["run_structured_mode"] = mode
    if system_prompt:
        out["run_system_prompt"] = system_prompt
    if params is not None:
        params = validate_run_params(params)
        if params:
            out["run_params"] = params
    return out


class CredentialResponse(BaseModel):
    id: str
    model: str
    llm: str
    base_url: str = ""
    provider: str = ""
    last_check_ok: bool | None = None
    last_check_error: str | None = None
    # Whether this model drives the Agent's tools, from POST /api/credentials/{id}/agent-check:
    # True / False, or None when never checked or the check could not run.
    agent_check_ok: bool | None = None
    agent_check_detail: str | None = None
    api_key_masked: str
    builtin: bool = False


class CredentialDetailResponse(BaseModel):
    """Single credential with full api_key for in-app display only."""

    id: str
    model: str
    llm: str
    base_url: str = ""
    provider: str = ""
    last_check_ok: bool | None = None
    last_check_error: str | None = None
    api_key: str
    builtin: bool = False


class RunRequest(BaseModel):
    credential_id: str
    prompts: list[str] | None = Field(default=None, min_length=1)
    samples: list[dict] | None = Field(default=None, min_length=1)
    project_session_id: str | None = None

    @model_validator(mode="after")
    def one_input_format(self):
        if (self.prompts is None) == (self.samples is None):
            raise ValueError("Provide exactly one of prompts or samples.")
        if self.samples is not None:
            for sample in self.samples:
                if not isinstance(sample.get("content"), list):
                    raise ValueError("Each sample requires a content array.")
                for block in sample["content"]:
                    if not isinstance(block, dict) or block.get("type") not in ("text", "image_ref", "pdf_ref"):
                        raise ValueError("Unsupported sample content block.")
                    if block["type"] in ("image_ref", "pdf_ref") and (not self.project_session_id or not isinstance(block.get("asset_id"), str)):
                        raise ValueError("Image/PDF blocks require an asset ID and a project session.")
        return self
    output_schema: dict = Field(..., description="return_shape + fields: [{ key, type, description?, allow_none?, enum? (allowed values), enum_from_input? (per-row values: each sample's enum_values) }]")
    run_node_id: str | None = Field(default=None, description="Frontend Generate node id for correlation when polling")
    settings_overrides: dict | None = Field(default=None, description="Per-Generate-node run_max_tokens / run_max_retries / run_concurrency / run_params ({temperature, seed, ...}) / run_structured_mode (json_schema, tool, json_object, prompt, text; absent = automatic) / run_system_prompt (sent as a system message; absent = none)")

    @field_validator("settings_overrides")
    @classmethod
    def check_settings_overrides(cls, value):
        return _validate_settings_overrides(value, RUN_SETTINGS_OVERRIDE_KEYS)


class PipelineExportRequest(BaseModel):
    """The live canvas plus one concrete route selected in Current Pipeline."""

    name: str = Field(default="pipeline", min_length=1, max_length=120)
    canvas_state: dict[str, Any]
    route: list[dict[str, Any]] = Field(..., min_length=1)
    input_dataset_ids: list[str] | None = None


class PipelineCompileRequest(BaseModel):
    """A live canvas and one concrete Current Pipeline selection; compilation has no side effects."""

    canvas_state: dict[str, Any]
    route: list[dict[str, Any]] = Field(..., min_length=1)
    input_dataset_ids: list[str] | None = None


class PipelineStartRequest(PipelineCompileRequest):
    project_id: str = Field(..., min_length=1, max_length=200)
    project_session_id: str | None = None
    request_id: str | None = Field(default=None, min_length=1, max_length=200)


class PipelineResumeRequest(BaseModel):
    project_id: str = Field(..., min_length=1, max_length=200)
    project_session_id: str | None = None


# ---------- Review (prompt analysis from score comparison) ----------
class ReviewComparisonRow(BaseModel):
    row_index: int
    input_row_index: int | None = Field(
        default=None,
        description="0-based input worksheet row when 1 input maps to multiple run outputs; used to group Phase 1 review",
    )
    matched: bool
    run_output: dict = Field(default_factory=dict, description="Model output for this row")
    expected: str = Field(default="", description="Expected value(s) from ground truth (human-readable; legacy)")
    ground_truth_output: dict = Field(
        default_factory=dict,
        description="Ground truth values keyed by score-rule outputKey (same JSON keys as run_output for compared fields)",
    )
    comparison_types: list[str] | None = Field(
        default=None,
        description="Per-rule labels from the UI; each entry is `outputKey: …` (same outputKey as scoring / ground_truth_output keys)",
    )
    row_input: dict | None = Field(
        default=None,
        description="Placeholder name → substituted value for this run (keys match `{name}` in the prompt; only inputs that appear in the template)",
    )
    gt_only: bool = Field(
        default=False,
        description="True when this row is an unpaired ground-truth expectation with no run result (missing extraction in Review)",
    )
    source_gt_row_index: int | None = Field(
        default=None,
        description="0-based ground truth table row index when gt_only; paired rows may repeat paired GT index",
    )
    score_table_row: int | None = Field(
        default=None,
        description="1-based row number in Score detail comparison table (# column), unfiltered order",
    )


class ReviewRequest(BaseModel):
    project_session_id: str | None = None
    credential_id: str
    review_session_id: str | None = Field(default=None, description="Frontend session id for cancellation; pass reviewNodeId")
    prompt: str = Field(..., description="The prompt text, with a {name} placeholder for each input")
    run_results: list[dict] = Field(default_factory=list, description="List of {row_index, output}")
    output_fields: list[dict] = Field(default_factory=list, description="List of {key, display}; used when output_schema not provided")
    output_schema: dict | None = Field(default=None, description="Same as run: return_shape + fields [{ key, type, description?, allow_none? }]; when set, used instead of output_return_shape + output_fields for prompts")
    output_return_shape: str = Field(default="single", description="Fallback when output_schema not provided")
    comparison_rows: list[ReviewComparisonRow] = Field(default_factory=list, description="Per-row match result and context")
    all_rows_matched: bool | None = Field(default=None, description="If True, frontend reports every comparison row matched")
    review_method: str | None = Field(default=None, description="Registered review method id (backend/review_methods.py); defaults to the legacy issue-analysis + suggested-changes pipeline")
    score_mapping: str | None = Field(default=None, description="Serialized Score rule-tree bundle (scoreMappingBundle.js) from the upstream Score node; only methods that self-score candidates (e.g. gepa) need this")
    settings_overrides: dict | None = Field(default=None, description="Per-Score-node Review settings (REVIEW_SETTINGS_OVERRIDE_KEYS)")
    # What Verify already uses, for methods that run and score candidates in the backend (the AnnoBio Optimizer's
    # worked-example card; review_engine_hooks.py). All optional: without them that card is simply not offered.
    run_credential_id: str | None = Field(default=None, description="The upstream Generate node's model credential")
    run_settings: dict | None = Field(default=None, description="The Generate node's run settings (RUN_SETTINGS_OVERRIDE_KEYS)")
    score_match_code: str | None = Field(default=None, description="The Score node's match() code when it is in code mode")
    score_tables: dict | None = Field(default=None, description="{input_headers, input_rows: [[index, row]], gt_headers, gt_rows: [[index, row]]} for the rows this Optimize refers to")

    @field_validator("settings_overrides")
    @classmethod
    def check_settings_overrides(cls, value):
        return _validate_settings_overrides(value, REVIEW_SETTINGS_OVERRIDE_KEYS)

    @field_validator("run_settings")
    @classmethod
    def check_run_settings(cls, value):
        return _validate_settings_overrides(value, RUN_SETTINGS_OVERRIDE_KEYS)

    @model_validator(mode="after")
    def image_inputs_require_session(self):
        has_assets = any(
            isinstance(value, dict)
            and value.get("kind") in ("images", "pdf")
            and bool(value.get("assetIds"))
            for row in self.comparison_rows
            for value in (row.row_input or {}).values()
        )
        if has_assets and not self.project_session_id:
            raise ValueError("Optimize image/PDF inputs require a project session.")
        return self


class ReviewSuggestion(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    name: str = Field(..., description="Short name summarizing this change (e.g. 'Clarify output format')")
    phase1_addresses: list[str] = Field(
        default_factory=list,
        description="Phase 1 findings this edit targets (from automated review; empty for chat-added edits)",
    )
    old_sentence: str = Field(..., description="Exact sentence in the prompt to replace (one sentence only)")
    new_sentence: str = Field(..., description="Replacement for that one sentence")
    reason: str = Field(..., description="Why this change is suggested")
    target_score_row_indices: list[int] = Field(
        ...,
        min_length=1,
        validation_alias=AliasChoices("target_score_row_indices", "target_input_row_indices"),
        description="0-based comparison row_index in stored/API payloads; automated review prompts use 1-based Score #",
    )


class ReviewResult(BaseModel):
    summary: str = Field(..., description="Brief overall analysis")
    suggestions: list[ReviewSuggestion] = Field(default_factory=list, description="Concrete edit suggestions")
    data_refinement: list[dict] = Field(default_factory=list, description="GT question summary: [{row_indices, reason}]")


def _ensure_data_dir():
    DATA_DIR.mkdir(parents=True, exist_ok=True)


def _known_review_method(method_id) -> str:
    """A saved default method that is no longer registered (e.g. the removed Thompson Prompt Search,
    "issue_analysis_suggestions") reads as blank, so the registry default — the AnnoBio Optimizer — applies
    and the Settings dropdown shows it."""
    method_id = str(method_id or "").strip()
    if not method_id:
        return ""
    from review_methods import REGISTRY
    return method_id if method_id in REGISTRY else ""


def _load_settings() -> dict:
    """Load settings from disk; return defaults if missing or invalid."""
    _ensure_data_dir()
    if not SETTINGS_FILE.exists():
        return hosted_model.settings(dict(DEFAULT_SETTINGS), _load_credentials())
    try:
        raw = SETTINGS_FILE.read_text(encoding="utf-8")
        data = json.loads(raw)
        out = dict(DEFAULT_SETTINGS)
        for k in DEFAULT_SETTINGS:
            if k in data:
                out[k] = data[k]
        out["model_settings"] = clean_model_settings(out.get("model_settings"))
        out["default_review_method"] = _known_review_method(out.get("default_review_method"))
        return hosted_model.settings(out, _load_credentials())
    except (json.JSONDecodeError, OSError):
        return hosted_model.settings(dict(DEFAULT_SETTINGS), _load_credentials())


def _save_settings(data: dict) -> None:
    """Save settings to disk."""
    _ensure_data_dir()
    out = dict(DEFAULT_SETTINGS)
    for k in DEFAULT_SETTINGS:
        if k in data:
            out[k] = data[k]
    SETTINGS_FILE.write_text(json.dumps(out, indent=2, ensure_ascii=False), encoding="utf-8")


def _resolve_review_method_id(explicit: str | None, settings: dict | None = None) -> str:
    """The Score node's method; without one the registry's default (never Settings: node_settings.py)."""
    return (explicit or "").strip()


def _load_credentials() -> list[dict]:
    _ensure_data_dir()
    if not CREDENTIALS_FILE.exists():
        return hosted_model.credentials([])
    try:
        raw = CREDENTIALS_FILE.read_text(encoding="utf-8")
        return hosted_model.credentials(json.loads(raw))
    except (json.JSONDecodeError, OSError):
        return hosted_model.credentials([])


def _save_credentials(items: list[dict]) -> None:
    _ensure_data_dir()
    # The managed credential is virtual. Keep desktop-only credentials on disk when hosted filters them.
    if hosted_model.enabled():
        try:
            previous = json.loads(CREDENTIALS_FILE.read_text(encoding="utf-8"))
        except (ValueError, OSError):
            previous = []
        items = [item for item in items if not hosted_model.is_builtin(item)] + [
            item for item in previous if item.get("provider") != "openrouter" and item.get("id") != hosted_model.CREDENTIAL_ID]
    CREDENTIALS_FILE.write_text(json.dumps(items, indent=2, ensure_ascii=False), encoding="utf-8")


# Several requests change credentials at once (opening Settings tests the OpenRouter credential while
# a model is checked for tool calling), and each change used to write back the whole list it had
# read before its slow model call, erasing whatever was saved meanwhile. Every change now goes
# through _update_credentials, which re-reads, changes and writes under one lock; model calls
# happen before it, never while holding it.
_credentials_lock = threading.Lock()


def _update_credentials(change) -> Any:
    """Apply change(items) to the stored credentials list in place and save it; returns its result."""
    with _credentials_lock:
        items = _load_credentials()
        result = change(items)
        _save_credentials(items)
        return result


def _update_credential(credential_id: str, fields: dict) -> bool:
    """Set fields on one stored credential; False when it no longer exists."""
    def change(items: list[dict]) -> bool:
        for item in items:
            if item.get("id") == credential_id:
                item.update(fields)
                return True
        return False

    return _update_credentials(change)


def _mask_key(key: str) -> str:
    if len(key) <= 8:
        return "****"
    return key[:4] + "..." + key[-4:]


def _credential_model(item: dict) -> str:
    """Prefer new 'model' field; fall back to legacy 'llm'."""
    return (item.get("model") or item.get("llm") or "").strip()


def _credential_provider(item: dict) -> str:
    """Get provider hint from stored item; infer from known legacy model ids if missing."""
    provider = (item.get("provider") or "").strip()
    if provider:
        return provider
    return LEGACY_MODEL_PROVIDER_HINTS.get(_credential_model(item), "")


def _credential_base_url(item: dict) -> str:
    """Use explicit base_url when present, otherwise derive a provider default for legacy creds."""
    base_url = (item.get("base_url") or "").strip()
    if base_url:
        return base_url
    return DEFAULT_BASE_URLS_BY_PROVIDER.get(_credential_provider(item), "")


def _credential_for_task(item: dict, role: str) -> dict:
    try:
        return hosted_model.resolve(item, role)
    except ValueError as error:
        raise HTTPException(status_code=503, detail=str(error)) from error


def _pipeline_credential(credential_id: str) -> dict | None:
    """Resolve one opaque credential binding at job start without copying its secret into a run."""
    for item in _load_credentials():
        if item.get("id") == credential_id:
            item = _credential_for_task(item, "generate")
            return {
                **item,
                "model": _credential_model(item),
                "provider": _credential_provider(item),
                "base_url": _credential_base_url(item),
            }
    return None


_pipeline_runner_lock = threading.Lock()
_pipeline_runner_instance: PipelineRunner | None = None


def _get_pipeline_runner() -> PipelineRunner:
    global _pipeline_runner_instance
    with _pipeline_runner_lock:
        if _pipeline_runner_instance is None:
            _pipeline_runner_instance = PipelineRunner(
                PIPELINE_RUNS_DIR,
                credential_resolver=_pipeline_credential,
                settings_loader=_load_settings,
                param_support=_credential_param_support,
            )
        return _pipeline_runner_instance


def _pipeline_http_error(exc: Exception) -> HTTPException:
    if isinstance(exc, PipelineRunNotFound):
        return HTTPException(status_code=404, detail="Pipeline run not found.")
    if isinstance(exc, PipelineRunConflict):
        return HTTPException(status_code=409, detail=str(exc))
    if isinstance(exc, PipelineCompileFailure):
        return HTTPException(status_code=400, detail={"message": str(exc), "diagnostics": exc.diagnostics})
    if isinstance(exc, ValueError):
        return HTTPException(status_code=400, detail=str(exc))
    return HTTPException(status_code=500, detail=str(exc))


@app.get("/health")
def health():
    """Health check."""
    return {"ok": True}


@app.post("/api/pipeline/export")
def export_python_pipeline(request: Request, body: PipelineExportRequest):
    """Generate a code-only Python project for the concrete route selected by the user."""
    settings = _load_settings()
    try:
        filename, archive = build_pipeline_archive(
            canvas_state=body.canvas_state,
            route=body.route,
            input_dataset_ids=body.input_dataset_ids,
            name=body.name,
            # A Generate's own values; what it leaves out takes the built-in defaults (node_settings.py).
            run_max_tokens=RUN_NODE_DEFAULTS["run_max_tokens"],
            run_concurrency=int(settings.get("run_concurrency") or DEFAULT_SETTINGS["run_concurrency"]),
            run_max_retries=RUN_NODE_DEFAULTS["run_max_retries"],
            author_name=unquote(request.headers.get("X-AnnoBio-User-Name", "")),
        )
    except PipelineExportError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    from fastapi.responses import Response

    return Response(
        content=archive,
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.post("/api/pipeline/compile")
def compile_current_pipeline(body: PipelineCompileRequest):
    """Compile and diagnose a concrete route without creating a run or executing user code."""
    try:
        return _get_pipeline_runner().compile(
            canvas_state=body.canvas_state,
            route=body.route,
            input_dataset_ids=body.input_dataset_ids,
        )
    except Exception as exc:
        raise _pipeline_http_error(exc) from exc


@app.post("/api/pipeline/runs")
def start_pipeline_run(body: PipelineStartRequest):
    """Freeze the selected route and input tables, then execute it in a background worker."""
    try:
        result = _get_pipeline_runner().start(
            project_id=body.project_id,
            canvas_state=body.canvas_state,
            route=body.route,
            input_dataset_ids=body.input_dataset_ids,
            project_session_id=body.project_session_id,
            request_id=body.request_id,
        )
    except Exception as exc:
        raise _pipeline_http_error(exc) from exc
    _remember_pipeline_route(body, result)
    from fastapi.responses import JSONResponse
    return JSONResponse(status_code=202, content=result)


def _remember_pipeline_route(body: "PipelineStartRequest", result: dict) -> None:
    """A run started for a web project keeps its route with the project (GET /api/projects/{id}/run-route)."""
    try:
        from project_store import record_pipeline_run_route
        record_pipeline_run_route(body.project_id, body.route, body.input_dataset_ids, str(result.get("run_id") or ""))
    except Exception as exc:  # the run itself has started; only the bookkeeping failed
        _safe_print(f"[Pipeline] could not record the run route: {exc}", file=sys.stderr)


@app.get("/api/pipeline/runs")
def list_pipeline_runs(project_id: str):
    try:
        return _get_pipeline_runner().list_runs(project_id)
    except Exception as exc:
        raise _pipeline_http_error(exc) from exc


@app.post("/api/pipeline/runs/{run_id}/revisions")
def revise_pipeline_run(run_id: str, body: PipelineStartRequest):
    """Create a new immutable revision and reuse only fingerprint-matched successful checkpoints."""
    try:
        result = _get_pipeline_runner().revise(
            body.project_id, run_id,
            canvas_state=body.canvas_state,
            route=body.route,
            input_dataset_ids=body.input_dataset_ids,
            project_session_id=body.project_session_id,
            request_id=body.request_id,
        )
    except Exception as exc:
        raise _pipeline_http_error(exc) from exc
    _remember_pipeline_route(body, result)
    from fastapi.responses import JSONResponse
    return JSONResponse(status_code=202, content=result)


@app.get("/api/pipeline/runs/{run_id}")
def get_pipeline_run(run_id: str, project_id: str):
    try:
        return _get_pipeline_runner().status(project_id, run_id)
    except Exception as exc:
        raise _pipeline_http_error(exc) from exc


@app.get("/api/pipeline/runs/{run_id}/definition")
def get_pipeline_run_definition(run_id: str, project_id: str):
    try:
        return _get_pipeline_runner().definition(project_id, run_id)
    except Exception as exc:
        raise _pipeline_http_error(exc) from exc


@app.post("/api/pipeline/runs/{run_id}/cancel")
def cancel_pipeline_run(run_id: str, project_id: str):
    try:
        return _get_pipeline_runner().cancel(project_id, run_id)
    except Exception as exc:
        raise _pipeline_http_error(exc) from exc


@app.delete("/api/pipeline/runs/{run_id}")
def delete_pipeline_run(run_id: str, project_id: str):
    try:
        _get_pipeline_runner().delete(project_id, run_id)
    except Exception as exc:
        raise _pipeline_http_error(exc) from exc
    return {"ok": True}


@app.post("/api/pipeline/runs/{run_id}/resume")
def resume_pipeline_run(run_id: str, body: PipelineResumeRequest):
    try:
        result = _get_pipeline_runner().resume(
            body.project_id, run_id, project_session_id=body.project_session_id,
        )
    except Exception as exc:
        raise _pipeline_http_error(exc) from exc
    from fastapi.responses import JSONResponse
    return JSONResponse(status_code=202, content=result)


@app.get("/api/pipeline/runs/{run_id}/results")
def get_pipeline_run_results(run_id: str, project_id: str, logical_id: str | None = None,
                             include_partial: bool = True):
    try:
        return _get_pipeline_runner().results(
            project_id, run_id, logical_id, include_partial=include_partial,
        )
    except Exception as exc:
        raise _pipeline_http_error(exc) from exc


@app.get("/api/pipeline/runs/{run_id}/calls")
def get_pipeline_run_calls(run_id: str, project_id: str, job_id: str | None = None, include_requests: bool = True):
    """Each Generate job's model calls per input row and attempt: model, token usage and (include_requests)
    the request as sent, without credentials; with job and run usage totals."""
    try:
        return _get_pipeline_runner().calls(project_id, run_id, job_id, include_requests=include_requests)
    except Exception as exc:
        raise _pipeline_http_error(exc) from exc


@app.get("/api/debug/backend-info")
def debug_backend_info():
    """Debug: confirm this is the current repo version."""
    return {
        "main_file": str(Path(__file__).resolve()),
    }


class EmbeddingPairSimRequest(BaseModel):
    pairs: list[list[str]] = Field(default_factory=list)


class EmbeddingPairSimResponse(BaseModel):
    cosines: list[float]
    model: str


@app.post("/api/embeddings/pair-similarities", response_model=EmbeddingPairSimResponse)
def api_embeddings_pair_similarities(body: EmbeddingPairSimRequest):
    """Batch cosine similarity using local FastEmbed (Sentence-Transformers MiniLM ONNX — fast CPU model)."""
    pairs = body.pairs
    if len(pairs) > 2048:
        raise HTTPException(status_code=400, detail="Too many pairs (max 2048 per request)")
    for i, ab in enumerate(pairs):
        if not isinstance(ab, list) or len(ab) != 2:
            raise HTTPException(status_code=400, detail=f"pairs[{i}] must be [string, string]")
        for j, t in enumerate(ab):
            if not isinstance(t, str):
                raise HTTPException(status_code=400, detail=f"pairs[{i}][{j}] must be a string")
            if len(t) > 16000:
                raise HTTPException(status_code=400, detail="Each string must be at most 16000 characters")
    try:
        from embedding_service import compute_pair_cosine_similarities, get_loaded_model_id

        cos = compute_pair_cosine_similarities(pairs)
        return EmbeddingPairSimResponse(cosines=cos, model=get_loaded_model_id())
    except Exception as e:
        _safe_print(f"[embeddings] {e}")
        raise HTTPException(
            status_code=503,
            detail="Embedding model unavailable. Install backend dependencies (fastembed, numpy) and ensure the model can download.",
        ) from e


class TerminologyNormalizeRequest(BaseModel):
    terms: list[str] = Field(default_factory=list)
    source: str = Field(default="auto")
    stream: bool = False


class TerminologyNormalizeResponse(BaseModel):
    results: dict[str, dict | None]


@app.post("/api/terminology/normalize", response_model=TerminologyNormalizeResponse)
def api_terminology_normalize(body: TerminologyNormalizeRequest):
    """
    Resolve names and supported IDs for Evaluate's terminology Match options. Queries use
    an on-disk cache and bounded workers. Optional NDJSON streaming reports each completed
    lookup; service errors are explicit and never converted into cached mismatches.
    """
    from terminology_client import MEDICAL_CONCEPT_MATCH_SOURCES, resolve_concepts_bulk

    terms = body.terms
    source = (body.source or "auto").strip().lower()
    if source not in MEDICAL_CONCEPT_MATCH_SOURCES:
        raise HTTPException(status_code=400, detail=f"source must be one of {MEDICAL_CONCEPT_MATCH_SOURCES}")
    if len(terms) > 500:
        raise HTTPException(status_code=400, detail="Too many terms (max 500 per request)")
    for i, t in enumerate(terms):
        if not isinstance(t, str):
            raise HTTPException(status_code=400, detail=f"terms[{i}] must be a string")
        if len(t) > 2000:
            raise HTTPException(status_code=400, detail="Each term must be at most 2000 characters")

    settings = _load_settings()
    kwargs = dict(source=source, ncbi_api_key=(settings.get("ncbi_api_key") or "").strip(),
                  ncbi_email=(settings.get("ncbi_email") or "").strip())
    if body.stream:
        events = queue.Queue()
        cancelled = threading.Event()

        def produce():
            try:
                resolve_concepts_bulk(terms, **kwargs, cancelled=cancelled.is_set,
                    on_progress=lambda term, result: events.put({"type": "result", "term": term, "result": result}))
                events.put({"type": "done"})
            except Exception as error:
                _safe_print(f"[Terminology] {source}: {error}")
                events.put({"type": "error", "error": f"{source.upper()} lookup failed. Please retry."})

        async def stream_results():
            threading.Thread(target=produce, daemon=True).start()
            try:
                while True:
                    try:
                        event = await asyncio.to_thread(events.get, True, 0.5)
                    except queue.Empty:
                        continue
                    yield json.dumps(event, ensure_ascii=False) + "\n"
                    if event["type"] in ("done", "error"):
                        break
            finally:
                cancelled.set()

        return StreamingResponse(stream_results(), media_type="application/x-ndjson",
                                 headers={"X-Accel-Buffering": "no", "Cache-Control": "no-cache"})
    try:
        results = resolve_concepts_bulk(terms, **kwargs)
    except Exception as error:
        _safe_print(f"[Terminology] {source}: {error}")
        raise HTTPException(status_code=503, detail=f"{source.upper()} lookup failed. Please retry.") from error
    return TerminologyNormalizeResponse(results=results)


@app.get("/api/credentials", response_model=list[CredentialResponse])
def list_credentials():
    """List all credentials; API key returned masked."""
    items = _load_credentials()
    return [
        CredentialResponse(
            id=item["id"],
            model=_credential_model(item),
            llm=_credential_model(item),
            base_url=_credential_base_url(item),
            provider=_credential_provider(item),
            last_check_ok=item.get("last_check_ok"),
            last_check_error=item.get("last_check_error"),
            agent_check_ok=_current_agent_check(item).get("ok"),
            agent_check_detail=_current_agent_check(item).get("detail"),
            api_key_masked=_mask_key(item["api_key"]),
            builtin=hosted_model.is_builtin(item),
        )
        for item in items
    ]


@app.get("/api/hosted-model")
def hosted_model_status():
    return hosted_model.usage()


def _current_agent_check(item: dict) -> dict:
    """The stored agent check, if it was made for the credential's current model."""
    check = item.get("agent_check") or {}
    return check if check.get("model") == _credential_model(item) else {}


def _current_structured_output(item: dict) -> dict:
    """How the credential's model returns structured output, as a run found it (llm_structured.MODES),
    if found for its current model. Never shown; it only starts the model's runs in the right mode."""
    found = item.get("structured_output") or {}
    return found if found.get("model") == _credential_model(item) else {}


def _credential_mode_key(item: dict) -> tuple[str, str, str]:
    return llm_structured_mode_key(_credential_provider(item), _credential_model(item), _credential_base_url(item))


def _seed_structured_modes() -> None:
    """Start every model at the mode its runs found, so runs do not fail through the modes again."""
    for item in _load_credentials():
        mode = _current_structured_output(item).get("mode")
        if mode:
            llm_remember_structured_mode(_credential_provider(item), _credential_model(item), _credential_base_url(item), mode)


def _store_mode_found_in_run(key: tuple[str, str, str], mode: str, detail: str) -> None:
    """llm.structured_modes.on_change: a run found the mode a model needs (its first use, or a stored
    mode rejected); keep it on every credential of that model for the next start."""

    def stale(item: dict) -> bool:
        return _credential_mode_key(item) == key and _current_structured_output(item).get("mode") != mode

    # Runs call this from worker threads; rewrite the credentials file only when a credential changes.
    if not any(stale(item) for item in _load_credentials()):
        return

    def change(items: list[dict]) -> None:
        for item in items:
            if stale(item):
                item["structured_output"] = {
                    "mode": mode, "model": _credential_model(item), "found_at": time.time(), "rejected": detail[:500],
                }

    _update_credentials(change)


llm_structured_modes.on_change = _store_mode_found_in_run


def _catalog_tools_hint(item: dict, catalog: dict[str, dict]) -> bool | None:
    """What the model registries say about tool calling: a hint only, the agent check is authoritative."""
    model = _credential_model(item)
    if _credential_provider(item) == "openrouter":
        entry = catalog.get(model.removeprefix("openrouter/"))
        return entry.get("tools") if entry else None
    if _credential_base_url(item) and _credential_provider(item) not in DEFAULT_BASE_URLS_BY_PROVIDER:
        return None  # a custom endpoint: registries know nothing about what is behind it
    import litellm

    from llm import _resolve_model_name

    resolved = _resolve_model_name(_credential_provider(item), model)
    try:
        litellm.get_model_info(resolved)
    except Exception:
        return None  # not in LiteLLM's registry, so unknown rather than unsupported
    try:
        return bool(litellm.supports_function_calling(model=resolved))
    except Exception:
        return None


def _credential_context_tokens(item: dict) -> int | None:
    """The model's context window in tokens from the registries (OpenRouter's catalog, else
    LiteLLM's), or None when neither knows the model, e.g. behind a custom endpoint."""
    if hosted_model.is_builtin(item):
        return 32768
    model = _credential_model(item)
    if _credential_provider(item) == "openrouter":
        from oauth_openrouter import get_catalog

        # Credentials may store an "openrouter/" prefix, but it is also part of real ids such as
        # "openrouter/auto", so try the model both ways.
        ids = {model, model.removeprefix("openrouter/")}
        try:
            entry = next((m for m in get_catalog() if m["id"] in ids), None)
        except Exception:
            return None
        value = entry.get("context_length") if entry else None
        return int(value) if value else None
    if _credential_base_url(item) and _credential_provider(item) not in DEFAULT_BASE_URLS_BY_PROVIDER:
        return None
    import litellm

    from llm import _resolve_model_name

    try:
        info = litellm.get_model_info(_resolve_model_name(_credential_provider(item), model))
    except Exception:
        return None
    value = info.get("max_input_tokens") or info.get("max_tokens")
    return int(value) if value else None


@app.get("/api/credentials/agent-hints")
def credential_agent_hints():
    """{credential_id: True | False | None}: registry hints on tool calling for the Agent model picker."""
    from oauth_openrouter import get_catalog

    items = _load_credentials()
    catalog: dict[str, dict] = {}
    if any(_credential_provider(item) == "openrouter" for item in items):
        try:
            catalog = {m["id"]: m for m in get_catalog()}
        except Exception:
            catalog = {}
    return {item["id"]: _catalog_tools_hint(item, catalog) for item in items}


@app.post("/api/credentials/{credential_id}/agent-check")
def agent_check_credential(credential_id: str):
    """Check for real whether the credential's model calls tools (see llm.probe_tool_calling) and remember it."""
    if hosted_model.is_builtin(credential_id):
        raise HTTPException(status_code=403, detail="The included model is managed by AnnoBio and cannot be tested.")
    items = _load_credentials()
    cred = next((item for item in items if item.get("id") == credential_id), None)
    if not cred:
        raise HTTPException(status_code=404, detail="Credential not found")
    if not cred.get("api_key"):
        raise HTTPException(status_code=400, detail="Missing API key")
    result = llm_probe_tool_calling(
        provider=_credential_provider(cred),
        model=_credential_model(cred),
        api_key=cred["api_key"],
        base_url=_credential_base_url(cred),
    )
    if result["ok"] is not None:
        _update_credential(
            credential_id,
            {"agent_check": {**result, "model": _credential_model(cred), "checked_at": time.time()}},
        )
    return result


@app.get("/api/credentials/{credential_id}/run-params")
def credential_run_params(credential_id: str):
    """The generation parameters a Generate can set for this credential's model (Settings → Generate),
    found without a model call (llm.supported_run_params); none for a custom endpoint."""
    cred = next((item for item in _load_credentials() if item.get("id") == credential_id), None)
    if not cred:
        raise HTTPException(status_code=404, detail="Credential not found")
    return {"params": param_fields(_supported_param_names(cred) or [])}


# ---------- Node settings: prefill new nodes, migrate older projects (node_settings.py) ----------


def _credential_output_limit(item: dict) -> int | None:
    """The model's output limit in tokens from LiteLLM's model info, or None when it is not known."""
    if hosted_model.is_builtin(item) or _credential_provider(item) == "openrouter":
        return None
    if _credential_base_url(item) and _credential_provider(item) not in DEFAULT_BASE_URLS_BY_PROVIDER:
        return None
    import litellm

    from llm import _resolve_model_name

    try:
        info = litellm.get_model_info(_resolve_model_name(_credential_provider(item), _credential_model(item)))
    except Exception:
        return None
    value = info.get("max_output_tokens") or info.get("max_tokens")
    return int(value) if value else None


def _prefill_node(node_type: str, credential_id: str, current) -> dict:
    """{settings, notes, supported_params, output_limit, model} for a new node (node_settings prefill_*)."""
    settings = _load_settings()
    cred = next((item for item in _load_credentials() if item.get("id") == credential_id), None) if credential_id else None
    if node_type == "score":  # an Optimize node's settings
        from review_methods import DEFAULT_REVIEW_METHOD_ID, REGISTRY

        # Settings' method for new nodes when it is still registered, else the default method.
        method = str(settings.get("default_review_method") or "").strip()
        return {"settings": node_settings.prefill_review_settings(current, settings), "notes": [],
                "method": method if method in REGISTRY else DEFAULT_REVIEW_METHOD_ID,
                "model": _credential_model(cred) if cred else None}
    supported = _supported_param_names(cred) if cred else None
    limit = _credential_output_limit(cred) if cred else None
    filled, notes = node_settings.prefill_run_settings(current, settings, supported_params=supported, output_limit=limit)
    return {"settings": filled, "notes": notes, "supported_params": supported, "output_limit": limit,
            "model": _credential_model(cred) if cred else None}


def _prefill_state(state: dict) -> dict:
    """A state saved through the API (marked nodeSettingsVersion 1): nodes missing settings get the same
    prefill as in the app, so the API and the app make the same nodes."""
    for node in state.get("nodes") or []:
        if not isinstance(node, dict):
            continue
        if node.get("type") == "run":
            current = node.get("runSettings")
            parsed = node_settings._parse(current)
            if all(parsed.get(key) is not None for key in node_settings.RUN_NODE_KEYS) and (
                    "run_params" in parsed or not node.get("runCredentialId")):
                continue
            result = _prefill_node("run", str(node.get("runCredentialId") or ""), current)
            node["runSettings"] = result["settings"]
            if result.get("model") and not node.get("runModel"):
                node["runModel"] = result["model"]
        elif node.get("type") == "promptReview" and not node.get("reviewResult"):
            # An Optimize not started yet holds its own settings; a started one keeps what it ran with.
            parsed = node_settings._parse(node.get("reviewSettings"))
            if all(parsed.get(key) is not None for key in node_settings.REVIEW_NODE_KEYS) and node.get("reviewMethodId"):
                continue
            result = _prefill_node("score", str(node.get("reviewCredentialId") or ""), node.get("reviewSettings"))
            node["reviewSettings"] = result["settings"]
            if not node.get("reviewMethodId"):
                node["reviewMethodId"] = result["method"]
    return state


class NodePrefillRequest(BaseModel):
    type: Literal["run", "score"] = "run"
    credential_id: str = ""
    settings: dict | None = None


@app.post("/api/node-settings/prefill")
def prefill_node_settings(body: NodePrefillRequest):
    """A new node's settings as the app's settings window prefills them: what `settings` already has,
    Settings' defaults for new nodes, temperature 0 and seed 42 when the model takes them, Max tokens
    lowered to the model's output limit when known (notes say so)."""
    return _prefill_node(body.type, body.credential_id.strip(), body.settings or {})


class NodeMigrateRequest(BaseModel):
    state: dict


@app.post("/api/node-settings/migrate")
def migrate_node_settings(body: NodeMigrateRequest):
    """For a project saved before node settings: the state with each Generate node given the Settings
    values it used to read (only where it has none), and the list of what was written."""
    state, written = node_settings.migrate_state(body.state, _load_settings())
    return {"state": state, "written": written}


@app.get("/api/run-params")
def all_run_params():
    """Every generation parameter a Generate can set (for a node whose model is not chosen yet)."""
    from model_params import PARAM_SPECS

    return {"params": param_fields(list(PARAM_SPECS))}


def _credential_param_support(credential_id: str) -> list[str] | None:
    """The generation parameters this credential's model takes, or None when that cannot be known
    (unknown credential, custom endpoint, no catalog entry, or nothing found): a Generate node's own
    run_params are then sent as given, and a parameter the provider rejects is left out (llm.py)."""
    cred = next((item for item in _load_credentials() if item.get("id") == credential_id), None)
    if not cred:
        return None
    names = _supported_param_names(cred)
    if hosted_model.is_builtin(cred):
        return []
    return names or None


def _unsupported_node_params(credential_id: str, overrides: dict | None) -> str | None:
    """The error for node run_params the model is known not to take, or None."""
    params = (overrides or {}).get("run_params") or {}
    if not params:
        return None
    supported = _credential_param_support(credential_id)
    unsupported = sorted(set(params) - set(supported)) if supported is not None else []
    if not unsupported:
        return None
    return (f"settings_overrides.run_params: {', '.join(unsupported)} cannot be set for this model; "
            f"it takes {', '.join(supported) or 'no generation parameters'}.")


def _supported_param_names(cred: dict) -> list[str]:
    if hosted_model.is_builtin(cred):
        return []
    provider = _credential_provider(cred)
    model = _credential_model(cred)
    openrouter_parameters = None
    if provider == "openrouter":
        from oauth_openrouter import get_catalog

        ids = {model, model.removeprefix("openrouter/")}  # as in _credential_context_tokens
        try:
            entry = next((m for m in get_catalog() if m["id"] in ids), None)
        except Exception:
            entry = None
        openrouter_parameters = entry.get("parameters") if entry else None
    return llm_supported_run_params(
        provider, model, _credential_base_url(cred),
        openrouter_parameters=openrouter_parameters,
        custom_endpoint=provider != "openrouter" and bool(_credential_base_url(cred))
        and provider not in DEFAULT_BASE_URLS_BY_PROVIDER,
    )


@app.post("/api/credentials/detect")
async def detect_credential_provider(request: Request):
    """
    Best-effort identify which provider a model id / base_url / api_key belongs to, and
    return that provider's own live model list (for autocomplete). Never raises on a failed
    detection -- callers should treat provider="" as "let the user type it manually".
    """
    if hosted_model.enabled():
        raise HTTPException(status_code=403, detail="The web app supports OpenRouter. LiteLLM is available in the desktop app.")
    try:
        body = await request.json()
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"Invalid JSON: {e}")
    model = (body.get("model") or "").strip()
    base_url = (body.get("base_url") or "").strip()
    api_key = (body.get("api_key") or "").strip()
    return await detect_provider(model=model, base_url=base_url, api_key=api_key)


@app.post("/api/credentials", response_model=CredentialResponse)
async def add_credential(request: Request):
    """Add a credential. Uses raw JSON parsing to avoid Pydantic cache limiting models."""
    try:
        body = await request.json()
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"Invalid JSON: {e}")
    model = (body.get("model") or body.get("llm") or "").strip()
    api_key = (body.get("api_key") or "").strip()
    base_url = (body.get("base_url") or "").strip()
    provider = (body.get("provider") or "").strip()
    if hosted_model.enabled() and (provider != "openrouter" or base_url not in ("", "https://openrouter.ai/api/v1")):
        raise HTTPException(status_code=403, detail="The web app supports OpenRouter. LiteLLM is available in the desktop app.")
    if not model:
        raise HTTPException(status_code=400, detail="model is required")
    if not api_key:
        raise HTTPException(status_code=400, detail="api_key is required")
    new_id = str(uuid.uuid4())
    new_item = {
        "id": new_id,
        "model": model,
        "api_key": api_key,
        "base_url": base_url,
        "provider": provider,
    }
    _update_credentials(lambda items: items.append(new_item))
    return CredentialResponse(
        id=new_id,
        model=new_item["model"],
        llm=new_item["model"],
        base_url=new_item["base_url"],
        provider=new_item["provider"],
        api_key_masked=_mask_key(new_item["api_key"]),
    )


@app.get("/api/credentials/{credential_id}", response_model=CredentialDetailResponse)
def get_credential(credential_id: str):
    """Return one credential with full api_key (for display when user reveals key)."""
    items = _load_credentials()
    for item in items:
        if item.get("id") == credential_id:
            return CredentialDetailResponse(
                id=item["id"],
                model=_credential_model(item),
                llm=_credential_model(item),
                base_url=_credential_base_url(item),
                provider=_credential_provider(item),
                last_check_ok=item.get("last_check_ok"),
                last_check_error=item.get("last_check_error"),
                api_key=item["api_key"],
                builtin=hosted_model.is_builtin(item),
            )
    raise HTTPException(status_code=404, detail="Credential not found")


@app.get("/api/credentials/openrouter/catalog")
def openrouter_catalog():
    """Public OpenRouter model catalog (no key needed) for the 'choose a model' picker."""
    from oauth_openrouter import get_catalog

    try:
        return {"models": get_catalog()}
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Could not load OpenRouter model catalog: {e}")


_LITELLM_CATALOG_PROVIDERS = {"openai", "anthropic", "gemini", "deepseek", "bedrock"}


@app.get("/api/credentials/litellm/catalog")
def litellm_catalog():
    """LiteLLM's built-in static model list (no key/network needed) for the 'choose a model' picker."""
    if hosted_model.enabled():
        raise HTTPException(status_code=403, detail="LiteLLM is available in the desktop app. Use OpenRouter on the web.")
    import litellm

    models = []
    for model_id, info in litellm.model_cost.items():
        if not isinstance(info, dict):
            continue
        if info.get("mode") != "chat":
            continue
        provider = info.get("litellm_provider")
        if provider not in _LITELLM_CATALOG_PROVIDERS:
            continue
        models.append(
            {
                "id": model_id,
                "name": model_id,
                "provider": provider,
                "vision": info.get("supports_vision") is True,
                "pdf": info.get("supports_pdf_input") is True,
                "prompt_price": info.get("input_cost_per_token"),
                "completion_price": info.get("output_cost_per_token"),
            }
        )
    models.sort(key=lambda m: m["id"])
    return {"models": models}


@app.post("/api/credentials/{credential_id}/test")
async def test_credential(credential_id: str):
    """
    Confirm -- for real -- which provider this credential actually talks to, by sending a
    minimal chat completion under each candidate interpretation (see verify_credential), and
    correct the stored `provider` if it's wrong or was never set. Not just an "is the key
    valid" ping: string guessing alone can't tell that an OpenRouter id like
    "openai/gpt-oss-20b" needs the openrouter/ wrapper rather than a literal call to OpenAI's
    own API, so this is also what runs (in the background, non-blocking) right after Add.
    """
    if hosted_model.is_builtin(credential_id):
        raise HTTPException(status_code=403, detail="The included model is managed by AnnoBio and cannot be tested.")
    items = _load_credentials()
    cred = None
    for item in items:
        if item.get("id") == credential_id:
            cred = item
            break
    if not cred:
        raise HTTPException(status_code=404, detail="Credential not found")
    model = _credential_model(cred)
    api_key = cred.get("api_key", "")
    base_url = _credential_base_url(cred)
    if not api_key:
        raise HTTPException(status_code=400, detail="Missing API key")

    result = await verify_credential(
        model=model, base_url=base_url, api_key=api_key, current_provider=_credential_provider(cred)
    )
    # Persist the outcome either way -- a failed check must stick after reopening the app,
    # not silently revert to whatever provider/checkmark was last known good.
    fields = {"last_check_ok": result["ok"], "last_check_error": result["error"]}
    if result["ok"] and result["provider"] != _credential_provider(cred):
        fields["provider"] = result["provider"]
    _update_credential(credential_id, fields)
    if not result["ok"]:
        raise HTTPException(status_code=400, detail=result["error"] or "Verification failed")
    return result


# ---------- Chat (Review Assistant) ----------
class ChatMessage(BaseModel):
    role: str = Field(..., description="user | assistant | system")
    content: str = Field(default="", description="Message content")


class ChatRequest(BaseModel):
    credential_id: str = Field(..., description="Credential id (uses reviewer settings)")
    messages: list[ChatMessage] = Field(..., min_length=1, description="Conversation history; last message should be user")


def _resolve_chat_credential(credential_id: str, role: str = "agent") -> tuple[dict, int]:
    items = _load_credentials()
    cred = None
    for item in items:
        if item.get("id") == credential_id:
            cred = item
            break
    if not cred:
        raise HTTPException(status_code=404, detail="Credential not found")
    max_tokens = settings_for_model(_load_settings(), credential_id).get("review_max_tokens") or DEFAULT_SETTINGS["review_max_tokens"]
    return _credential_for_task(cred, role), max_tokens


@app.post("/api/chat")
def chat(body: ChatRequest):
    """Simple chat using the given credential. Uses review_max_tokens from settings."""
    cred, max_tokens = _resolve_chat_credential(body.credential_id)
    model = _credential_model(cred)
    api_key = cred.get("api_key", "")
    if not api_key:
        raise HTTPException(status_code=400, detail="Missing API key")
    provider = _credential_provider(cred)
    base_url = _credential_base_url(cred)
    msgs = [{"role": m.role, "content": m.content or ""} for m in body.messages]
    try:
        content = llm_chat(
            provider=provider,
            model=model,
            api_key=api_key,
            base_url=base_url,
            messages=msgs,
            max_tokens=max_tokens,
        )
        return {"content": content}
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


# ---------- Agent ----------
# The renderer owns the agent loop and executes its tools against the live canvas; this endpoint only
# streams one model response at a time (text deltas, then any tool calls) as server-sent events.
AGENT_MAX_TOKENS = 8192


class AgentToolCall(BaseModel):
    id: str
    type: str = "function"
    function: dict[str, Any]


class AgentMessage(BaseModel):
    role: str = Field(..., description="user | assistant | tool")
    content: str | None = None
    tool_calls: list[AgentToolCall] | None = None
    tool_call_id: str | None = None
    reasoning_content: str | None = None


class AgentTurnRequest(BaseModel):
    credential_id: str
    messages: list[AgentMessage] = Field(..., min_length=1)
    tools: list[dict[str, Any]] = Field(default_factory=list, description="OpenAI-format function tools")
    workspace_summary: str = Field(default="", description="Workspace summary built by the renderer")
    conversation_summary: str = Field(default="", description="Summary replacing the start of a long conversation")
    project_open: bool = Field(default=True, description="False before a project is open")


def _sse(event: dict[str, Any]) -> str:
    return "data: " + json.dumps(event, ensure_ascii=False) + "\n\n"


@app.post("/api/agent/turn")
def agent_turn(body: AgentTurnRequest):
    """Stream one assistant response for the Agent window's tool-calling conversation."""
    cred, max_tokens = _resolve_chat_credential(body.credential_id)
    api_key = cred.get("api_key", "")
    if not api_key:
        raise HTTPException(status_code=400, detail="Missing API key")
    messages = [{"role": "system", "content": build_agent_system_prompt(body.workspace_summary, body.conversation_summary, body.project_open)}]
    messages += [m.model_dump(exclude_none=True) for m in body.messages]

    def events():
        try:
            for event in llm_stream_chat_with_tools(
                provider=_credential_provider(cred),
                model=_credential_model(cred),
                api_key=api_key,
                base_url=_credential_base_url(cred),
                messages=messages,
                tools=body.tools,
                max_tokens=min(max_tokens, AGENT_MAX_TOKENS),
            ):
                if event["type"] == "tool_calls":
                    names = ", ".join(call["name"] for call in event["tool_calls"])
                    _safe_print(f"[Agent] tool calls: {names}", flush=True)
                yield _sse(event)
        except Exception as e:
            _safe_print(_HL + "[Agent] turn error: " + _R + str(e), flush=True)
            message = (
                f"The Agent model ({_credential_model(cred)}) does not support tool calling, which the Agent needs. "
                "Choose another Agent model in Settings → Agent."
                if is_tools_unsupported_error(e)
                else str(e)
            )
            yield _sse({"type": "error", "message": message})

    return StreamingResponse(
        events(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


class AgentSourceSearchRequest(BaseModel):
    source: str
    query: str
    limit: int = Field(default=100, ge=1, le=500)


AGENT_FALLBACK_CONTEXT_TOKENS = 32000


@app.get("/api/agent/context")
def agent_context(credential_id: str = ""):
    """What one Agent request can hold, for the renderer to fit the chat history into
    (app/src/agent/historyBudget.js): the context window (the Agent model's setting in Settings → Agent, else the model
    registries, else AGENT_FALLBACK_CONTEXT_TOKENS), the reply reserve, and the fixed system
    prompt's size in estimated tokens. detected_tokens is what the registries report, for Settings."""
    settings = settings_for_model(_load_settings(), credential_id)
    cred = next((item for item in _load_credentials() if item.get("id") == credential_id), None)
    detected = _credential_context_tokens(cred) if cred else None
    configured = int(settings.get("agent_context_tokens") or 0)
    review_max_tokens = int(settings.get("review_max_tokens") or DEFAULT_SETTINGS["review_max_tokens"])
    return {
        "context_tokens": configured or detected or AGENT_FALLBACK_CONTEXT_TOKENS,
        "source": "setting" if configured else "model" if detected else "fallback",
        "detected_tokens": detected,
        "fallback_tokens": AGENT_FALLBACK_CONTEXT_TOKENS,
        "reply_tokens": min(review_max_tokens, AGENT_MAX_TOKENS),
        # ~4 characters per token for this English text.
        "system_prompt_tokens": len(build_agent_system_prompt("")) // 4,
    }


@app.get("/api/agent/sources")
def agent_sources():
    """External sources the Agent can search: id kind, importable fields, keyword search and import support."""
    return describe_agent_sources()


@app.post("/api/agent/search")
def agent_search(body: AgentSourceSearchRequest):
    """Keyword search of an import source or a lookup source (Europe PMC, OpenAlex, UniProt, Wikipedia)."""
    settings = _load_settings()
    try:
        return search_agent_source(
            body.source,
            body.query,
            body.limit,
            ncbi_api_key=(settings.get("ncbi_api_key") or "").strip(),
            ncbi_email=(settings.get("ncbi_email") or "").strip(),
        )
    except SourceSearchError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except httpx.HTTPError as e:
        raise HTTPException(status_code=502, detail=f"The source did not respond: {e}")


@app.get("/api/agent/conversations")
def get_global_agent_conversations():
    """Agent chats from before any project is open; a project's own are under /api/projects/{id}."""
    return load_global_agent_conversations()


@app.put("/api/agent/conversations")
def put_global_agent_conversations(body: AgentConversationsSave):
    save_global_agent_conversations(body)
    return {"ok": True}


@app.get("/api/agent/guides/{topic}")
def agent_guide(topic: str):
    """One Agent guide (backend/agent/guides/<topic>.md), read on demand through the read_guide tool."""
    text = read_agent_guide(topic)
    if text is None:
        raise HTTPException(status_code=404, detail=f"Unknown guide. Available: {', '.join(list_agent_guides())}")
    return {"topic": topic, "content": text}



@app.delete("/api/credentials/{credential_id}")
def delete_credential(credential_id: str):
    """Delete a credential by id."""
    if hosted_model.is_builtin(credential_id):
        raise HTTPException(status_code=403, detail="The included model cannot be deleted.")
    def change(items: list[dict]) -> bool:
        kept = [x for x in items if x.get("id") != credential_id]
        removed = len(kept) != len(items)
        items[:] = kept
        return removed

    if not _update_credentials(change):
        raise HTTPException(status_code=404, detail="Credential not found!")
    # Its own settings go with it, and a tab that had it as its model falls back to none.
    settings = _load_settings()
    changed = credential_id in settings["model_settings"]
    settings["model_settings"] = {k: v for k, v in settings["model_settings"].items() if k != credential_id}
    for key in ("default_run_credential_id", "default_review_credential_id", "default_agent_credential_id"):
        if settings.get(key) == credential_id:
            settings[key] = ""
            changed = True
    if changed:
        _save_settings(settings)
    return {"ok": True}


@app.post("/api/credentials/openrouter/start")
def start_openrouter_oauth():
    """Begin OpenRouter OAuth PKCE login; returns the URL to open in the system browser."""
    from oauth_openrouter import start_oauth

    public_base_url = os.environ.get("PROMPT_STUDIO_PUBLIC_BASE_URL", "")
    return start_oauth(BACKEND_HOST, BACKEND_PORT, public_base_url)


@app.get("/api/credentials/openrouter/callback")
def openrouter_oauth_callback(state: str = "", code: str = ""):
    """Redirect target hit by the user's browser after they approve on openrouter.ai."""
    from oauth_openrouter import handle_callback

    return handle_callback(state, code)


@app.get("/api/credentials/openrouter/status/{state}")
def openrouter_oauth_status(state: str):
    """Poll target for the frontend while the browser-side OAuth flow is in progress."""
    from oauth_openrouter import get_status

    return get_status(state)


# ---------- Settings ----------
@app.get("/api/settings")
def get_settings():
    """Return current settings (default model, max_tokens, etc.)."""
    return _load_settings()


@app.patch("/api/settings")
def patch_settings(body: SettingsPatch):
    """Partially update settings; only update provided fields."""
    data = _load_settings()
    updates = body.model_dump(exclude_none=True)
    for k, v in updates.items():
        if k in DEFAULT_SETTINGS:
            data[k] = v
    _save_settings(data)
    return data


# ---------- Run (execute prompts with structured output) ----------
# Run progress is persisted to RUN_JOBS_FILE (data/run_jobs.json). Load on startup, save after every update.
# If the client stops polling (e.g. user force-quits), the worker abandons the run within RUN_ABANDON_TIMEOUT_SEC.
# job: { status, run_node_id?, completed?, total?, results?, output_fields?, error? }
# by_node: run_node_id -> run_id (latest run per node)
# _run_last_activity: run_id -> last time we saw activity (poll or cancel); worker exits when no activity for RUN_ABANDON_TIMEOUT_SEC
RUN_ABANDON_TIMEOUT_SEC = 12  # if no GET/cancel for this run in 12s, treat client as gone and stop

_run_jobs: dict[str, dict] = {}
_run_jobs_by_node: dict[str, str] = {}
_run_last_activity: dict[str, float] = {}  # run_id -> time.time(); updated on every poll or cancel
_run_jobs_lock = threading.Lock()
_run_cancelled: set[str] = set()  # run_ids client asked to cancel; worker checks each row
_run_print_lock = threading.Lock()  # keeps one row's multi-line debug log block from interleaving with another's

_review_jobs: dict[str, dict] = {}  # review_id -> { status, events, review_node_id, error? }
_review_jobs_by_node: dict[str, str] = {}  # review_node_id -> review_id
_review_jobs_lock = threading.Lock()
_review_cancelled: set[str] = set()  # review_ids client asked to cancel; worker checks each step


def _touch_run_activity(run_id: str) -> None:
    """Call while holding _run_jobs_lock (or from a single-threaded request)."""
    _run_last_activity[run_id] = time.time()


def _persist_run_jobs() -> None:
    """Write run jobs and by_node index to disk so progress survives restart."""
    with _run_jobs_lock:
        snapshot = dict(_run_jobs)
    by_node: dict[str, str] = {}
    for rid, job in snapshot.items():
        nid = job.get("run_node_id")
        if nid:
            by_node[nid] = rid
    payload = {"jobs": snapshot, "by_node": by_node}
    try:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        RUN_JOBS_FILE.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    except (OSError, TypeError) as e:
        _safe_print(f"[Run] persist failed: {e}", file=sys.stderr)


def _load_run_jobs() -> None:
    """Load persisted results; workers from the previous process cannot resume."""
    if not RUN_JOBS_FILE.exists():
        return
    try:
        raw = RUN_JOBS_FILE.read_text(encoding="utf-8")
        data = json.loads(raw)
        jobs = data.get("jobs") or {}
        by_node = data.get("by_node") or {}
        interrupted = False
        for run_id, job in jobs.items():
            if job.get("status") == "running":
                jobs[run_id] = {
                    **job,
                    "status": "cancelled",
                    "error": "Run interrupted because the backend restarted. Resume to process remaining rows.",
                }
                interrupted = True
        with _run_jobs_lock:
            _run_jobs.clear()
            _run_jobs.update(jobs)
            _run_jobs_by_node.clear()
            _run_jobs_by_node.update(by_node)
            _run_last_activity.clear()
        if interrupted:
            _persist_run_jobs()
    except (OSError, json.JSONDecodeError) as e:
        _safe_print(f"[Run] load persisted jobs failed: {e}", file=sys.stderr)


_load_run_jobs()




def _do_run_work(
    run_id: str,
    credential_id: str,
    prompts: list,
    output_schema: dict,
    project_session_id: str | None = None,
    settings_overrides: dict | None = None,
) -> None:
    """Background worker: run prompts row by row. Stops when cancelled or when client has not polled for RUN_ABANDON_TIMEOUT_SEC."""
    try:
        items = _load_credentials()
        cred = None
        for item in items:
            if item.get("id") == credential_id:
                cred = item
                break
        if not cred:
            with _run_jobs_lock:
                nid = _run_jobs.get(run_id, {}).get("run_node_id")
                _run_jobs[run_id] = {"status": "done", "error": "Credential not found", "run_node_id": nid}
            _persist_run_jobs()
            return
        cred = _credential_for_task(cred, "generate")
        provider = _credential_provider(cred)
        model = _credential_model(cred)
        api_key = cred.get("api_key", "")
        base_url = _credential_base_url(cred)
        if not api_key:
            with _run_jobs_lock:
                nid = _run_jobs.get(run_id, {}).get("run_node_id")
                _run_jobs[run_id] = {"status": "done", "error": "Missing API key", "run_node_id": nid}
            _persist_run_jobs()
            return

        fields = output_schema.get("fields") or []
        if not fields:
            with _run_jobs_lock:
                nid = _run_jobs.get(run_id, {}).get("run_node_id")
                _run_jobs[run_id] = {"status": "done", "error": "output_schema.fields is required", "run_node_id": nid}
            _persist_run_jobs()
            return
        shape_raw = (output_schema.get("return_shape") or "single").strip().lower()
        return_shape = shape_raw if shape_raw in ("single", "table") else "single"
        _check_output_enums(fields)

        def response_model_for(allowed: dict | None = None):
            row_model = _build_output_model(fields, allowed)
            return _build_table_output_model(row_model) if return_shape == "table" else row_model

        ResponseModel = response_model_for()
        enum_fields = [(f.get("key") or "field", _field_enum_source(f)) for f in fields if _field_enum_source(f)]

        def row_response_model(prompt):
            """A field with enum_from_input takes this row's allowed values from the sample's enum_values
            ({field key or input name: list, or the cell's text}), which the caller fills from the row."""
            if not enum_fields:
                return ResponseModel
            given = prompt.get("enum_values") if isinstance(prompt, dict) else None
            given = given if isinstance(given, dict) else {}
            allowed = {}
            for key, source in enum_fields:
                raw = given.get(key, given.get(source))
                values = _parse_allowed_values(raw)
                if not values:
                    raise ValueError(f'Output field "{key}" takes its allowed values from "{source}", but this row '
                                     f'gives none (send them in the sample\'s enum_values).')
                allowed[key] = values
            return response_model_for(allowed)

        output_fields = []
        _seen: set[str] = set()
        for f in fields:
            display = f.get("key") or "field"
            name = _sanitize_field_name(display)
            if name in _seen:
                n = 1
                while f"{name}_{n}" in _seen:
                    n += 1
                name = f"{name}_{n}"
            _seen.add(name)
            output_fields.append({"display": display, "key": name})

        total = len(prompts)
        # Only the Generate node's values (its settings_overrides), built-in defaults for what it leaves out;
        # concurrency from Settings (node_settings.py). Settings → Generate is not read.
        run_settings = run_settings_for(_load_settings(), credential_id, settings_overrides)
        run_max_tokens = run_settings["run_max_tokens"]
        run_params = dict(run_settings.get("run_params") or {})
        with _run_jobs_lock:
            # The settings this run used, for the run record (node_settings.py).
            _run_jobs[run_id]["effective_settings"] = node_settings.effective_run_summary(cred, credential_id, run_settings)
            _run_jobs[run_id]["total"] = total
            _run_jobs[run_id]["completed"] = 0
            _run_jobs[run_id]["results"] = []
            _run_jobs[run_id]["output_fields"] = output_fields
        results_by_input: dict[int, list[dict]] = {}

        run_max_retries = min(5, max(0, int(run_settings.get("run_max_retries", 0))))
        run_concurrency = min(10, max(1, int(run_settings.get("run_concurrency", 4) or 4)))

        usage_by_input: dict[int, dict] = {}
        requests_lock = threading.Lock()

        def record_calls(row_index: int, calls: list[dict]) -> None:
            """Keep the row's token usage with the job and append its requests to the job's file."""
            if not calls:
                return
            with requests_lock:
                usage_by_input[row_index] = llm_usage.sum_usage(calls)
                try:
                    RUN_REQUESTS_DIR.mkdir(parents=True, exist_ok=True)
                    with (RUN_REQUESTS_DIR / f"{run_id}.jsonl").open("a", encoding="utf-8") as handle:
                        handle.write(json.dumps({"input_row_index": row_index, "calls": calls},
                                                ensure_ascii=False, default=str) + "\n")
                except OSError as e:
                    _safe_print(f"[Run] could not save the requests of row {row_index}: {e}", file=sys.stderr)

        def usage_fields() -> dict:
            with requests_lock:
                rows = [{"input_row_index": i, **usage_by_input[i]} for i in sorted(usage_by_input)]
            return {"row_usage": rows, "usage": llm_usage.sum_usage(rows)}

        def process_one(row_index: int, prompt) -> tuple[int, list[dict]]:
            calls: list[dict] = []
            try:
                return _process_one(row_index, prompt, calls)
            finally:
                record_calls(row_index, calls)

        def _process_one(row_index: int, prompt, calls: list[dict]) -> tuple[int, list[dict]]:
            with _run_jobs_lock:
                if run_id in _run_cancelled:
                    return (row_index, [{"input_row_index": row_index, "output": None, "error": "Cancelled"}])
            items: list[dict] = []
            err_msg: str | None = None
            for attempt in range(run_max_retries + 1):
                with _run_jobs_lock:
                    if run_id in _run_cancelled:
                        return (row_index, [{"input_row_index": row_index, "output": None, "error": "Cancelled"}])
                items = []
                err_msg = None
                try:
                    with _run_print_lock:
                        _safe_print("\n" + _HL + _SEP + _R)
                        _safe_print(_HL + f"[Run] Row {row_index} PROMPT SENT TO LLM:" + _R)
                        _safe_print(_HL + _SEP + _R)
                        _safe_print(prompt if isinstance(prompt, str) else json.dumps(prompt, ensure_ascii=False, indent=2, default=str))
                    if isinstance(prompt, dict):
                        if prompt.get("error"):
                            raise ValueError(prompt["error"])
                        model_prompt = resolve_content(prompt["content"], project_session_id)
                    else:
                        model_prompt = prompt
                    out, used_fallback, debug = llm_run_structured(
                        provider=provider,
                        model=model,
                        api_key=api_key,
                        base_url=base_url,
                        prompt=model_prompt,
                        response_model=row_response_model(prompt),
                        max_tokens=run_max_tokens,
                        return_shape=return_shape,
                        return_debug=True,
                        params=run_params,
                        structured_mode=run_settings.get("run_structured_mode"),
                        system_prompt=run_settings.get("run_system_prompt"),
                    )
                    if isinstance(debug, dict):
                        calls.extend(debug.get("calls") or [])
                    with _run_print_lock:
                        _safe_print(_HL + _SEP + _R)
                        _safe_print(
                            _HL
                            + f"[Run] Row {row_index} LLM RAW OUTPUT"
                            + (f" ({debug.get('path')})" if isinstance(debug, dict) and debug.get("path") else "")
                            + (", fallback" if used_fallback else "")
                            + ":"
                            + _R
                        )
                        _safe_print(_HL + _SEP + _R)
                        if isinstance(debug, dict) and debug.get("raw_response") is not None:
                            _safe_print(json.dumps(debug.get("raw_response"), ensure_ascii=False, indent=2, default=str))
                        elif isinstance(debug, dict) and debug.get("raw_text"):
                            _safe_print(str(debug.get("raw_text")))
                        else:
                            _safe_print("(raw output unavailable)")
                        _safe_print(_HL + _SEP + _R)
                        _safe_print(_HL + f"[Run] Row {row_index} LLM PARSED OUTPUT:" + _R)
                        _safe_print(_HL + _SEP + _R)
                        _safe_print(json.dumps(out, ensure_ascii=False, indent=2, default=str))
                        _safe_print(_HL + _SEP + _R + "\n")
                    if return_shape == "table" and isinstance(out, dict) and "rows" in out:
                        out = out["rows"]
                    if _run_structured_output_is_empty(out, return_shape, output_fields):
                        err_msg = "Empty model output"
                        if attempt < run_max_retries:
                            _safe_print(
                                _HL + f"[Run] Row {row_index} empty output, retry {attempt + 1}/{run_max_retries}" + _R + "\n"
                            )
                            time.sleep(min(2 ** attempt, 8))
                            continue
                        items = []
                        items.append({"input_row_index": row_index, "output": None, "error": err_msg})
                        break
                    if return_shape == "table" and isinstance(out, list):
                        for row in out:
                            items.append({"input_row_index": row_index, "output": row if isinstance(row, dict) else {}, "error": None})
                    else:
                        items.append({"input_row_index": row_index, "output": out, "error": None})
                    break
                except Exception as e:
                    calls.extend(getattr(e, "llm_calls", None) or [])
                    err_msg = str(e)
                if attempt < run_max_retries:
                    _safe_print(_HL + f"[Run] Row {row_index} error, retry {attempt + 1}/{run_max_retries}: {err_msg}" + _R + "\n")
                    time.sleep(min(2 ** attempt, 8))
                else:
                    items.append({"input_row_index": row_index, "output": None, "error": err_msg or "Error"})
            return (row_index, items)

        cancelled_early = False

        def _row_done_write_progress(row_index: int, items: list[dict]) -> None:
            nonlocal cancelled_early
            with _run_jobs_lock:
                if run_id in _run_cancelled:
                    cancelled_early = True
                elif (time.time() - _run_last_activity.get(run_id, 0)) > RUN_ABANDON_TIMEOUT_SEC:
                    cancelled_early = True
            results_by_input[row_index] = items
            if cancelled_early:
                return
            max_contiguous = 0
            for i in range(total):
                if i in results_by_input:
                    max_contiguous = i + 1
                else:
                    break
            merged = []
            for i in range(max_contiguous):
                items_i = results_by_input.get(i) or []
                if not items_i:
                    merged.append({"row_index": len(merged), "input_row_index": i, "output": None, "error": None})
                else:
                    for r in items_i:
                        merged.append({"row_index": len(merged), "input_row_index": i, "output": r["output"], "error": r["error"]})
            completed = max_contiguous
            usage = usage_fields()
            with _run_jobs_lock:
                _run_jobs[run_id]["results"] = merged
                _run_jobs[run_id]["completed"] = completed
                _run_jobs[run_id].update(usage)
            _persist_run_jobs()

        # Up to run_concurrency rows in flight per run job. Separate run jobs (e.g. different nodes) may still run at once.
        executor = concurrent.futures.ThreadPoolExecutor(max_workers=run_concurrency)
        try:
            futures = [executor.submit(process_one, i, prompt) for i, prompt in enumerate(prompts)]
            for fut in concurrent.futures.as_completed(futures):
                row_index, items = fut.result()
                _row_done_write_progress(row_index, items)
                if cancelled_early:
                    break
        finally:
            executor.shutdown(wait=True, cancel_futures=True)

        with _run_jobs_lock:
            if run_id in _run_cancelled:
                _run_cancelled.discard(run_id)
            # 同上：只加入连续前缀
            max_contiguous = 0
            for i in range(total):
                if i in results_by_input:
                    max_contiguous = i + 1
                else:
                    break
            merged = []
            for i in range(max_contiguous):
                items_i = results_by_input.get(i) or []
                if not items_i:
                    merged.append({"row_index": len(merged), "input_row_index": i, "output": None, "error": None})
                else:
                    for r in items_i:
                        merged.append({"row_index": len(merged), "input_row_index": i, "output": r["output"], "error": r["error"]})
            completed = max_contiguous
            nid = _run_jobs.get(run_id, {}).get("run_node_id")
            _run_jobs[run_id] = {
                "status": "cancelled" if cancelled_early else "done",
                "results": merged,
                "output_fields": output_fields,
                "run_node_id": nid,
                "completed": completed,
                "total": total,
                **usage_fields(),
                "effective_settings": node_settings.effective_run_summary(cred, credential_id, run_settings),
            }
        _persist_run_jobs()
    except Exception as e:
        _safe_print(_HL + "[Run] Error: " + _R + str(e))
        with _run_jobs_lock:
            nid = _run_jobs.get(run_id, {}).get("run_node_id")
            _run_jobs[run_id] = {"status": "done", "error": str(e), "run_node_id": nid}
        _persist_run_jobs()


@app.post("/api/run")
def run_prompts(body: RunRequest):
    """Start run in background; returns 202 with run_id. Poll GET /api/run/result/{run_id}. Worker stops if client stops polling."""
    unsupported = _unsupported_node_params(body.credential_id, body.settings_overrides)
    if unsupported:
        raise HTTPException(status_code=400, detail=unsupported)
    try:
        _check_output_enums((body.output_schema or {}).get("fields") or [])
    except ValueError as e:
        raise HTTPException(status_code=400, detail=f"output_schema: {e}") from e
    run_id = str(uuid.uuid4())
    with _run_jobs_lock:
        # At most one active worker per canvas Generate node: supersede any still-running job for this node.
        # (Rows within a single job are already processed sequentially in _do_run_work.)
        nid = body.run_node_id
        if nid:
            prev_id = _run_jobs_by_node.get(nid)
            if prev_id:
                prev_job = _run_jobs.get(prev_id)
                if prev_job and prev_job.get("status") == "running":
                    _run_cancelled.add(prev_id)
        _run_jobs[run_id] = {"status": "running", "run_node_id": body.run_node_id}
        if body.run_node_id:
            _run_jobs_by_node[body.run_node_id] = run_id
        _touch_run_activity(run_id)
    _persist_run_jobs()
    thread = threading.Thread(
        target=_do_run_work,
        args=(run_id, body.credential_id, body.prompts if body.prompts is not None else body.samples, body.output_schema, body.project_session_id, body.settings_overrides),
        daemon=True,
    )
    thread.start()
    from fastapi.responses import JSONResponse
    return JSONResponse(
        status_code=202,
        content={
            "run_id": run_id,
            "run_node_id": body.run_node_id,
        },
    )


@app.get("/api/run/result/{run_id}")
def get_run_result(run_id: str):
    """Return 202 while running, 200 when done. Each poll updates last_activity so worker knows client is still there."""
    with _run_jobs_lock:
        job = _run_jobs.get(run_id)
        if job and job.get("status") == "running":
            _touch_run_activity(run_id)
        if not job:
            raise HTTPException(status_code=404, detail="Run not found")
        status = job.get("status")
        completed = job.get("completed", 0)
        total = job.get("total", 0)
        results = (job.get("results") or [])[:]
        output_fields = job.get("output_fields") or []
        job_error = job.get("error")
        # Token usage per input row and in total (absent on jobs from before it was recorded).
        usage = {key: job[key] for key in ("usage", "row_usage", "effective_settings") if key in job}
    if status == "running":
        from fastapi.responses import JSONResponse
        return JSONResponse(
            status_code=202,
            content={
                "status": "running",
                "completed": completed,
                "total": total,
                "results": results,
                "output_fields": output_fields,
                **usage,
            },
        )
    if status == "cancelled":
        return {
            "status": "cancelled",
            "results": results,
            "output_fields": output_fields,
            "completed": completed,
            "total": total,
            "error": job_error,
            **usage,
        }
    if job_error:
        return {"status": "done", "error": job_error, "results": None, "output_fields": None, **usage}
    return {
        "status": "done",
        "results": results,
        "output_fields": output_fields,
        "completed": completed,
        "total": total,
        **usage,
    }


@app.get("/api/run/requests/{run_id}")
def get_run_requests(run_id: str, include_requests: bool = True):
    """Each input row's model calls for a Run job, retries and correction turns included: model, token
    usage and (include_requests) the request as sent -- messages, max_tokens, response_format or tools,
    generation parameters; never the key, endpoint or headers; inline image/PDF data replaced by size
    and digest."""
    try:
        uuid.UUID(run_id)
    except ValueError:
        raise HTTPException(status_code=404, detail="Run not found")
    with _run_jobs_lock:
        known = run_id in _run_jobs
    path = RUN_REQUESTS_DIR / f"{run_id}.jsonl"
    if not known and not path.exists():
        raise HTTPException(status_code=404, detail="Run not found")
    rows = []
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        lines = []
    for line in lines:
        try:
            record = json.loads(line)
        except ValueError:
            continue
        if not include_requests:
            record["calls"] = llm_usage.without_requests(record.get("calls"))
        rows.append(record)
    rows.sort(key=lambda record: record.get("input_row_index", 0))
    return {"run_id": run_id, "rows": rows,
            "usage": llm_usage.sum_usage(call for record in rows for call in record.get("calls") or [])}


@app.get("/api/review/methods")
def list_review_methods_endpoint():
    """List registered review methods (id, label, stages) for the frontend method picker."""
    from review_methods import list_review_methods

    return {"methods": list_review_methods()}


@app.post("/api/review/analyze")
def review_analyze(body: ReviewRequest):
    """Start review job in background; returns 202 with review_id. Poll GET /api/review/result/{review_id}. Methods: review_methods.py (default: the AnnoBio Optimizer, review_engine_v2.py)."""
    from review_methods import get_review_method

    review_id = str(uuid.uuid4())
    review_node_id = body.review_session_id or ""
    review_method = get_review_method(_resolve_review_method_id(body.review_method))
    with _review_jobs_lock:
        # At most one active worker per Review node (same idea as POST /api/run + run_node_id).
        if review_node_id:
            prev_id = _review_jobs_by_node.get(review_node_id)
            if prev_id:
                prev_job = _review_jobs.get(prev_id)
                if prev_job and prev_job.get("status") == "running":
                    _review_cancelled.add(prev_id)
        _review_jobs[review_id] = {"status": "running", "events": [], "review_node_id": review_node_id}
        if review_node_id:
            _review_jobs_by_node[review_node_id] = review_id
    thread = threading.Thread(target=_do_review_work, args=(review_id, body), daemon=True)
    thread.start()
    from fastapi.responses import JSONResponse
    return JSONResponse(
        status_code=202,
        content={
            "review_id": review_id,
            "review_node_id": review_node_id,
            "review_method_id": review_method.id,
            "review_stages": review_method.to_dict()["stages"],
            "supports_segment_optimization": review_method.supports_segment_optimization,
        },
    )


@app.get("/api/review/result/{review_id}")
def get_review_result(review_id: str):
    """Return 202 while running, 200 when done. Each poll returns events so far."""
    with _review_jobs_lock:
        job = _review_jobs.get(review_id)
        if not job:
            raise HTTPException(status_code=404, detail="Optimize job not found")
        status = job.get("status")
        events = (job.get("events") or [])[:]
        error = job.get("error")
        extra = {"effective_settings": job["effective_settings"]} if job.get("effective_settings") else {}
    if status == "running":
        from fastapi.responses import JSONResponse
        return JSONResponse(status_code=202, content={"status": "running", "events": events, **extra})
    if status == "cancelled":
        return {"status": "cancelled", "events": events, **extra}
    if error:
        return {"status": "done", "error": error, "events": events, **extra}
    return {"status": "done", "events": events, **extra}


@app.get("/api/review/result/by-node/{review_node_id}")
def get_review_result_by_node(review_node_id: str):
    """Return latest review state for this node."""
    with _review_jobs_lock:
        review_id = _review_jobs_by_node.get(review_node_id)
        if not review_id:
            raise HTTPException(status_code=404, detail="No review found for this node")
        job = _review_jobs.get(review_id)
        if not job:
            raise HTTPException(status_code=404, detail="Optimize job not found")
        status = job.get("status")
        events = (job.get("events") or [])[:]
        error = job.get("error")
    if status == "running":
        from fastapi.responses import JSONResponse
        return JSONResponse(status_code=202, content={"review_id": review_id, "status": "running", "events": events})
    if status == "cancelled":
        return {"review_id": review_id, "status": "cancelled", "events": events}
    if error:
        return {"review_id": review_id, "status": "done", "error": error, "events": events}
    return {"review_id": review_id, "status": "done", "events": events}


@app.post("/api/review/cancel/{review_id}")
def cancel_review(review_id: str):
    """Mark review as cancelled; worker stops after current step."""
    with _review_jobs_lock:
        if review_id not in _review_jobs:
            raise HTTPException(status_code=404, detail="Optimize job not found")
        job = _review_jobs[review_id]
        if job.get("status") != "running":
            return {"ok": True, "status": job.get("status")}
        _review_cancelled.add(review_id)
    return {"ok": True, "status": "cancelling"}


@app.post("/api/review/cancel/by-node/{review_node_id}")
def cancel_review_by_node(review_node_id: str):
    """Mark review as cancelled by node id."""
    with _review_jobs_lock:
        review_id = _review_jobs_by_node.get(review_node_id)
        if not review_id:
            raise HTTPException(status_code=404, detail="No review found for this node")
        job = _review_jobs.get(review_id)
        if job and job.get("status") == "running":
            _review_cancelled.add(review_id)
            return {"ok": True, "status": "cancelling"}
        return {"ok": True, "status": job.get("status") if job else "done"}


@app.post("/api/run/cancel/{run_id}")
def cancel_run(run_id: str):
    """Mark run as cancelled; worker stops after current row. Also updates last_activity."""
    with _run_jobs_lock:
        if run_id not in _run_jobs:
            raise HTTPException(status_code=404, detail="Run not found")
        job = _run_jobs[run_id]
        if job.get("status") != "running":
            return {"ok": True, "status": job.get("status")}
        _run_cancelled.add(run_id)
        _touch_run_activity(run_id)
    return {"ok": True, "status": "cancelling"}


@app.get("/api/run/result/by-node/{run_node_id}")
def get_run_result_by_node(run_node_id: str):
    """Return latest run state for this node. Each poll updates last_activity for that run."""
    with _run_jobs_lock:
        run_id = _run_jobs_by_node.get(run_node_id)
        if not run_id:
            raise HTTPException(status_code=404, detail="No run found for this node")
        job = _run_jobs.get(run_id)
        if job and job.get("status") == "running":
            _touch_run_activity(run_id)
        if not job:
            raise HTTPException(status_code=404, detail="Run not found")
        status = job.get("status")
        completed = job.get("completed", 0)
        total = job.get("total", 0)
        results = (job.get("results") or [])[:]
        output_fields = job.get("output_fields") or []
        job_error = job.get("error")
    if status == "running":
        from fastapi.responses import JSONResponse
        return JSONResponse(
            status_code=202,
            content={
                "run_id": run_id,
                "status": "running",
                "completed": completed,
                "total": total,
                "results": results,
                "output_fields": output_fields,
            },
        )
    if status == "cancelled":
        return {
            "run_id": run_id,
            "status": "cancelled",
            "results": results,
            "output_fields": output_fields,
            "completed": completed,
            "total": total,
            "error": job_error,
        }
    if job_error:
        return {"run_id": run_id, "status": "done", "error": job_error, "results": None, "output_fields": None}
    return {"run_id": run_id, "status": "done", "results": results, "output_fields": output_fields}


# ---------- PubMed import (bulk-fetch articles into a Dataset) ----------
# Same shape as the Generate job block above: background thread + job_id + polling, persisted to
# disk so a large import survives a backend restart. job: { status, completed, total, headers,
# rows, error? }. Cancellation/abandonment reuse the same timeout as Run (RUN_ABANDON_TIMEOUT_SEC).
PUBMED_MAX_IDS_CAP = 5000  # sane ceiling regardless of what the client requests

_pubmed_jobs: dict[str, dict] = {}
_pubmed_jobs_lock = threading.Lock()
_pubmed_cancelled: set[str] = set()
_pubmed_last_activity: dict[str, float] = {}


class PubmedImportRequest(BaseModel):
    ids: list[str] = Field(..., min_length=1, description="PMIDs to fetch")
    fields: list[str] = Field(..., min_length=1, description="Keys from pubmed_client.PUBMED_FIELDS to import as columns")


class _PubmedStopSignal(Exception):
    """Raised from the on_batch callback to unwind fetch_articles when cancelled/abandoned."""


def _touch_pubmed_activity(job_id: str) -> None:
    _pubmed_last_activity[job_id] = time.time()


def _persist_pubmed_jobs() -> None:
    with _pubmed_jobs_lock:
        snapshot = dict(_pubmed_jobs)
    try:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        PUBMED_JOBS_FILE.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2), encoding="utf-8")
    except (OSError, TypeError) as e:
        _safe_print(f"[PubMed] persist failed: {e}", file=sys.stderr)


def _load_pubmed_jobs() -> None:
    if not PUBMED_JOBS_FILE.exists():
        return
    try:
        raw = PUBMED_JOBS_FILE.read_text(encoding="utf-8")
        jobs = json.loads(raw) or {}
        with _pubmed_jobs_lock:
            _pubmed_jobs.clear()
            _pubmed_jobs.update(jobs)
    except (OSError, json.JSONDecodeError) as e:
        _safe_print(f"[PubMed] load persisted jobs failed: {e}", file=sys.stderr)


_load_pubmed_jobs()


def _do_pubmed_import_work(job_id: str, req: PubmedImportRequest) -> None:
    from pubmed_client import PUBMED_FIELDS, fetch_articles

    try:
        settings = _load_settings()
        api_key = (settings.get("ncbi_api_key") or "").strip()
        email = (settings.get("ncbi_email") or "").strip()
        fields = [f for f in req.fields if f in PUBMED_FIELDS]
        if not fields:
            with _pubmed_jobs_lock:
                _pubmed_jobs[job_id] = {"status": "done", "error": "No valid fields selected"}
            _persist_pubmed_jobs()
            return

        pmids = [p.strip() for p in req.ids if p.strip()]
        # de-dupe, keep order
        seen = set()
        pmids = [p for p in pmids if not (p in seen or seen.add(p))][:PUBMED_MAX_IDS_CAP]

        total = len(pmids)
        with _pubmed_jobs_lock:
            _pubmed_jobs[job_id]["total"] = total
            _pubmed_jobs[job_id]["completed"] = 0
            _pubmed_jobs[job_id]["headers"] = [PUBMED_FIELDS[f] for f in fields]
            _pubmed_jobs[job_id]["rows"] = []
            _pubmed_jobs[job_id]["not_found"] = []
        _persist_pubmed_jobs()

        if total == 0:
            with _pubmed_jobs_lock:
                _pubmed_jobs[job_id]["status"] = "done"
            _persist_pubmed_jobs()
            return

        def on_batch(batch_articles: list[dict], not_found: list[str], completed: int, batch_total: int) -> None:
            is_cancelled = job_id in _pubmed_cancelled
            is_abandoned = (time.time() - _pubmed_last_activity.get(job_id, time.time())) > RUN_ABANDON_TIMEOUT_SEC
            with _pubmed_jobs_lock:
                # Append incrementally (not just at the end) so a cancelled/abandoned job still
                # keeps whatever was already fetched, instead of throwing away completed work.
                _pubmed_jobs[job_id]["rows"].extend([a.get(f, "") for f in fields] for a in batch_articles)
                _pubmed_jobs[job_id]["completed"] = completed
                _pubmed_jobs[job_id]["not_found"].extend(not_found)
            _persist_pubmed_jobs()
            if is_cancelled or is_abandoned:
                raise _PubmedStopSignal()

        try:
            fetch_articles(pmids, fields=fields, api_key=api_key, email=email, on_batch=on_batch)
        except _PubmedStopSignal:
            with _pubmed_jobs_lock:
                job = _pubmed_jobs.get(job_id, {})
                job["status"] = "cancelled" if job_id in _pubmed_cancelled else "done"
            _persist_pubmed_jobs()
            return

        with _pubmed_jobs_lock:
            _pubmed_jobs[job_id]["status"] = "done"
        _persist_pubmed_jobs()
    except Exception as e:
        with _pubmed_jobs_lock:
            _pubmed_jobs[job_id] = {"status": "done", "error": str(e)}
        _persist_pubmed_jobs()


@app.post("/api/pubmed/import")
def start_pubmed_import(body: PubmedImportRequest):
    """Start a PubMed import (fetch by PMID) in the background; returns 202 with job_id. Poll GET .../result/{job_id}."""
    job_id = str(uuid.uuid4())
    with _pubmed_jobs_lock:
        _pubmed_jobs[job_id] = {"status": "running", "completed": 0, "total": 0, "headers": [], "rows": []}
        _touch_pubmed_activity(job_id)
    _persist_pubmed_jobs()
    thread = threading.Thread(target=_do_pubmed_import_work, args=(job_id, body), daemon=True)
    thread.start()
    from fastapi.responses import JSONResponse
    return JSONResponse(status_code=202, content={"job_id": job_id})


@app.get("/api/pubmed/import/result/{job_id}")
def get_pubmed_import_result(job_id: str):
    """Return 202 while running (with partial rows), 200 when done/cancelled. Polling refreshes the abandonment timer."""
    with _pubmed_jobs_lock:
        job = _pubmed_jobs.get(job_id)
        if not job:
            raise HTTPException(status_code=404, detail="Import job not found")
        if job.get("status") == "running":
            _touch_pubmed_activity(job_id)
        status = job.get("status")
        completed = job.get("completed", 0)
        total = job.get("total", 0)
        headers = job.get("headers") or []
        rows = (job.get("rows") or [])[:]
        not_found = (job.get("not_found") or [])[:]
        error = job.get("error")
    if status == "running":
        from fastapi.responses import JSONResponse
        return JSONResponse(
            status_code=202,
            content={"status": "running", "completed": completed, "total": total, "headers": headers, "rows": rows},
        )
    if error:
        return {"status": "done", "error": error, "headers": [], "rows": []}
    return {"status": status, "completed": completed, "total": total, "headers": headers, "rows": rows, "not_found": not_found}


@app.post("/api/pubmed/import/cancel/{job_id}")
def cancel_pubmed_import(job_id: str):
    """Mark import as cancelled; worker stops after the current batch."""
    with _pubmed_jobs_lock:
        if job_id not in _pubmed_jobs:
            raise HTTPException(status_code=404, detail="Import job not found")
        if _pubmed_jobs[job_id].get("status") != "running":
            return {"ok": True, "status": _pubmed_jobs[job_id].get("status")}
        _pubmed_cancelled.add(job_id)
        _touch_pubmed_activity(job_id)
    return {"ok": True, "status": "cancelling"}


# ---------- ClinicalTrials.gov import (bulk-fetch studies into a Dataset) ----------
# Same shape as the PubMed job block above: background thread + job_id + polling, persisted to
# disk so a large import survives a backend restart. job: { status, completed, total, headers,
# rows, error? }. Cancellation/abandonment reuse the same timeout as Run (RUN_ABANDON_TIMEOUT_SEC).
CLINICALTRIALS_MAX_IDS_CAP = 5000  # sane ceiling regardless of what the client requests

_clinicaltrials_jobs: dict[str, dict] = {}
_clinicaltrials_jobs_lock = threading.Lock()
_clinicaltrials_cancelled: set[str] = set()
_clinicaltrials_last_activity: dict[str, float] = {}


class ClinicaltrialsImportRequest(BaseModel):
    ids: list[str] = Field(..., min_length=1, description="NCT ids to fetch")
    fields: list[str] = Field(..., min_length=1, description="Keys from clinicaltrials_client.CT_FIELDS to import as columns")


class _ClinicaltrialsStopSignal(Exception):
    """Raised from the on_batch callback to unwind fetch_studies when cancelled/abandoned."""


def _touch_clinicaltrials_activity(job_id: str) -> None:
    _clinicaltrials_last_activity[job_id] = time.time()


def _persist_clinicaltrials_jobs() -> None:
    with _clinicaltrials_jobs_lock:
        snapshot = dict(_clinicaltrials_jobs)
    try:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        CLINICALTRIALS_JOBS_FILE.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2), encoding="utf-8")
    except (OSError, TypeError) as e:
        _safe_print(f"[ClinicalTrials] persist failed: {e}", file=sys.stderr)


def _load_clinicaltrials_jobs() -> None:
    if not CLINICALTRIALS_JOBS_FILE.exists():
        return
    try:
        raw = CLINICALTRIALS_JOBS_FILE.read_text(encoding="utf-8")
        jobs = json.loads(raw) or {}
        with _clinicaltrials_jobs_lock:
            _clinicaltrials_jobs.clear()
            _clinicaltrials_jobs.update(jobs)
    except (OSError, json.JSONDecodeError) as e:
        _safe_print(f"[ClinicalTrials] load persisted jobs failed: {e}", file=sys.stderr)


_load_clinicaltrials_jobs()


def _do_clinicaltrials_import_work(job_id: str, req: ClinicaltrialsImportRequest) -> None:
    from clinicaltrials_client import CT_FIELDS, fetch_studies

    try:
        fields = [f for f in req.fields if f in CT_FIELDS]
        if not fields:
            with _clinicaltrials_jobs_lock:
                _clinicaltrials_jobs[job_id] = {"status": "done", "error": "No valid fields selected"}
            _persist_clinicaltrials_jobs()
            return

        nct_ids = [p.strip().upper() for p in req.ids if p.strip()]
        # de-dupe, keep order
        seen = set()
        nct_ids = [p for p in nct_ids if not (p in seen or seen.add(p))][:CLINICALTRIALS_MAX_IDS_CAP]

        total = len(nct_ids)
        with _clinicaltrials_jobs_lock:
            _clinicaltrials_jobs[job_id]["total"] = total
            _clinicaltrials_jobs[job_id]["completed"] = 0
            _clinicaltrials_jobs[job_id]["headers"] = [CT_FIELDS[f] for f in fields]
            _clinicaltrials_jobs[job_id]["rows"] = []
            _clinicaltrials_jobs[job_id]["not_found"] = []
        _persist_clinicaltrials_jobs()

        if total == 0:
            with _clinicaltrials_jobs_lock:
                _clinicaltrials_jobs[job_id]["status"] = "done"
            _persist_clinicaltrials_jobs()
            return

        def on_batch(batch_studies: list[dict], not_found: list[str], completed: int, batch_total: int) -> None:
            is_cancelled = job_id in _clinicaltrials_cancelled
            is_abandoned = (time.time() - _clinicaltrials_last_activity.get(job_id, time.time())) > RUN_ABANDON_TIMEOUT_SEC
            with _clinicaltrials_jobs_lock:
                # Append incrementally (not just at the end) so a cancelled/abandoned job still
                # keeps whatever was already fetched, instead of throwing away completed work.
                _clinicaltrials_jobs[job_id]["rows"].extend([s.get(f, "") for f in fields] for s in batch_studies)
                _clinicaltrials_jobs[job_id]["completed"] = completed
                _clinicaltrials_jobs[job_id]["not_found"].extend(not_found)
            _persist_clinicaltrials_jobs()
            if is_cancelled or is_abandoned:
                raise _ClinicaltrialsStopSignal()

        try:
            fetch_studies(nct_ids, fields=fields, on_batch=on_batch)
        except _ClinicaltrialsStopSignal:
            with _clinicaltrials_jobs_lock:
                job = _clinicaltrials_jobs.get(job_id, {})
                job["status"] = "cancelled" if job_id in _clinicaltrials_cancelled else "done"
            _persist_clinicaltrials_jobs()
            return

        with _clinicaltrials_jobs_lock:
            _clinicaltrials_jobs[job_id]["status"] = "done"
        _persist_clinicaltrials_jobs()
    except Exception as e:
        with _clinicaltrials_jobs_lock:
            _clinicaltrials_jobs[job_id] = {"status": "done", "error": str(e)}
        _persist_clinicaltrials_jobs()


@app.post("/api/clinicaltrials/import")
def start_clinicaltrials_import(body: ClinicaltrialsImportRequest):
    """Start a ClinicalTrials.gov import (fetch by NCT id) in the background; returns 202 with job_id. Poll GET .../result/{job_id}."""
    job_id = str(uuid.uuid4())
    with _clinicaltrials_jobs_lock:
        _clinicaltrials_jobs[job_id] = {"status": "running", "completed": 0, "total": 0, "headers": [], "rows": []}
        _touch_clinicaltrials_activity(job_id)
    _persist_clinicaltrials_jobs()
    thread = threading.Thread(target=_do_clinicaltrials_import_work, args=(job_id, body), daemon=True)
    thread.start()
    from fastapi.responses import JSONResponse
    return JSONResponse(status_code=202, content={"job_id": job_id})


@app.get("/api/clinicaltrials/import/result/{job_id}")
def get_clinicaltrials_import_result(job_id: str):
    """Return 202 while running (with partial rows), 200 when done/cancelled. Polling refreshes the abandonment timer."""
    with _clinicaltrials_jobs_lock:
        job = _clinicaltrials_jobs.get(job_id)
        if not job:
            raise HTTPException(status_code=404, detail="Import job not found")
        if job.get("status") == "running":
            _touch_clinicaltrials_activity(job_id)
        status = job.get("status")
        completed = job.get("completed", 0)
        total = job.get("total", 0)
        headers = job.get("headers") or []
        rows = (job.get("rows") or [])[:]
        not_found = (job.get("not_found") or [])[:]
        error = job.get("error")
    if status == "running":
        from fastapi.responses import JSONResponse
        return JSONResponse(
            status_code=202,
            content={"status": "running", "completed": completed, "total": total, "headers": headers, "rows": rows},
        )
    if error:
        return {"status": "done", "error": error, "headers": [], "rows": []}
    return {"status": status, "completed": completed, "total": total, "headers": headers, "rows": rows, "not_found": not_found}


@app.post("/api/clinicaltrials/import/cancel/{job_id}")
def cancel_clinicaltrials_import(job_id: str):
    """Mark import as cancelled; worker stops after the current batch."""
    with _clinicaltrials_jobs_lock:
        if job_id not in _clinicaltrials_jobs:
            raise HTTPException(status_code=404, detail="Import job not found")
        if _clinicaltrials_jobs[job_id].get("status") != "running":
            return {"ok": True, "status": _clinicaltrials_jobs[job_id].get("status")}
        _clinicaltrials_cancelled.add(job_id)
        _touch_clinicaltrials_activity(job_id)
    return {"ok": True, "status": "cancelling"}


# ---------- bioRxiv/medRxiv import (bulk-fetch preprints into a Dataset) ----------
# Same shape as the ClinicalTrials.gov job block above: background thread + job_id + polling,
# persisted to disk so a large import survives a backend restart. job: { status, completed,
# total, headers, rows, error? }. Cancellation/abandonment reuse the same timeout as Run
# (RUN_ABANDON_TIMEOUT_SEC).
PREPRINT_MAX_IDS_CAP = 5000  # sane ceiling regardless of what the client requests

_preprint_jobs: dict[str, dict] = {}
_preprint_jobs_lock = threading.Lock()
_preprint_cancelled: set[str] = set()
_preprint_last_activity: dict[str, float] = {}


class PreprintImportRequest(BaseModel):
    ids: list[str] = Field(..., min_length=1, description="DOIs to fetch")
    fields: list[str] = Field(..., min_length=1, description="Keys from preprint_client.PREPRINT_FIELDS to import as columns")


class _PreprintStopSignal(Exception):
    """Raised from the on_batch callback to unwind fetch_preprints when cancelled/abandoned."""


def _touch_preprint_activity(job_id: str) -> None:
    _preprint_last_activity[job_id] = time.time()


def _persist_preprint_jobs() -> None:
    with _preprint_jobs_lock:
        snapshot = dict(_preprint_jobs)
    try:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        PREPRINT_JOBS_FILE.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2), encoding="utf-8")
    except (OSError, TypeError) as e:
        _safe_print(f"[Preprint] persist failed: {e}", file=sys.stderr)


def _load_preprint_jobs() -> None:
    if not PREPRINT_JOBS_FILE.exists():
        return
    try:
        raw = PREPRINT_JOBS_FILE.read_text(encoding="utf-8")
        jobs = json.loads(raw) or {}
        with _preprint_jobs_lock:
            _preprint_jobs.clear()
            _preprint_jobs.update(jobs)
    except (OSError, json.JSONDecodeError) as e:
        _safe_print(f"[Preprint] load persisted jobs failed: {e}", file=sys.stderr)


_load_preprint_jobs()


def _do_preprint_import_work(job_id: str, req: PreprintImportRequest) -> None:
    from preprint_client import PREPRINT_FIELDS, fetch_preprints

    try:
        fields = [f for f in req.fields if f in PREPRINT_FIELDS]
        if not fields:
            with _preprint_jobs_lock:
                _preprint_jobs[job_id] = {"status": "done", "error": "No valid fields selected"}
            _persist_preprint_jobs()
            return

        dois = [p.strip() for p in req.ids if p.strip()]
        # de-dupe, keep order
        seen = set()
        dois = [p for p in dois if not (p in seen or seen.add(p))][:PREPRINT_MAX_IDS_CAP]

        total = len(dois)
        with _preprint_jobs_lock:
            _preprint_jobs[job_id]["total"] = total
            _preprint_jobs[job_id]["completed"] = 0
            _preprint_jobs[job_id]["headers"] = [PREPRINT_FIELDS[f] for f in fields]
            _preprint_jobs[job_id]["rows"] = []
            _preprint_jobs[job_id]["not_found"] = []
        _persist_preprint_jobs()

        if total == 0:
            with _preprint_jobs_lock:
                _preprint_jobs[job_id]["status"] = "done"
            _persist_preprint_jobs()
            return

        def on_batch(batch_entries: list[dict], not_found: list[str], completed: int, batch_total: int) -> None:
            is_cancelled = job_id in _preprint_cancelled
            is_abandoned = (time.time() - _preprint_last_activity.get(job_id, time.time())) > RUN_ABANDON_TIMEOUT_SEC
            with _preprint_jobs_lock:
                # Append incrementally (not just at the end) so a cancelled/abandoned job still
                # keeps whatever was already fetched, instead of throwing away completed work.
                _preprint_jobs[job_id]["rows"].extend([e.get(f, "") for f in fields] for e in batch_entries)
                _preprint_jobs[job_id]["completed"] = completed
                _preprint_jobs[job_id]["not_found"].extend(not_found)
            _persist_preprint_jobs()
            if is_cancelled or is_abandoned:
                raise _PreprintStopSignal()

        try:
            fetch_preprints(dois, fields=fields, on_batch=on_batch)
        except _PreprintStopSignal:
            with _preprint_jobs_lock:
                job = _preprint_jobs.get(job_id, {})
                job["status"] = "cancelled" if job_id in _preprint_cancelled else "done"
            _persist_preprint_jobs()
            return

        with _preprint_jobs_lock:
            _preprint_jobs[job_id]["status"] = "done"
        _persist_preprint_jobs()
    except Exception as e:
        with _preprint_jobs_lock:
            _preprint_jobs[job_id] = {"status": "done", "error": str(e)}
        _persist_preprint_jobs()


@app.post("/api/preprint/import")
def start_preprint_import(body: PreprintImportRequest):
    """Start a bioRxiv/medRxiv import (fetch by DOI) in the background; returns 202 with job_id. Poll GET .../result/{job_id}."""
    job_id = str(uuid.uuid4())
    with _preprint_jobs_lock:
        _preprint_jobs[job_id] = {"status": "running", "completed": 0, "total": 0, "headers": [], "rows": []}
        _touch_preprint_activity(job_id)
    _persist_preprint_jobs()
    thread = threading.Thread(target=_do_preprint_import_work, args=(job_id, body), daemon=True)
    thread.start()
    from fastapi.responses import JSONResponse
    return JSONResponse(status_code=202, content={"job_id": job_id})


@app.get("/api/preprint/import/result/{job_id}")
def get_preprint_import_result(job_id: str):
    """Return 202 while running (with partial rows), 200 when done/cancelled. Polling refreshes the abandonment timer."""
    with _preprint_jobs_lock:
        job = _preprint_jobs.get(job_id)
        if not job:
            raise HTTPException(status_code=404, detail="Import job not found")
        if job.get("status") == "running":
            _touch_preprint_activity(job_id)
        status = job.get("status")
        completed = job.get("completed", 0)
        total = job.get("total", 0)
        headers = job.get("headers") or []
        rows = (job.get("rows") or [])[:]
        not_found = (job.get("not_found") or [])[:]
        error = job.get("error")
    if status == "running":
        from fastapi.responses import JSONResponse
        return JSONResponse(
            status_code=202,
            content={"status": "running", "completed": completed, "total": total, "headers": headers, "rows": rows},
        )
    if error:
        return {"status": "done", "error": error, "headers": [], "rows": []}
    return {"status": status, "completed": completed, "total": total, "headers": headers, "rows": rows, "not_found": not_found}


@app.post("/api/preprint/import/cancel/{job_id}")
def cancel_preprint_import(job_id: str):
    """Mark import as cancelled; worker stops after the current batch."""
    with _preprint_jobs_lock:
        if job_id not in _preprint_jobs:
            raise HTTPException(status_code=404, detail="Import job not found")
        if _preprint_jobs[job_id].get("status") != "running":
            return {"ok": True, "status": _preprint_jobs[job_id].get("status")}
        _preprint_cancelled.add(job_id)
        _touch_preprint_activity(job_id)
    return {"ok": True, "status": "cancelling"}


# ---------- ChEMBL import (bulk-fetch molecules into a Dataset) ----------
# Same shape as the ClinicalTrials.gov job block above: background thread + job_id + polling,
# persisted to disk so a large import survives a backend restart. job: { status, completed,
# total, headers, rows, error? }. Cancellation/abandonment reuse the same timeout as Run
# (RUN_ABANDON_TIMEOUT_SEC).
CHEMBL_MAX_IDS_CAP = 5000  # sane ceiling regardless of what the client requests

_chembl_jobs: dict[str, dict] = {}
_chembl_jobs_lock = threading.Lock()
_chembl_cancelled: set[str] = set()
_chembl_last_activity: dict[str, float] = {}


class ChemblImportRequest(BaseModel):
    ids: list[str] = Field(..., min_length=1, description="ChEMBL ids to fetch")
    fields: list[str] = Field(..., min_length=1, description="Keys from chembl_client.CHEMBL_FIELDS to import as columns")


class _ChemblStopSignal(Exception):
    """Raised from the on_batch callback to unwind fetch_molecules when cancelled/abandoned."""


def _touch_chembl_activity(job_id: str) -> None:
    _chembl_last_activity[job_id] = time.time()


def _persist_chembl_jobs() -> None:
    with _chembl_jobs_lock:
        snapshot = dict(_chembl_jobs)
    try:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        CHEMBL_JOBS_FILE.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2), encoding="utf-8")
    except (OSError, TypeError) as e:
        _safe_print(f"[ChEMBL] persist failed: {e}", file=sys.stderr)


def _load_chembl_jobs() -> None:
    if not CHEMBL_JOBS_FILE.exists():
        return
    try:
        raw = CHEMBL_JOBS_FILE.read_text(encoding="utf-8")
        jobs = json.loads(raw) or {}
        with _chembl_jobs_lock:
            _chembl_jobs.clear()
            _chembl_jobs.update(jobs)
    except (OSError, json.JSONDecodeError) as e:
        _safe_print(f"[ChEMBL] load persisted jobs failed: {e}", file=sys.stderr)


_load_chembl_jobs()


def _do_chembl_import_work(job_id: str, req: ChemblImportRequest) -> None:
    from chembl_client import CHEMBL_FIELDS, fetch_molecules

    try:
        fields = [f for f in req.fields if f in CHEMBL_FIELDS]
        if not fields:
            with _chembl_jobs_lock:
                _chembl_jobs[job_id] = {"status": "done", "error": "No valid fields selected"}
            _persist_chembl_jobs()
            return

        chembl_ids = [p.strip().upper() for p in req.ids if p.strip()]
        # de-dupe, keep order
        seen = set()
        chembl_ids = [p for p in chembl_ids if not (p in seen or seen.add(p))][:CHEMBL_MAX_IDS_CAP]

        total = len(chembl_ids)
        with _chembl_jobs_lock:
            _chembl_jobs[job_id]["total"] = total
            _chembl_jobs[job_id]["completed"] = 0
            _chembl_jobs[job_id]["headers"] = [CHEMBL_FIELDS[f] for f in fields]
            _chembl_jobs[job_id]["rows"] = []
            _chembl_jobs[job_id]["not_found"] = []
        _persist_chembl_jobs()

        if total == 0:
            with _chembl_jobs_lock:
                _chembl_jobs[job_id]["status"] = "done"
            _persist_chembl_jobs()
            return

        def on_batch(batch_molecules: list[dict], not_found: list[str], completed: int, batch_total: int) -> None:
            is_cancelled = job_id in _chembl_cancelled
            is_abandoned = (time.time() - _chembl_last_activity.get(job_id, time.time())) > RUN_ABANDON_TIMEOUT_SEC
            with _chembl_jobs_lock:
                # Append incrementally (not just at the end) so a cancelled/abandoned job still
                # keeps whatever was already fetched, instead of throwing away completed work.
                _chembl_jobs[job_id]["rows"].extend([m.get(f, "") for f in fields] for m in batch_molecules)
                _chembl_jobs[job_id]["completed"] = completed
                _chembl_jobs[job_id]["not_found"].extend(not_found)
            _persist_chembl_jobs()
            if is_cancelled or is_abandoned:
                raise _ChemblStopSignal()

        try:
            fetch_molecules(chembl_ids, fields=fields, on_batch=on_batch)
        except _ChemblStopSignal:
            with _chembl_jobs_lock:
                job = _chembl_jobs.get(job_id, {})
                job["status"] = "cancelled" if job_id in _chembl_cancelled else "done"
            _persist_chembl_jobs()
            return

        with _chembl_jobs_lock:
            _chembl_jobs[job_id]["status"] = "done"
        _persist_chembl_jobs()
    except Exception as e:
        with _chembl_jobs_lock:
            _chembl_jobs[job_id] = {"status": "done", "error": str(e)}
        _persist_chembl_jobs()


@app.post("/api/chembl/import")
def start_chembl_import(body: ChemblImportRequest):
    """Start a ChEMBL import (fetch by ChEMBL id) in the background; returns 202 with job_id. Poll GET .../result/{job_id}."""
    job_id = str(uuid.uuid4())
    with _chembl_jobs_lock:
        _chembl_jobs[job_id] = {"status": "running", "completed": 0, "total": 0, "headers": [], "rows": []}
        _touch_chembl_activity(job_id)
    _persist_chembl_jobs()
    thread = threading.Thread(target=_do_chembl_import_work, args=(job_id, body), daemon=True)
    thread.start()
    from fastapi.responses import JSONResponse
    return JSONResponse(status_code=202, content={"job_id": job_id})


@app.get("/api/chembl/import/result/{job_id}")
def get_chembl_import_result(job_id: str):
    """Return 202 while running (with partial rows), 200 when done/cancelled. Polling refreshes the abandonment timer."""
    with _chembl_jobs_lock:
        job = _chembl_jobs.get(job_id)
        if not job:
            raise HTTPException(status_code=404, detail="Import job not found")
        if job.get("status") == "running":
            _touch_chembl_activity(job_id)
        status = job.get("status")
        completed = job.get("completed", 0)
        total = job.get("total", 0)
        headers = job.get("headers") or []
        rows = (job.get("rows") or [])[:]
        not_found = (job.get("not_found") or [])[:]
        error = job.get("error")
    if status == "running":
        from fastapi.responses import JSONResponse
        return JSONResponse(
            status_code=202,
            content={"status": "running", "completed": completed, "total": total, "headers": headers, "rows": rows},
        )
    if error:
        return {"status": "done", "error": error, "headers": [], "rows": []}
    return {"status": status, "completed": completed, "total": total, "headers": headers, "rows": rows, "not_found": not_found}


@app.post("/api/chembl/import/cancel/{job_id}")
def cancel_chembl_import(job_id: str):
    """Mark import as cancelled; worker stops after the current batch."""
    with _chembl_jobs_lock:
        if job_id not in _chembl_jobs:
            raise HTTPException(status_code=404, detail="Import job not found")
        if _chembl_jobs[job_id].get("status") != "running":
            return {"ok": True, "status": _chembl_jobs[job_id].get("status")}
        _chembl_cancelled.add(job_id)
        _touch_chembl_activity(job_id)
    return {"ok": True, "status": "cancelling"}


# ---------- Shared database imports (reference_import.py) ----------
# One job runner at /api/<source>/import like the sources above, so the database picker and the
# Agent's import_dataset poll them the same way. Jobs are kept in memory only; a job left "running"
# by a restart could never finish. Credentials never enter job results or persistence files.

class ReferenceImportRequest(BaseModel):
    ids: list[str] = Field(default_factory=list, max_length=2000, description="Ids to fetch, or optional snapshot filter values")
    fields: list[str] = Field(..., min_length=1, description="Field keys from reference_import.REFERENCE_IMPORTERS[source]['fields']")
    options: dict[str, Any] = Field(default_factory=dict, description="Source-specific connection options; credentials are not saved")


class _ReferenceStopSignal(Exception):
    pass


_reference_jobs: dict[str, dict] = {}
_reference_jobs_lock = threading.Lock()
_reference_cancelled: set[str] = set()
_reference_last_activity: dict[str, float] = {}


def _do_reference_import_work(job_id: str, source: str, req: ReferenceImportRequest) -> None:
    from reference_import import REFERENCE_IMPORTERS, fetch_records

    def check_cancelled():
        if job_id in _reference_cancelled or time.time() - _reference_last_activity.get(job_id, 0) > RUN_ABANDON_TIMEOUT_SEC:
            raise _ReferenceStopSignal()

    try:
        check_cancelled()
        importer = REFERENCE_IMPORTERS[source]
        if importer.get("kind") == "snapshot":
            from biomni_data_lake import describe_snapshot_fields
            from reference_import import _client
            with _client() as client:
                field_labels = describe_snapshot_fields(source, req.options, client, check_cancelled)["fields"]
        else:
            field_labels = importer["fields"]
        fields = [f for f in req.fields if f in field_labels]
        if not fields:
            with _reference_jobs_lock:
                _reference_jobs[job_id] = {"status": "done", "error": "No valid fields selected"}
            return
        with _reference_jobs_lock:
            _reference_jobs[job_id].update(headers=[field_labels[f] for f in fields], rows=[], not_found=[])

        def on_batch(rows: list[dict], not_found: list[str], completed: int, total: int) -> None:
            is_abandoned = (time.time() - _reference_last_activity.get(job_id, time.time())) > RUN_ABANDON_TIMEOUT_SEC
            with _reference_jobs_lock:
                job = _reference_jobs[job_id]
                job["rows"].extend([row.get(f, "") for f in fields] for row in rows)
                job["not_found"].extend(not_found)
                job["completed"], job["total"] = completed, total
            if job_id in _reference_cancelled or is_abandoned:
                raise _ReferenceStopSignal()

        def on_metadata(metadata):
            with _reference_jobs_lock:
                _reference_jobs[job_id].update(metadata)

        try:
            fetch_records(source, req.ids, fields, on_batch=on_batch, options=req.options, on_metadata=on_metadata)
        except _ReferenceStopSignal:
            with _reference_jobs_lock:
                _reference_jobs[job_id]["status"] = "cancelled" if job_id in _reference_cancelled else "done"
            return
        with _reference_jobs_lock:
            _reference_jobs[job_id]["status"] = "done"
    except _ReferenceStopSignal:
        with _reference_jobs_lock:
            _reference_jobs[job_id]["status"] = "cancelled"
    except Exception as e:
        with _reference_jobs_lock:
            _reference_jobs[job_id] = {"status": "done", "error": str(e)}


def _reference_job(job_id: str) -> dict:
    job = _reference_jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Import job not found")
    return job


def _register_reference_import_routes(source: str, label: str) -> None:
    from fastapi.responses import JSONResponse

    def start(body: ReferenceImportRequest):
        from reference_import import REFERENCE_IMPORTERS
        from database_availability import source_enabled
        if not source_enabled(REFERENCE_IMPORTERS[source]):
            raise HTTPException(status_code=404, detail="This import source is disabled on this server.")
        if not body.ids and REFERENCE_IMPORTERS[source].get("kind") != "snapshot":
            raise HTTPException(status_code=422, detail="Enter at least one identifier.")
        job_id = str(uuid.uuid4())
        with _reference_jobs_lock:
            _reference_jobs[job_id] = {"status": "running", "completed": 0, "total": 0, "headers": [], "rows": []}
            _reference_last_activity[job_id] = time.time()
        threading.Thread(target=_do_reference_import_work, args=(job_id, source, body), daemon=True).start()
        return JSONResponse(status_code=202, content={"job_id": job_id})

    def result(job_id: str):
        with _reference_jobs_lock:
            job = _reference_job(job_id)
            if job.get("status") == "running":
                _reference_last_activity[job_id] = time.time()
            snapshot = {**job, "rows": list(job.get("rows") or []), "not_found": list(job.get("not_found") or [])}
        if snapshot.get("status") == "running":
            return JSONResponse(status_code=202, content={key: snapshot.get(key) for key in ("status", "completed", "total", "headers", "rows", "phase", "downloaded_bytes", "download_total_bytes")})
        if snapshot.get("error"):
            return {"status": "done", "error": snapshot["error"], "headers": [], "rows": []}
        return {key: snapshot.get(key) for key in ("status", "completed", "total", "headers", "rows", "not_found", "schema", "download", "truncated", "row_limit")}

    def cancel(job_id: str):
        with _reference_jobs_lock:
            job = _reference_job(job_id)
            if job.get("status") != "running":
                return {"ok": True, "status": job.get("status")}
            _reference_cancelled.add(job_id)
            _reference_last_activity[job_id] = time.time()
        return {"ok": True, "status": "cancelling"}

    app.add_api_route(f"/api/{source}/import", start, methods=["POST"], summary=f"Start a {label} import by id")
    app.add_api_route(f"/api/{source}/import/result/{{job_id}}", result, methods=["GET"], summary=f"Poll a {label} import")
    app.add_api_route(f"/api/{source}/import/cancel/{{job_id}}", cancel, methods=["POST"], summary=f"Cancel a {label} import")


def _register_reference_imports() -> None:
    from reference_import import REFERENCE_IMPORTERS
    from database_availability import source_enabled

    for key, importer in REFERENCE_IMPORTERS.items():
        if source_enabled(importer):
            _register_reference_import_routes(key, importer["label"])


_register_reference_imports()


@app.get("/api/reference/import/sources")
def reference_import_sources():
    """Available database importers, their identifier formats and selectable Dataset columns."""
    from reference_import import describe_importers

    return describe_importers()


def _start_snapshot_job(source: str, body: dict[str, Any], *, download=False):
    from database_availability import data_lake_enabled
    if not data_lake_enabled():
        raise HTTPException(status_code=404, detail="Downloadable dataset imports are disabled on this server.")
    from biomni_data_lake import GROUPS, describe_snapshot_fields, resolve_dataset
    from biomni_downloads import dataset_status, download_dataset
    from reference_import import _client
    from fastapi.responses import JSONResponse
    if source not in GROUPS:
        raise HTTPException(status_code=404, detail="Unknown snapshot source")
    try:
        filename = resolve_dataset(source, body)
    except Exception as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
    job_id = str(uuid.uuid4())
    with _reference_jobs_lock:
        _reference_jobs[job_id] = {"status": "running", "completed": 0, "total": 0, "rows": [], "headers": [],
                                   "phase": "downloading" if download else "preparing"}
        _reference_last_activity[job_id] = time.time()

    def work():
        def heartbeat():
            if job_id in _reference_cancelled or time.time() - _reference_last_activity.get(job_id, 0) > RUN_ABANDON_TIMEOUT_SEC:
                raise _ReferenceStopSignal()
        def progress(completed, total):
            heartbeat()
            with _reference_jobs_lock:
                _reference_jobs[job_id].update(downloaded_bytes=completed, download_total_bytes=total)
        try:
            heartbeat()
            with _client() as client:
                if download:
                    download_dataset(client, filename, heartbeat, progress)
                with _reference_jobs_lock:
                    _reference_jobs[job_id]['phase'] = 'preparing'
                schema = describe_snapshot_fields(source, body, client, heartbeat)
            heartbeat()
            with _reference_jobs_lock:
                _reference_jobs[job_id].update(status="done", schema=schema, download=dataset_status(filename))
        except _ReferenceStopSignal:
            with _reference_jobs_lock:
                _reference_jobs[job_id]["status"] = "cancelled"
        except Exception as error:
            with _reference_jobs_lock:
                _reference_jobs[job_id].update(status="done", error=str(error))

    threading.Thread(target=work, daemon=True).start()
    return JSONResponse(status_code=202, content={"job_id": job_id})


@app.post("/api/reference/import/sources/{source}/schema")
def reference_import_schema(source: str, body: dict[str, Any] = Body(default_factory=dict)):
    return _start_snapshot_job(source, body)


@app.post("/api/reference/import/sources/{source}/download")
def reference_import_download(source: str, body: dict[str, Any] = Body(default_factory=dict)):
    return _start_snapshot_job(source, body, download=True)


@app.get("/api/reference/import/downloads")
def reference_import_downloads(source: str | None = None):
    from database_availability import data_lake_enabled
    if not data_lake_enabled():
        raise HTTPException(status_code=404, detail="Dataset downloads are available in the desktop app.")
    from biomni_data_lake import GROUPS
    from biomni_downloads import cache_directory, dataset_status
    if source is not None and source not in GROUPS:
        raise HTTPException(status_code=404, detail="Unknown snapshot source")
    files = [{**dataset_status(name), 'source': key, 'label': group['label']}
             for key, group in GROUPS.items() if source is None or source == key for name in group['files']]
    return {'directory': str(cache_directory()), 'files': files}


@app.delete("/api/reference/import/downloads/{filename}")
def reference_import_delete_download(filename: str):
    from database_availability import data_lake_enabled
    if not data_lake_enabled():
        raise HTTPException(status_code=404, detail="Dataset downloads are available in the desktop app.")
    from biomni_downloads import delete_download
    from biomni_data_lake import _SCHEMAS
    try:
        result = delete_download(filename)
        for key in list(_SCHEMAS):
            if key[0] == filename: _SCHEMAS.pop(key, None)
        return result
    except RuntimeError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
    except OSError as error:
        raise HTTPException(status_code=409, detail="The file could not be removed. Close other apps using it and try again.") from error


@app.get("/api/reference/import/coverage")
def reference_import_coverage():
    from biomni_coverage import describe_coverage
    return describe_coverage()


# ---------- Process node (runs a user Python function per dataset row, delegates to process_exec.py) ----------
_process_jobs: dict[str, dict] = {}
_process_jobs_lock = threading.Lock()
_process_cancelled: set[str] = set()
_process_last_activity: dict[str, float] = {}


class ProcessRunRequest(BaseModel):
    python_path: str = Field(..., min_length=1, description="Path to a Python interpreter (system install or a venv)")
    code: str = Field(..., min_length=1, description="User code defining process(row) -> dict | None")
    headers: list[str] = Field(..., description="Column names; row dict passed to process() is keyed by these")
    rows: list[list[Any]] = Field(default_factory=list, description="Input rows, same order as headers")
    project_session_id: str | None = Field(default=None, description="Required when any row has an image/PDF cell -- see asset_store.py")


def _touch_process_activity(job_id: str) -> None:
    _process_last_activity[job_id] = time.time()


def _persist_process_jobs() -> None:
    with _process_jobs_lock:
        snapshot = dict(_process_jobs)
    try:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        PROCESS_JOBS_FILE.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2), encoding="utf-8")
    except (OSError, TypeError) as e:
        _safe_print(f"[Process] persist failed: {e}", file=sys.stderr)


def _load_process_jobs() -> None:
    if not PROCESS_JOBS_FILE.exists():
        return
    try:
        raw = PROCESS_JOBS_FILE.read_text(encoding="utf-8")
        jobs = json.loads(raw) or {}
        with _process_jobs_lock:
            _process_jobs.clear()
            _process_jobs.update(jobs)
    except (OSError, json.JSONDecodeError) as e:
        _safe_print(f"[Process] load persisted jobs failed: {e}", file=sys.stderr)


_load_process_jobs()


def _do_process_work(job_id: str, req: ProcessRunRequest) -> None:
    from process_exec import run_process_rows
    from asset_store import resolve_cell_for_code

    try:
        resolved_rows = resolve_cell_for_code(req.rows, req.project_session_id)
        total = len(resolved_rows)
        with _process_jobs_lock:
            _process_jobs[job_id]["total"] = total
            _process_jobs[job_id]["completed"] = 0
            _process_jobs[job_id]["results"] = []
        _persist_process_jobs()

        if total == 0:
            with _process_jobs_lock:
                _process_jobs[job_id]["status"] = "done"
            _persist_process_jobs()
            return

        def on_row(index: int, outcome: dict) -> None:
            with _process_jobs_lock:
                _process_jobs[job_id]["results"].append(outcome)
                _process_jobs[job_id]["completed"] = index + 1
            _persist_process_jobs()
            _touch_process_activity(job_id)

        def is_cancelled() -> bool:
            is_stopped = job_id in _process_cancelled
            is_abandoned = (time.time() - _process_last_activity.get(job_id, time.time())) > RUN_ABANDON_TIMEOUT_SEC
            return is_stopped or is_abandoned

        run_process_rows(req.python_path, req.code, req.headers, resolved_rows, on_row, is_cancelled)

        with _process_jobs_lock:
            _process_jobs[job_id]["status"] = "cancelled" if job_id in _process_cancelled else "done"
        _persist_process_jobs()
    except Exception as e:
        with _process_jobs_lock:
            _process_jobs[job_id] = {"status": "done", "error": str(e)}
        _persist_process_jobs()


@app.post("/api/process/run")
def start_process_run(body: ProcessRunRequest):
    """Start a Process run (Python `process(row)` per dataset row) in the background; returns 202 with job_id."""
    job_id = str(uuid.uuid4())
    with _process_jobs_lock:
        _process_jobs[job_id] = {"status": "running", "completed": 0, "total": 0, "results": []}
        _touch_process_activity(job_id)
    _persist_process_jobs()
    thread = threading.Thread(target=_do_process_work, args=(job_id, body), daemon=True)
    thread.start()
    from fastapi.responses import JSONResponse
    return JSONResponse(status_code=202, content={"job_id": job_id})


@app.get("/api/process/run/result/{job_id}")
def get_process_run_result(job_id: str):
    """Return 202 while running (with partial results), 200 when done/cancelled. Polling refreshes the abandonment timer."""
    with _process_jobs_lock:
        job = _process_jobs.get(job_id)
        if not job:
            raise HTTPException(status_code=404, detail="Process job not found")
        if job.get("status") == "running":
            _touch_process_activity(job_id)
        status = job.get("status")
        completed = job.get("completed", 0)
        total = job.get("total", 0)
        results = (job.get("results") or [])[:]
        error = job.get("error")
    if status == "running":
        from fastapi.responses import JSONResponse
        return JSONResponse(
            status_code=202,
            content={"status": "running", "completed": completed, "total": total, "results": results},
        )
    if error:
        return {"status": "done", "error": error, "results": []}
    return {"status": status, "completed": completed, "total": total, "results": results}


@app.post("/api/process/run/cancel/{job_id}")
def cancel_process_run(job_id: str):
    """Mark a Process run as cancelled; worker stops after the current row."""
    with _process_jobs_lock:
        if job_id not in _process_jobs:
            raise HTTPException(status_code=404, detail="Process job not found")
        if _process_jobs[job_id].get("status") != "running":
            return {"ok": True, "status": _process_jobs[job_id].get("status")}
        _process_cancelled.add(job_id)
        _touch_process_activity(job_id)
    return {"ok": True, "status": "cancelling"}


@app.post("/api/process/check-python")
def check_process_python(body: dict = Body(...)):
    """Runs `<python_path> --version` to validate a Settings-page Python interpreter path."""
    from process_exec import check_python

    python_path = str(body.get("python_path") or "").strip()
    return check_python(python_path)


# ---------- Score "Match by code" (runs a user Python match(input_row, output_row, gt_row) predicate,
#             delegates to match_exec.py) ----------
_match_jobs: dict[str, dict] = {}
_match_jobs_lock = threading.Lock()
_match_cancelled: set[str] = set()
_match_last_activity: dict[str, float] = {}


class MatchRunRequest(BaseModel):
    python_path: str = Field(..., min_length=1, description="Path to a Python interpreter (system install or a venv)")
    code: str = Field(..., min_length=1, description="User code defining match(input_row, output_row, gt_row) -> bool")
    run_rows: list[dict] = Field(default_factory=list, description="Each: {input_row: dict, output_row: dict}")
    gt_rows: list[dict] = Field(default_factory=list, description="Each: {gt_row: dict}")
    project_session_id: str | None = Field(default=None, description="Required when any row has an image/PDF cell -- see asset_store.py")


def _touch_match_activity(job_id: str) -> None:
    _match_last_activity[job_id] = time.time()


def _persist_match_jobs() -> None:
    with _match_jobs_lock:
        snapshot = dict(_match_jobs)
    try:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        MATCH_JOBS_FILE.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2), encoding="utf-8")
    except (OSError, TypeError) as e:
        _safe_print(f"[Match] persist failed: {e}", file=sys.stderr)


def _load_match_jobs() -> None:
    if not MATCH_JOBS_FILE.exists():
        return
    try:
        raw = MATCH_JOBS_FILE.read_text(encoding="utf-8")
        jobs = json.loads(raw) or {}
        with _match_jobs_lock:
            _match_jobs.clear()
            _match_jobs.update(jobs)
    except (OSError, json.JSONDecodeError) as e:
        _safe_print(f"[Match] load persisted jobs failed: {e}", file=sys.stderr)


_load_match_jobs()


def _do_match_work(job_id: str, req: MatchRunRequest) -> None:
    from match_exec import run_match_pairs
    from asset_store import resolve_cell_for_code

    try:
        resolved_run_rows = resolve_cell_for_code(req.run_rows, req.project_session_id)
        resolved_gt_rows = resolve_cell_for_code(req.gt_rows, req.project_session_id)
        total = len(resolved_run_rows)
        with _match_jobs_lock:
            _match_jobs[job_id]["total"] = total
            _match_jobs[job_id]["completed"] = 0
            _match_jobs[job_id]["results"] = []
        _persist_match_jobs()

        if total == 0:
            with _match_jobs_lock:
                _match_jobs[job_id]["status"] = "done"
            _persist_match_jobs()
            return

        def on_row(index: int, outcome: dict) -> None:
            with _match_jobs_lock:
                _match_jobs[job_id]["results"].append(outcome)
                _match_jobs[job_id]["completed"] = index + 1
            _persist_match_jobs()
            _touch_match_activity(job_id)

        def is_cancelled() -> bool:
            is_stopped = job_id in _match_cancelled
            is_abandoned = (time.time() - _match_last_activity.get(job_id, time.time())) > RUN_ABANDON_TIMEOUT_SEC
            return is_stopped or is_abandoned

        run_match_pairs(req.python_path, req.code, resolved_run_rows, resolved_gt_rows, on_row, is_cancelled)

        with _match_jobs_lock:
            _match_jobs[job_id]["status"] = "cancelled" if job_id in _match_cancelled else "done"
        _persist_match_jobs()
    except Exception as e:
        with _match_jobs_lock:
            _match_jobs[job_id] = {"status": "done", "error": str(e)}
        _persist_match_jobs()


@app.post("/api/score/match/run")
def start_match_run(body: MatchRunRequest):
    """Start a Match-by-code run (Python `match(input_row, output_row, gt_row)` pairing) in the background; returns 202 with job_id."""
    job_id = str(uuid.uuid4())
    with _match_jobs_lock:
        _match_jobs[job_id] = {"status": "running", "completed": 0, "total": 0, "results": []}
        _touch_match_activity(job_id)
    _persist_match_jobs()
    thread = threading.Thread(target=_do_match_work, args=(job_id, body), daemon=True)
    thread.start()
    from fastapi.responses import JSONResponse
    return JSONResponse(status_code=202, content={"job_id": job_id})


@app.get("/api/score/match/run/result/{job_id}")
def get_match_run_result(job_id: str):
    """Return 202 while running (with partial results), 200 when done/cancelled. Polling refreshes the abandonment timer."""
    with _match_jobs_lock:
        job = _match_jobs.get(job_id)
        if not job:
            raise HTTPException(status_code=404, detail="Match job not found")
        if job.get("status") == "running":
            _touch_match_activity(job_id)
        status = job.get("status")
        completed = job.get("completed", 0)
        total = job.get("total", 0)
        results = (job.get("results") or [])[:]
        error = job.get("error")
    if status == "running":
        from fastapi.responses import JSONResponse
        return JSONResponse(
            status_code=202,
            content={"status": "running", "completed": completed, "total": total, "results": results},
        )
    if error:
        return {"status": "done", "error": error, "results": []}
    return {"status": status, "completed": completed, "total": total, "results": results}


@app.post("/api/score/match/run/cancel/{job_id}")
def cancel_match_run(job_id: str):
    """Mark a Match-by-code run as cancelled; worker stops after the current row."""
    with _match_jobs_lock:
        if job_id not in _match_jobs:
            raise HTTPException(status_code=404, detail="Match job not found")
        if _match_jobs[job_id].get("status") != "running":
            return {"ok": True, "status": _match_jobs[job_id].get("status")}
        _match_cancelled.add(job_id)
        _touch_match_activity(job_id)
    return {"ok": True, "status": "cancelling"}


# ---------- Score evaluate (the Verify verdict computed in the backend; score_engine.py) ----------
SCORE_EVALUATE_MAX_INPUTS = 10000


class ScoreEvaluateInput(BaseModel):
    input_row: list[Any] = Field(default_factory=list, description="This input's row of the input table (aligned with input_headers)")
    run_rows: list[dict[str, Any]] = Field(default_factory=list, description="The run's result rows for this input: {output, error?, row_index?}; several for a table output")
    gt_rows: list[list[Any]] = Field(default_factory=list, description="This input's ground-truth rows (aligned with gt_headers)")


class ScoreEvaluateRequest(BaseModel):
    """Either `inputs` (one entry per input, the backend form) or `results` + `input_entries` + `run_ws` +
    `gt_content` (exactly the arguments Verify passes to evaluateScoreOutputGt)."""
    score_mapping: Any = Field(default=None, description="Serialized v2 score bundle (string or object); its output rules decide the verdict")
    score_match_code: str = Field(default="", description="Python match(input_row, output_row, gt_row); when set, the rules are not used")
    output_fields: list[Any] = Field(default_factory=list)
    input_headers: list[Any] = Field(default_factory=list)
    gt_headers: list[Any] = Field(default_factory=list)
    inputs: list[ScoreEvaluateInput] | None = None
    results: list[Any] | None = None
    input_entries: list[Any] | None = None
    run_ws: dict[str, Any] | None = None
    gt_content: dict[str, Any] | None = None
    embedding_cosines: list[list[Any]] | None = Field(default=None, description="Optional prefetched [run, gt, cosine] triples; otherwise computed in-process when an embedding rule needs them")
    concepts: list[list[Any]] | None = Field(default=None, description="Optional prefetched [source, term, result] triples; otherwise resolved in-process when a concept rule needs them")
    python_path: str | None = Field(default=None, description="Interpreter for code mode; defaults to Settings -> Python")
    project_session_id: str | None = Field(default=None, description="Required in code mode when a row has an image/PDF cell")

    @model_validator(mode="after")
    def _check_form(self):
        verify_form = self.results is not None or self.input_entries is not None
        if (self.inputs is not None) == verify_form:
            raise ValueError("Send either `inputs` or `results` + `input_entries` (+ `run_ws`, `gt_content`).")
        if verify_form and self.input_entries is None:
            raise ValueError("`input_entries` is required with `results`.")
        count = len(self.inputs) if self.inputs is not None else len(self.input_entries or [])
        if count > SCORE_EVALUATE_MAX_INPUTS:
            raise ValueError(f"Too many inputs (max {SCORE_EVALUATE_MAX_INPUTS}).")
        for name in ("embedding_cosines", "concepts"):
            for i, item in enumerate(getattr(self, name) or []):
                if len(item) != 3 or not isinstance(item[1], str) or (name == "embedding_cosines" and not isinstance(item[0], str)):
                    raise ValueError(f"{name}[{i}] must be a [string, string, value] triple.")
        return self


@app.post("/api/score/evaluate")
def score_evaluate(body: ScoreEvaluateRequest):
    """Scores a batch of inputs exactly as Verify does (matched / not matched per run row, pairs, counts)."""
    import score_engine

    python_path = body.python_path
    if body.score_match_code and not (python_path or "").strip():
        python_path = str(_load_settings().get("python_path") or "")
    shared = dict(
        score_mapping=body.score_mapping, score_match_code=body.score_match_code, output_fields=body.output_fields,
        embedding_cosines=body.embedding_cosines, concept_ids=body.concepts,
        python_path=python_path, project_session_id=body.project_session_id,
    )
    try:
        if body.inputs is not None:
            return score_engine.score_inputs(
                [item.model_dump() for item in body.inputs],
                input_headers=body.input_headers, gt_headers=body.gt_headers, **shared,
            )
        return score_engine.evaluate_score_output_gt(
            results=body.results, input_entries=body.input_entries,
            run_ws=body.run_ws or {"headers": [], "rows": []}, gt_content=body.gt_content or {"headers": [], "rows": []},
            **shared,
        )
    except (ValueError, TypeError) as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    except Exception as e:
        _safe_print(f"[Score evaluate] {e}", file=sys.stderr)
        raise HTTPException(status_code=503, detail=f"Scoring service unavailable: {e}") from e


# ---------- Process (runs a user Python process(df) function once on the whole dataset, delegates
#             to process_df_exec.py; it may return one DataFrame or named DataFrame branches) ----------
_process_df_jobs: dict[str, dict] = {}
_process_df_jobs_lock = threading.Lock()
_process_df_cancelled: set[str] = set()
_process_df_last_activity: dict[str, float] = {}
_process_df_procs: dict[str, subprocess.Popen] = {}


class ProcessDfRunRequest(BaseModel):
    python_path: str = Field(..., min_length=1, description="Path to a Python interpreter (system install or a venv)")
    code: str = Field(..., min_length=1, description="User code defining process(df) -> DataFrame | dict[str, DataFrame]")
    headers: list[str] = Field(default_factory=list, description="Legacy primary Dataset column names")
    rows: list[list[Any]] = Field(default_factory=list, description="Legacy primary Dataset rows")
    input_datasets: dict[str, dict[str, Any]] = Field(default_factory=dict, description="Python alias -> {headers, rows}; each is exposed independently to Process code")
    primary_dataset_id: str = Field(default="", description="Alias supplied as df")
    project_session_id: str | None = Field(default=None, description="Required when any row has an image/PDF cell -- see asset_store.py")


def _touch_process_df_activity(job_id: str) -> None:
    _process_df_last_activity[job_id] = time.time()


def _persist_process_df_jobs() -> None:
    with _process_df_jobs_lock:
        snapshot = dict(_process_df_jobs)
    try:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        PROCESS_DF_JOBS_FILE.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2), encoding="utf-8")
    except (OSError, TypeError) as e:
        _safe_print(f"[ProcessDf] persist failed: {e}", file=sys.stderr)


def _load_process_df_jobs() -> None:
    if not PROCESS_DF_JOBS_FILE.exists():
        return
    try:
        raw = PROCESS_DF_JOBS_FILE.read_text(encoding="utf-8")
        jobs = json.loads(raw) or {}
        with _process_df_jobs_lock:
            _process_df_jobs.clear()
            _process_df_jobs.update(jobs)
    except (OSError, json.JSONDecodeError) as e:
        _safe_print(f"[ProcessDf] load persisted jobs failed: {e}", file=sys.stderr)


_load_process_df_jobs()


def _do_process_df_work(job_id: str, req: ProcessDfRunRequest) -> None:
    from process_df_exec import run_process_df_code
    from asset_store import resolve_cell_for_code

    try:
        _touch_process_df_activity(job_id)
        raw_inputs = req.input_datasets or {req.primary_dataset_id or "input": {"headers": req.headers, "rows": req.rows}}
        resolved_inputs: dict[str, dict[str, Any]] = {}
        for dataset_id, content in raw_inputs.items():
            if not isinstance(content, dict):
                continue
            headers = [str(header) for header in (content.get("headers") or [])]
            rows = content.get("rows") or []
            if not isinstance(rows, list):
                rows = []
            resolved_inputs[str(dataset_id)] = {
                "headers": headers,
                "rows": resolve_cell_for_code(rows, req.project_session_id),
            }
        if not resolved_inputs:
            raise ValueError("Connect at least one Dataset before running a Process.")
        primary_dataset_id = req.primary_dataset_id if req.primary_dataset_id in resolved_inputs else next(iter(resolved_inputs))

        def register_proc(proc: subprocess.Popen) -> None:
            _process_df_procs[job_id] = proc

        outcome = run_process_df_code(
            req.python_path,
            req.code,
            req.headers,
            req.rows,
            input_datasets=resolved_inputs,
            primary_dataset_id=primary_dataset_id,
            register_proc=register_proc,
        )

        with _process_df_jobs_lock:
            was_cancelled = job_id in _process_df_cancelled
            if was_cancelled:
                _process_df_jobs[job_id] = {"status": "cancelled"}
            elif outcome.get("ok"):
                # Each branch's columns, kept apart from its rows: a branch without rows still has them.
                columns = {name: list(table.get("headers") or []) for name, table in (outcome.get("output_tables") or {}).items()
                           if isinstance(table, dict)}
                _process_df_jobs[job_id] = {"status": "done", "outputs": outcome.get("outputs") or {}, "output_columns": columns}
            else:
                _process_df_jobs[job_id] = {"status": "done", "error": outcome.get("error") or "Unknown error"}
        _persist_process_df_jobs()
    except Exception as e:
        with _process_df_jobs_lock:
            _process_df_jobs[job_id] = {"status": "done", "error": str(e)}
        _persist_process_df_jobs()
    finally:
        _process_df_procs.pop(job_id, None)


@app.post("/api/process/df/run")
def start_process_df_run(body: ProcessDfRunRequest):
    """Start a Process run (Python `process(df)`) in the background; it may return named branches."""
    job_id = str(uuid.uuid4())
    with _process_df_jobs_lock:
        _process_df_jobs[job_id] = {"status": "running"}
    _persist_process_df_jobs()
    thread = threading.Thread(target=_do_process_df_work, args=(job_id, body), daemon=True)
    thread.start()
    from fastapi.responses import JSONResponse
    return JSONResponse(status_code=202, content={"job_id": job_id})


class ProcessOutputsRequest(BaseModel):
    code: str = Field(default="", description="User code defining process(df)")


@app.post("/api/process/outputs")
def detect_process_outputs_endpoint(body: ProcessOutputsRequest):
    """The output branches Process code returns, found by parsing it; the code is not run."""
    from process_outputs import detect_process_outputs
    return detect_process_outputs(body.code)


@app.get("/api/process/df/run/result/{job_id}")
def get_process_df_run_result(job_id: str):
    """Return 202 while running, 200 when done/cancelled. Polling refreshes the abandonment timer."""
    with _process_df_jobs_lock:
        job = _process_df_jobs.get(job_id)
        if not job:
            raise HTTPException(status_code=404, detail="Process-df job not found")
        if job.get("status") == "running":
            _touch_process_df_activity(job_id)
        status = job.get("status")
        outputs = job.get("outputs")
        columns = job.get("output_columns") or {}
        # Jobs saved by older backend versions used one unlabelled rows list. Keep it readable
        # while the browser migrates the Process result into the named-output form.
        rows = job.get("rows") or []
        error = job.get("error")
    if status == "running":
        from fastapi.responses import JSONResponse
        return JSONResponse(status_code=202, content={"status": "running"})
    if error:
        return {"status": "done", "error": error, "outputs": {}}
    if isinstance(outputs, dict):
        return {"status": status, "outputs": outputs, "output_columns": columns}
    return {"status": status, "outputs": {"result": rows}}


@app.post("/api/process/df/run/cancel/{job_id}")
def cancel_process_df_run(job_id: str):
    """Cancel a running Process-as-df job by killing its subprocess (there's no per-row loop to flag between iterations)."""
    with _process_df_jobs_lock:
        if job_id not in _process_df_jobs:
            raise HTTPException(status_code=404, detail="Process-df job not found")
        if _process_df_jobs[job_id].get("status") != "running":
            return {"ok": True, "status": _process_df_jobs[job_id].get("status")}
        _process_df_cancelled.add(job_id)
        _touch_process_df_activity(job_id)
    proc = _process_df_procs.get(job_id)
    if proc is not None:
        try:
            proc.kill()
        except Exception:
            pass
    return {"ok": True, "status": "cancelling"}


# ---------- Review analyze worker (delegates to the registered review method) ----------
def _review_is_cancelled(review_id: str | None) -> bool:
    """Check if client requested cancellation for this review job."""
    if not review_id:
        return False
    with _review_jobs_lock:
        return review_id in _review_cancelled


def _engine_task_hooks(body: ReviewRequest, st: dict) -> dict:
    """The Generate model and Verify's scoring for the engine's worked-example card, or {} when the request does not
    carry them (an older frontend or project) or the Generate credential is unusable: the card is then not offered."""
    from review_engine_hooks import make_score_input
    from task_row_runner import make_row_runner

    if not (body.run_credential_id and body.output_schema and body.score_tables and (body.score_mapping or body.score_match_code)):
        return {}
    cred = next((item for item in _load_credentials() if item.get("id") == body.run_credential_id), None)
    if not cred:
        return {}
    cred = _credential_for_task(cred, "generate")
    if not cred.get("api_key"):
        return {}
    # The same settings a Run (and so Verify) uses: the Generate node's own (node_settings.py).
    run_settings = run_settings_for(_load_settings(), body.run_credential_id, body.run_settings)
    run_row = make_row_runner(provider=_credential_provider(cred), model=_credential_model(cred) or "",
                              api_key=cred.get("api_key", ""), base_url=_credential_base_url(cred),
                              output_schema=body.output_schema, run_settings=run_settings,
                              project_session_id=body.project_session_id)
    score_input = make_score_input(comparison_rows=list(body.comparison_rows or []), score_mapping=body.score_mapping,
                                   score_match_code=body.score_match_code or "", score_tables=body.score_tables,
                                   output_fields=run_row.output_fields, python_path=st.get("python_path") or None,
                                   project_session_id=body.project_session_id)
    return {"_run_row": run_row, "_score_input": score_input}


def _do_review_work(review_id: str, body: ReviewRequest) -> None:
    """Validate credential; run the registered review method; finalize job status."""

    def append_event(ev: dict) -> None:
        with _review_jobs_lock:
            job = _review_jobs.get(review_id)
            if job and isinstance(job.get("events"), list):
                job["events"].append(ev)

    try:
        if _review_is_cancelled(review_id):
            return
        items = _load_credentials()
        cred = None
        for item in items:
            if item.get("id") == body.credential_id:
                cred = item
                break
        if not cred:
            append_event({"type": "error", "detail": "Credential not found"})
            with _review_jobs_lock:
                if review_id in _review_jobs:
                    _review_jobs[review_id]["status"] = "done"
                    _review_jobs[review_id]["error"] = "Credential not found"
            return
        cred = _credential_for_task(cred, "optimize")
        api_key = cred.get("api_key", "")
        if not api_key:
            append_event({"type": "error", "detail": "Missing API key"})
            with _review_jobs_lock:
                if review_id in _review_jobs:
                    _review_jobs[review_id]["status"] = "done"
                    _review_jobs[review_id]["error"] = "Missing API key"
            return
        if _review_is_cancelled(review_id):
            return

        from review_methods import get_review_method

        # The Score node's own Optimize settings, built-in defaults for what it leaves out (node_settings.py).
        st = review_settings_for(_load_settings(), body.settings_overrides)
        review_method = get_review_method(_resolve_review_method_id(body.review_method, st))

        provider = _credential_provider(cred)
        model = _credential_model(cred) or ""
        base_url = _credential_base_url(cred)
        max_tokens = int(st.get("review_max_tokens") or REVIEW_NODE_DEFAULTS["review_max_tokens"])
        try:
            max_failed = int(st.get("review_max_failed_rows") or REVIEW_NODE_DEFAULTS["review_max_failed_rows"])
        except (TypeError, ValueError):
            max_failed = DEFAULT_SETTINGS["review_max_failed_rows"]
        max_failed = max(1, min(200, max_failed))
        with _review_jobs_lock:
            if review_id in _review_jobs:
                _review_jobs[review_id]["effective_settings"] = node_settings.effective_review_summary(
                    cred, body.credential_id, review_method.id, st)

        if review_method.id == "annobio_engine_v2" and st.get("engine_few_shot", True):
            try:
                st = {**st, **_engine_task_hooks(body, st)}
            except Exception as e:  # the rewrites still come; only the worked-example card is left out
                _safe_print(_HL + "[Review] Worked-example card unavailable: " + _R + str(e))
        elif review_method.id in ("ape", "evoprompt"):
            try:  # without the hooks the method reports what is missing
                st = {**st, **_engine_task_hooks(body, st)}
            except Exception as e:
                _safe_print(_HL + f"[Review] {review_method.label}: Generate model or scoring unavailable: " + _R + str(e))

        review_method.run(
            provider=provider,
            model=model,
            api_key=api_key,
            base_url=base_url,
            body=body,
            max_tokens=max_tokens,
            max_failed_inputs=max_failed,
            is_cancelled=lambda: _review_is_cancelled(review_id),
            append_event=append_event,
            settings=st,
        )

        if _review_is_cancelled(review_id):
            with _review_jobs_lock:
                if review_id in _review_jobs:
                    _review_jobs[review_id]["status"] = "cancelled"
            return
        with _review_jobs_lock:
            if review_id in _review_jobs:
                _review_jobs[review_id]["status"] = "done"
    except Exception as e:
        _safe_print(_HL + "[Review] Error: " + _R + str(e))
        append_event({"type": "error", "detail": str(e)})
        with _review_jobs_lock:
            if review_id in _review_jobs:
                _review_jobs[review_id]["status"] = "done"
                _review_jobs[review_id]["error"] = str(e)
    finally:
        with _review_jobs_lock:
            _review_cancelled.discard(review_id)


# ---------- Optimization: Compositional segments + candidates ----------

class OptimizationSegmentsRequest(BaseModel):
    credential_id: str = Field(..., description="Credential id (LLM used for generation)")
    review_max_tokens: int | None = Field(default=None, ge=256, le=131072, description="The Score node's Optimize Max tokens")
    old_sentence: str = Field(default="", description="Original sentence (context)")
    new_sentence: str = Field(..., description="Improved sentence to split into segments")
    improvement_rationale: str = Field(default="", description="Why this change was proposed")
    max_segments: int = Field(default=5, ge=1, le=8, description="Max number of segments (1–8)")
    whole_prompt: bool = Field(default=False, description="The card replaces the whole prompt (split locally, whitespace kept)")


class OptimizationCandidatesRequest(BaseModel):
    credential_id: str = Field(..., description="Credential id (LLM used for generation)")
    review_max_tokens: int | None = Field(default=None, ge=256, le=131072, description="The Score node's Optimize Max tokens")
    old_sentence: str = Field(default="")
    new_sentence: str = Field(..., description="Full improved sentence")
    improvement_rationale: str = Field(default="")
    segment_text: str = Field(..., description="The focus segment to paraphrase")
    prefix: str = Field(default="", description="Text before the segment in new_sentence")
    suffix: str = Field(default="", description="Text after the segment in new_sentence")
    prompt_context: str = Field(default="", description="The prompt paragraph containing the sentence (read-only context for the LLM)")
    num_candidates: int = Field(default=4, ge=1, le=8, description="Number of candidates (1–8)")
    segment_index: int = Field(default=0, ge=0, description="0-based index of this segment among all segments")
    total_segments: int = Field(default=1, ge=1, description="Total number of segments")


@app.post("/api/review/optimization-compositional/segments")
def optimization_segments(body: OptimizationSegmentsRequest):
    """Split an improved sentence into contiguous segments for compositional optimization."""
    from review_optimization_compositional import compositional_optimization_segments
    items = _load_credentials()
    cred = next((c for c in items if c.get("id") == body.credential_id), None)
    if not cred:
        raise HTTPException(status_code=404, detail="Credential not found")
    cred = _credential_for_task(cred, "optimize")
    model = _credential_model(cred)
    api_key = cred.get("api_key", "")
    if not api_key:
        raise HTTPException(status_code=400, detail="Missing API key")
    provider = _credential_provider(cred)
    base_url = _credential_base_url(cred)
    max_tokens = body.review_max_tokens or REVIEW_NODE_DEFAULTS["review_max_tokens"]  # the Score node's
    _safe_print(_HL + "[Optimization] POST /segments" + _R + f"  model={model}  new_sentence={body.new_sentence[:80]!r}")
    try:
        segments = compositional_optimization_segments(
            provider=provider,
            model=model,
            api_key=api_key,
            base_url=base_url,
            max_tokens=max_tokens,
            old_sentence=body.old_sentence,
            new_sentence=body.new_sentence,
            improvement_rationale=body.improvement_rationale,
            max_segments=body.max_segments,
            whole_prompt=body.whole_prompt,
        )
    except Exception as e:
        _safe_print(_HL + "[Optimization] /segments ERROR" + _R + f"  {e}")
        raise HTTPException(status_code=400, detail=str(e))
    _safe_print(_HL + "[Optimization] /segments OK" + _R + f"  → {len(segments)} segment(s): {segments}")
    return {"segments": segments}


@app.post("/api/review/optimization-compositional/candidates")
def optimization_candidates(body: OptimizationCandidatesRequest):
    """Generate paraphrase candidates for one segment of the improved sentence."""
    from review_optimization_compositional import compositional_optimization_segment_candidates
    items = _load_credentials()
    cred = next((c for c in items if c.get("id") == body.credential_id), None)
    if not cred:
        raise HTTPException(status_code=404, detail="Credential not found")
    cred = _credential_for_task(cred, "optimize")
    model = _credential_model(cred)
    api_key = cred.get("api_key", "")
    if not api_key:
        raise HTTPException(status_code=400, detail="Missing API key")
    provider = _credential_provider(cred)
    base_url = _credential_base_url(cred)
    max_tokens = body.review_max_tokens or REVIEW_NODE_DEFAULTS["review_max_tokens"]  # the Score node's
    _safe_print(_HL + "[Optimization] POST /candidates" + _R + f"  model={model}  segment={body.segment_text[:60]!r}")
    try:
        candidates = compositional_optimization_segment_candidates(
            provider=provider,
            model=model,
            api_key=api_key,
            base_url=base_url,
            max_tokens=max_tokens,
            old_sentence=body.old_sentence,
            new_sentence=body.new_sentence,
            improvement_rationale=body.improvement_rationale,
            segment_text=body.segment_text,
            prefix=body.prefix,
            suffix=body.suffix,
            prompt_context=body.prompt_context,
            num_candidates=body.num_candidates,
            segment_index=body.segment_index,
            total_segments=body.total_segments,
        )
    except Exception as e:
        _safe_print(_HL + "[Optimization] /candidates ERROR" + _R + f"  {e}")
        raise HTTPException(status_code=400, detail=str(e))
    _safe_print(_HL + "[Optimization] /candidates OK" + _R + f"  → {len(candidates)} candidate(s): {candidates}")
    return {"candidates": candidates}


class OptimizationLogResultRequest(BaseModel):
    segments: list[str] = Field(default_factory=list, description="Segment texts")
    lattice: list[list[str]] = Field(default_factory=list, description="lattice[seg][cand]")
    best_picks: list[int] = Field(default_factory=list, description="Winning candidate index per segment")
    best_text: str = Field(default="", description="Composed best sentence")
    best_rate: float = Field(default=0.0, description="Best observed pass rate (0–1)")
    trials_run: int = Field(default=0, description="Number of Thompson-sampling trials actually run")
    trials_total: int = Field(default=0, description="Max trials configured")


@app.post("/api/review/optimization-compositional/log-result")
def optimization_log_result(body: OptimizationLogResultRequest):
    """Log the final optimization result to the terminal for visibility. No persistence."""
    rate_pct = f"{body.best_rate * 100:.1f}%"
    _safe_print("")
    _safe_print(_HL + "[Optimization] ═══════════════ RESULT ════════════════════════════" + _R)
    _safe_print(_HL + f"[Optimization]  Trials: {body.trials_run} / {body.trials_total}   Best pass rate: {rate_pct}" + _R)
    if body.segments and body.lattice and body.best_picks:
        _safe_print(_HL + "[Optimization] ── Winner per segment ─────────────────────────────" + _R)
        for i, (seg, cands, pick) in enumerate(zip(body.segments, body.lattice, body.best_picks)):
            chosen = cands[pick] if 0 <= pick < len(cands) else "?"
            orig_marker = "  ← original" if chosen == seg else ""
            _safe_print(f"[Optimization]   [{i}] cand[{pick}]{orig_marker}")
            _safe_print(f"[Optimization]        {chosen!r}")
    _safe_print(_HL + "[Optimization] ── Best sentence ───────────────────────────────────" + _R)
    _safe_print(f"[Optimization]   {body.best_text!r}")
    _safe_print(_HL + "[Optimization] ═════════════════════════════════════════════════════" + _R)
    _safe_print("")
    return {"ok": True}
