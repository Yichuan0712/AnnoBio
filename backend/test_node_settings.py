"""Node settings (NODE_SETTINGS_DESIGN_CN.md): runs read only the node, new nodes are prefilled, older
projects are migrated once, and a Generate without a model does not run."""
from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

os.environ.setdefault("LITELLM_LOCAL_MODEL_COST_MAP", "True")
sys.path.insert(0, str(Path(__file__).resolve().parent))

import main  # noqa: E402
import node_settings  # noqa: E402
import project_store  # noqa: E402
from pipeline_runner import PipelineCompileFailure, PipelineRunner  # noqa: E402

LEGACY = {**main.DEFAULT_SETTINGS, "run_max_tokens": 4000, "run_max_retries": 1, "run_concurrency": 6,
          "default_run_credential_id": "cred", "default_review_credential_id": "rev", "default_review_method": "gepa",
          "review_max_tokens": 9000, "gepa_max_iterations": 30,
          "model_settings": {"cred": {"run_max_tokens": 2048, "run_concurrency": 3, "run_params": {"temperature": 0.3}}}}


def canvas(run=None, score=None, **extra):
    nodes = [
        {"type": "dataset", "nodeId": "raw", "name": "raw", "datasetContent": {"headers": ["text"], "columnTypes": ["text"], "rows": [["a"]]}},
        {"type": "prompt", "nodeId": "p", "name": "p", "text": "Read {text}", "outputFormat": {"returnShape": "single", "fields": [{"key": "answer", "type": "str"}]}},
        {"type": "run", "nodeId": "r", "runName": "Gen", "runInputToColumn": {"text": "text"}, **(run or {})},
    ]
    if score is not None:
        nodes.append({"type": "score", "nodeId": "s", "scoreName": "Score", **score})
    return {"nodes": nodes, "connections": [{"fromId": "p", "toId": "r", "type": "prompt-to-run"},
                                            {"type": "data", "fromId": "raw", "fromPort": "result", "toId": "r"}], **extra}


class RuntimeTest(unittest.TestCase):
    def test_a_run_reads_only_the_node_and_built_in_values(self):
        out = node_settings.run_settings_for(LEGACY, "cred", {"run_params": {"seed": 1}})
        self.assertEqual((out["run_max_tokens"], out["run_max_retries"], out["run_params"]), (8192, 2, {"seed": 1}))
        self.assertEqual(out["run_concurrency"], 6)  # the one concurrency in Settings, for every model
        out = node_settings.run_settings_for(LEGACY, "other", {"run_max_tokens": 1000, "run_max_retries": 0, "run_concurrency": 2})
        self.assertEqual((out["run_max_tokens"], out["run_max_retries"], out["run_concurrency"], out["run_params"]), (1000, 0, 2, {}))

    def test_a_run_reads_the_nodes_structured_mode(self):
        self.assertIsNone(node_settings.run_settings_for(LEGACY, "cred", {})["run_structured_mode"])
        out = node_settings.run_settings_for(LEGACY, "cred", {"run_structured_mode": "prompt"})
        self.assertEqual(out["run_structured_mode"], "prompt")
        self.assertEqual(main._validate_settings_overrides({"run_structured_mode": "json_object"}, main.RUN_SETTINGS_OVERRIDE_KEYS),
                         {"run_structured_mode": "json_object"})
        self.assertEqual(main._validate_settings_overrides({"run_structured_mode": ""}, main.RUN_SETTINGS_OVERRIDE_KEYS), {})
        with self.assertRaises(ValueError):
            main._validate_settings_overrides({"run_structured_mode": "strict"}, main.RUN_SETTINGS_OVERRIDE_KEYS)

    def test_a_run_reads_the_nodes_system_prompt_as_written(self):
        self.assertIsNone(node_settings.run_settings_for(LEGACY, "cred", {})["run_system_prompt"])
        text = "  You are a curator.\n\n{not a placeholder}\n"
        self.assertEqual(node_settings.run_settings_for(LEGACY, "cred", {"run_system_prompt": text})["run_system_prompt"], text)
        self.assertEqual(main._validate_settings_overrides({"run_system_prompt": text}, main.RUN_SETTINGS_OVERRIDE_KEYS),
                         {"run_system_prompt": text})
        for blank in ("", "  \n"):
            self.assertEqual(main._validate_settings_overrides({"run_system_prompt": blank}, main.RUN_SETTINGS_OVERRIDE_KEYS), {})
        with self.assertRaises(ValueError):
            main._validate_settings_overrides({"run_system_prompt": 3}, main.RUN_SETTINGS_OVERRIDE_KEYS)
        self.assertEqual(node_settings.effective_run_summary({}, "cred", {"run_system_prompt": "S"})["run_system_prompt"], "S")

    def test_optimize_reads_only_the_optimize_node(self):
        out = node_settings.review_settings_for(LEGACY, {"gepa_max_iterations": 5})
        self.assertEqual((out["review_max_tokens"], out["gepa_max_iterations"]), (32768, 5))
        self.assertEqual(main._resolve_review_method_id("", LEGACY), "")
        self.assertEqual(main._resolve_review_method_id("ape", LEGACY), "ape")

    def test_a_pipeline_generate_without_a_model_is_refused(self):
        with tempfile.TemporaryDirectory() as root:
            runner = PipelineRunner(Path(root), credential_resolver=lambda cid: None, settings_loader=lambda: LEGACY)
            route = [{"type": "dataset", "dataset_node_id": "raw"}, {"type": "prompt", "prompt_node_id": "p", "run_node_id": "r"}]
            with self.assertRaises(PipelineCompileFailure) as missing:
                runner.start(project_id="proj", canvas_state=canvas(), route=route, input_dataset_ids=["raw"])
            self.assertEqual(missing.exception.diagnostics[0]["code"], "MISSING_MODEL")
            self.assertIn('Generate "Gen" has no model', missing.exception.diagnostics[0]["message"])
            with self.assertRaises(PipelineCompileFailure) as gone:
                runner.start(project_id="proj", canvas_state=canvas({"runCredentialId": "x", "runModel": "gpt-4o"}), route=route, input_dataset_ids=["raw"])
            self.assertEqual(gone.exception.diagnostics[0]["code"], "CREDENTIAL_NOT_FOUND")
            self.assertIn("gpt-4o", gone.exception.diagnostics[0]["message"])

    def test_pipeline_compile_uses_built_in_values_not_settings(self):
        with tempfile.TemporaryDirectory() as root:
            runner = PipelineRunner(Path(root), credential_resolver=lambda cid: None, settings_loader=lambda: LEGACY)
            route = [{"type": "dataset", "dataset_node_id": "raw"}, {"type": "prompt", "prompt_node_id": "p", "run_node_id": "r"}]
            spec = runner.compile(canvas_state=canvas({"runCredentialId": "cred"}), route=route, input_dataset_ids=["raw"])["spec"]
            settings = spec["jobs"][0]["config"]["settings"]
            self.assertEqual((settings["run_max_tokens"], settings["run_max_retries"]), (8192, 2))


class PrefillTest(unittest.TestCase):
    def test_new_generate_gets_defaults_and_temperature_0_seed_42_when_supported(self):
        out, notes = node_settings.prefill_run_settings(None, LEGACY, supported_params=["temperature", "top_p"], output_limit=None)
        self.assertEqual(out, {"run_max_tokens": 4000, "run_max_retries": 1, "run_params": {"temperature": 0}})
        self.assertEqual(notes, [])
        out, notes = node_settings.prefill_run_settings({"run_max_tokens": 100000}, LEGACY, supported_params=[], output_limit=16384)
        self.assertEqual((out["run_max_tokens"], out["run_params"]), (16384, {}))
        self.assertIn("16384", notes[0])

    def test_prefill_keeps_what_the_node_has_and_waits_for_a_model_for_params(self):
        out, _ = node_settings.prefill_run_settings({"run_params": {"top_p": 0.2}, "run_max_retries": 0}, LEGACY,
                                                    supported_params=["temperature", "seed"], output_limit=None)
        self.assertEqual(out, {"run_params": {"top_p": 0.2}, "run_max_retries": 0, "run_max_tokens": 4000})
        out, _ = node_settings.prefill_run_settings({}, LEGACY, supported_params=None, output_limit=None)
        self.assertNotIn("run_params", out)

    def test_new_optimize_node_gets_settings_defaults(self):
        out = node_settings.prefill_review_settings({"review_max_tokens": 1000}, LEGACY)
        self.assertEqual((out["review_max_tokens"], out["gepa_max_iterations"], out["copro_depth"]), (1000, 30, 3))

    def test_prefill_endpoint_detects_the_models_parameters(self):
        cred = {"id": "cred", "model": "gpt-4o-mini", "provider": "openai", "api_key": "test"}
        with mock.patch.object(main, "_load_credentials", return_value=[cred]), \
                mock.patch.object(main, "_load_settings", return_value=LEGACY):
            out = main.prefill_node_settings(main.NodePrefillRequest(type="run", credential_id="cred"))
        self.assertEqual(out["settings"]["run_params"], {"temperature": 0, "seed": 42})
        self.assertEqual(out["model"], "gpt-4o-mini")
        self.assertLessEqual(out["settings"]["run_max_tokens"], out["output_limit"] or 10 ** 9)

    def test_new_optimize_method_comes_from_settings_when_still_registered(self):
        with mock.patch.object(main, "_load_settings", return_value={**LEGACY, "default_review_method": "gepa"}):
            self.assertEqual(main.prefill_node_settings(main.NodePrefillRequest(type="score"))["method"], "gepa")
        with mock.patch.object(main, "_load_settings", return_value={**LEGACY, "default_review_method": "gone"}):
            self.assertEqual(main.prefill_node_settings(main.NodePrefillRequest(type="score"))["method"], "annobio_engine_v2")

    def test_api_saved_project_nodes_are_prefilled(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(project_store, "PROJECTS_DIR", Path(tmp)), \
                mock.patch.object(main, "_load_credentials", return_value=[]), \
                mock.patch.object(main, "_load_settings", return_value=LEGACY):
            pid = project_store.create_project(project_store.ProjectCreate(name="P"))["id"]
            state = canvas(score={}, nodeSettingsVersion=1)
            state["nodes"] += [{"type": "promptReview", "nodeId": "new"},
                               {"type": "promptReview", "nodeId": "ran", "reviewResult": "{}", "reviewSettings": {"review_max_tokens": 700}}]
            project_store.save_project(pid, project_store.ProjectSave(state=state))
            nodes = {n["nodeId"]: n for n in project_store.get_project(pid)["state"]["nodes"]}
            self.assertEqual(nodes["r"]["runSettings"], {"run_max_tokens": 4000, "run_max_retries": 1})
            # An Optimize not started gets Settings → Optimize; one that ran and the Evaluate are left alone.
            self.assertEqual((nodes["new"]["reviewSettings"]["gepa_max_iterations"], nodes["new"]["reviewMethodId"]), (30, "gepa"))
            self.assertEqual(nodes["ran"]["reviewSettings"], {"review_max_tokens": 700})
            self.assertNotIn("reviewSettings", nodes["s"])
            # Not marked: saved as it is (older states are migrated by the app when opened).
            project_store.save_project(pid, project_store.ProjectSave(state=canvas()))
            self.assertNotIn("runSettings", project_store.get_project(pid)["state"]["nodes"][2])


class MigrationTest(unittest.TestCase):
    def test_older_project_nodes_get_then_current_settings_and_explicit_values_stay(self):
        state = canvas({"runSettings": {"run_max_retries": 5}}, score={"reviewSettings": {"review_max_tokens": 500}})
        migrated, written = node_settings.migrate_state(state, LEGACY)
        run = migrated["nodes"][2]
        self.assertEqual(run["runCredentialId"], "cred")
        self.assertEqual(run["runSettings"], {"run_max_retries": 5, "run_max_tokens": 2048, "run_params": {"temperature": 0.3}})
        # The Evaluate holds no Optimize settings now: left as it was.
        self.assertEqual(migrated["nodes"][3], state["nodes"][3])
        self.assertEqual(migrated["nodeSettingsVersion"], 1)
        by_type = {item["type"]: item["values"] for item in written}
        self.assertEqual(by_type, {"run": {"model": "cred", "run_max_tokens": 2048, "run_params": {"temperature": 0.3}}})
        self.assertNotIn("nodeSettingsVersion", state)  # the input is not changed

    def test_a_migrated_state_is_left_alone(self):
        state = canvas(nodeSettingsVersion=1)
        migrated, written = node_settings.migrate_state(state, LEGACY)
        self.assertEqual((migrated, written), (state, []))

    def test_migrate_endpoint(self):
        with mock.patch.object(main, "_load_settings", return_value=LEGACY):
            out = main.migrate_node_settings(main.NodeMigrateRequest(state=canvas()))
        self.assertEqual(out["state"]["nodes"][2]["runSettings"]["run_max_tokens"], 2048)
        self.assertEqual(out["written"][0]["name"], "Gen")


if __name__ == "__main__":
    unittest.main()
