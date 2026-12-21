"""
Build a Pydantic structured-output model from the app's `output_schema` shape, and decide whether an
LLM's structured response is "empty" (used by the Run job worker, and by any review method that needs to
execute a candidate prompt through the LLM the same way — e.g. GEPA's task-model calls in review_gepa.py).

Extracted from main.py so a review method can reuse this without importing from main.py (main.py imports
review methods, not the other way around — keep it one-directional).
"""

from __future__ import annotations

from typing import Annotated, Any, Callable, List, Literal, Optional
import json
import re

from pydantic import BaseModel, Field, WithJsonSchema, create_model

# Output fields that can be limited to a set of allowed values (docs: E11_PLATFORM_FIXES.md, gap 2).
# A field holds either "enum" (a fixed list) or "enum_from_input" (a Prompt input or input column
# whose cell gives the list for each row).
ENUM_TYPES = ("str", "list_str")
# List fields may also require a least number of items ("min_items", JSON Schema minItems), e.g. at least one
# value chosen from a per-row list.
LIST_TYPES = ("list_str", "list_float")


def field_enum(field: dict) -> list[str] | None:
    """The field's fixed allowed values, or None."""
    values = field.get("enum")
    return list(values) if isinstance(values, list) and values else None


def field_enum_source(field: dict) -> str | None:
    """The input that gives the field's allowed values per row, or None."""
    source = field.get("enum_from_input", field.get("enumFromInput"))
    return source.strip() if isinstance(source, str) and source.strip() else None


def field_min_items(field: dict) -> int | None:
    """The least number of items a list field's reply must hold, or None (no limit)."""
    value = field.get("min_items", field.get("minItems"))
    if value is None or isinstance(value, bool):
        return None
    try:
        number = int(value)
    except (TypeError, ValueError):
        return None
    return number if number > 0 and number == value else None


def check_min_items(field: dict) -> None:
    """Raise ValueError when min_items is set but malformed or on a field that is not a list."""
    value = field.get("min_items", field.get("minItems"))
    if value is None:
        return
    key = str(field.get("key") or "field")
    if (field.get("type") or "str") not in LIST_TYPES:
        raise ValueError(f"min_items is only for list fields (list_str, list_float); {key} is {field.get('type') or 'str'}.")
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError(f"min_items of {key} must be a whole number of at least 0.")


def check_allowed_values(values: Any, what: str = "enum") -> list[str]:
    """A non-empty list of unique, non-blank strings; raises ValueError otherwise."""
    if not isinstance(values, list) or not values:
        raise ValueError(f"{what} must be a non-empty list of strings.")
    if any(not isinstance(item, str) or not item.strip() for item in values):
        raise ValueError(f"{what} must contain only non-empty strings.")
    if len(set(values)) != len(values):
        duplicates = sorted({item for item in values if values.count(item) > 1})
        raise ValueError(f"{what} lists a value more than once: {', '.join(duplicates)}.")
    return list(values)


def parse_allowed_values(cell: Any) -> list[str]:
    """The allowed values one row's cell gives: a list, a JSON array of strings, or text with one value
    per line (else separated by ";", else by ","). Blanks are dropped, repeats kept once, order kept."""
    if cell is None:
        return []
    if isinstance(cell, (list, tuple)):
        items = ["" if item is None else str(item) for item in cell]
    else:
        text = str(cell).strip()
        items = None
        if text.startswith("["):
            try:
                parsed = json.loads(text)
            except ValueError:
                parsed = None
            if isinstance(parsed, list):
                items = ["" if item is None else str(item) for item in parsed]
        if items is None:
            separator = next((sep for sep in ("\n", ";", ",") if sep in text), None)
            items = text.split(separator) if separator else [text]
    out: list[str] = []
    for item in items:
        item = item.strip()
        if item and item not in out:
            out.append(item)
    return out


def check_output_enums(fields: list[dict]) -> None:
    """Raise ValueError for allowed values that are malformed or on a field type that cannot take them."""
    for field in fields or []:
        key = str(field.get("key") or "field")
        check_min_items(field)
        has_enum = field.get("enum") is not None
        source = field.get("enum_from_input", field.get("enumFromInput"))
        if not has_enum and source is None:
            continue
        if (field.get("type") or "str") not in ENUM_TYPES:
            raise ValueError(f"Allowed values are only for str and list_str fields; {key} is {field.get('type')}.")
        if has_enum and source is not None:
            raise ValueError(f"Give {key} either enum or enum_from_input, not both.")
        if has_enum:
            check_allowed_values(field["enum"], f"enum of {key}")
        elif not field_enum_source(field):
            raise ValueError(f"enum_from_input of {key} must name a Prompt input or an input column.")


def row_allowed_values(fields: list[dict], lookup: Callable[[str, str], Any]) -> dict[str, list[str]]:
    """{field key: allowed values} for the fields with enum_from_input, from one row.

    lookup(source, field key) returns the row's cell for that input, or raises KeyError when the row
    has no such input. Raises ValueError, naming the field, when the row gives no values."""
    out: dict[str, list[str]] = {}
    for field in fields or []:
        source = field_enum_source(field)
        if not source:
            continue
        key = str(field.get("key") or "field")
        try:
            cell = lookup(source, key)
        except KeyError:
            raise ValueError(f'Output field "{key}" takes its allowed values from "{source}", which this row does not have.') from None
        values = parse_allowed_values(cell)
        if not values:
            raise ValueError(f'Output field "{key}" has no allowed values in this row ("{source}" is empty).')
        out[key] = values
    return out


def _enum_type(values: list[str]):
    """str limited to values: validated as a Literal, sent as {"type": "string", "enum": [...]}."""
    return Annotated[Literal[tuple(values)], WithJsonSchema({"type": "string", "enum": list(values)})]


def sanitize_field_name(key: str) -> str:
    """Turn schema key into valid Pydantic field name (alphanumeric + underscore)."""
    s = re.sub(r"[^\w]", "_", str(key).strip())
    return s or "field"


def build_output_model(fields: list[dict], allowed: dict[str, list[str]] | None = None) -> type[BaseModel]:
    """Build a Pydantic model from app output_schema.fields (key, type, description, allow_none, enum, min_items).

    A str / list_str field with allowed values (its "enum", or allowed[key] for this row when the field
    takes them from an input) only validates those values, and its JSON Schema carries them as "enum"."""
    type_map = {
        "str": (str, ...),
        "float": (float, ...),
        "list_str": (list[str], ...),
        "list_float": (list[float], ...),
    }
    field_defs: dict[str, Any] = {}
    for f in fields:
        key = f.get("key") or "field"
        name = sanitize_field_name(key)
        if name in field_defs:
            n = 1
            while f"{name}_{n}" in field_defs:
                n += 1
            name = f"{name}_{n}"
        raw_type = (f.get("type") or "str").strip().lower()
        desc = (f.get("description") or "").strip() or None
        allow_none = f.get("allow_none") or f.get("allowNone") is True
        if raw_type not in type_map:
            raw_type = "str"
        typ, _ = type_map[raw_type]
        values = (allowed or {}).get(key) or field_enum(f)
        if values and raw_type in ENUM_TYPES:
            typ = _enum_type(values) if raw_type == "str" else list[_enum_type(values)]
        # A list field with min_items: validated, and sent as JSON Schema "minItems".
        least = field_min_items(f) if raw_type in LIST_TYPES else None
        limits = {"min_length": least} if least else {}
        if allow_none:
            typ = Optional[typ]
            field_defs[name] = (typ, Field(default=None, description=desc or key, **limits))
        else:
            field_defs[name] = (typ, Field(..., description=desc or key, **limits))
    return create_model("StructuredOutput", **field_defs)


def build_table_output_model(row_model: type[BaseModel]) -> type[BaseModel]:
    """Build a Pydantic model with one field 'rows': list[row_model] for return_shape=table."""
    return create_model("TableOutput", rows=(List[row_model], Field(default_factory=list)))


def run_field_value_non_empty(v: object) -> bool:
    if v is None:
        return False
    if isinstance(v, str):
        return bool(v.strip())
    if isinstance(v, list):
        return any(run_field_value_non_empty(x) for x in v)
    if isinstance(v, dict):
        return bool(v) and any(run_field_value_non_empty(x) for x in v.values())
    return True


def run_structured_output_is_empty(out: object, return_shape: str, output_fields: list[dict]) -> bool:
    """True if model returned no substantive values for schema fields (used when persisting run rows, not Score filtering)."""
    keys = [str(f.get("key") or "").strip() for f in (output_fields or []) if f.get("key")]
    if return_shape == "table":
        if not isinstance(out, list) or len(out) == 0:
            return True
        for row in out:
            if not isinstance(row, dict):
                continue
            if keys:
                if any(run_field_value_non_empty(row.get(k)) for k in keys):
                    return False
            elif any(run_field_value_non_empty(v) for v in row.values()):
                return False
        return True
    if not isinstance(out, dict):
        return True
    if keys:
        return not any(run_field_value_non_empty(out.get(k)) for k in keys)
    return not any(run_field_value_non_empty(v) for v in out.values())
