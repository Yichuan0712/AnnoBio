"""A list output field's least number of items ("min_items"): sent as JSON Schema minItems, enforced on the
reply, normalized by the compiler (with a diagnostic when malformed) and carried into exported code."""
from __future__ import annotations

import io
import json
import os
import zipfile
import sys
import threading
import unittest
from pathlib import Path

os.environ.setdefault("LITELLM_LOCAL_MODEL_COST_MAP", "True")
sys.path.insert(0, str(Path(__file__).resolve().parent))

from litellm.utils import type_to_response_format_param  # noqa: E402
from pydantic import ValidationError  # noqa: E402

from pipeline_compile import compile_pipeline  # noqa: E402
from pipeline_export import build_pipeline_archive  # noqa: E402
from pipeline_runtime_adapters import execute_llm_job  # noqa: E402
from run_output_schema import build_output_model, check_output_enums, field_min_items  # noqa: E402

DEFAULTS = {"run_max_tokens": 1024, "run_max_retries": 0, "run_concurrency": 1}
ROUTE = [{"type": "dataset", "dataset_node_id": "raw"}, {"type": "prompt", "prompt_node_id": "p", "run_node_id": "r"}]


def schema_of(model):
    return type_to_response_format_param(model)["json_schema"]["schema"]


def canvas(fields):
    return {"nodes": [
        {"type": "dataset", "nodeId": "raw", "name": "raw",
         "datasetContent": {"headers": ["text", "genes"], "columnTypes": ["text", "text"], "rows": [["a", "BRCA1;TP53"]]}},
        {"type": "prompt", "nodeId": "p", "name": "p", "text": "Read {text}",
         "outputFormat": {"returnShape": "single", "fields": fields}},
        {"type": "run", "nodeId": "r", "runName": "r", "runInputToColumn": {"text": "text"}, "runCredentialId": "cred"},
    ], "connections": [{"fromId": "p", "toId": "r", "type": "prompt-to-run"},
                       {"type": "data", "fromId": "raw", "fromPort": "result", "toId": "r"}]}


class MinItemsTest(unittest.TestCase):
    def test_schema_and_validation(self):
        model = build_output_model([{"key": "genes", "type": "list_str", "min_items": 1, "enum_from_input": "g"},
                                    {"key": "free", "type": "list_str"}], {"genes": ["A", "B"]})
        props = schema_of(model)["properties"]
        self.assertEqual(props["genes"]["minItems"], 1)
        self.assertEqual(props["genes"]["items"]["enum"], ["A", "B"])
        self.assertNotIn("minItems", props["free"])
        with self.assertRaises(ValidationError):
            model.model_validate({"genes": [], "free": []})
        self.assertEqual(model.model_validate({"genes": ["B"], "free": []}).genes, ["B"])

    def test_field_min_items_and_checks(self):
        self.assertEqual(field_min_items({"type": "list_str", "minItems": 2}), 2)
        self.assertIsNone(field_min_items({"type": "list_str"}))
        self.assertIsNone(field_min_items({"type": "list_str", "min_items": True}))
        check_output_enums([{"key": "x", "type": "list_float", "min_items": 0}])
        for bad in ({"key": "x", "type": "str", "min_items": 1}, {"key": "x", "type": "list_str", "min_items": -1},
                    {"key": "x", "type": "list_str", "min_items": "1"}, {"key": "x", "type": "list_str", "min_items": 1.5}):
            with self.assertRaises(ValueError, msg=bad):
                check_output_enums([bad])

    def test_compile_keeps_it_or_reports(self):
        result = compile_pipeline(canvas_state=canvas([{"key": "g", "type": "list_str", "minItems": 1},
                                                       {"key": "n", "type": "str"}]), route=ROUTE, run_defaults=DEFAULTS)
        fields = next(j for j in result["spec"]["jobs"] if j["type"] == "llm")["config"]["output_schema"]["fields"]
        self.assertEqual(fields[0]["min_items"], 1)
        self.assertNotIn("min_items", fields[1])
        bad = compile_pipeline(canvas_state=canvas([{"key": "g", "type": "str", "min_items": 1}]), route=ROUTE,
                               run_defaults=DEFAULTS)
        self.assertIsNone(bad["spec"])
        self.assertIn("INVALID_OUTPUT_MIN_ITEMS", [d["code"] for d in bad["diagnostics"]])

    def test_pipeline_row_with_empty_list_is_a_row_error(self):
        def invoke(**kwargs):
            self.assertEqual(schema_of(kwargs["response_model"])["properties"]["g"]["minItems"], 1)
            kwargs["response_model"].model_validate({"g": []})  # what llm.run_structured does

        job = {"config": {"prompt": "Read {text}", "input_mapping": {"text": "text"},
                          "output_schema": {"return_shape": "single", "fields": [
                              {"key": "g", "display": "g", "type": "list_str", "min_items": 1}]}, "settings": {}}}
        out = execute_llm_job(job, {"headers": ["text"], "rows": [["a"]]},
                              {"provider": "openai", "model": "m", "api_key": "k"}, None, threading.Event(), invoke=invoke)
        self.assertEqual(len(out["errors"]), 1)

    def test_exported_code_sends_and_checks_min_items(self):
        _, archive = build_pipeline_archive(canvas_state=canvas([{"key": "g", "type": "list_str", "min_items": 1}]),
                                            route=ROUTE, name="X")
        with zipfile.ZipFile(io.BytesIO(archive)) as bundle:
            files = {p.split("/", 1)[1]: bundle.read(p).decode("utf-8") for p in bundle.namelist()}
        ns: dict = {}
        exec(compile(files["engine/base.py"], "base.py", "exec"), ns)  # noqa: S102 - our own generated code
        schema = json.loads(files["pipeline.json"])["execution"]["jobs"][0]["config"]["output_schema"]
        self.assertEqual(schema["fields"][0]["min_items"], 1)
        self.assertEqual(ns["build_json_schema"](schema)["properties"]["g"]["minItems"], 1)
        with self.assertRaises(ValueError):
            ns["parse_structured_content"]('{"g": []}', schema)
        self.assertEqual(ns["parse_structured_content"]('{"g": ["x"]}', schema), {"g": ["x"]})

if __name__ == "__main__":
    unittest.main()
