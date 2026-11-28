"""Read the Steam Deck's built-in grip buttons without grabbing the device."""

import asyncio
import os
from pathlib import Path


_REPORT_HEADER = b"\x01\x00\x09\x40"
# The Valve Deck-state report stores L5/R5 in the low word and L4/R4 in the high word.
_GRIPS = {"L4": 1 << 41, "R4": 1 << 42, "L5": 1 << 15, "R5": 1 << 16}


class GripReports:
    def __init__(self):
        self.previous = None

    def feed(self, report):
        if len(report) != 64 or not report.startswith(_REPORT_HEADER):
            return []
        current = int.from_bytes(report[8:16], "little")
        previous, self.previous = self.previous, current
        if previous is None:
            return []
        changed = previous ^ current
        edges = [(button, bool(current & mask)) for button, mask in _GRIPS.items() if changed & mask]
        return sorted(edges, key=lambda edge: edge[1])


def _steam_grip_device():
    devices = set()
    for node in Path("/sys/class/hidraw").glob("hidraw*"):
        try:
            if (
                "HID_ID=0003:000028DE:00001205" in (node / "device/uevent").read_text().splitlines()
                and any(part.endswith(":1.2") for part in node.resolve(strict=True).parts)
            ):
                devices.add(Path("/dev") / node.name)
        except OSError:
            continue
    if not devices:
        return None
    for process in Path("/proc").glob("[0-9]*"):
        try:
            if (process / "comm").read_text().strip() != "steam":
                continue
            for peer in (process / "fd").iterdir():
                try:
                    device = peer.readlink()
                except OSError:
                    continue
                if device in devices:
                    return device, peer
        except OSError:
            continue
    return None


class SteamDeckGrips:
    def __init__(self, emit):
        self.emit = emit
        self.ready = False

    async def _set_ready(self, ready):
        if self.ready != ready:
            self.ready = ready
            await self.emit({"ready": ready})

    async def run(self):
        while True:
            connection = _steam_grip_device()
            if connection:
                try:
                    await self._read(*connection)
                except OSError:
                    pass
                finally:
                    await self._set_ready(False)
            await asyncio.sleep(1)

    async def _read(self, device, peer):
        fd = os.open(device, os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC)
        try:
            loop = asyncio.get_running_loop()
            reports = GripReports()
            next_peer_check = 0
            while True:
                if loop.time() >= next_peer_check:
                    # Keep Steam as the owner of the device across suspend and restart.
                    if peer.readlink() != device:
                        return
                    next_peer_check = loop.time() + 1
                for _ in range(64):
                    try:
                        report = os.read(fd, 64)
                    except BlockingIOError:
                        break
                    if not report:
                        return
                    edges = reports.feed(report)
                    if reports.previous is not None and not self.ready:
                        await self._set_ready(True)
                    for button, pressed in edges:
                        await self.emit({"controllerId": 0, "button": button, "pressed": pressed})
                await asyncio.sleep(0.02)
        finally:
            os.close(fd)
