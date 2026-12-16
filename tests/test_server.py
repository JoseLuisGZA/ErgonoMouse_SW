from __future__ import annotations

import json
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from unittest import mock

from app.server import SetupHandler


class ServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), SetupHandler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.base_url = f"http://127.0.0.1:{cls.server.server_port}"

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=2)

    def test_home_page_loads(self) -> None:
        with urllib.request.urlopen(f"{self.base_url}/", timeout=3) as response:
            body = response.read().decode()
        self.assertEqual(response.status, 200)
        self.assertIn("Let’s set up your", body)
        self.assertEqual(body.count("data-screen="), 8)
        self.assertIn('id="connectContinue"', body)
        self.assertIn('data-go="2" disabled>Continue', body)
        self.assertIn('id="installSuccess"', body)
        self.assertIn('id="stageDots"', body)
        self.assertIn('id="controlChecklist"', body)
        self.assertIn("Hold to isolate motion", body)
        self.assertIn("data-screen=\"6\"", body)
        self.assertIn('id="resumeTuning"', body)
        self.assertIn('id="readyFineTune"', body)
        self.assertIn('id="motionCube"', body)
        self.assertIn('id="resetCenter"', body)
        self.assertIn('id="keyMappingCard"', body)
        self.assertIn('id="curveMode"', body)

    def test_port_discovery_only_enumerates_devices(self) -> None:
        devices = {"COM5": {"description": "Pro Micro", "serial": "A"}}
        with mock.patch("app.server.port_details", return_value=devices), \
                mock.patch("app.server.status") as status, mock.patch("app.server.serial_session") as link:
            with urllib.request.urlopen(f"{self.base_url}/api/ports", timeout=3) as response:
                self.assertEqual(json.load(response), {"details": devices})
            status.assert_not_called()
            self.assertEqual(link.mock_calls, [])

    def test_status_is_json(self) -> None:
        with urllib.request.urlopen(f"{self.base_url}/api/status", timeout=5) as response:
            body = json.load(response)
        self.assertIn("python", body)
        self.assertIn("platformio", body)
        self.assertIn("device", body)

    def test_model_catalog_is_available(self) -> None:
        with urllib.request.urlopen(f"{self.base_url}/api/model", timeout=3) as response:
            body = json.load(response)
        self.assertEqual(body["source"], "MakerWorld model 1062479")
        self.assertIn("free", body["editions"])

    def test_setup_state_is_available(self) -> None:
        with urllib.request.urlopen(f"{self.base_url}/api/setup/state", timeout=3) as response:
            body = json.load(response)
        self.assertIsInstance(body["completed"], bool)

    def test_setup_can_be_marked_complete(self) -> None:
        request = urllib.request.Request(
            f"{self.base_url}/api/setup/complete",
            method="POST",
            headers={"Content-Type": "application/json"},
            data=b"{}",
        )
        with mock.patch("app.server.mark_setup_complete", return_value={"completed": True}):
            with urllib.request.urlopen(request, timeout=3) as response:
                body = json.load(response)
        self.assertEqual(body, {"ok": True, "completed": True})

    def test_serial_status_is_available_without_hardware(self) -> None:
        with urllib.request.urlopen(f"{self.base_url}/api/serial/status", timeout=3) as response:
            body = json.load(response)
        self.assertIn("available", body)
        self.assertFalse(body["connected"])

    def test_windowed_errors_still_return_json(self):
        with mock.patch("app.server.sys.stderr", None):
            for error, code in ((OSError("busy"), 400), (AttributeError("port vanished"), 500)):
                with mock.patch("app.server.status", side_effect=error), self.assertRaises(urllib.error.HTTPError) as ctx:
                    urllib.request.urlopen(f"{self.base_url}/api/status", timeout=3)
                self.assertEqual(ctx.exception.code, code)
                self.assertIn("error", json.load(ctx.exception))

    def test_windowed_serial_failure_has_body(self):
        request = urllib.request.Request(f"{self.base_url}/api/serial/open", data=b'{"port":"COM7","device":{}}')
        with mock.patch("app.server.sys.stderr", None), mock.patch("app.server.port_details", return_value={"COM7": {}}):
            with mock.patch("app.server.serial_session.open", side_effect=OSError("busy")), self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(request, timeout=3)
        self.assertEqual(ctx.exception.code, 400)
        self.assertEqual(json.load(ctx.exception), {"ok": False, "error": "busy"})

    def test_axis_apply_and_acknowledgment_are_not_persistence_proof(self):
        with mock.patch("app.server.serial_session") as session:
            session.session_id = "current"
            session.live = True
            session.status.return_value = {"live": True}
            mapping = {"inverted": ["TX"], "swapGroups": False}
            session.set_axis_mapping.return_value = mapping
            for save in (False, True):
                req = urllib.request.Request(
                    f"{self.base_url}/api/serial/axis-mapping",
                    headers={"X-Setup-Session": "current"}, data=json.dumps({**mapping, "save": save}).encode(),
                )
                with urllib.request.urlopen(req, timeout=3) as response:
                    result = json.load(response)
                self.assertTrue(result["applied"])
                self.assertEqual(result["saveAcknowledged"], save)
                self.assertFalse(result["persistenceVerified"])

    def test_rejects_previous_session_and_reused_port(self):
        with mock.patch("app.server.serial_session") as session, mock.patch("app.server.port_details", return_value={"COM7": {"serial": "new"}}):
            session.session_id = "new"
            for endpoint in ("serial/axis-mapping", "serial/tune", "serial/keymap", "serial/open", "install", "flash"):
                request = urllib.request.Request(
                    f"{self.base_url}/api/{endpoint}", headers={"X-Setup-Session": "old"},
                    data=json.dumps({"port": "COM7", "device": {"serial": "old"}}).encode(),
                )
                with self.assertRaises(urllib.error.HTTPError) as ctx:
                    urllib.request.urlopen(request, timeout=3)
                self.assertEqual(ctx.exception.code, 400)
            session.open.assert_not_called()
            session.close.assert_not_called()
            session.set_axis_mapping.assert_not_called()
            session.tune.assert_not_called()
            session.set_keymap.assert_not_called()

    def test_partial_tune_request_does_not_inject_defaults(self):
        with mock.patch("app.server.serial_session") as session:
            session.session_id = "current"
            session.live = True
            session.status.return_value = {"live": True}
            session.tune.return_value = {"vertical": 2}
            req = urllib.request.Request(
                f"{self.base_url}/api/serial/tune", headers={"X-Setup-Session": "current"},
                data=b'{"vertical":2}',
            )
            with urllib.request.urlopen(req, timeout=3) as response:
                self.assertEqual(json.load(response)["levels"], {"vertical": 2})
            session.tune.assert_called_once_with(
                movement=None, vertical=2, rotation=None, stability=None,
                curve_mode=None, curve_precision=None, curve_boost=None,
            )

    def test_rejects_unknown_configuration_fields(self) -> None:
        request = urllib.request.Request(
            f"{self.base_url}/api/configure",
            method="POST",
            headers={"Content-Type": "application/json"},
            data=json.dumps({"profile": "ergonomouse-mkxx", "unknown": True}).encode(),
        )
        with self.assertRaises(urllib.error.HTTPError) as context:
            urllib.request.urlopen(request, timeout=3)
        self.assertEqual(context.exception.code, 400)


if __name__ == "__main__":
    unittest.main()
