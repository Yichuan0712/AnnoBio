"""Settings that live on nodes (NODE_SETTINGS_DESIGN_CN.md).

A Generate node holds its model (runCredentialId, plus runModel: the model name, for mapping the credential
on another computer) and runSettings {run_max_tokens, run_max_retries, run_params}. A Score node, which runs
Optimize, holds reviewCredentialId (+ reviewModel), reviewMethod and reviewSettings (REVIEW_NODE_KEYS).

At run time only the node's values count: a value the node leaves out takes the built-in default below,
the same on every computer, never the Settings page; generation parameters the node leaves out are not sent.
Concurrency is the exception: it only affects speed and stays in Settings (per model or shared). A request's
settings_overrides are the node's values (or a one-off trial run's).

The Settings page's values are used only to prefill new nodes (prefill_*) and, once, to write into the
nodes of a project saved before this (migrate_state).
"""
from __future__ import annotations

from copy import deepcopy

# Built-in values for what a node leaves out (the shipped defaults of Settings, so older nodes behave as
# they did on a computer whose Settings were never changed).
RUN_NODE_DEFAULTS = {"run_max_tokens": 8192, "run_max_retries": 2}
REVIEW_NODE_DEFAULTS = {
    "review_max_tokens": 32768,
    "review_max_failed_rows": 30,
    "optimization_max_trials": 40,
    "engine_exploration": "low",
    "engine_few_shot": True,
    "gepa_max_iterations": 15,
    "miprov2_num_trials": 10,
    "bootstrap_fewshot_num_candidates": 10,
    "textgrad_num_steps": 6,
    "copro_breadth": 6,
    "copro_depth": 3,
    "simba_max_steps": 8,
    "ape_rounds": 1,
    "evoprompt_generations": 10,
}
RUN_NODE_KEYS = ("run_max_tokens", "run_max_retries")
REVIEW_NODE_KEYS = tuple(REVIEW_NODE_DEFAULTS)
# What a new Generate sends when its model takes them (the author's decision: replayable by default).
PREFILL_RUN_PARAMS = {"temperature": 0, "seed": 42}
NODE_SETTINGS_VERSION = 1


def _concurrency(settings: dict, credential_id) -> int:
    own = ((settings.get("model_settings") or {}).get(str(credential_id or "").strip()) or {}).get("run_concurrency")
    value = own or settings.get("run_concurrency") or 4
    return min(10, max(1, int(value)))


def run_settings_for(settings: dict, credential_id, overrides: dict | None) -> dict:
    """What a Generate run uses: the node's values (overrides), built-in defaults for what it leaves out,
    the node's run_params only, and concurrency from Settings unless this request sets it. Other keys of
    `settings` (python_path, ...) pass through for callers that read them."""
    node = dict(overrides or {})
    out = {**settings}
    for key in RUN_NODE_KEYS:
        out[key] = node[key] if node.get(key) is not None else RUN_NODE_DEFAULTS[key]
    out["run_concurrency"] = int(node["run_concurrency"]) if node.get("run_concurrency") else _concurrency(settings, credential_id)
    out["run_params"] = dict(node.get("run_params") or {})
    return out


def review_settings_for(settings: dict, overrides: dict | None) -> dict:
    """What an Optimize (review) run uses: the Score node's values, built-in defaults for what it leaves out."""
    node = dict(overrides or {})
    out = {**settings}
    for key in REVIEW_NODE_KEYS:
        out[key] = node[key] if node.get(key) is not None else REVIEW_NODE_DEFAULTS[key]
    return out


def effective_run_summary(credential: dict | None, credential_id: str, run_settings: dict) -> dict:
    """What a run record keeps of the settings it ran with (no keys or endpoints)."""
    return {
        "credential_id": credential_id,
        "model": str((credential or {}).get("model") or (credential or {}).get("llm") or ""),
        "provider": str((credential or {}).get("provider") or ""),
        "run_max_tokens": run_settings.get("run_max_tokens"),
        "run_max_retries": run_settings.get("run_max_retries"),
        "run_concurrency": run_settings.get("run_concurrency"),
        "run_params": dict(run_settings.get("run_params") or {}),
    }


def effective_review_summary(credential: dict | None, credential_id: str, method: str, review_settings: dict) -> dict:
    return {
        "credential_id": credential_id,
        "model": str((credential or {}).get("model") or (credential or {}).get("llm") or ""),
        "method": method,
        **{key: review_settings.get(key) for key in REVIEW_NODE_KEYS},
    }


# ---------- Prefill (new nodes) ----------

def _parse(value) -> dict:
    if isinstance(value, dict):
        return dict(value)
    if isinstance(value, str) and value.strip():
        import json

        try:
            parsed = json.loads(value)
        except ValueError:
            return {}
        return parsed if isinstance(parsed, dict) else {}
    return {}


def prefill_run_settings(current, settings: dict, *, supported_params: list[str] | None,
                         output_limit: int | None) -> tuple[dict, list[str]]:
    """A new Generate's runSettings: what it already has, then Max tokens / Max retries from Settings'
    defaults for new nodes (Max tokens lowered to the model's output limit when known), then temperature 0
    and seed 42 when the model takes them (only when the node has no run_params yet and its model is known).
    Returns (runSettings, notes)."""
    out = _parse(current)
    notes: list[str] = []
    for key in RUN_NODE_KEYS:
        if out.get(key) is None:
            value = settings.get(key)
            out[key] = int(value) if isinstance(value, int) and not isinstance(value, bool) else RUN_NODE_DEFAULTS[key]
    if output_limit and isinstance(out.get("run_max_tokens"), int) and out["run_max_tokens"] > output_limit:
        notes.append(f"Max tokens lowered from {out['run_max_tokens']} to {output_limit}, the model's output limit.")
        out["run_max_tokens"] = max(256, int(output_limit))
    if "run_params" not in out and supported_params is not None:
        params = {name: value for name, value in PREFILL_RUN_PARAMS.items() if name in supported_params}
        out["run_params"] = params
    return out, notes


def prefill_review_settings(current, settings: dict) -> dict:
    """A new Optimize (Score node) reviewSettings: what it has, then Settings' defaults for new nodes,
    then the built-in values."""
    out = _parse(current)
    for key, builtin in REVIEW_NODE_DEFAULTS.items():
        if out.get(key) is None:
            value = settings.get(key)
            out[key] = value if value is not None and type(value) is type(builtin) else builtin
    return out


# ---------- Migration (projects saved before node settings) ----------

def _settings_of_model(settings: dict, credential_id: str) -> dict:
    own = (settings.get("model_settings") or {}).get(str(credential_id or "").strip()) or {}
    return own if isinstance(own, dict) else {}


def migrate_state(state: dict, settings: dict) -> tuple[dict, list[dict]]:
    """Writes into each Generate and Score node what it used to take from Settings (then-current values:
    the shared ones and its model's own), only where the node has no value of its own. Returns the new
    state (marked nodeSettingsVersion 1) and what was written, per node, for the one-time notice.
    A state already marked is returned unchanged."""
    state = deepcopy(state if isinstance(state, dict) else {})
    if state.get("nodeSettingsVersion") == NODE_SETTINGS_VERSION:
        return state, []
    written: list[dict] = []
    for node in state.get("nodes") or []:
        if not isinstance(node, dict):
            continue
        values: dict = {}
        if node.get("type") == "run":
            credential_id = str(node.get("runCredentialId") or "").strip()
            if not credential_id and settings.get("default_run_credential_id"):
                credential_id = str(settings["default_run_credential_id"])
                node["runCredentialId"] = credential_id
                values["model"] = credential_id
            own = _settings_of_model(settings, credential_id)
            run_settings = _parse(node.get("runSettings"))
            for key in RUN_NODE_KEYS:
                if run_settings.get(key) is None:
                    value = own.get(key, settings.get(key))
                    run_settings[key] = value if isinstance(value, int) and not isinstance(value, bool) else RUN_NODE_DEFAULTS[key]
                    values[key] = run_settings[key]
            if "run_params" not in run_settings:
                params = dict(own.get("run_params") or {})
                run_settings["run_params"] = params
                if params:
                    values["run_params"] = params
            node["runSettings"] = run_settings
            name = node.get("runName") or node.get("nodeId")
        elif node.get("type") == "score":
            credential_id = str(node.get("reviewCredentialId") or "").strip()
            if not credential_id and settings.get("default_review_credential_id"):
                node["reviewCredentialId"] = str(settings["default_review_credential_id"])
                values["model"] = node["reviewCredentialId"]
            if not str(node.get("reviewMethod") or "").strip() and settings.get("default_review_method"):
                node["reviewMethod"] = str(settings["default_review_method"])
                values["method"] = node["reviewMethod"]
            own = _settings_of_model(settings, node.get("reviewCredentialId") or "")
            review_settings = _parse(node.get("reviewSettings"))
            for key, builtin in REVIEW_NODE_DEFAULTS.items():
                if review_settings.get(key) is None:
                    value = own.get(key, settings.get(key))
                    review_settings[key] = value if value is not None and type(value) is type(builtin) else builtin
                    values[key] = review_settings[key]
            node["reviewSettings"] = review_settings
            name = node.get("scoreName") or node.get("nodeId")
        else:
            continue
        if values:
            written.append({"node_id": node.get("nodeId"), "type": node["type"], "name": name, "values": values})
    state["nodeSettingsVersion"] = NODE_SETTINGS_VERSION
    return state, written
