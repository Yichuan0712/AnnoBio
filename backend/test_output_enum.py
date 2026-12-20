"""Allowed values on Generate output fields: a fixed "enum" list or a per-row list from an input
("enum_from_input"). Sent as JSON Schema enum, enforced on the reply (a value outside the set is a row
error), compiled with diagnostics, and carried into exported code. Fake models only."""
from __future__ import annotations

import io
import json
import os
import sys
import threading
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

os.environ.setdefault("LITELLM_LOCAL_MODEL_COST_MAP", "True")
sys.path.insert(0, str(Path(__file__).resolve().parent))

from litellm.utils import type_to_response_format_param  # noqa: E402
from pydantic import ValidationError  # noqa: E402

import llm  # noqa: E402
import llm_structured  # noqa: E402
import main  # noqa: E402
from pipeline_compile import compile_pipeline  # noqa: E402
from pipeline_export import build_pipeline_archive  # noqa: E402
from pipeline_runtime_adapters import execute_llm_job  # noqa: E402
from run_output_schema import build_output_model, check_output_enums, parse_allowed_values  # noqa: E402
from task_row_runner import make_row_runner  # noqa: E402

DEFAULTS = {"run_max_tokens": 1024, "run_max_retries": 0, "run_concurrency": 1}
ROUTE = [{"type": "dataset", "dataset_node_id": "raw"}, {"type": "prompt", "prompt_node_id": "p", "run_node_id": "r"}]


def schema_of(model):
    return type_to_response_format_param(model)["json_schema"]["schema"]


def reply(content):
    return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=content, tool_calls=None),
                                                    finish_reason="stop")])


def canvas(fields, headers=("text", "genes"), rows=(("a", "BRCA1;TP53"),)):
    return {"nodes": [
        {"type": "dataset", "nodeId": "raw", "name": "raw",
         "datasetContent": {"headers": list(headers), "columnTypes": ["text"] * len(headers), "rows": [list(r) for r in rows]}},
        {"type": "prompt", "nodeId": "p", "name": "p", "text": "Read {text}",
         "outputFormat": {"returnShape": "single", "fields": fields}},
        {"type": "run", "nodeId": "r", "runName": "r", "runInputToColumn": {"text": "text"}, "runCredentialId": "cred"},
    ], "connections": [{"fromId": "p", "toId": "r", "type": "prompt-to-run"},
                       {"type": "data", "fromId": "raw", "fromPort": "result", "toId": "r"}]}


class SchemaTest(unittest.TestCase):
    def test_fixed_enum_is_in_the_schema_and_enforced(self):
        model = build_output_model([{"key": "label", "type": "str", "enum": ["yes", "no"]},
                                    {"key": "tags", "type": "list_str", "enum": ["a", "b"], "allow_none": True},
                                    {"key": "free", "type": "str"}])
        props = schema_of(model)["properties"]
        self.assertEqual(props["label"]["enum"], ["yes", "no"])
        self.assertEqual(props["tags"]["anyOf"][0]["items"]["enum"], ["a", "b"])
        self.assertNotIn("enum", props["free"])
        self.assertEqual(model.model_validate({"label": "no", "tags": ["b"], "free": "x"}).label, "no")
        with self.assertRaises(ValidationError):
            model.model_validate({"label": "maybe", "tags": None, "free": "x"})
        with self.assertRaises(ValidationError):
            model.model_validate({"label": "yes", "tags": ["c"], "free": "x"})

    def test_single_value_is_an_enum_not_const(self):
        props = schema_of(build_output_model([{"key": "k", "type": "str", "enum": ["only"]}]))["properties"]
        self.assertEqual(props["k"]["enum"], ["only"])
        self.assertNotIn("const", props["k"])

    def test_per_row_values_override(self):
        model = build_output_model([{"key": "gene", "type": "str", "enum_from_input": "genes"}], {"gene": ["TP53"]})
        self.assertEqual(schema_of(model)["properties"]["gene"]["enum"], ["TP53"])

    def test_no_enum_schema_is_unchanged(self):
        fields = [{"key": "a", "type": "str"}, {"key": "b", "type": "list_float"}]
        self.assertEqual(schema_of(build_output_model(fields)), schema_of(build_output_model(fields, {})))
        self.assertNotIn("enum", json.dumps(schema_of(build_output_model(fields))))

    def test_parse_allowed_values(self):
        self.assertEqual(parse_allowed_values('["A", "B", "A"]'), ["A", "B"])
        self.assertEqual(parse_allowed_values("A\nB; C"), ["A", "B; C"])
        self.assertEqual(parse_allowed_values("A; B ;"), ["A", "B"])
        self.assertEqual(parse_allowed_values("A, B"), ["A", "B"])
        self.assertEqual(parse_allowed_values(["x", None, " y "]), ["x", "y"])
        self.assertEqual(parse_allowed_values(None), [])
        self.assertEqual(parse_allowed_values("  "), [])

    def test_check_output_enums(self):
        check_output_enums([{"key": "a", "type": "str"}, {"key": "b", "type": "list_str", "enum": ["x"]}])
        for bad in ({"key": "a", "type": "float", "enum": ["1"]}, {"key": "a", "type": "str", "enum": []},
                    {"key": "a", "type": "str", "enum": ["x", "x"]}, {"key": "a", "type": "str", "enum": [1]},
                    {"key": "a", "type": "str", "enum": ["x"], "enum_from_input": "c"},
                    {"key": "a", "type": "str", "enum_from_input": " "}):
            with self.assertRaises(ValueError, msg=bad):
                check_output_enums([bad])


class ReplyValidationTest(unittest.TestCase):
    def test_a_value_outside_the_set_is_an_error_after_the_correction_turn(self):
        calls = []

        def fake_completion(**request):
            calls.append(request)
            return reply('{"label": "maybe"}')

        model = build_output_model([{"key": "label", "type": "str", "enum": ["yes", "no"]}])
        with mock.patch.object(llm, "completion", side_effect=fake_completion), \
                mock.patch.object(llm, "structured_modes", llm_structured.ModeMemory()), mock.patch.object(llm, "safe_print"):
            with self.assertRaises(llm_structured.StructuredOutputError) as caught:
                llm.run_structured(provider="openai", model="gpt-x", api_key="k", base_url="", prompt="?",
                                   response_model=model, return_shape="single")
        self.assertIn("yes", str(caught.exception))
        self.assertEqual(len(calls), 2)  # the reply and its one correction turn
        sent = calls[0]["response_format"]["json_schema"]
        self.assertTrue(sent["strict"])
        self.assertEqual(sent["schema"]["properties"]["label"]["enum"], ["yes", "no"])


class CompileTest(unittest.TestCase):
    def fields(self, result):
        return result["spec"]["jobs"][0]["config"]["output_schema"]["fields"]

    def test_enum_and_source_are_normalized(self):
        result = compile_pipeline(canvas_state=canvas([
            {"key": "label", "type": "str", "enum": ["yes", "no"]},
            {"key": "gene", "type": "list_str", "enumFromInput": "genes"},
            {"key": "note", "type": "str"}]), route=ROUTE, run_defaults=DEFAULTS)
        label, gene, note = self.fields(result)
        self.assertEqual(label["enum"], ["yes", "no"])
        self.assertEqual(gene["enum_from_input"], "genes")
        self.assertNotIn("enum", note)
        self.assertNotIn("enum_from_input", note)

    def test_bad_enums_are_diagnostics(self):
        for field in ({"key": "x", "type": "float", "enum": ["1"]}, {"key": "x", "type": "str", "enum": []},
                      {"key": "x", "type": "str", "enum": ["a", "a"]},
                      {"key": "x", "type": "str", "enum": ["a"], "enum_from_input": "genes"}):
            result = compile_pipeline(canvas_state=canvas([field]), route=ROUTE, run_defaults=DEFAULTS)
            self.assertIsNone(result["spec"], field)
            self.assertIn("INVALID_OUTPUT_ENUM", [d["code"] for d in result["diagnostics"]])

    def test_unknown_source_is_a_diagnostic(self):
        result = compile_pipeline(canvas_state=canvas([{"key": "x", "type": "str", "enum_from_input": "nope"}]),
                                  route=ROUTE, run_defaults=DEFAULTS)
        self.assertIn("MISSING_ENUM_SOURCE", [d["code"] for d in result["diagnostics"]])

    def test_prompt_input_is_a_valid_source(self):
        result = compile_pipeline(canvas_state=canvas([{"key": "x", "type": "str", "enum_from_input": "text"}]),
                                  route=ROUTE, run_defaults=DEFAULTS)
        self.assertIsNotNone(result["spec"])


class RunPathsTest(unittest.TestCase):
    def test_pipeline_rows_get_their_own_allowed_values(self):
        seen = []

        def invoke(**kwargs):
            allowed = schema_of(kwargs["response_model"])["properties"]["gene"]["enum"]
            seen.append(allowed)
            return {"gene": allowed[-1]}, False, {}

        job = {"config": {"prompt": "Read {text}", "input_mapping": {"text": "text"},
                          "output_schema": {"return_shape": "single", "fields": [
                              {"key": "gene", "display": "gene", "type": "str", "enum_from_input": "genes"}]},
                          "settings": {}}}
        out = execute_llm_job(job, {"headers": ["text", "genes"], "rows": [["a", "BRCA1;TP53"], ["b", '["EGFR"]'], ["c", ""]]},
                              {"provider": "openai", "model": "m", "api_key": "k"}, None, threading.Event(), invoke=invoke)
        self.assertEqual(seen, [["BRCA1", "TP53"], ["EGFR"]])
        self.assertEqual([e["input_row_index"] for e in out["errors"]], [2])
        self.assertIn("no allowed values", out["errors"][0]["error"])

    def test_a_reply_outside_the_set_is_a_row_error(self):
        def invoke(**kwargs):
            kwargs["response_model"].model_validate({"label": "maybe"})  # what llm.run_structured does

        job = {"config": {"prompt": "Read {text}", "input_mapping": {"text": "text"},
                          "output_schema": {"return_shape": "single", "fields": [
                              {"key": "label", "display": "label", "type": "str", "enum": ["yes", "no"]}]},
                          "settings": {}}}
        out = execute_llm_job(job, {"headers": ["text"], "rows": [["a"]]},
                              {"provider": "openai", "model": "m", "api_key": "k"}, None, threading.Event(), invoke=invoke)
        self.assertEqual(len(out["errors"]), 1)
        self.assertEqual(out["table"]["rows"][0][-1], out["errors"][0]["error"])

    def test_direct_run_takes_per_row_values_from_the_sample(self):
        seen = []

        def fake_run_structured(**kwargs):
            allowed = schema_of(kwargs["response_model"])["properties"]["gene"]["enum"]
            seen.append(allowed)
            return {"gene": allowed[0]}, False, {}

        cred = {"id": "cred", "model": "gpt-x", "provider": "openai", "api_key": "k"}
        samples = [{"content": [{"type": "text", "text": "a"}], "enum_values": {"gene": "BRCA1\nTP53"}},
                   {"content": [{"type": "text", "text": "b"}], "enum_values": {"genes": ["EGFR"]}},
                   {"content": [{"type": "text", "text": "c"}]}]
        with main._run_jobs_lock:
            main._run_jobs["enum-test"] = {"status": "running"}
            main._touch_run_activity("enum-test")
        with mock.patch.object(main, "_load_credentials", return_value=[cred]), \
                mock.patch.object(main, "_load_settings", return_value=dict(main.DEFAULT_SETTINGS)), \
                mock.patch.object(main, "_credential_for_task", side_effect=lambda c, role: c), \
                mock.patch.object(main, "resolve_content", side_effect=lambda content, session: content), \
                mock.patch.object(main, "llm_run_structured", side_effect=fake_run_structured), \
                mock.patch.object(main, "_persist_run_jobs"), mock.patch.object(main, "_safe_print"):
            main._do_run_work("enum-test", "cred", samples, {"fields": [
                {"key": "gene", "type": "str", "enum_from_input": "genes"}]}, None, {"run_max_retries": 0, "run_concurrency": 1})
        results = main._run_jobs["enum-test"]["results"]
        self.assertEqual(sorted(seen), [["BRCA1", "TP53"], ["EGFR"]])
        self.assertEqual([r["output"] for r in results[:2]], [{"gene": "BRCA1"}, {"gene": "EGFR"}])
        self.assertIn("enum_values", results[2]["error"])

    def test_direct_run_rejects_a_malformed_enum_up_front(self):
        body = main.RunRequest(credential_id="c", samples=[{"content": [{"type": "text", "text": "x"}]}],
                               output_schema={"fields": [{"key": "a", "type": "float", "enum": ["1"]}]})
        with mock.patch.object(main, "_unsupported_node_params", return_value=None):
            with self.assertRaises(main.HTTPException) as caught:
                main.run_prompts(body)
        self.assertEqual(caught.exception.status_code, 400)

    def test_task_row_runner_takes_per_row_values_from_the_inputs(self):
        seen = []

        def fake(**kwargs):
            allowed = schema_of(kwargs["response_model"])["properties"]["gene"]["enum"]
            seen.append(allowed)
            return {"gene": allowed[0]}, False

        run = make_row_runner(provider="openai", model="m", api_key="k", base_url="",
                              output_schema={"fields": [{"key": "gene", "type": "str", "enum_from_input": "genes"}]},
                              run_settings={}, run_structured=fake, sleep=lambda s: None)
        self.assertEqual(run("Pick from {genes}", {"genes": "A;B"}), [{"gene": "A"}])
        self.assertEqual(seen, [["A", "B"]])


class ExportTest(unittest.TestCase):
    def base_module(self, fields):
        _, archive = build_pipeline_archive(canvas_state=canvas(fields), route=ROUTE, name="X")
        with zipfile.ZipFile(io.BytesIO(archive)) as bundle:
            files = {p.split("/", 1)[1]: bundle.read(p).decode("utf-8") for p in bundle.namelist()}
        namespace: dict = {}
        exec(compile(files["engine/base.py"], "base.py", "exec"), namespace)  # noqa: S102 - our own generated code
        manifest = json.loads(files["pipeline.json"])
        return namespace, manifest["execution"]["jobs"][0]["config"]["output_schema"]

    def test_exported_code_sends_and_checks_allowed_values(self):
        ns, schema = self.base_module([{"key": "label", "type": "str", "enum": ["yes", "no"]},
                                       {"key": "gene", "type": "list_str", "enum_from_input": "genes"}])
        self.assertEqual(schema["fields"][1]["enum_from_input"], "genes")
        row_schema = ns["row_output_schema"](schema, {"text": "a", "genes": "TP53;EGFR"}, {"text": "text"})
        json_schema = ns["build_json_schema"](row_schema)
        self.assertEqual(json_schema["properties"]["label"]["enum"], ["yes", "no"])
        self.assertEqual(json_schema["properties"]["gene"]["items"]["enum"], ["TP53", "EGFR"])
        self.assertEqual(ns["parse_structured_content"]('{"label": "no", "gene": ["EGFR"]}', row_schema),
                         {"label": "no", "gene": ["EGFR"]})
        with self.assertRaises(ValueError):
            ns["parse_structured_content"]('{"label": "maybe", "gene": []}', row_schema)
        with self.assertRaises(ValueError):
            ns["row_output_schema"](schema, {"text": "a", "genes": ""}, {"text": "text"})


if __name__ == "__main__":
    unittest.main()
