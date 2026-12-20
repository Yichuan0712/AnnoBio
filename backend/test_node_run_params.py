"""A Generate node's own generation parameters (settings_overrides.run_params / runSettings.run_params):
validated, merged per parameter over the model's run_params (the node wins), refused when the model is
known not to take one, carried into every run path and the exported project. Fake models only."""
from __future__ import annotations

import io
import json
import os
import sys
import tempfile
import threading
import unittest
import zipfile
from pathlib import Path
from unittest import mock

from pydantic import ValidationError

os.environ.setdefault("LITELLM_LOCAL_MODEL_COST_MAP", "True")
sys.path.insert(0, str(Path(__file__).resolve().parent))

import main  # noqa: E402
import pipeline_runner  # noqa: E402
from model_settings import with_node_overrides  # noqa: E402
from pipeline_compile import compile_pipeline  # noqa: E402
from pipeline_export import build_pipeline_archive  # noqa: E402
from pipeline_runtime_adapters import execute_llm_job  # noqa: E402
from task_row_runner import make_row_runner  # noqa: E402

DEFAULTS = {"run_max_tokens": 1024, "run_max_retries": 0, "run_concurrency": 1}
SAMPLES = [{"content": [{"type": "text", "text": "x"}]}]


def state(run_settings=None):
    run = {"type": "run", "nodeId": "r", "runName": "r", "runInputToColumn": {"text": "text"}, "runCredentialId": "cred"}
    if run_settings is not None:
        run["runSettings"] = run_settings
    return {"nodes": [
        {"type": "dataset", "nodeId": "raw", "name": "raw",
         "datasetContent": {"headers": ["text"], "columnTypes": ["text"], "rows": [["a"], ["b"]]}},
        {"type": "prompt", "nodeId": "p", "name": "p", "text": "Read {text}",
         "outputFormat": {"returnShape": "single", "fields": [{"key": "answer", "type": "str"}]}},
        run,
    ], "connections": [{"fromId": "p", "toId": "r", "type": "prompt-to-run"},
                       {"type": "data", "fromId": "raw", "fromPort": "result", "toId": "r"}]}


ROUTE = [{"type": "dataset", "dataset_node_id": "raw"}, {"type": "prompt", "prompt_node_id": "p", "run_node_id": "r"}]


class RequestValidationTest(unittest.TestCase):
    def run_request(self, overrides):
        return main.RunRequest(credential_id="c", samples=SAMPLES, output_schema={"fields": []}, settings_overrides=overrides)

    def test_run_params_are_accepted_and_validated(self):
        req = self.run_request({"run_max_tokens": 1024, "run_params": {"temperature": 0, "seed": 7, "top_p": None}})
        self.assertEqual(req.settings_overrides, {"run_max_tokens": 1024, "run_params": {"temperature": 0, "seed": 7}})

    def test_bad_run_params_are_rejected(self):
        for bad in ({"temperature": 3}, {"seed": 1.5}, {"max_tokens": 10}, "hot"):
            with self.assertRaises(ValidationError, msg=bad):
                self.run_request({"run_params": bad})

    def test_requests_without_run_params_are_unchanged(self):
        self.assertEqual(self.run_request({"run_max_tokens": 1024}).settings_overrides, {"run_max_tokens": 1024})
        self.assertEqual(self.run_request(None).settings_overrides, {})

    def test_review_run_settings_take_run_params_too(self):
        body = main.ReviewRequest(credential_id="c", prompt="p", run_settings={"run_params": {"temperature": 0.2}})
        self.assertEqual(body.run_settings, {"run_params": {"temperature": 0.2}})


class MergeTest(unittest.TestCase):
    def test_node_wins_per_parameter(self):
        merged = with_node_overrides({"run_max_tokens": 4096, "run_params": {"temperature": 1.0, "top_p": 0.9}},
                                     {"run_max_tokens": 1024, "run_params": {"temperature": 0, "seed": 3}})
        self.assertEqual(merged["run_max_tokens"], 1024)
        self.assertEqual(merged["run_params"], {"temperature": 0, "top_p": 0.9, "seed": 3})

    def test_no_overrides_keeps_the_models_params(self):
        self.assertEqual(with_node_overrides({"run_params": {"top_p": 0.5}}, None)["run_params"], {"top_p": 0.5})

    def test_pipeline_job_merges_node_over_model(self):
        spec = compile_pipeline(canvas_state=state({"run_params": {"temperature": 0, "seed": 1}}), route=ROUTE,
                                run_defaults=DEFAULTS)["spec"]
        job = spec["jobs"][0]
        self.assertEqual(job["config"]["settings"]["run_params"], {"temperature": 0, "seed": 1})
        settings = {"model_settings": {"cred": {"run_params": {"temperature": 0.7, "top_p": 0.5}}}}
        pipeline_runner._apply_model_settings(job, settings, "cred", {"run_params": {"temperature": 0, "seed": 1}})
        # Only the node's own (node settings): the model's top_p from Settings is not sent.
        self.assertEqual(job["config"]["settings"]["run_params"], {"temperature": 0, "seed": 1})


class CompileTest(unittest.TestCase):
    def test_absent_run_params_leave_the_spec_as_before(self):
        settings = compile_pipeline(canvas_state=state(), route=ROUTE, run_defaults=DEFAULTS)["spec"]["jobs"][0]["config"]["settings"]
        self.assertEqual(settings, DEFAULTS)

    def test_invalid_run_params_are_a_diagnostic(self):
        result = compile_pipeline(canvas_state=state({"run_params": {"temperature": 9}}), route=ROUTE, run_defaults=DEFAULTS)
        self.assertIsNone(result["spec"])
        self.assertIn("INVALID_RUN_PARAMS", [d["code"] for d in result["diagnostics"]])


class RunPathsTest(unittest.TestCase):
    def test_runtime_adapter_sends_the_merged_params(self):
        seen = []

        def invoke(**kwargs):
            seen.append(kwargs.get("params"))
            return {"answer": "x"}, False, {}

        job = {"config": {"prompt": "Read {text}", "input_mapping": {"text": "text"},
                          "output_schema": {"return_shape": "single", "fields": [{"key": "answer", "type": "str"}]},
                          "settings": {"run_params": {"temperature": 0, "seed": 1}}}}
        execute_llm_job(job, {"headers": ["text"], "rows": [["a"]]},
                        {"provider": "openai", "model": "m", "api_key": "k"}, None, threading.Event(), invoke=invoke)
        self.assertEqual(seen, [{"temperature": 0, "seed": 1}])

    def test_task_row_runner_sends_the_merged_params(self):
        seen = []

        def fake(**kwargs):
            seen.append(kwargs["params"])
            return {"answer": "x"}, False

        settings = with_node_overrides({"run_params": {"top_p": 0.5}}, {"run_params": {"temperature": 0}})
        run = make_row_runner(provider="openai", model="m", api_key="k", base_url="",
                              output_schema={"fields": [{"key": "answer", "type": "str"}]}, run_settings=settings,
                              run_structured=fake, sleep=lambda s: None)
        run("Read {text}", {"text": "a"})
        self.assertEqual(seen, [{"top_p": 0.5, "temperature": 0}])

    def test_direct_run_sends_node_params_over_model_params(self):
        seen = []

        def fake_run_structured(**kwargs):
            seen.append(kwargs["params"])
            return {"answer": "x"}, False, {}

        settings = {**main.DEFAULT_SETTINGS, "model_settings": {"cred": {"run_params": {"temperature": 1.0, "top_p": 0.8}}}}
        cred = {"id": "cred", "model": "gpt-x", "llm": "openai", "provider": "openai", "api_key": "k"}
        with main._run_jobs_lock:
            main._run_jobs["rp-test"] = {"status": "running"}
            main._touch_run_activity("rp-test")
        with mock.patch.object(main, "_load_credentials", return_value=[cred]), \
                mock.patch.object(main, "_load_settings", return_value=settings), \
                mock.patch.object(main, "_credential_for_task", side_effect=lambda c, role: c), \
                mock.patch.object(main, "llm_run_structured", side_effect=fake_run_structured), \
                mock.patch.object(main, "_persist_run_jobs"), mock.patch.object(main, "_safe_print"):
            main._do_run_work("rp-test", "cred", ["prompt"], {"fields": [{"key": "answer", "type": "str"}]},
                              None, {"run_params": {"temperature": 0, "seed": 4}})
        self.assertEqual(seen, [{"temperature": 0.0, "seed": 4}])
        self.assertEqual(main._run_jobs["rp-test"]["status"], "done")
        effective = main._run_jobs["rp-test"]["effective_settings"]
        self.assertEqual((effective["model"], effective["run_params"], effective["run_max_tokens"]), ("gpt-x", {"temperature": 0, "seed": 4}, 8192))


class SupportedParamsTest(unittest.TestCase):
    def test_direct_run_refuses_a_param_the_model_does_not_take(self):
        with mock.patch.object(main, "_credential_param_support", return_value=["temperature"]):
            self.assertIn("seed", main._unsupported_node_params("cred", {"run_params": {"seed": 1}}))
            self.assertIsNone(main._unsupported_node_params("cred", {"run_params": {"temperature": 0}}))
        with mock.patch.object(main, "_credential_param_support", return_value=None):  # unknown: sent as given
            self.assertIsNone(main._unsupported_node_params("cred", {"run_params": {"seed": 1}}))
        self.assertIsNone(main._unsupported_node_params("cred", None))

    def test_pipeline_start_refuses_a_param_the_model_does_not_take(self):
        with tempfile.TemporaryDirectory() as root:
            runner = pipeline_runner.PipelineRunner(
                Path(root), credential_resolver=lambda cid: {"id": cid, "model": "claude-x", "provider": "anthropic", "api_key": "k"},
                settings_loader=lambda: dict(DEFAULTS), param_support=lambda cid: ["temperature", "top_p"],
                llm_adapter=lambda *a, **k: self.fail("must not run"))
            with self.assertRaises(pipeline_runner.PipelineCompileFailure) as caught:
                runner.start(project_id="p1", canvas_state=state({"run_params": {"seed": 1}}), route=ROUTE, input_dataset_ids=["raw"])
            diagnostic = caught.exception.diagnostics[0]
            self.assertEqual((diagnostic["code"], diagnostic["node_id"]), ("UNSUPPORTED_RUN_PARAM", "r"))
            self.assertIn("seed", diagnostic["message"])


class ExportTest(unittest.TestCase):
    def files(self, canvas):
        _, archive = build_pipeline_archive(canvas_state=canvas, route=ROUTE, name="X")
        with zipfile.ZipFile(io.BytesIO(archive)) as bundle:
            return {p.split("/", 1)[1]: bundle.read(p).decode("utf-8") for p in bundle.namelist()}

    def test_node_params_are_exported_with_the_model_config(self):
        files = self.files(state({"run_params": {"temperature": 0, "seed": 11}}))
        manifest = json.loads(files["pipeline.json"])
        self.assertEqual(manifest["execution"]["jobs"][0]["config"]["model"]["params"], {"temperature": 0, "seed": 11})
        module = next(text for path, text in files.items() if "MODEL_CONFIG =" in text)
        self.assertIn("'params': {'temperature': 0, 'seed': 11}", module)
        self.assertIn('kwargs.update(model_config.get("params") or {})', files["engine/litellm_engine.py"])
        self.assertIn('payload.update(model_config.get("params") or {})', files["engine/openrouter_engine.py"])

    def test_no_params_no_key(self):
        manifest = json.loads(self.files(state())["pipeline.json"])
        self.assertNotIn("params", manifest["execution"]["jobs"][0]["config"]["model"])


if __name__ == "__main__":
    unittest.main()
