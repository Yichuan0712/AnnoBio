"""Token usage and the exact request of each model call a Generate makes (no provider code here).

llm.run_structured records one entry per completion it sends, retries and correction turns included:

  {"model": <model id the provider reported, else the one sent>,
   "usage": {"prompt_tokens", "completion_tokens", "total_tokens", "cached_tokens"?},
   "request": {model, messages, max_tokens, response_format | tools, tool_choice?, <generation parameters>}}

The request keeps only those fields: never the API key, the endpoint URL or headers. Inline file data
(base64 data URLs of images and PDFs) is replaced by its size and digest, so a stored request stays the
size of its text. Everything else is exactly what was sent.

Callers sum the entries of one input row with sum_usage. Kept free of LiteLLM and of the app, so the
Pipeline runner can import it.
"""
from __future__ import annotations

import hashlib
from typing import Any, Iterable

USAGE_KEYS = ("prompt_tokens", "completion_tokens", "total_tokens")
_REQUEST_KEYS = ("model", "messages", "max_tokens", "response_format", "tools", "tool_choice")


def _get(obj: Any, name: str) -> Any:
    if isinstance(obj, dict):
        return obj.get(name)
    return getattr(obj, name, None)


def _int(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return int(value)
    return None


def usage_of(response: Any) -> dict:
    """{prompt_tokens, completion_tokens, total_tokens, cached_tokens?} from an OpenAI-format response;
    {} when the provider reported none."""
    usage = _get(response, "usage")
    if usage is None:
        return {}
    out = {}
    for key in USAGE_KEYS:
        number = _int(_get(usage, key))
        if number is not None:
            out[key] = number
    if "total_tokens" not in out and ("prompt_tokens" in out or "completion_tokens" in out):
        out["total_tokens"] = out.get("prompt_tokens", 0) + out.get("completion_tokens", 0)
    # OpenAI-style prompt_tokens_details.cached_tokens; Anthropic through LiteLLM: cache_read_input_tokens.
    cached = _int(_get(_get(usage, "prompt_tokens_details"), "cached_tokens"))
    if cached is None:
        cached = _int(_get(usage, "cache_read_input_tokens"))
    if cached is not None:
        out["cached_tokens"] = cached
    return out


def elide_inline_data(value: Any) -> Any:
    """A copy with every base64 data URL replaced by "data:<mime>;base64,<omitted N chars sha256:...>"."""
    if isinstance(value, str):
        if value.startswith("data:") and ";base64," in value[:200]:
            head, data = value.split(",", 1)
            digest = hashlib.sha256(data.encode("ascii", "ignore")).hexdigest()[:16]
            return f"{head},<omitted {len(data)} chars sha256:{digest}>"
        return value
    if isinstance(value, dict):
        return {key: elide_inline_data(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [elide_inline_data(item) for item in value]
    return value


def request_record(kwargs: dict, param_names: Iterable[str] = ()) -> dict:
    """The provider-visible request body of one call, without credentials or endpoint."""
    keys = list(_REQUEST_KEYS) + [name for name in param_names if name not in _REQUEST_KEYS]
    return elide_inline_data({key: kwargs[key] for key in keys if key in kwargs})


def call_record(kwargs: dict, response: Any, param_names: Iterable[str] = ()) -> dict:
    model = _get(response, "model")
    return {
        "model": str(model) if model else str(kwargs.get("model") or ""),
        "usage": usage_of(response),
        "request": request_record(kwargs, param_names),
    }


def sum_usage(calls: Iterable[dict]) -> dict:
    """{calls, prompt_tokens, completion_tokens, total_tokens, cached_tokens?, model?} over call records
    (or over earlier sums, which carry "calls"). model is the one model id when all calls used one,
    else the list of ids."""
    total = {"calls": 0, **{key: 0 for key in USAGE_KEYS}}
    cached = None
    models: list[str] = []
    for call in calls or []:
        if not isinstance(call, dict):
            continue
        usage = call.get("usage") if isinstance(call.get("usage"), dict) else call
        total["calls"] += int(call.get("calls", 1)) if "calls" in call else 1
        for key in USAGE_KEYS:
            total[key] += _int(usage.get(key)) or 0
        if _int(usage.get("cached_tokens")) is not None:
            cached = (cached or 0) + _int(usage.get("cached_tokens"))
        found = call.get("model")
        for model in (found if isinstance(found, list) else [found]):
            if model and model not in models:
                models.append(str(model))
    if cached is not None:
        total["cached_tokens"] = cached
    if models:
        total["model"] = models[0] if len(models) == 1 else models
    return total


def without_requests(calls: Iterable[dict]) -> list[dict]:
    return [{key: value for key, value in call.items() if key != "request"} for call in calls or []]
