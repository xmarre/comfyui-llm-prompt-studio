"""Exercise the actual route definitions without importing model dependencies."""
import ast
import unittest
from pathlib import Path
from unittest.mock import Mock

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer


class DiscoveryRoutesTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        path = Path(__file__).resolve().parents[1] / "__init__.py"
        tree = ast.parse(path.read_text(encoding="utf-8"))
        definitions = [
            node
            for block in tree.body if isinstance(block, ast.Try)
            for node in block.body if isinstance(node, ast.AsyncFunctionDef)
        ]
        self.list_models = Mock(return_value=["served"])
        self.downloaded_models = Mock(return_value=["downloaded"])
        self.reachable = Mock(return_value=(False, "offline"))
        routes = web.RouteTableDef()
        env = {
            "routes": routes,
            "web": web,
            "_list_models": self.list_models,
            "_downloaded_models": self.downloaded_models,
            "_merge_models": lambda served, downloaded: served + downloaded,
            "_chat_models_first": lambda models: models,
            "_pick_chat_model": lambda models: next(iter(models), None),
            "_server_reachable": self.reachable,
            "TEMPLATES": {"Krea 2": "template"},
            "LEGACY_NAMES": {},
        }
        exec(compile(ast.Module(body=definitions, type_ignores=[]), str(path), "exec"), env)
        app = web.Application()
        app.add_routes(routes)
        self.client = TestClient(TestServer(app))
        await self.client.start_server()
        self.addAsyncCleanup(self.client.close)

    async def test_post_discovery_preserves_model_contract(self):
        response = await self.client.post(
            "/llm_prompt_studio/models",
            json={"base_url": "http://example.test/v1", "api_key": "test-key"},
        )
        self.assertEqual(response.status, 200)
        self.assertEqual(await response.json(), {
            "models": ["served", "downloaded"], "suggested": "served",
        })
        self.list_models.assert_called_once_with("http://example.test/v1", "test-key")
        self.downloaded_models.assert_called_once_with("http://example.test/v1", "test-key")
        self.reachable.assert_not_called()

    async def test_legacy_get_discovery(self):
        response = await self.client.get(
            "/llm_prompt_studio/models",
            params={"base_url": "http://example.test/v1", "api_key": "test-key"},
        )
        self.assertEqual(response.status, 200)
        self.assertEqual((await response.json())["models"], ["served", "downloaded"])
        self.list_models.assert_called_once_with("http://example.test/v1", "test-key")

    async def test_invalid_post_does_not_probe(self):
        for body in ([], {"base_url": 1}, {"api_key": None}):
            with self.subTest(body=body):
                response = await self.client.post("/llm_prompt_studio/models", json=body)
                self.assertEqual(response.status, 400)
        response = await self.client.post(
            "/llm_prompt_studio/models", data="{", headers={"Content-Type": "application/json"},
        )
        self.assertEqual(response.status, 400)
        self.list_models.assert_not_called()
        self.downloaded_models.assert_not_called()

    async def test_one_unavailable_model_api_does_not_discard_other_results(self):
        self.downloaded_models.side_effect = OSError("native catalogue unavailable")
        response = await self.client.post("/llm_prompt_studio/models", json={})
        self.assertEqual(response.status, 200)
        self.assertEqual(await response.json(), {"models": ["served"], "suggested": "served"})

    async def test_legacy_status_remains_explicitly_callable(self):
        self.reachable.assert_not_called()
        response = await self.client.get("/llm_prompt_studio/status")
        self.assertEqual(response.status, 200)
        self.assertEqual(await response.json(), {"online": False, "error": "offline"})
        self.reachable.assert_called_once_with("http://localhost:1234/v1", "", 3)

    async def test_templates_do_not_probe_remote_model(self):
        response = await self.client.get("/llm_prompt_studio/templates")
        self.assertEqual(await response.json(), {"Krea 2": "template"})
        self.list_models.assert_not_called()
        self.downloaded_models.assert_not_called()
        self.reachable.assert_not_called()


if __name__ == "__main__":
    unittest.main()
