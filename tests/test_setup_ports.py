"""Hardware-free regression cases for Setup #1."""
import queue
import unittest
from unittest.mock import Mock, patch

from serial.tools.list_ports_common import ListPortInfo

from app.installer import _enter_bootloader, flash_image
from app.serial_service import PE_OK, SerialSession
from app.paths import SOURCE_ROOT
from app.tooling import port_details


FRAME = b"@TEL,10,-20,30,40,-50,60,5,18\r\n"


class FakePort:
    def __init__(self, flags=b"<g36\r\n", frame=FRAME):
        self.flags = flags
        self.frame = frame
        self.is_open = True
        self.writes = []
        self.pending = queue.Queue()
        self.pending.put(b"<g1\r\n" + FRAME)

    def reset_input_buffer(self):
        self.pending.get_nowait()

    def write(self, data):
        self.writes.append(data)
        if data == b">g\r\n":
            self.pending.put(self.flags)
        if data == b"40\r\n":
            self.pending.put(self.frame)

    def read(self, size):
        try:
            chunk = self.pending.get(timeout=0.02)
        except queue.Empty:
            return b""
        if chunk is None:
            raise OSError("Unplugged")
        return chunk

    def close(self):
        self.is_open = False


class PortTests(unittest.TestCase):
    def test_success_ack_tracks_firmware_constant(self):
        header = (SOURCE_ROOT / "spacemouse-keys" / "parameterMenu.h").read_text(encoding="utf-8")
        self.assertRegex(header, rf"#define\s+PE_OK\s+{PE_OK}\b")

    def test_windows_usb_details_and_legacy_com(self):
        legacy, usb = ListPortInfo("COM1"), ListPortInfo("COM7")
        usb.vid, usb.pid, usb.description = 0x1234, 0x5678, "Clone"
        with patch("serial.tools.list_ports.comports", return_value=[usb, legacy]), patch("app.tooling.sys.platform", "win32"):
            ports = port_details()
        self.assertEqual(list(ports), ["COM1", "COM7"])
        self.assertEqual(ports["COM7"]["usb"], "USB 1234:5678")
        self.assertEqual(ports["COM7"]["description"], "Clone")

    @patch("app.serial_service.serial_ports", return_value=["COM1", "COM7"])
    def test_wrong_device_or_silence_never_changes_mode(self, ports):
        for response in (b"<g128\r\n", b"unrelated\r\n"):
            device = FakePort(response)
            session = SerialSession()
            with patch("serial.Serial", return_value=device), self.assertRaises(RuntimeError):
                session.open("COM1")
            self.assertFalse(session.live)
            self.assertFalse(device.is_open)
            self.assertEqual(device.writes, [b">g\r\n"])

    @patch("app.serial_service.serial_ports", return_value=["COM7"])
    def test_axis_reply_without_current_telemetry_is_not_live(self, ports):
        session = SerialSession()
        device = FakePort(frame=b"@TEL,0,0,0,0,0,0,0\r\n")
        with patch("serial.Serial", return_value=device), self.assertRaisesRegex(RuntimeError, "telemetry"):
            session.open("COM7")
        self.assertFalse(session.live)
        self.assertFalse(device.is_open)

    @patch("app.serial_service.serial_ports", return_value=["COM1", "COM7"])
    def test_busy_or_missing_port_never_falls_back(self, ports):
        session = SerialSession()
        with patch("serial.Serial", side_effect=PermissionError("busy")) as serial:
            with self.assertRaises(ValueError):
                session.open("COM5")
            with self.assertRaisesRegex(RuntimeError, "COM7"):
                session.open("COM7")
            self.assertEqual(serial.call_count, 1)
            self.assertEqual(serial.call_args.kwargs["port"], "COM7")

    @patch("app.serial_service.serial_ports", return_value=["COM5", "COM7"])
    def test_reader_failure_stale_frame_and_reconnect(self, ports):
        session = SerialSession()
        self.addCleanup(session.close)
        old, new = FakePort(), FakePort(frame=b"@TEL,0,0,0,0,0,0,0,0\r\n")
        with patch("serial.Serial", side_effect=[old, new]):
            first = session.open("COM5")
            self.assertTrue(first["live"])
            session._last_frame -= 10
            self.assertFalse(session.output()["live"])
            old.pending.put(None)
            session._reader.join(timeout=1)
            self.assertFalse(session.connected)
            second = session.open("COM7")
            self.assertNotEqual(first["session"], second["session"])
            session._append(FRAME.decode().strip(), source=old)
            sample = session.output()
            self.assertTrue(sample["live"])
            self.assertEqual(sample["telemetry"]["translation"], [0, 0, 0])
            self.assertEqual(sample["telemetry"]["wheelDirection"], 0)
            self.assertFalse(any(line["kind"] == "error" for line in sample["lines"]))

    def test_stale_reply_cannot_verify_a_new_request(self):
        session = SerialSession()
        session._connection = Mock(is_open=True)
        session._append("<g1")
        with patch("app.serial_service.time.monotonic", side_effect=[0, 2]), self.assertRaisesRegex(RuntimeError, "fresh"):
            session.axis_mapping()

    def test_axis_rejections_before_and_after_save(self):
        for save, replies in (
            (False, ["<a10002"]), (False, ["<a0"]), (False, ["<a10000", "<g0"]),
            (True, ["<g0"]), (True, ["<g1", "<j10002"]), (True, ["<g1", "<j10000", "<g0"]),
        ):
            session = SerialSession()
            session._connection = Mock(is_open=True)
            responses = iter(replies)
            session._connection.write.side_effect = lambda data: session._append(next(responses))
            with patch("app.serial_service.time.sleep"), self.assertRaises(RuntimeError):
                session.set_axis_mapping(["TX"], False, save=save)
            self.assertEqual(session._connection.write.call_count, len(replies))
            if save:
                self.assertEqual(session._connection.write.call_args_list[0].args[0], b">g\r\n")

    def test_save_after_reconnect_persists_verified_runtime_without_replaying_preview(self):
        session = SerialSession()
        session._connection = Mock(is_open=True)
        with patch.object(session, "_reply", side_effect=["1", PE_OK, "1"]) as reply:
            self.assertEqual(session.set_axis_mapping(["TX"], False, save=True),
                             {"inverted": ["TX"], "swapGroups": False})
        self.assertEqual([call.args[0] for call in reply.call_args_list], [">g", ">j", ">g"])

    @patch("app.installer.port_details", return_value={"COM1": {}})
    @patch("app.installer.subprocess.run")
    def test_no_implicit_install_port(self, run, ports):
        for port in (None, "COM5"):
            self.assertFalse(flash_image({}, port, False)["ok"])
        run.assert_not_called()

    @patch("app.installer.find_avrdude", return_value=("avrdude", "config"))
    @patch("app.installer.port_details", return_value={"COM1": {}, "COM7": {"location": "1-2"}})
    @patch("app.installer.subprocess.run")
    def test_explicit_bootloader_port_only(self, run, ports, tools):
        run.return_value = Mock(returncode=0, stdout="", stderr="")
        image = {"key": "micro", "path": "firmware.hex"}
        self.assertFalse(flash_image(image, "COM7", True, {"location": "1-1"})["ok"])
        run.assert_not_called()
        self.assertTrue(flash_image(image, "COM7", True, {"location": "1-2"})["ok"])
        args = run.call_args.args[0]
        self.assertEqual(args[args.index("-P") + 1], "COM7")

    @patch("serial.Serial")
    def test_bootloader_requires_a_correlated_transition(self, serial):
        previous = {"COM1": {}, "COM5": {"location": "1-1"}}
        with patch("app.installer.port_details", return_value={"COM1": {}, "COM7": {"location": "1-1"}}):
            self.assertEqual(_enter_bootloader("COM5", previous), "COM7")
        for devices in ({"COM7": {}, "COM8": {}}, {"COM8": {"location": "1-2"}}, {"COM8": {}}, {"COM5": {"location": "1-2"}}):
            with patch("app.installer.port_details", return_value=devices), self.assertRaises(RuntimeError):
                _enter_bootloader("COM5", previous)
        serial.side_effect = PermissionError("busy")
        with self.assertRaisesRegex(RuntimeError, "Cannot reset"):
            _enter_bootloader("COM5", previous)

    @patch("serial.Serial")
    @patch("app.installer.time.sleep")
    def test_reused_number_requires_positive_nonconflicting_identity(self, sleep, serial):
        before = {"serial": "A", "usb": "1234:0001"}
        for old, new in (
            (before, {"serial": "B", "usb": "5678:0002"}),
            (before, {"usb": "1234:0001"}),
            ({}, {}),
            (dict(before, location="1-1"), {"serial": "B", "location": "1-1"}),
        ):
            with patch("app.installer.port_details", side_effect=[{}, {"COM7": new}]), self.assertRaises(RuntimeError):
                _enter_bootloader("COM7", {"COM7": old})
        after = {"serial": "A", "usb": "1234:0002"}
        with patch("app.installer.port_details", side_effect=[{}, {"COM7": after}]):
            self.assertEqual(_enter_bootloader("COM7", {"COM7": before}), "COM7")

    def test_response_write_is_limited_to_an_explicit_group(self):
        session = SerialSession()
        session._connection = Mock(is_open=True)
        with patch.object(session, "_reply", return_value=PE_OK) as reply:
            with self.assertRaises(ValueError):
                session.tune()
            reply.assert_not_called()
            self.assertEqual(session.tune(vertical=7), {"vertical": 7})
            self.assertEqual([c.args[0] for c in reply.call_args_list], [">p4", ">w2.0", ">p5", ">w1.2", ">s"])

    @patch("app.serial_service.time.sleep")
    def test_rejected_writes_abort_without_later_commands(self, sleep):
        for reject in ("p", "w", "s", "k", "v", "u"):
            session = SerialSession()
            session._connection = Mock(is_open=True)

            def respond(data):
                cmd = chr(data[1])
                session._append("<" + cmd + ("10002" if cmd == reject else PE_OK))

            session._connection.write.side_effect = respond
            with self.subTest(reject=reject), self.assertRaisesRegex(RuntimeError, "rejected"):
                if reject == "u":
                    session.reset_keymap(2)
                elif reject in "kv":
                    session.set_keymap([2, 1])
                else:
                    session.tune(stability=5)
            self.assertEqual(chr(session._connection.write.call_args.args[0][1]), reject)

    @patch("app.serial_service.time.sleep")
    def test_key_ack_without_matching_readback_fails(self, sleep):
        session = SerialSession()
        session._connection = Mock(is_open=True)
        replies = iter(["<k10000", "<k10000", "<v10000", "<b1,2"])
        session._connection.write.side_effect = lambda data: session._append(next(replies))
        with self.assertRaisesRegex(RuntimeError, "readback"):
            session.set_keymap([2, 1])

    @patch("app.serial_service.serial_ports", return_value=["COM7"])
    def test_close_leaves_debug_40_and_disables_continuous_stream(self, ports):
        session = SerialSession()
        device = FakePort()
        with patch("serial.Serial", return_value=device):
            session.open("COM7")
            session.close()
        self.assertEqual(device.writes[-3:], [b"40\r\n", b"-1\r\n", b">e0\r\n"])
        self.assertFalse(device.is_open)

    @patch("app.serial_service.serial_ports", return_value=["COM7", "COM8"])
    def test_travel_survives_disconnect_and_blocks_early_reconnect(self, ports):
        session = SerialSession()
        self.addCleanup(session.close)
        old, new = FakePort(), FakePort()
        with patch("serial.Serial", side_effect=[old, new]) as serial:
            session.open("COM7")
            session.command("20")
            with self.assertRaisesRegex(RuntimeError, "travel"):
                session.command("40")
            session.close()
            self.assertFalse(old.is_open)
            with self.assertRaisesRegex(RuntimeError, "travel"):
                session.open("COM7")
            self.assertEqual(serial.call_count, 1)
            session.require_idle("COM8")
            session._travel_until["COM7"] -= 33
            self.assertTrue(session.open("COM7")["live"])
