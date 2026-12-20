"""The run route travels with the project: the Pipeline panel's chosen and last-run routes in the canvas
state, the last API Pipeline run's route in project.json, both in the .yc export, and GET run-route
suggests what to pass to POST /api/pipeline/runs. Old projects and bundles behave as before."""
from __future__ import annotations

import asyncio
import io
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from fastapi import HTTPException, UploadFile

os.environ.setdefault("LITELLM_LOCAL_MODEL_COST_MAP", "True")
sys.path.insert(0, str(Path(__file__).resolve().parent))

import main  # noqa: E402
import project_store  # noqa: E402
from pipeline_runner import PipelineRunner  # noqa: E402

ROUTE = [{"type": "dataset", "dataset_node_id": "raw"}, {"type": "prompt", "prompt_node_id": "p", "run_node_id": "r"}]
OTHER = [{"type": "dataset", "dataset_node_id": "raw"}, {"type": "prompt", "prompt_node_id": "p2", "run_node_id": "r2"}]


def canvas(**extra):
    return {"nodes": [
        {"type": "dataset", "nodeId": "raw", "name": "raw", "datasetContent": {"headers": ["text"], "columnTypes": ["text"], "rows": [["a"]]}},
        {"type": "prompt", "nodeId": "p", "name": "p", "text": "Read {text}", "outputFormat": {"returnShape": "single", "fields": [{"key": "answer", "type": "str"}]}},
        {"type": "run", "nodeId": "r", "runName": "r", "runInputToColumn": {"text": "text"}, "runCredentialId": "cred"},
    ], "connections": [{"fromId": "p", "toId": "r", "type": "prompt-to-run"},
                       {"type": "data", "fromId": "raw", "fromPort": "result", "toId": "r"}], **extra}


class ProjectRouteTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.patch = mock.patch.object(project_store, "PROJECTS_DIR", Path(self.tmp.name))
        self.patch.start()
        self.project_id = project_store.create_project(project_store.ProjectCreate(name="Route"))["id"]

    def tearDown(self):
        self.patch.stop()
        self.tmp.cleanup()

    def roundtrip(self, project_id):
        bundle = project_store.export_yc(project_id).body
        return asyncio.run(project_store.import_yc(UploadFile(file=io.BytesIO(bundle), filename="r.yc")))["id"], json.loads(bundle)

    def test_routes_in_the_canvas_state_and_the_api_run_route_survive_export_and_import(self):
        key = '{"roots":["run:r"],"scopes":[]}'
        state = canvas(pipelineNames={key: "Main"},
                       pipelineRoutes={key: {"choices": {"step-1": "r"}, "route": ROUTE}},
                       pipelineLastRuns={key: {"route": OTHER, "input_dataset_ids": ["raw"], "runId": "rec-1",
                                               "at": 1_000, "targetNodeId": "r2"}})
        project_store.save_project(self.project_id, project_store.ProjectSave(state=state))
        self.assertTrue(project_store.record_pipeline_run_route(self.project_id, ROUTE, ["raw"], "a" * 32))
        imported, bundle = self.roundtrip(self.project_id)
        self.assertEqual(bundle["lastPipelineRun"]["route"], ROUTE)
        self.assertEqual(bundle["project"]["pipelineRoutes"][key]["route"], ROUTE)
        summary = project_store.get_run_route(imported)
        self.assertEqual(summary["pipelines"][0]["name"], "Main")
        self.assertEqual(summary["pipelines"][0]["route"], ROUTE)
        self.assertEqual(summary["pipelines"][0]["last_run"]["route"], OTHER)
        self.assertEqual(summary["last_pipeline_run"]["run_id"], "a" * 32)
        # The API run is newer than the panel run recorded at 1 s after the epoch.
        self.assertEqual(summary["suggested"], {"route": ROUTE, "input_dataset_ids": ["raw"]})

    def test_the_newest_last_run_is_suggested(self):
        key = "k"
        state = canvas(pipelineLastRuns={key: {"route": OTHER, "input_dataset_ids": ["raw"], "runId": "x",
                                               "at": int((time.time() + 60) * 1000), "targetNodeId": "r2"}})
        project_store.save_project(self.project_id, project_store.ProjectSave(state=state))
        project_store.record_pipeline_run_route(self.project_id, ROUTE, None, "b" * 32)
        self.assertEqual(project_store.get_run_route(self.project_id)["suggested"]["route"], OTHER)

    def test_only_chosen_route_is_suggested_when_nothing_ran(self):
        state = canvas(pipelineRoutes={"k": {"choices": {}, "route": ROUTE}})
        project_store.save_project(self.project_id, project_store.ProjectSave(state=state))
        self.assertEqual(project_store.get_run_route(self.project_id)["suggested"], {"route": ROUTE, "input_dataset_ids": None})

    def test_old_projects_and_bundles_have_no_route(self):
        project_store.save_project(self.project_id, project_store.ProjectSave(state=canvas()))
        imported, bundle = self.roundtrip(self.project_id)
        self.assertNotIn("lastPipelineRun", bundle)
        self.assertEqual(project_store.get_run_route(imported),
                         {"project_id": imported, "pipelines": [], "last_pipeline_run": None, "suggested": None})
        old = {"bundleVersion": project_store.BUNDLE_VERSION, "project": canvas(), "assetBlobs": {}}
        old_id = asyncio.run(project_store.import_yc(UploadFile(file=io.BytesIO(json.dumps(old).encode()), filename="old.yc")))["id"]
        self.assertIsNone(project_store.get_run_route(old_id)["suggested"])

    def test_unknown_project_ids_are_not_recorded(self):
        self.assertFalse(project_store.record_pipeline_run_route("not-a-web-project", ROUTE, None, "c" * 32))
        self.assertFalse(project_store.record_pipeline_run_route("f" * 32, ROUTE, None, "c" * 32))
        with self.assertRaises(HTTPException):
            project_store.get_run_route("f" * 32)

    def test_starting_a_pipeline_run_records_its_route(self):
        body = main.PipelineStartRequest(project_id=self.project_id, canvas_state=canvas(), route=ROUTE, input_dataset_ids=["raw"])
        runner = mock.Mock()
        runner.start.return_value = {"run_id": "d" * 32, "status": "pending"}
        with mock.patch.object(main, "_get_pipeline_runner", return_value=runner):
            response = main.start_pipeline_run(body)
        self.assertEqual(response.status_code, 202)
        last = project_store.get_run_route(self.project_id)["last_pipeline_run"]
        self.assertEqual((last["route"], last["input_dataset_ids"], last["run_id"]), (ROUTE, ["raw"], "d" * 32))


class RunnerRouteTest(unittest.TestCase):
    def test_run_keeps_its_route(self):
        with tempfile.TemporaryDirectory() as root:
            runner = PipelineRunner(Path(root), credential_resolver=lambda cid: {"id": cid, "model": "m", "provider": "openai", "api_key": "k"},
                                    settings_loader=lambda: {"run_max_tokens": 1024, "run_max_retries": 0, "run_concurrency": 1},
                                    llm_adapter=lambda job, table, *a, **k: {"table": {"headers": [], "rows": []}, "errors": []})
            started = runner.start(project_id="proj", canvas_state=canvas(), route=ROUTE, input_dataset_ids=["raw"])
            deadline = time.time() + 10
            while time.time() < deadline and runner.status("proj", started["run_id"])["status"] not in ("succeeded", "failed"):
                time.sleep(0.02)
            self.assertEqual(runner.status("proj", started["run_id"])["route"], ROUTE)
            definition = runner.definition("proj", started["run_id"])
            self.assertEqual((definition["route"], definition["input_dataset_ids"]), (ROUTE, ["raw"]))


if __name__ == "__main__":
    unittest.main()
