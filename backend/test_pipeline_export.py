"""Focused regression tests for the standalone Python pipeline archive."""

from __future__ import annotations

import io
import json
import os
import shutil
import subprocess
import sys
from types import ModuleType, SimpleNamespace
import unittest
import uuid
import zipfile
from pathlib import Path
from unittest.mock import Mock, patch

from backend.pipeline_export import PipelineExportError, build_pipeline_archive


def _canvas_state() -> dict:
    return {
        "version": 3,
        "nodes": [
            {
                "type": "dataset",
                "nodeId": "dataset-raw",
                "name": "Raw input",
                "datasetContent": {
                    "headers": ["text", "figure"],
                    "columnTypes": ["text", "image"],
                    "rows": [["private row that must not be exported", {"kind": "images", "assetIds": ["secret"]}]],
                },
            },
            {
                "type": "process",
                "nodeId": "process-clean",
                "name": "Clean rows",
                "activeMode": "row",
                "code": "def process(row):\n    row['text'] = str(row['text']).strip()\n    return row\n",
            },
            {
                "type": "prompt",
                "nodeId": "prompt-original",
                "name": "Original prompt",
                "text": "Original content {text}",
                "outputFormat": {
                    "returnShape": "single",
                    "fields": [{"key": "answer", "type": "str"}],
                },
            },
            {
                "type": "prompt",
                "nodeId": "prompt-duplicate",
                "name": "Edited duplicate",
                "text": "Edited duplicate content {text}",
                "outputFormat": {
                    "returnShape": "single",
                    "fields": [{"key": "answer", "type": "str", "description": "Final answer"}],
                },
            },
            {
                "type": "run",
                "nodeId": "run-duplicate",
                "runName": "Run A1",
                "runCredentialId": "credential-1",
                "runInputToColumn": json.dumps({"text": "text"}),
                "runResults": json.dumps([{"output": {"answer": "private cached result"}}]),
            },
        ],
        "connections": [
            {"fromId": "dataset-raw", "fromPort": "result", "toId": "process-clean", "type": "data", "alias": "df"},
            {"fromId": "prompt-duplicate", "toId": "run-duplicate", "type": "prompt-to-run"},
            {"fromId": "process-clean", "fromPort": "result", "toId": "run-duplicate", "type": "data"},
        ],
    }


def _selected_route() -> list[dict]:
    return [
        {"type": "dataset", "dataset_node_id": "dataset-raw"},
        {"type": "process", "process_node_id": "process-clean"},
        {"type": "prompt", "prompt_node_id": "prompt-duplicate", "run_node_id": "run-duplicate"},
    ]


def _run_reads_raw(state: dict) -> list[dict]:
    """The Run reads the starting Dataset itself, whose columns are known; returns that route."""
    next(edge for edge in state["connections"] if edge["type"] == "data" and edge["toId"] == "run-duplicate")["fromId"] = "dataset-raw"
    return [_selected_route()[0], _selected_route()[-1]]


class PipelineExportTests(unittest.TestCase):
    def build(self, state: dict | None = None, route: list[dict] | None = None) -> tuple[str, bytes]:
        return build_pipeline_archive(
            canvas_state=state or _canvas_state(),
            route=route or _selected_route(),
            name="Research Pipeline",
            credentials=[
                {
                    "id": "credential-1",
                    "provider": "openrouter",
                    "model": "openai/gpt-4.1-mini",
                    "base_url": "",
                    "api_key": "must-never-be-exported",
                }
            ],
            default_credential_id="",
            run_max_tokens=4096,
            run_concurrency=3,
            author_name='Ada "AJ" Lovelace',
            generated_at="2026-09-23T17:00:00Z",
        )

    def test_archive_is_code_only_deterministic_and_compilable(self):
        filename, archive = self.build()
        self.assertEqual(filename, "research-pipeline.zip")
        self.assertEqual(archive, self.build()[1])

        with zipfile.ZipFile(io.BytesIO(archive)) as bundle:
            names = set(bundle.namelist())
            required = {
                "research-pipeline/main.py",
                "research-pipeline/pipeline.json",
                "research-pipeline/DATA.md",
                "research-pipeline/README.md",
                "research-pipeline/requirements.txt",
                "research-pipeline/.env.example",
                "research-pipeline/processor/__init__.py",
                "research-pipeline/prompt/__init__.py",
                "research-pipeline/engine/__init__.py",
                "research-pipeline/engine/base.py",
                "research-pipeline/engine/litellm_engine.py",
                "research-pipeline/engine/openrouter_engine.py",
            }
            self.assertTrue(required.issubset(names))
            self.assertFalse(any("/data/" in name for name in names))
            combined = b"\n".join(bundle.read(name) for name in names)
            self.assertNotIn(b"private row", combined)
            self.assertNotIn(b"private cached result", combined)
            self.assertNotIn(b"must-never-be-exported", combined)
            self.assertNotIn(b"openai/gpt-4.1-mini", combined)
            self.assertIn(b"Edited duplicate content", combined)
            self.assertNotIn(b"Original content", combined)
            self.assertIn(b'Ada "AJ" Lovelace', combined)
            self.assertIn(b"AnnoBio", combined)
            manifest = json.loads(bundle.read("research-pipeline/pipeline.json"))
            self.assertEqual(manifest["authors"]["workflow"], 'Ada "AJ" Lovelace')
            self.assertEqual(manifest["generated_at"], "2026-09-23T17:00:00Z")

            for name in names:
                if name.endswith(".py"):
                    compile(bundle.read(name), name, "exec")

            test_root = Path(__file__).parent / f".pipeline-export-test-{uuid.uuid4().hex}"
            project_root = test_root / "research-pipeline"
            try:
                for member in names:
                    target = test_root / Path(member)
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(bundle.read(member))
                completed = subprocess.run(
                    [sys.executable, "main.py", "--help"],
                    cwd=project_root,
                    capture_output=True,
                    text=True,
                    timeout=20,
                    check=False,
                )
                self.assertEqual(completed.returncode, 0, completed.stderr)
                self.assertIn("--engine", completed.stdout)
                smoke_script = """
from pathlib import Path
import pandas as pd
from engine.base import BaseEngine, parse_structured_content
from prompt import prompt_01_edited_duplicate as prompt_step

class FakeEngine(BaseEngine):
    def complete(self, *, content, output_schema, model_config):
        assert "Edited duplicate content hello" in content
        return {"answer": "ok"}

result = prompt_step.run(
    pd.DataFrame([{"text": "hello", "figure": ""}]),
    FakeEngine(),
    input_root=Path.cwd(),
    concurrency=1,
)
assert result.to_dict(orient="records")[0]["Output: answer"] == "ok"
try:
    parse_structured_content({"wrong": "value"}, prompt_step.OUTPUT_SCHEMA)
except ValueError as exc:
    assert "unexpected fields" in str(exc)
else:
    raise AssertionError("Invalid structured output was accepted")
"""
                smoke = subprocess.run(
                    [sys.executable, "-c", smoke_script],
                    cwd=project_root,
                    capture_output=True,
                    text=True,
                    timeout=20,
                    check=False,
                )
                self.assertEqual(smoke.returncode, 0, smoke.stderr)
            finally:
                shutil.rmtree(test_root, ignore_errors=True)

    def test_same_name_input_mapping_is_inferred_for_legacy_runs(self):
        state = _canvas_state()
        route = _run_reads_raw(state)
        run = next(node for node in state["nodes"] if node.get("nodeId") == "run-duplicate")
        run["runInputToColumn"] = "{}"
        filename, archive = self.build(state, route)
        self.assertEqual(filename, "research-pipeline.zip")
        with zipfile.ZipFile(io.BytesIO(archive)) as bundle:
            manifest = json.loads(bundle.read("research-pipeline/pipeline.json"))
        prompt_step = next(step for step in manifest["route"] if step["type"] == "prompt")
        self.assertEqual(prompt_step["input_mapping"], {"text": "text"})

    def test_exported_litellm_engine_routes_models_by_provider(self):
        _, archive = self.build()
        with zipfile.ZipFile(io.BytesIO(archive)) as bundle:
            base_source = bundle.read("research-pipeline/engine/base.py")
            engine_source = bundle.read("research-pipeline/engine/litellm_engine.py")
        package = ModuleType("exported_engine")
        package.__path__ = []
        base = ModuleType("exported_engine.base")
        engine = ModuleType("exported_engine.litellm_engine")
        base.__package__ = engine.__package__ = "exported_engine"
        litellm = ModuleType("litellm")
        litellm.completion = Mock(return_value=SimpleNamespace(choices=[
            SimpleNamespace(message=SimpleNamespace(content='{"answer": "ok"}')),
        ]))
        cases = [
            ("google", "gemini-2.5-flash", {}, "gemini/gemini-2.5-flash"),
            ("gemini", "gemini-2.5-flash", {}, "gemini/gemini-2.5-flash"),
            ("google", "gemini/gemini-2.5-flash", {}, "gemini/gemini-2.5-flash"),
            ("anthropic", "claude-sonnet-4-5", {}, "anthropic/claude-sonnet-4-5"),
            ("deepseek", "deepseek-chat", {}, "deepseek/deepseek-chat"),
            ("bedrock", "us.anthropic.claude-sonnet-4-5-v1:0", {}, "bedrock/us.anthropic.claude-sonnet-4-5-v1:0"),
            ("amazon-bedrock", "us.anthropic.claude-sonnet-4-5-v1:0", {}, "bedrock/us.anthropic.claude-sonnet-4-5-v1:0"),
            ("openrouter", "anthropic/claude-sonnet-4.5", {}, "openrouter/anthropic/claude-sonnet-4.5"),
            ("openrouter", "openrouter/anthropic/claude-sonnet-4.5", {}, "openrouter/anthropic/claude-sonnet-4.5"),
            ("openai", "gpt-4.1-mini", {}, "gpt-4.1-mini"),
            ("", "custom/model", {}, "custom/model"),
            ("google", "gemini-2.5-flash", {"ANNOBIO_MODEL": "gemini-2.5-pro"}, "gemini/gemini-2.5-pro"),
            ("google", "gemini-2.5-flash", {"ANNOBIO_MODEL": "openai/gpt-4.1-mini"}, "openai/gpt-4.1-mini"),
        ]
        with patch.dict(sys.modules, {"exported_engine": package, "exported_engine.base": base,
                                     "exported_engine.litellm_engine": engine, "litellm": litellm}):
            exec(base_source, base.__dict__)
            exec(engine_source, engine.__dict__)
            for provider, model, environment, expected in cases:
                with self.subTest(provider=provider, model=model, environment=environment), \
                     patch.dict(os.environ, environment, clear=True):
                    output = engine.LiteLLMEngine().complete(content="Read this.",
                        output_schema={"fields": [{"key": "answer", "type": "str"}]},
                        model_config={"provider": provider, "model": model})
                    self.assertEqual(output, {"answer": "ok"})
                    self.assertEqual(litellm.completion.call_args.kwargs["model"], expected)

    def test_exported_litellm_engine_follows_the_nodes_structured_mode(self):
        _, archive = self.build()
        with zipfile.ZipFile(io.BytesIO(archive)) as bundle:
            base_source = bundle.read("research-pipeline/engine/base.py")
            engine_source = bundle.read("research-pipeline/engine/litellm_engine.py")
        package = ModuleType("exported_engine")
        package.__path__ = []
        base = ModuleType("exported_engine.base")
        engine = ModuleType("exported_engine.litellm_engine")
        base.__package__ = engine.__package__ = "exported_engine"
        litellm = ModuleType("litellm")
        litellm.completion = Mock(return_value=SimpleNamespace(choices=[
            SimpleNamespace(message=SimpleNamespace(content='```json\n{"answer": "ok"}\n```')),
        ]))
        schema = {"fields": [{"key": "answer", "type": "str"}]}
        with patch.dict(sys.modules, {"exported_engine": package, "exported_engine.base": base,
                                     "exported_engine.litellm_engine": engine, "litellm": litellm}):
            exec(base_source, base.__dict__)
            exec(engine_source, engine.__dict__)
            config = {"provider": "openai", "model": "gpt-4o-mini", "structured_mode": "text"}
            litellm.completion.return_value = SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content="plain reply"))])
            with patch.dict(os.environ, {}, clear=True):
                output = engine.LiteLLMEngine().complete(content="Read this.", output_schema=schema, model_config=config)
            self.assertEqual(output, {"answer": "plain reply"})
            sent = litellm.completion.call_args.kwargs
            self.assertNotIn("response_format", sent)
            self.assertEqual(sent["messages"], [{"role": "user", "content": "Read this."}])
            # a system prompt goes first, as its own system message
            with patch.dict(os.environ, {}, clear=True):
                engine.LiteLLMEngine().complete(content="Read this.", output_schema=schema,
                                                model_config={**config, "system_prompt": "You are a curator."})
            self.assertEqual(litellm.completion.call_args.kwargs["messages"],
                             [{"role": "system", "content": "You are a curator."}, {"role": "user", "content": "Read this."}])
            litellm.completion.return_value = SimpleNamespace(choices=[
                SimpleNamespace(message=SimpleNamespace(content='```json\n{"answer": "ok"}\n```'))])
            for mode, expected_format in ((None, "json_schema"), ("json_schema", "json_schema"),
                                          ("json_object", "json_object"), ("prompt", None)):
                with self.subTest(mode=mode), patch.dict(os.environ, {}, clear=True):
                    config = {"provider": "openai", "model": "gpt-4o-mini", **({"structured_mode": mode} if mode else {})}
                    output = engine.LiteLLMEngine().complete(content="Read this.", output_schema=schema, model_config=config)
                    self.assertEqual(output, {"answer": "ok"})
                    sent = litellm.completion.call_args.kwargs
                    self.assertEqual(sent.get("response_format", {}).get("type") if expected_format else sent.get("response_format"),
                                     expected_format)
                    text = sent["messages"][0]["content"]
                    self.assertEqual(text.startswith("Read this.") and len(text) > len("Read this."), mode in ("json_object", "prompt"))

    def test_legacy_row_processor_exports_as_a_dataframe_processor(self):
        _, archive = self.build()
        with zipfile.ZipFile(io.BytesIO(archive)) as bundle:
            manifest = json.loads(bundle.read("research-pipeline/pipeline.json"))
            process_step = next(step for step in manifest["route"] if step["type"] == "process")
            source = bundle.read(f"research-pipeline/{process_step['source']}").decode("utf-8")
            main = bundle.read("research-pipeline/main.py").decode("utf-8")
        self.assertEqual(process_step["mode"], "df")
        self.assertIn("def _annobio_legacy_row_process(row)", source)
        self.assertIn("def process(df):", source)
        self.assertNotIn("run_row_processor", main)
        namespace: dict[str, object] = {}
        exec(source, namespace)
        import pandas as pd
        result = namespace["process"](pd.DataFrame([{"text": "  keep  "}]))
        self.assertEqual(result.to_dict(orient="records"), [{"text": "keep"}])

    def test_exported_route_reads_its_named_process_branch(self):
        state = _canvas_state()
        process = next(node for node in state["nodes"] if node.get("nodeId") == "process-clean")
        process["dfCode"] = (
            "def process(df):\n"
            "    return {'accepted': df, 'needs_review': df.iloc[0:0]}\n"
        )
        process.pop("code", None)
        next(edge for edge in state["connections"] if edge["toId"] == "run-duplicate" and edge["type"] == "data")["fromPort"] = "accepted"
        _, archive = self.build(state)
        with zipfile.ZipFile(io.BytesIO(archive)) as bundle:
            manifest = json.loads(bundle.read("research-pipeline/pipeline.json"))
            main = bundle.read("research-pipeline/main.py").decode("utf-8")
        steps = manifest["graph"]["steps"]
        process_step = next(step for step in steps if step["type"] == "process")
        prompt_step = next(step for step in steps if step["type"] == "prompt")
        self.assertEqual([output["branch"] for output in process_step["outputs"]], ["accepted", "needs_review"])
        self.assertEqual(prompt_step["input"], "output:process:process-clean:accepted")
        self.assertIn("branch(result, 'accepted'", main)
        # The branch nobody reads is still an output of the exported project, named after it.
        self.assertIn({"id": "output:process:process-clean:needs_review", "name": "needs_review"}, manifest["graph"]["terminal_datasets"])

    def test_unmapped_input_explains_how_to_fix_the_selected_run(self):
        state = _canvas_state()
        route = _run_reads_raw(state)
        prompt = next(node for node in state["nodes"] if node.get("nodeId") == "prompt-duplicate")
        prompt["text"] = "Answer {question}"
        run = next(node for node in state["nodes"] if node.get("nodeId") == "run-duplicate")
        run["runInputToColumn"] = "{}"
        with self.assertRaisesRegex(PipelineExportError, 'Open "Run A1" and map each input'):
            self.build(state, route)

    def test_implicit_mapping_does_not_guess_between_case_collisions(self):
        state = _canvas_state()
        route = _run_reads_raw(state)
        dataset = next(node for node in state["nodes"] if node.get("nodeId") == "dataset-raw")
        dataset["datasetContent"] = {"headers": ["Question", "question"], "columnTypes": ["text", "text"], "rows": [["first", "second"]]}
        prompt = next(node for node in state["nodes"] if node.get("nodeId") == "prompt-duplicate")
        prompt["text"] = "Answer {QUESTION}"
        run = next(node for node in state["nodes"] if node.get("nodeId") == "run-duplicate")
        run["runInputToColumn"] = "{}"
        with self.assertRaisesRegex(PipelineExportError, 'Open "Run A1" and map each input'):
            self.build(state, route)

    def test_duplicate_dataset_columns_are_rejected(self):
        state = _canvas_state()
        dataset = next(node for node in state["nodes"] if node.get("nodeId") == "dataset-raw")
        dataset["datasetContent"]["headers"] = ["text", "text"]
        dataset["datasetContent"]["columnTypes"] = ["text", "text"]
        with self.assertRaisesRegex(PipelineExportError, "contains duplicate columns: text"):
            self.build(state)


    def test_empty_generated_branch_exports_and_validates_only_when_data_arrives(self):
        import pandas as pd
        from backend.pipeline_export_dag import build_dag_pipeline_archive

        # Exercise both archive builders. The Run reads a Process output, whose columns are only
        # known when it runs, and its mapping is left to be resolved against the actual data.
        for graph in (False, True):
            for headers in ([], ["other"]):
                with self.subTest(graph=graph, headers=headers):
                    state = _canvas_state()
                    run = next(node for node in state["nodes"] if node.get("nodeId") == "run-duplicate")
                    run["runInputToColumn"] = "{}"
                    if graph:
                        _, archive = build_dag_pipeline_archive(canvas_state=state, route=_selected_route(), name="Research Pipeline")
                    else:
                        _, archive = self.build(state)
                    with zipfile.ZipFile(io.BytesIO(archive)) as bundle:
                        manifest = json.loads(bundle.read("research-pipeline/pipeline.json"))
                        steps = manifest["graph"]["steps"] if graph else manifest["route"]
                        prompt = next(step for step in steps if step["type"] == "prompt")
                        namespace = {}
                        exec(bundle.read("research-pipeline/engine/base.py"), namespace)
                        for member in bundle.namelist():
                            if member.endswith(".py"):
                                compile(bundle.read(member), member, "exec")

                    engine = Mock()
                    engine.complete.return_value = {"answer": "ok"}
                    args = dict(
                        engine=engine, prompt_name=prompt["name"],
                        prompt="Answer {text}", input_mapping=prompt["input_mapping"],
                        input_types=prompt["input_types"], output_schema=prompt["output_schema"],
                        model_config={}, input_root=Path.cwd(), concurrency=1,
                    )
                    execute = namespace["run_prompt_step"]
                    result = execute(pd.DataFrame(columns=headers), **args)
                    self.assertEqual(len(result), 0)
                    self.assertIn("Output: answer", result.columns)
                    engine.complete.assert_not_called()

                    result = execute(pd.DataFrame([{"text": "hello"}]), **args)
                    self.assertEqual(result.iloc[0]["Output: answer"], "ok")
                    self.assertEqual(engine.complete.call_args.kwargs["content"], "Answer hello")
                    # text mode sends the prompt as written; other modes trim its ends
                    execute(pd.DataFrame([{"text": "hello"}]), **{**args, "prompt": "Answer {text}\n\n===\n\n"})
                    self.assertEqual(engine.complete.call_args.kwargs["content"], "Answer hello\n\n===")
                    execute(pd.DataFrame([{"text": "hello"}]), **{**args, "prompt": "Answer {text}\n\n===\n\n",
                                                                  "model_config": {"structured_mode": "text"}})
                    self.assertEqual(engine.complete.call_args.kwargs["content"], "Answer hello\n\n===\n\n")
                    engine.reset_mock()
                    for bad_frame in (
                        pd.DataFrame([{"other": "hello"}]),
                        pd.DataFrame([{"Text": "first", "TEXT": "second"}]),
                        pd.DataFrame(index=[0]),
                    ):
                        with self.assertRaisesRegex(ValueError, "has data but needs input mappings"):
                            execute(bad_frame, **args)
                    engine.complete.assert_not_called()
                    with self.assertRaisesRegex(ValueError, "maps inputs to missing columns"):
                        execute(pd.DataFrame([{"other": "hello"}]), **{**args, "input_mapping": {"text": "text"}})
                    engine.complete.assert_not_called()

    def test_empty_branch_preserves_explicit_mapping(self):
        state = _canvas_state()
        run = next(node for node in state["nodes"] if node.get("nodeId") == "run-duplicate")
        run["runInputToColumn"] = json.dumps({"text": "custom_column"})
        _, archive = self.build(state)
        with zipfile.ZipFile(io.BytesIO(archive)) as bundle:
            manifest = json.loads(bundle.read("research-pipeline/pipeline.json"))
        prompt = next(step for step in manifest["route"] if step["type"] == "prompt")
        self.assertEqual(prompt["input_mapping"], {"text": "custom_column"})

    def test_empty_source_dataset_still_requires_valid_mapping(self):
        state = _canvas_state()
        run = next(node for node in state["nodes"] if node.get("nodeId") == "run-duplicate")
        run["runInputToColumn"] = '{"text": "missing"}'
        route = _run_reads_raw(state)
        dataset = next(node for node in state["nodes"] if node.get("nodeId") == "dataset-raw")
        dataset["datasetContent"]["rows"] = []
        with self.assertRaisesRegex(PipelineExportError, "maps inputs to missing columns"):
            build_pipeline_archive(canvas_state=state, route=route, name="Source")


    def test_branched_graph_exports_multi_input_process_and_terminal_workbook(self):
        state = {
            "version": 3,
            "nodes": [
                {"type": "dataset", "nodeId": "raw", "name": "Raw", "datasetContent": {"headers": ["text"], "columnTypes": ["text"]}},
                {"type": "process", "nodeId": "split", "name": "Split", "dfCode": "def process(df):\n    return {'left': df, 'right': df}\n"},
                {"type": "process", "nodeId": "combine", "name": "Combine", "dfCode": "def process(df):\n    return df\n"},
                {"type": "prompt", "nodeId": "prompt", "name": "Answer", "text": "Answer {text}", "outputFormat": {"returnShape": "single", "fields": [{"key": "answer", "type": "str"}]}},
                {"type": "run", "nodeId": "run", "runName": "Answer run", "runInputToColumn": json.dumps({"text": "text"})},
            ],
            "connections": [
                {"fromId": "raw", "fromPort": "result", "toId": "split", "type": "data", "alias": "df"},
                {"fromId": "split", "fromPort": "left", "toId": "combine", "type": "data", "alias": "df_left"},
                {"fromId": "split", "fromPort": "right", "toId": "combine", "type": "data", "alias": "df"},
                {"fromId": "prompt", "toId": "run", "type": "prompt-to-run"},
                {"fromId": "combine", "fromPort": "result", "toId": "run", "type": "data"},
            ],
        }
        route = [
            {"type": "dataset", "dataset_node_id": "raw"},
            {"type": "process", "process_node_id": "split"},
            {"type": "process", "process_node_id": "combine"},
            {"type": "prompt", "prompt_node_id": "prompt", "run_node_id": "run"},
        ]
        _, archive = build_pipeline_archive(
            canvas_state=state, route=route, name="Branched", credentials=[], author_name="Ada", generated_at="2026-09-24T00:00:00Z",
        )
        with zipfile.ZipFile(io.BytesIO(archive)) as bundle:
            main = bundle.read("branched/main.py").decode("utf-8")
            manifest = json.loads(bundle.read("branched/pipeline.json"))
            self.assertIn("run_process(frames['output:process:split:right'], {'df_left': frames['output:process:split:left'], "
                          "'df': frames['output:process:split:right']}", main)
            # Another input is the parameter named after its alias, or a global for older code.
            runner = main[main.index("def run_process("):main.index("def branch(")]
            namespace = {}
            exec("import inspect\nfrom typing import Any, Callable\nimport pandas as pd\n" + runner, namespace)
            exec("def with_parameter(df, df_left):\n    return df_left\n"
                 "def with_global(df):\n    return df_left\n", namespace)
            left, right = namespace["pd"].DataFrame({"text": ["left"]}), namespace["pd"].DataFrame({"text": ["right"]})
            for process in (namespace["with_parameter"], namespace["with_global"]):
                outputs = namespace["run_process"](right, {"df_left": left, "df": right}, process, "Combine")
                self.assertEqual(outputs["result"]["text"].tolist(), ["left"])
            self.assertIn("branch(result, 'left'", main)
            self.assertIn("REQUIRED_INPUT_COLUMNS = ['text']", main)
            self.assertIn("frames: dict[str, pd.DataFrame] = {}", main)
            self.assertIn("'id': 'raw'", main)
            # Outputs are named after the step that makes them; here the Prompt.
            self.assertEqual(manifest["graph"]["terminal_datasets"], [{"id": "output:llm:run:result", "name": "Answer"}])
            for member in bundle.namelist():
                if member.endswith(".py"):
                    compile(bundle.read(member), member, "exec")


if __name__ == "__main__":
    unittest.main()
