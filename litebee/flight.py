"""Upload, verify, start and watch a mission on one drone, with emergency landing.

Port of the flow in tools/legacy/drone_hop.py and tools/legacy/drone_color.py. Nothing here starts motors
unless `arm=True` / `go=True` is passed explicitly.

The flight sends emergency landing (all_autoLand) after its own start, including
on errors, abort and connection loss.
"""
import os
import threading
import time
from dataclasses import dataclass, field
from typing import Callable, Optional

from . import protocol as proto
from .link import DroneConn, Link
from .mission import Mission
from .safety import MIN_VOLTS, SafetyError, check_battery, check_land_flag, check_position, preflight, validate_min_volts


class MissionRejected(Exception):
    """The drone's checksum does not match the mission we sent."""

    def __init__(self, expected, got):
        super().__init__(f"Дрон не принял миссию: ждали контрольную сумму {expected}, получили {got}. Загрузите миссию ещё раз")
        self.expected, self.got = expected, got


class Aborted(Exception):
    pass


class ConnectionLost(Exception):
    pass


class _MissionRunning(SafetyError):
    pass


class _TelemetryUnavailable(ConnectionLost):
    pass


TELEMETRY_MAX_AGE_S = 3.0


@dataclass
class Timing:
    """Pauses of the original scripts; tests shorten them."""
    telemetry_wait: float = 1.5     # settle before reading the first telemetry
    after_clear: float = 0.3
    between_steps: float = 0.02
    after_upload: float = 1.2
    poll: float = 0.1
    run_margin: float = 20.0        # seconds beyond the mission length before giving up
    land_wait: float = 2.0


def _wait_telemetry(conn: DroneConn, timing: Timing):
    time.sleep(timing.telemetry_wait)  # let the first telemetry frames arrive
    end = time.time() + 3
    t = conn.snapshot()
    while t is None and time.time() < end:
        time.sleep(0.05)
        t = conn.snapshot()


def _idle_telemetry(conn: DroneConn, action: str):
    last_rx = conn.last_rx
    t = conn.snapshot()
    if conn.lost or t is None or time.time() - last_rx > TELEMETRY_MAX_AGE_S:
        raise _TelemetryUnavailable(f"Дрон {conn.ip}: нет свежей телеметрии, {action}")
    if t.running == 1:
        raise _MissionRunning(f"Дрон {conn.ip} выполняет миссию, {action}")
    return t


def upload_mission(conn: DroneConn, mission: Mission, timing: Timing = Timing(),
                   log: Callable[[str], None] = lambda m: None) -> int:
    """Clear, send all steps and verify the checksum. Returns the checksum the drone reports.
    Raises MissionRejected on a mismatch. Does not start anything."""
    _idle_telemetry(conn, "загрузка недоступна")
    frames = mission.frames()
    conn.send(proto.clear_mission_frame())  # clear any old mission
    time.sleep(timing.after_clear)
    for i, f in enumerate(frames):
        conn.send(f)
        if i + 1 < len(frames):
            time.sleep(timing.between_steps)
    after_write = conn.telemetry_count
    expected = mission.checksum
    deadline = time.monotonic() + timing.after_upload
    got = None
    while not conn.lost:
        t = conn.snapshot(after=after_write)
        if t is not None:
            got = t.checksum
            if got == expected:
                break
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        time.sleep(min(timing.poll, remaining))
    log(f"Контрольная сумма дрона {got}, ждали {expected}: {'совпала' if got == expected else 'НЕ совпала'}")
    if got != expected:
        raise MissionRejected(expected, got)
    return got


def start_mission(link: Link, conn: DroneConn, mission: Mission, *, arm: bool,
                  min_volts: float = MIN_VOLTS, abort: Optional[threading.Event] = None,
                  log: Callable[[str], None] = lambda m: None) -> int:
    """Send the start frame. Refuses unless arm=True and (for flying missions) the
    drone's IP is whitelisted. Returns the start tick."""
    validate_min_volts(min_volts)
    if not arm:
        raise SafetyError("Дрон не взведён, старт отменён")
    if mission.can_fly and (not link.whitelist or conn.ip not in link.whitelist):
        raise SafetyError(f"IP {conn.ip} не в белом списке, старт отменён")
    t = _idle_telemetry(conn, "старт отменён")
    if t.checksum != mission.checksum:
        raise MissionRejected(mission.checksum, t.checksum)
    if mission.can_fly:
        check_battery(t.battery_v, min_volts)
        check_position(mission, t)      # cell moves: a position fix near the first cell, checked again at start
    tick = proto.start_tick(t.clock, link.tick)
    if abort is not None and abort.is_set():
        raise Aborted("Прервано оператором")
    if link.get(conn.ip) is not conn or conn.lost:
        raise ConnectionLost(f"Дрон {conn.ip} потерял связь перед стартом")
    conn.send(proto.start_frame(tick))
    log(f"Старт отправлен (t={tick})")
    return tick


def watch_mission(conn: DroneConn, mission: Mission, *, abort: Optional[threading.Event] = None,
                  land_flag: Optional[str] = None, timing: Timing = Timing(),
                  log: Callable[[str], None] = lambda m: None, time_limit: Optional[float] = None) -> str:
    """Watch a started mission. Returns "finished" or "timeout"; raises Aborted / ConnectionLost."""
    deadline = time.time() + (time_limit if time_limit is not None else mission.total_seconds + timing.run_margin)
    seen_running, last = False, None
    while time.time() < deadline:
        if conn.lost:
            raise ConnectionLost(f"Дрон {conn.ip} потерял связь")
        if (abort is not None and abort.is_set()) or (land_flag and os.path.exists(land_flag)):
            raise Aborted("Прервано оператором")
        t = conn.snapshot()
        if time.time() - conn.last_rx > TELEMETRY_MAX_AGE_S:
            raise ConnectionLost(f"Дрон {conn.ip}: поток телеметрии остановился")
        if t:
            state = (t.running, t.z, t.battery_v)
            if state != last:
                last = state
                log(f"running={state[0]} z={state[1]} volts={state[2]}")
            seen_running |= bool(t.running)
            if seen_running and not t.running:
                log("Миссия завершена")
                return "finished"
        time.sleep(timing.poll)
    return "timeout"


@dataclass
class FlightResult:
    uploaded: bool = False
    started: bool = False
    outcome: str = ""            # "dry-run" | "finished" | "timeout"
    checksum: Optional[int] = None
    events: list = field(default_factory=list)


def run_mission(link: Link, ip: str, mission: Mission, *, go: bool = False,
                min_volts: float = MIN_VOLTS, max_height_cm: Optional[int] = None,
                hold: Optional[float] = None, abort: Optional[threading.Event] = None,
                land_flag: Optional[str] = None, timing: Timing = Timing(), log: Callable[[str], None] = print) -> FlightResult:
    """Full flow on one connected drone: preflight, upload, verify, (start, watch).

    Without go=True the mission is only uploaded and verified. For LED-only
    missions `hold` is how long to watch before sending the stop frame.
    A refusal from the telemetry guard leaves the drone's current mission alone.
    """
    result = FlightResult()
    conn = link.get(ip)
    if conn is None:
        raise ConnectionLost(f"Дрон {ip} не подключён")
    started = False
    try:
        _wait_telemetry(conn, timing)
        t = _idle_telemetry(conn, "загрузка недоступна")
        log(f"Телеметрия: {t.as_dict()}")
        preflight(mission, ip=ip, whitelist=link.whitelist, volts=t.battery_v,
                  min_volts=min_volts, max_height_cm=max_height_cm, telemetry=t)
        result.checksum = upload_mission(conn, mission, timing, log)
        result.uploaded = True
        if not go:
            result.outcome = "dry-run"
            log("Миссия загружена и проверена, моторы НЕ запущены (нет --go)")
            return result
        check_land_flag(land_flag)
        tick = start_mission(link, conn, mission, arm=True, min_volts=min_volts, abort=abort)
        started = result.started = True
        log(f"Старт отправлен (t={tick})")
        if mission.can_fly:
            result.outcome = watch_mission(conn, mission, abort=abort, land_flag=land_flag,
                                           timing=timing, log=log)
        else:  # LED-only: watch for `hold` seconds, then stop
            watch_mission(conn, mission, abort=abort, land_flag=land_flag, timing=timing, log=log,
                          time_limit=hold if hold is not None else 8)
            conn.send(proto.stop_frame())
            log("Стоп отправлен")
            result.outcome = "finished"
        return result
    finally:
        if started:
            sent = link.land_participant(conn)
            log("all_autoLand отправлен как страховка" if sent else
                "Посадка ожидает восстановления связи с дроном")
            time.sleep(timing.land_wait)
