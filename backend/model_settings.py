"""Settings a model can have of its own (Settings → Generate / Optimize / Agent: the fields that show
the values of the model chosen at the top of the tab).

settings["model_settings"] maps a credential id to some of the keys below. A key a model leaves out
uses the shared setting of the same name (what the fields show with None chosen). A request's
settings_overrides (per-node settings that older projects saved) still win over both.

An entry may also hold "run_params", the Generate's generation parameters (model_params.py). Those
belong to the model alone: which parameters exist differs between models, so there is no shared value.
"""

from model_params import clean_run_params, validate_run_params

MODEL_SETTING_RANGES = {
    "run_max_tokens": (256, 131072),
    "run_concurrency": (1, 10),
    "review_max_tokens": (256, 131072),
    "agent_context_tokens": (0, 2_000_000),  # 0 = Auto, the model's own window
}


def validate_model_settings(value) -> dict:
    """{credential id: {key: int}} with known keys in range; models left with no keys are dropped."""
    if not isinstance(value, dict):
        raise ValueError("model_settings must be an object.")
    out = {}
    for credential_id, entry in value.items():
        credential_id = str(credential_id).strip()
        if not credential_id or not isinstance(entry, dict):
            raise ValueError("model_settings maps a credential id to an object of settings.")
        kept = {}
        for key, number in entry.items():
            if number is None:
                continue
            if key == "run_params":
                params = validate_run_params(number)
                if params:
                    kept[key] = params
                continue
            if key not in MODEL_SETTING_RANGES:
                raise ValueError(f"{key} cannot be set per model.")
            low, high = MODEL_SETTING_RANGES[key]
            if type(number) is not int or not low <= number <= high:
                raise ValueError(f"{key} must be an integer in [{low}, {high}].")
            kept[key] = number
        if kept:
            out[credential_id] = kept
    return out


def clean_model_settings(value) -> dict:
    """Like validate_model_settings, but drops whatever is invalid (for reading the settings file)."""
    out = {}
    for credential_id, entry in (value.items() if isinstance(value, dict) else []):
        if not isinstance(entry, dict):
            continue
        kept = {}
        params = clean_run_params(entry.get("run_params"))
        if params:
            kept["run_params"] = params
        for key, number in entry.items():
            low, high = MODEL_SETTING_RANGES.get(key, (None, None))
            if low is not None and type(number) is int and low <= number <= high:
                kept[key] = number
        if str(credential_id).strip() and kept:
            out[str(credential_id).strip()] = kept
    return out


def settings_for_model(settings: dict, credential_id) -> dict:
    """The shared settings with the model's own values on top, and its run_params ({} when none)."""
    own = (settings.get("model_settings") or {}).get(str(credential_id or "").strip()) or {}
    merged = {**settings, **{key: own[key] for key in MODEL_SETTING_RANGES if key in own}}
    merged["run_params"] = dict(own.get("run_params") or {})
    return merged


def with_node_overrides(merged: dict, overrides: dict | None) -> dict:
    """settings_for_model's result with a Generate node's settings_overrides on top: the number settings
    replace the model's, and the node's run_params merge over the model's per parameter (the node's
    value wins; a parameter the node leaves out keeps the model's value)."""
    overrides = dict(overrides or {})
    node_params = overrides.pop("run_params", None) or {}
    out = {**merged, **overrides}
    out["run_params"] = {**(merged.get("run_params") or {}), **node_params}
    return out
