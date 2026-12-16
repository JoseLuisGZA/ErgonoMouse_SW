from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import time
from pathlib import Path
from typing import Any

from .configuration import ErgonoMouseSettings, firmware_key
from .paths import SOURCE_ROOT, resource_path
from .tooling import port_details


def manifest_path() -> Path:
    return resource_path("firmware", "manifest.json")


def load_manifest() -> dict[str, Any] | None:
    path = manifest_path()
    if not path.is_file():
        return None
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    return value if isinstance(value.get("variants"), dict) else None


def resolve_firmware(settings: ErgonoMouseSettings) -> dict[str, Any] | None:
    manifest = load_manifest()
    if not manifest:
        return None
    key = firmware_key(settings)
    entry = manifest["variants"].get(key)
    if not entry:
        return None
    path = manifest_path().parent / entry["file"]
    if not path.is_file():
        return None
    payload = path.read_bytes()
    if hashlib.sha256(payload).hexdigest() != entry.get("sha256"):
        return None
    return {"key": key, "path": path, "entry": entry, "manifest": manifest}


def find_avrdude() -> tuple[Path, Path] | None:
    executable_name = "avrdude.exe" if os.name == "nt" else "avrdude"
    candidates = [
        resource_path("tools", "avrdude", "bin", executable_name),
        SOURCE_ROOT / ".bundle-tools" / "avrdude" / "bin" / executable_name,
        Path.home() / ".platformio" / "packages" / "tool-avrdude" / executable_name,
        Path.home() / ".platformio" / "packages" / "tool-avrdude" / "bin" / executable_name,
    ]
    system = shutil.which("avrdude")
    if system:
        candidates.append(Path(system))
    for executable in candidates:
        if not executable.is_file():
            continue
        config_candidates = [
            executable.parent.parent / "etc" / "avrdude.conf",
            executable.parent / "avrdude.conf",
            executable.parent.parent / "avrdude.conf",
        ]
        config = next((path for path in config_candidates if path.is_file()), None)
        if config:
            return executable, config
    return None


def installer_status(settings: ErgonoMouseSettings | None = None) -> dict[str, Any]:
    manifest = load_manifest()
    resolved = resolve_firmware(settings) if settings and manifest else None
    avrdude = find_avrdude()
    return {
        "precompiled": bool(manifest),
        "variantReady": bool(resolved) if settings else None,
        "variantCount": len(manifest["variants"]) if manifest else 0,
        "flasher": bool(avrdude),
        "ready": bool(manifest and avrdude and (resolved if settings else True)),
    }


def install_precompiled(
    settings: ErgonoMouseSettings, requested_port: str | None = None, *,
    bootloader: bool = False, device: dict[str, str] | None = None,
) -> dict[str, Any]:
    resolved = resolve_firmware(settings)
    if not resolved:
        return _failure("This configuration is not present in the verified firmware bundle.", "variant_missing")
    return flash_image(resolved, requested_port, bootloader, device)


def flash_image(
    resolved: dict[str, Any], requested_port: str | None, bootloader: bool, device: dict[str, str] | None = None,
) -> dict[str, Any]:
    # The source UI uses this same explicit avrdude path after a PlatformIO build:
    # PlatformIO's normal upload may independently select a newly appearing port.
    previous = port_details()
    if not requested_port or requested_port not in previous:
        return _failure("Refresh and select the connected Pro Micro port.", "port_missing")
    if device is not None and previous[requested_port] != device:
        return _failure("Selected device changed. Refresh and reselect the port.", "port_changed")
    tools = find_avrdude()
    if not tools:
        return _failure("The flashing tool is missing. Check the installation.", "flasher_missing")
    boot_port = requested_port if bootloader else _enter_bootloader(requested_port, previous)
    executable, config = tools
    command = [
        str(executable),
        "-C",
        str(config),
        "-p",
        "atmega32u4",
        "-c",
        "avr109",
        "-P",
        boot_port,
        "-b",
        "57600",
        "-D",
        "-U",
        f"flash:w:{resolved['path']}:i",
    ]
    try:
        result = subprocess.run(command, capture_output=True, text=True, errors="replace", timeout=45, check=False)
    except subprocess.TimeoutExpired:
        return _failure("Flashing timed out. Check the port and reconnect before retrying.", "timeout")
    output = "\n".join(part.strip() for part in (result.stdout, result.stderr) if part.strip())
    if result.returncode:
        return _failure(translate_flash_error(output), "flash_failed", output, result.returncode)
    return {
        "ok": True,
        "message": "Firmware installed. Keep the controller still for one second while it finds its centre.",
        "port": boot_port,
        "firmware": resolved["key"],
        "output": output,
        "exit_code": 0,
    }


def _enter_bootloader(port: str, previous: dict[str, dict[str, str]]) -> str:
    import serial

    try:
        with serial.Serial(port=port, baudrate=1200, timeout=0.3):
            pass
    except OSError as error:
        raise RuntimeError(f"Cannot reset {port}. Close serial monitors and check permissions: {error}") from error

    deadline = time.monotonic() + 8
    disappeared = False
    while time.monotonic() < deadline:
        current = port_details()
        new = current.keys() - previous.keys()
        if port not in current:
            disappeared = True
        # A reused COM number is not identity. Require a matching USB
        # location or serial, with no contradictory evidence in either.
        candidate = None
        if port in current and (disappeared or current[port] != previous[port]):
            if new:
                break
            candidate = port
        elif disappeared and len(new) == 1:
            candidate = next(iter(new))
        elif len(new) > 1:
            break
        if candidate:
            matches = [
                previous[port][field] == current[candidate][field]
                for field in ("location", "serial")
                if previous[port].get(field) and current[candidate].get(field)
            ]
            if matches and all(matches):
                return candidate
            break
        time.sleep(0.10)
    raise RuntimeError(
        "Could not identify the bootloader safely. Double-tap Reset, refresh, select the "
        "temporary bootloader port and check the bootloader box before retrying."
    )


def translate_flash_error(output: str) -> str:
    lowered = output.lower()
    if "permission denied" in lowered or "ser_open" in lowered:
        return "The serial port could not be opened. Close serial monitors and check USB/serial permissions."
    if "programmer is not responding" in lowered or "butterfly_recv" in lowered:
        return "The bootloader did not answer. Double-tap Reset on the Pro Micro, then retry immediately."
    if "can't open device" in lowered or "no such file" in lowered:
        return "The controller changed ports during reset. Reconnect it and retry."
    if "verification error" in lowered:
        return "Firmware verification failed. Try another USB cable or port, then flash again."
    return "Firmware installation failed. Reconnect the controller with a known USB data cable and retry."


def _failure(message: str, code: str, output: str = "", exit_code: int = 1) -> dict[str, Any]:
    return {"ok": False, "message": message, "code": code, "output": output, "exit_code": exit_code}
