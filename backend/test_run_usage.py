"""Token usage and the exact request of each Generate model call: recorded per input row (retries and
correction turns included), totalled per job and run, and the requests kept without credentials.
Fake models only."""
from __future__ import annotations

import json
import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

os.environ.setdefault("LITELLM_LOCAL_MODEL_COST_MAP", "True")
sys.path.insert(0, str(Path(__file__).resolve().parent))

import llm  # noqa: E402
import llm_structured  # noqa: E402
import llm_usage  # noqa: E402
import main  # noqa: E402
from pipeline_runner import PipelineRunner  # noqa: E402
from pipeline_runtime_adapters import execute_llm_job  # noqa: E402
from run_output_schema import build_output_model  # noqa: E402

MODEL = build_output_model([{"key": "answer", "type": "str"}])


def reply(content, prompt_tokens=10, completion_tokens=5, cached=None):
    details = SimpleNamespace(cached_tokens=cached) if cached is not None else None
    usage = SimpleNamespace(prompt_tokens=prompt_tokens, completion_tokens=completion_tokens,
                            total_tokens=prompt_tokens + completion_tokens, prompt_tokens_details=details)
    return SimpleNamespace(model="gpt-x-2026", usage=usage, choices=[
        SimpleNamespace(message=SimpleNamespace(content=content, tool_calls=None), finish_reason="stop")])


def call(prompt=10, completion=5, model="m"):
    return {"model": model, "usage": {"prompt_tokens": prompt, "completion_tokens": completion,
                                      "total_tokens": prompt + completion}, "request": {"model": model}}


class UsageHelpersTest(unittest.TestCase):
    def test_usage_of_reads_objects_and_dicts(self):
        self.assertEqual(llm_usage.usage_of(reply("{}", cached=4)),
                         {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15, "cached_tokens": 4})
        self.assertEqual(llm_usage.usage_of({"usage": {"prompt_tokens": 3, "completion_tokens": 2, "cache_read_input_tokens": 1}}),
                         {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5, "cached_tokens": 1})
        self.assertEqual(llm_usage.usage_of(SimpleNamespace(usage=None)), {})

    def test_request_record_has_no_credentials_and_elides_inline_files(self):
        data_url = "data:image/png;base64," + "A" * 5000
        kwargs = {"model": "gpt-x", "api_key": "SECRET", "api_base": "https://user:pw@host", "aws_region_name": "x",
                  "max_tokens": 100, "temperature": 0, "seed": 3, "response_format": {"type": "json_object"},
                  "messages": [{"role": "user", "content": [{"type": "text", "text": "hi"},
                                                             {"type": "image_url", "image_url": {"url": data_url}}]}]}
        record = llm_usage.request_record(kwargs, ["temperature", "seed"])
        text = json.dumps(record)
        for secret in ("SECRET", "user:pw", "aws_region_name"):
            self.assertNotIn(secret, text)
        self.assertEqual((record["temperature"], record["seed"], record["max_tokens"]), (0, 3, 100))
        url = record["messages"][0]["content"][1]["image_url"]["url"]
        self.assertTrue(url.startswith("data:image/png;base64,<omitted 5000 chars sha256:"))
        self.assertEqual(record["messages"][0]["content"][0]["text"], "hi")

    def test_sum_usage(self):
        total = llm_usage.sum_usage([call(10, 5), call(1, 1, "n"), {"model": "m", "usage": {"cached_tokens": 2}}])
        self.assertEqual(total, {"calls": 3, "prompt_tokens": 11, "completion_tokens": 6, "total_tokens": 17,
                                 "cached_tokens": 2, "model": ["m", "n"]})
        self.assertEqual(llm_usage.sum_usage([total, llm_usage.sum_usage([call()])])["calls"], 4)
        self.assertEqual(llm_usage.sum_usage([]), {"calls": 0, "prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0})


class RunStructuredTest(unittest.TestCase):
    def run_with(self, answers, **kwargs):
        sent = []

        def fake_completion(**request):
            sent.append(request)
            return answers.pop(0)

        with mock.patch.object(llm, "completion", side_effect=fake_completion), \
                mock.patch.object(llm, "structured_modes", llm_structured.ModeMemory()), mock.patch.object(llm, "safe_print"):
            return llm.run_structured(provider="openai", model="gpt-x", api_key="SECRET", base_url="https://h/v1",
                                      prompt="Q", response_model=MODEL, return_debug=True, params={"temperature": 0}, **kwargs), sent

    def test_debug_lists_every_call_with_usage_and_request(self):
        (out, _, debug), sent = self.run_with([reply('{"wrong": 1}', 10, 5), reply('{"answer": "A"}', 20, 2, cached=8)])
        self.assertEqual(out, {"answer": "A"})
        self.assertEqual(len(debug["calls"]), 2)  # the correction turn was billed too
        self.assertEqual(debug["usage"], {"calls": 2, "prompt_tokens": 30, "completion_tokens": 7, "total_tokens": 37,
                                          "cached_tokens": 8, "model": "gpt-x-2026"})
        request = debug["calls"][1]["request"]
        self.assertEqual(request["messages"], sent[1]["messages"])
        self.assertEqual(request["response_format"], sent[1]["response_format"])
        self.assertEqual(request["temperature"], 0)
        self.assertNotIn("SECRET", json.dumps(debug["calls"]))
        self.assertNotIn("api_base", request)

    def test_a_failed_call_carries_the_calls_it_made(self):
        with self.assertRaises(llm_structured.StructuredOutputError) as caught:
            self.run_with([reply('{"wrong": 1}'), reply('{"wrong": 2}')])
        self.assertEqual(len(caught.exception.llm_calls), 2)


def job(fields=None):
    return {"id": "llm:r", "config": {"prompt": "Read {text}", "input_mapping": {"text": "text"},
            "output_schema": {"return_shape": "single", "fields": fields or [{"key": "answer", "display": "answer", "type": "str"}]},
            "settings": {"run_max_retries": 1}}}


class AdapterTest(unittest.TestCase):
    def test_rows_report_usage_including_failed_attempts(self):
        attempts = {}

        def invoke(**kwargs):
            prompt = kwargs["prompt"]
            attempts[prompt] = attempts.get(prompt, 0) + 1
            if prompt == "Read b" and attempts[prompt] == 1:
                error = RuntimeError("bad reply")
                error.llm_calls = [call(7, 7)]
                raise error
            return {"answer": "x"}, False, {"calls": [call(10, 5)]}

        recorded = {}
        out = execute_llm_job(job(), {"headers": ["text"], "rows": [["a"], ["b"]]},
                              {"provider": "openai", "model": "m", "api_key": "k"}, None, threading.Event(), invoke=invoke,
                              call_callback=lambda index, calls: recorded.setdefault(index, calls))
        rows = {row["input_row_index"]: row for row in out["usage"]["rows"]}
        self.assertEqual(rows[0]["total_tokens"], 15)
        self.assertEqual((rows[1]["calls"], rows[1]["total_tokens"]), (2, 29))
        self.assertEqual(out["usage"]["total"]["total_tokens"], 44)
        self.assertEqual(len(recorded[1]), 2)

    def test_invokes_without_debug_still_work(self):
        out = execute_llm_job(job(), {"headers": ["text"], "rows": [["a"]]}, {"provider": "openai", "model": "m", "api_key": "k"},
                              None, threading.Event(), invoke=lambda **kwargs: ({"answer": "x"}, False, {}))
        self.assertEqual(out["errors"], [])
        self.assertEqual(out["usage"]["total"]["calls"], 0)


class PipelineRunnerUsageTest(unittest.TestCase):
    def test_status_and_calls_report_usage(self):
        def invoke(**kwargs):
            return {"answer": "x"}, False, {"calls": [{**call(10, 5), "request": {"model": "m", "messages": [{"role": "user", "content": kwargs["prompt"]}]}}]}

        def adapter(job, table, credential, session_id, cancel_event, **kwargs):
            return execute_llm_job(job, table, credential, session_id, cancel_event, invoke=invoke, **kwargs)

        canvas = {"nodes": [
            {"type": "dataset", "nodeId": "raw", "name": "raw", "datasetContent": {"headers": ["text"], "columnTypes": ["text"], "rows": [["a"], ["b"]]}},
            {"type": "prompt", "nodeId": "p", "name": "p", "text": "Read {text}", "outputFormat": {"returnShape": "single", "fields": [{"key": "answer", "type": "str"}]}},
            {"type": "run", "nodeId": "r", "runName": "r", "runInputToColumn": {"text": "text"}, "runCredentialId": "cred"},
        ], "connections": [{"fromId": "p", "toId": "r", "type": "prompt-to-run"}, {"type": "data", "fromId": "raw", "fromPort": "result", "toId": "r"}]}
        route = [{"type": "dataset", "dataset_node_id": "raw"}, {"type": "prompt", "prompt_node_id": "p", "run_node_id": "r"}]
        with tempfile.TemporaryDirectory() as root:
            runner = PipelineRunner(Path(root), credential_resolver=lambda cid: {"id": cid, "model": "m", "provider": "openai", "api_key": "SECRET"},
                                    settings_loader=lambda: {"run_max_tokens": 1024, "run_max_retries": 0, "run_concurrency": 1},
                                    llm_adapter=adapter)
            started = runner.start(project_id="proj", canvas_state=canvas, route=route, input_dataset_ids=["raw"])
            deadline = time.time() + 15
            while time.time() < deadline and runner.status("proj", started["run_id"])["status"] not in ("succeeded", "failed"):
                time.sleep(0.02)
            status = runner.status("proj", started["run_id"])
            self.assertEqual(status["status"], "succeeded")
            self.assertEqual(status["usage"]["total_tokens"], 30)
            job_state = status["jobs"][0]
            self.assertEqual((job_state["usage"]["calls"], len(job_state["row_usage"])), (2, 2))
            calls = runner.calls("proj", started["run_id"])
            self.assertEqual(calls["usage"]["total_tokens"], 30)
            prompts = sorted(row["calls"][0]["request"]["messages"][0]["content"] for row in calls["jobs"][0]["rows"])
            self.assertEqual(prompts, ["Read a", "Read b"])
            with mock.patch.object(main, "_get_pipeline_runner", return_value=runner):
                self.assertEqual(main.get_pipeline_run_calls(started["run_id"], "proj")["usage"], calls["usage"])
                with self.assertRaises(main.HTTPException):
                    main.get_pipeline_run_calls(started["run_id"], "proj", job_id="llm:nope")
            light = runner.calls("proj", started["run_id"], include_requests=False)
            self.assertNotIn("request", light["jobs"][0]["rows"][0]["calls"][0])
            self.assertNotIn("SECRET", json.dumps(calls))


class DirectRunUsageTest(unittest.TestCase):
    def test_run_result_and_requests_endpoint(self):
        def fake_run_structured(**kwargs):
            return {"answer": "x"}, False, {"calls": [{**call(10, 5), "request": {"model": "m", "messages": [{"role": "user", "content": kwargs["prompt"]}]}}]}

        cred = {"id": "cred", "model": "gpt-x", "provider": "openai", "api_key": "k"}
        run_id = "00000000-0000-4000-8000-000000000123"
        with tempfile.TemporaryDirectory() as root:
            with main._run_jobs_lock:
                main._run_jobs[run_id] = {"status": "running"}
                main._touch_run_activity(run_id)
            with mock.patch.object(main, "RUN_REQUESTS_DIR", Path(root)), \
                    mock.patch.object(main, "_load_credentials", return_value=[cred]), \
                    mock.patch.object(main, "_load_settings", return_value=dict(main.DEFAULT_SETTINGS)), \
                    mock.patch.object(main, "_credential_for_task", side_effect=lambda c, role: c), \
                    mock.patch.object(main, "llm_run_structured", side_effect=fake_run_structured), \
                    mock.patch.object(main, "_persist_run_jobs"), mock.patch.object(main, "_safe_print"):
                main._do_run_work(run_id, "cred", ["p1", "p2"], {"fields": [{"key": "answer", "type": "str"}]}, None, {})
                result = main.get_run_result(run_id)
                requests = main.get_run_requests(run_id)
                light = main.get_run_requests(run_id, include_requests=False)
        self.assertEqual(result["usage"]["total_tokens"], 30)
        self.assertEqual([row["input_row_index"] for row in result["row_usage"]], [0, 1])
        self.assertEqual([row["calls"][0]["request"]["messages"][0]["content"] for row in requests["rows"]], ["p1", "p2"])
        self.assertEqual(requests["usage"]["calls"], 2)
        self.assertNotIn("request", light["rows"][0]["calls"][0])


if __name__ == "__main__":
    unittest.main()
