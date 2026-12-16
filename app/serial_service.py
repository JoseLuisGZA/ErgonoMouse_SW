from __future__ import annotations

import re
import threading
import time
import uuid
from collections import deque
from typing import Any

from .tooling import serial_ports


ALLOWED_MODES = {"0", "1", "4", "6", "8", "9", "11", "20", "30", "40", "99", "ESC"}

CURVE_MODES = {"linear": 0, "precision": 1, "adaptive": 3}
CURVE_PRECISION = {1: 1.0, 2: 1.04, 3: 1.08, 4: 1.12, 5: 1.15, 6: 1.3, 7: 1.55, 8: 2.0, 9: 3.0}
CURVE_BOOST = {1: 0.65, 2: 0.8, 3: 0.95, 4: 1.05, 5: 1.15, 6: 1.25, 7: 1.33, 8: 1.4, 9: 1.46}
TELEMETRY_PATTERN = re.compile(
    r"^@TEL,(-?\d+),(-?\d+),(-?\d+),(-?\d+),(-?\d+),(-?\d+),(\d+),(-?\d+)$"
)
PE_OK = "10000"  # parameterMenu.h: executeProgCommand prints the integer result
AXIS_NAMES = ("TX", "TY", "TZ", "RX", "RY", "RZ")

MOVEMENT_SENSITIVITY = {1: 1.6, 2: 1.42, 3: 1.25, 4: 1.12, 5: 1.0, 6: 0.9, 7: 0.8, 8: 0.72, 9: 0.65}
VERTICAL_SENSITIVITY = {
    1: (3.4, 2.2),
    2: (3.15, 2.0),
    3: (2.9, 1.8),
    4: (2.7, 1.65),
    5: (2.5, 1.5),
    6: (2.25, 1.35),
    7: (2.0, 1.2),
    8: (1.8, 1.05),
    9: (1.6, 0.9),
}
ROTATION_SENSITIVITY = {1: 1.8, 2: 1.6, 3: 1.4, 4: 1.27, 5: 1.15, 6: 1.02, 7: 0.9, 8: 0.8, 9: 0.7}
STABILITY_DEADZONE = {1: 8, 2: 10, 3: 12, 4: 14, 5: 15, 6: 17, 7: 20, 8: 24, 9: 28}


class SerialSession:
    def __init__(self) -> None:
        self._connection: Any = None
        self._reader: threading.Thread | None = None
        self.session_id: str | None = None
        self._travel_until: dict[str, float] = {}
        self._reader_failed = False
        self._lock = threading.Lock()
        self._lines: deque[dict[str, Any]] = deque(maxlen=800)
        self._sequence = 0
        self.port: str | None = None
        self._clear_data()

    def _clear_data(self) -> None:
        self._lines.clear()
        self._last_frame: float | None = None
        self._telemetry = {
            "translation": [0, 0, 0],
            "rotation": [0, 0, 0],
            "keyMask": 0,
            "keys": [],
            "wheel": 0,
            "wheelDirection": 0,
        }
        self._last_wheel_position: int | None = None
        self._wheel_direction = 0
        self._wheel_direction_until = 0.0
        self._telemetry_enabled = False

    @property
    def available(self) -> bool:
        try:
            import serial  # noqa: F401

            return True
        except ImportError:
            return False

    @property
    def connected(self) -> bool:
        connection = self._connection
        return bool(not self._reader_failed and connection and connection.is_open)

    @property
    def live(self) -> bool:
        # Centre finding and travel setup can block telemetry for two seconds.
        last = self._last_frame
        return self.connected and last is not None and time.monotonic() - last < 4.0

    def require_idle(self, port: str | None) -> None:
        if port and (remaining := self._travel_until.get(port, 0) - time.monotonic()) > 0:
            raise RuntimeError(f"{port}: travel capture is busy. Wait about {int(remaining) + 1} seconds "
                               "before retrying. Disconnect cannot cancel capture.")

    def open(self, port: str) -> dict[str, Any]:
        self.require_idle(port)
        if not self.available:
            raise RuntimeError("Serial support is missing from this installation")
        if port not in serial_ports():
            raise ValueError("The selected serial device is not connected")
        self.close()
        import serial

        try:
            connection = serial.Serial(port=port, baudrate=115200, timeout=0.1, write_timeout=1)
        except OSError as error:
            raise RuntimeError(f"Cannot open {port}. Close other serial tools and check permissions: {error}") from error
        self._connection = connection
        self._reader_failed = False
        self.port = port
        try:
            connection.reset_input_buffer()
            self._reader = threading.Thread(target=self._read_loop, args=(connection,), daemon=True)
            self._reader.start()
            # Do not send mode changes or settings to a silent or unrelated device.
            self.axis_mapping()
            with self._lock:
                self._last_frame = None
            self.command("40")
            deadline = time.monotonic() + 2
            while self.connected and time.monotonic() < deadline:
                if self.live:
                    self.session_id = uuid.uuid4().hex
                    return self.status()
                time.sleep(0.02)
            raise RuntimeError("No current motion telemetry")
        except Exception as error:
            self.close()
            raise RuntimeError(f"{port}: {error}. Check the selected port and ErgonoMouse firmware. "
                               "If travel capture started, wait 33 seconds from its start before retrying.") from error

    def close(self) -> None:
        self.session_id = None
        with self._lock:
            connection = self._connection
            self._connection = None
            self.port = None
            enabled = self._telemetry_enabled
            self._clear_data()
        if connection and enabled and not self._reader_failed:
            try:
                # Debug 40 streams even with >e0. -1 is the firmware's
                # normal off mode. During travel these may only be queued.
                connection.write(b"-1\r\n")
                connection.write(b">e0\r\n")
            except Exception:
                pass
        if connection:
            try:
                connection.close()
            except Exception:
                pass
        reader = self._reader
        if reader and reader.is_alive() and reader is not threading.current_thread():
            reader.join(timeout=1)
        self._reader = None
        self._telemetry_enabled = False

    def command(self, mode: str) -> None:
        normalized = mode.upper()
        if normalized not in ALLOWED_MODES:
            raise ValueError("Unsupported calibration command")
        if not self.connected:
            raise RuntimeError("Connect to the ErgonoMouse before starting calibration")
        self.require_idle(self.port)
        if normalized != "ESC" and not self._telemetry_enabled:
            self._program_command(">e1")
            self._telemetry_enabled = True
        payload = "\x1b" if normalized == "ESC" else f"{normalized}\r\n"
        self._send_input(payload)

    def input(self, value: str) -> None:
        normalized = value.strip()
        if normalized.lower() in {"q", "esc"}:
            payload = "\x1b"
        elif re.fullmatch(r"-?\d+(?:\.\d+)?", normalized):
            payload = f"{normalized}\r\n"
        else:
            raise ValueError("Enter a number, q, or ESC")
        if not self.connected:
            raise RuntimeError("Connect to the ErgonoMouse before sending device input")
        self._send_input(payload)

    def _send_input(self, payload: str) -> None:
        self.require_idle(self.port)
        self._connection.write(payload.encode("ascii"))
        # calcMinMax ignores commands for 2 s setup + 30 s capture.
        # Keep the deadline across disconnects, even if the UI reloads.
        if self.port and payload != "\x1b" and 20 <= float(payload) < 21:
            self._travel_until[self.port] = time.monotonic() + 32.5

    def _ack(self, command: str) -> None:
        if self._reply(command) != PE_OK:
            raise RuntimeError(f"Controller rejected {command}; changes may be partial. Check settings before retrying.")

    def tune(
        self,
        movement: int | None = None,
        vertical: int | None = None,
        rotation: int | None = None,
        stability: int | None = None,
        curve_mode: str | None = None,
        curve_precision: int | None = None,
        curve_boost: int | None = None,
    ) -> dict[str, Any]:
        # Only write the parameter group explicitly edited in this session.
        levels: dict[str, Any] = {}
        parameters = []
        for name, value, indices, table in (
            ("stability", stability, (1,), STABILITY_DEADZONE),
            ("movement", movement, (2, 3), MOVEMENT_SENSITIVITY),
            ("vertical", vertical, (4, 5), VERTICAL_SENSITIVITY),
            ("rotation", rotation, (10, 11, 12), ROTATION_SENSITIVITY),
            ("curveMode", curve_mode, (13,), CURVE_MODES),
            ("curvePrecision", curve_precision, (14,), CURVE_PRECISION),
            ("curveBoost", curve_boost, (15,), CURVE_BOOST),
        ):
            if value is None:
                continue
            if name == "curveMode":
                if not isinstance(value, str) or value not in CURVE_MODES:
                    raise ValueError("curve mode must be linear, precision, or adaptive")
            else:
                self._tuning_level(name, value)
            levels[name] = value
            mapped = table[value]
            values = mapped if isinstance(mapped, tuple) else (mapped,) * len(indices)
            parameters.extend(zip(indices, values))
        if not parameters:
            raise ValueError("Select a response setting to change")
        if not self.connected:
            raise RuntimeError("Connect to the ErgonoMouse before applying tuning")
        for index, value in parameters:
            self._ack(f">p{index}")
            self._ack(f">w{value}")
        self._ack(">s")
        return levels

    def reset_center(self) -> None:
        self.command("11")
        time.sleep(2.4)

    def set_keymap(self, mapping: list[int]) -> list[int]:
        if not self.connected:
            raise RuntimeError("Connect to the ErgonoMouse before changing key assignments")
        if not isinstance(mapping, list) or not 1 <= len(mapping) <= 8:
            raise ValueError("key mapping must contain between one and eight keys")
        if any(isinstance(value, bool) or not isinstance(value, int) for value in mapping):
            raise ValueError("key mapping values must be integers")
        if sorted(mapping) != list(range(1, len(mapping) + 1)):
            raise ValueError("each logical key number must be assigned exactly once")
        for physical_index, logical_number in enumerate(mapping):
            self._ack(f">k{physical_index * 100 + logical_number - 1}")
        self._ack(">v")
        if self.keymap() != mapping:
            raise RuntimeError("Key readback after save did not match")
        return mapping

    def keymap(self) -> list[int]:
        if not self.connected:
            raise RuntimeError("Connect to the ErgonoMouse before reading key assignments")
        with self._lock:
            after = self._sequence
        self._program_command(">b")
        deadline = time.monotonic() + 1.0
        while time.monotonic() < deadline:
            with self._lock:
                replies = [
                    entry["text"] for entry in self._lines
                    if entry["sequence"] > after and entry["text"].startswith("<b")
                ]
            if replies:
                payload = replies[-1][2:]
                if not payload:
                    return []
                mapping = [int(value) for value in payload.split(",")]
                if sorted(mapping) != list(range(1, len(mapping) + 1)):
                    raise RuntimeError("The controller returned an invalid key assignment")
                return mapping
            time.sleep(0.02)
        raise RuntimeError("The controller did not return its key assignments")

    def reset_keymap(self, count: int) -> list[int]:
        if isinstance(count, bool) or not isinstance(count, int) or not 1 <= count <= 8:
            raise ValueError("key count must be an integer from 1 to 8")
        if not self.connected:
            raise RuntimeError("Connect to the ErgonoMouse before changing key assignments")
        self._ack(">u")
        if self.keymap() != list(range(1, count + 1)):
            raise RuntimeError("Key readback after reset did not match")
        return list(range(1, count + 1))

    def set_axis_mapping(self, inverted: list[str], swap_groups: bool, save: bool = False) -> dict[str, Any]:
        if not self.connected:
            raise RuntimeError("Connect to the ErgonoMouse before changing axis mapping")
        if not isinstance(inverted, list) or any(axis not in AXIS_NAMES for axis in inverted):
            raise ValueError("inverted axes must be selected from TX, TY, TZ, RX, RY, RZ")
        if len(set(inverted)) != len(inverted):
            raise ValueError("each inverted axis may be selected only once")
        if not isinstance(swap_groups, bool) or not isinstance(save, bool):
            raise ValueError("axis mapping switches must be true or false")
        flags = sum(1 << AXIS_NAMES.index(axis) for axis in inverted)
        if swap_groups:
            flags |= 1 << 6
        expected = {"inverted": [axis for axis in AXIS_NAMES if axis in inverted], "swapGroups": swap_groups}
        # Preview sets both runtime and pending flags. Save only what is
        # already running, under the server's device lock: never replay
        # stale UI flags over a controller that changed since the last GET.
        if not save and self._reply(f">a{flags}") != PE_OK:
            raise RuntimeError("The controller rejected the axis mapping")
        if self.axis_mapping() != expected:
            raise RuntimeError("Axis readback did not match; save not requested")
        if save:
            if self._reply(">j") != PE_OK:
                raise RuntimeError("The controller did not acknowledge the axis save")
            if self.axis_mapping() != expected:
                raise RuntimeError("Axis readback after save did not match")
        return expected

    def axis_mapping(self) -> dict[str, Any]:
        payload = self._reply(">g")
        if not re.fullmatch(r"[0-9]{1,3}", payload) or int(payload) > 127:
            raise RuntimeError("The controller returned an invalid axis mapping")
        flags = int(payload)
        return {
            "inverted": [axis for index, axis in enumerate(AXIS_NAMES) if flags & (1 << index)],
            "swapGroups": bool(flags & (1 << 6)),
        }

    def _reply(self, command: str) -> str:
        if not self.connected:
            raise RuntimeError("Connect to the ErgonoMouse before reading settings")
        prefix = "<" + command[1]
        with self._lock:
            after = self._sequence
        self._program_command(command)
        deadline = time.monotonic() + 1.5
        while self.connected and time.monotonic() < deadline:
            with self._lock:
                for entry in reversed(self._lines):
                    if entry["sequence"] <= after:
                        break
                    if entry["text"].startswith(prefix):
                        return entry["text"][2:]
            time.sleep(0.02)
        raise RuntimeError(f"No fresh {prefix} reply from the controller; reconnect and check settings")

    @staticmethod
    def _tuning_level(name: str, value: int) -> int:
        if isinstance(value, bool) or not isinstance(value, int) or value not in range(1, 10):
            raise ValueError(f"{name} tuning must be an integer from 1 to 9")
        return value

    def _program_command(self, command: str) -> None:
        self.require_idle(self.port)
        self._connection.write(f"{command}\r\n".encode("ascii"))
        time.sleep(0.035)

    def output(self, after: int = 0) -> dict[str, Any]:
        with self._lock:
            lines = [entry for entry in self._lines if entry["sequence"] > after]
            sequence = self._sequence
            telemetry = dict(self._telemetry)
            if time.monotonic() >= self._wheel_direction_until:
                telemetry["wheelDirection"] = 0
        # This endpoint is polled at display cadence. Avoid re-enumerating every serial
        # port on each frame; the slower status endpoint remains the source for port lists.
        return {
            "lines": lines,
            "sequence": sequence,
            "telemetry": telemetry,
            "available": self.available,
            "connected": self.connected,
            "live": self.live,
            "session": self.session_id,
            "port": self.port,
        }

    def status(self) -> dict[str, Any]:
        return {
            "available": self.available,
            "connected": self.connected,
            "live": self.live,
            "session": self.session_id,
            "port": self.port,
            "ports": serial_ports(),
        }

    def _read_loop(self, connection: Any) -> None:
        buffer = bytearray()
        while self._connection is connection:
            try:
                chunk = connection.read(512)
            except Exception as error:
                with self._lock:
                    if connection is self._connection:
                        self._reader_failed = True
                self._append(f"Connection lost: {error}", "error", connection)
                break
            if not chunk:
                continue
            buffer.extend(chunk)
            while b"\n" in buffer or b"\r" in buffer:
                indexes = [index for token in (b"\n", b"\r") if (index := buffer.find(token)) >= 0]
                index = min(indexes)
                raw = bytes(buffer[:index])
                del buffer[: index + 1]
                if raw:
                    self._append(raw.decode("utf-8", errors="replace"), source=connection)
            if len(buffer) > 4096:
                buffer.clear()

    def _append(self, text: str, kind: str = "data", source: Any = None) -> None:
        match = TELEMETRY_PATTERN.fullmatch(text) if len(text) < 128 else None
        with self._lock:
            if source is not None and source is not self._connection:
                return
            if match:
                values = [int(value) for value in match.groups()]
                if any(not -32768 <= n <= 32767 for n in values[:6]) or values[6] > 65535:
                    return
                self._last_frame = time.monotonic()
                key_mask = values[6]
                wheel_position = values[7]
                if self._last_wheel_position is not None and wheel_position != self._last_wheel_position:
                    self._wheel_direction = 1 if wheel_position > self._last_wheel_position else -1
                    self._wheel_direction_until = time.monotonic() + 0.16
                self._last_wheel_position = wheel_position
                self._telemetry = {
                    "translation": values[0:3],
                    "rotation": values[3:6],
                    "keyMask": key_mask,
                    "keys": [index for index in range(16) if key_mask & (1 << index)],
                    "wheel": wheel_position,
                    "wheelDirection": self._wheel_direction,
                }
                return
            self._sequence += 1
            self._lines.append(
                {"sequence": self._sequence, "time": round(time.time(), 3), "kind": kind, "text": text}
            )


serial_session = SerialSession()
