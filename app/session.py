"""Bridges the window and the litebee core: link, per-drone state, upload/start workers.

Nothing here starts motors unless `start()` is called while `armed` is True,
and `armed` is reset after every flight and whenever a drone's link is lost.
"""
import threading
import time
from dataclasses import dataclass
from typing import Dict, Optional

from PySide6.QtCore import QObject, Signal

from litebee import protocol as proto
from litebee.flight import (Aborted, ConnectionLost, MissionRejected, Timing, start_mission,
                            upload_mission, watch_mission)
from litebee.link import DroneConn, Link
from litebee.mission import DEFAULT_MAX_HEIGHT_CM, Mission, resolve_max_height
from litebee.safety import MIN_VOLTS, SafetyError, check_position, preflight

# card states (docs/UI_DESIGN.md)
NO_LINK, READY, LOADED, ARMED, FLYING, LANDING, ERROR = (
    "Нет связи", "Готов", "Миссия загружена", "Взведён", "Летит", "Посадка", "Ошибка")


@dataclass
class DroneView:
    ip: str
    state: str
    volts: Optional[float] = None
    z: Optional[int] = None
    running: bool = False
    x: Optional[int] = None
    y: Optional[int] = None
    has_fix: bool = False             # False for x = y = 0: no position on the mat
    cell: Optional[int] = None        # mat cell under the drone (None without a fix or off the mat)


@dataclass(frozen=True)
class VerifiedUpload:
    mission: Mission
    conn: DroneConn
    min_volts: float


class FlightController(QObject):
    log = Signal(str)
    changed = Signal()              # states / telemetry / link changed
    armed_changed = Signal(bool)
    busy_changed = Signal(bool)     # an upload or a flight is in progress

    def __init__(self, parent=None, timing: Timing = Timing()):
        super().__init__(parent)
        self.timing = timing
        self.max_height_cm = DEFAULT_MAX_HEIGHT_CM      # active height limit (the window sets it)
        self.link: Optional[Link] = None
        self.armed = False
        self.busy = False
        self.flying = False
        self.abort = threading.Event()
        self.loaded: Dict[str, VerifiedUpload] = {}
        self._upload_lock = threading.Lock()
        self._uploads = {}
        self._flight_thread: Optional[threading.Thread] = None
        self._emergency_threads = []
        self.errors: Dict[str, str] = {}
        self.landing_until: Dict[str, float] = {}
        self._known = {}

    # ---- link --------------------------------------------------------------

    @property
    def connected(self) -> bool:
        return self.link is not None

    def connect_link(self, pc_ip: str, drone_ips, tcp_port: int, udp_port: int):
        """Start the link. Raises OSError when the TCP port is busy, ValueError on bad arguments."""
        self.disconnect_link()
        link = Link(pc_ip, tcp_port=tcp_port, udp_remote_port=udp_port,
                    whitelist=set(drone_ips) or None, announce_targets=list(drone_ips),
                    log=lambda m: self.log.emit(m))
        link.start()
        self.link = link
        self.changed.emit()

    def disconnect_link(self):
        if self.link:
            self.abort.set()
            workers = [self._flight_thread, *self._emergency_threads]
            deadline = time.monotonic() + 1.0
            for worker in workers:
                if worker is not None:
                    worker.join(timeout=max(0, deadline - time.monotonic()))
            self._emergency_threads.clear()
            link, self.link = self.link, None
            link.close()
        self.discard_upload()
        self._known.clear()
        self._set_armed(False)
        self.changed.emit()

    def drone_ips(self):
        if not self.link:
            return []
        return sorted(self.link.connections())

    def view(self, ip: str) -> DroneView:
        conn = self.link.get(ip) if self.link else None
        if conn is None or conn.lost:
            return DroneView(ip, NO_LINK)
        t = conn.snapshot()
        if ip in self.errors:
            state = ERROR
        elif self.landing_until.get(ip, 0) > time.time():
            state = LANDING
        elif self.flying and t and t.running:
            state = FLYING
        elif self.flying:
            state = FLYING
        elif (upload := self.loaded.get(ip)) is not None and upload.conn is conn:
            state = ARMED if self.armed else LOADED
        else:
            state = READY
        return DroneView(ip, state, t.battery_v if t else None, t.z if t else None, bool(t and t.running),
                         t.x if t else None, t.y if t else None, bool(t and t.has_fix), t.cell if t else None)

    def _sync_connections(self):
        if not self.link:
            return False
        connections = self.link.connections()
        lost = [ip for ip, c in self._known.items() if c.lost or connections.get(ip) is not c]
        for ip in lost:
            del self._known[ip]
            self.log.emit(f"Дрон {ip} потерял связь. Он садится, проверьте питание")
            self.discard_upload(ip)
        if lost and self.armed:
            self._set_armed(False)
        for ip, conn in connections.items():
            if not conn.lost and ip not in self._known:
                self._known[ip] = conn
                self.log.emit(f"Дрон {ip} в сети")
        return bool(lost)

    def poll(self):
        """Called by a timer: detect lost links (reset arming), register new ones."""
        if self.link:
            self._sync_connections()
            self.changed.emit()

    # ---- arming ------------------------------------------------------------

    def _set_armed(self, value: bool):
        if self.armed != value:
            self.armed = value
            self.armed_changed.emit(value)

    def set_armed(self, value: bool):
        if value:
            verified = all(self.verified_upload(ip) is not None for ip in list(self.loaded))
            synchronized = not self._sync_connections()
            value = verified and synchronized
        self._set_armed(bool(value) and self.connected)

    def _set_busy(self, value):
        self.busy = value
        self.busy_changed.emit(value)

    def set_max_height(self, value) -> int:
        """Set the height limit used by upload and start. SafetyError outside 20-200 cm."""
        self.max_height_cm = resolve_max_height(value)
        return self.max_height_cm

    # ---- upload ------------------------------------------------------------

    def discard_upload(self, ip=None):
        """Invalidate completed and in-flight uploads when their project, role or connection changes."""
        with self._upload_lock:
            if ip is None:
                changed = bool(self.loaded or self._uploads)
                self.loaded.clear()
                self._uploads.clear()
            else:
                loaded = self.loaded.pop(ip, None)
                pending = self._uploads.pop(ip, None)
                changed = loaded is not None or pending is not None
        if changed:
            self._set_armed(False)

    def verified_upload(self, ip: str) -> Optional[VerifiedUpload]:
        upload = self.loaded.get(ip)
        if upload is not None and (not self.link or upload.conn.lost or self.link.get(ip) is not upload.conn):
            self.discard_upload(ip)
            return None
        return upload

    def upload(self, ip: str, mission: Mission, min_volts=None):
        """Verify battery, upload and check the checksum in a worker thread."""
        if self.busy:
            return
        self.discard_upload(ip)
        token = object()
        with self._upload_lock:
            self._uploads[ip] = token
        self._set_busy(True)
        self.errors.pop(ip, None)
        threshold = MIN_VOLTS if min_volts is None else min_volts
        threading.Thread(target=self._upload_worker, args=(self.link, ip, mission, token, threshold),
                         daemon=True).start()

    def _upload_worker(self, link, ip, mission, token, min_volts):
        try:
            conn = link.get(ip) if link else None
            if conn is None or conn.lost:
                raise ConnectionLost(f"Дрон {ip} не подключён")
            t = conn.snapshot()
            preflight(mission, ip=ip, whitelist=link.whitelist, volts=t.battery_v if t else None,
                      min_volts=min_volts, max_height_cm=self.max_height_cm, telemetry=t)
            upload_mission(conn, mission, self.timing, lambda m: self.log.emit(m))
            with self._upload_lock:
                if self._uploads.get(ip) is not token or self.link is not link or link.get(ip) is not conn or conn.lost:
                    return
                self.loaded[ip] = VerifiedUpload(mission, conn, min_volts)
            self.log.emit(f"Дрон {ip}: миссия загружена, контрольная сумма {mission.checksum} совпала")
        except MissionRejected as e:
            self.errors[ip] = str(e)
            self.log.emit(f"Дрон {ip}: миссия не принята. Ждали контрольную сумму {e.expected}, "
                          f"получили {e.got}. Загрузите ещё раз")
        except SafetyError as e:
            self.errors[ip] = str(e)
            self.log.emit(f"Дрон {ip}: {e}")
        except (ConnectionLost, OSError) as e:
            self.errors[ip] = str(e)
            self.log.emit(f"Дрон {ip} потерял связь во время загрузки. Проверьте питание и повторите")
        finally:
            with self._upload_lock:
                if self._uploads.get(ip) is token:
                    del self._uploads[ip]
            self._set_busy(False)
            self.changed.emit()

    # ---- start -------------------------------------------------------------

    def start(self, ip: str):
        """Start the loaded mission. Refused unless armed. Runs and watches in a worker thread."""
        if self.busy or self.flying:
            return
        upload = self.verified_upload(ip)
        if not self.armed:
            self.log.emit("Дрон не взведён, старт отменён")
            return
        if upload is None:
            self.log.emit("Миссия не загружена, старт отменён")
            return
        mission = upload.mission
        try:                        # cell moves: the drone must still have a fix near the first cell
            check_position(mission, upload.conn.snapshot())
        except SafetyError as e:
            self.log.emit(f"Дрон {ip}: {e}")
            return
        if mission.can_fly and mission.max_height_cm > self.max_height_cm:   # limit lowered after the upload
            self.log.emit(f"Высота {mission.max_height_cm} см больше лимита {self.max_height_cm} см. "
                          "Старт отменён, проверьте шоу и загрузите миссию ещё раз")
            return
        self.abort.clear()
        self._set_busy(True)
        self.flying = True
        self._flight_thread = threading.Thread(target=self._flight_worker, args=(self.link, upload), daemon=True)
        self._flight_thread.start()
        self.changed.emit()

    def _flight_worker(self, link, upload: VerifiedUpload):
        mission, conn = upload.mission, upload.conn
        ip = conn.ip
        started = False
        try:
            tick = start_mission(link, conn, mission, arm=self.armed, min_volts=upload.min_volts, abort=self.abort)
            started = True
            self.log.emit(f"Старт отправлен (t={tick})")
            if mission.can_fly:
                outcome = watch_mission(conn, mission, abort=self.abort, timing=self.timing,
                                        log=lambda m: self.log.emit(m))
                if outcome == "timeout":
                    message = "Истекло время ожидания подтверждения завершения полёта"
                    self.errors[ip] = message
                    self.log.emit(f"Дрон {ip}: {message}. Отправляется страховочная посадка")
            else:
                watch_mission(conn, mission, abort=self.abort, timing=self.timing, time_limit=8,
                              log=lambda m: self.log.emit(m))
                conn.send(proto.stop_frame())
        except Aborted:
            self.log.emit(f"Дрон {ip}: {'посадка по команде оператора' if started else 'старт отменён'}")
        except ConnectionLost:
            self.errors[ip] = "потеря связи"
            self.log.emit(f"Дрон {ip} потерял связь. Проверьте питание")
        except (SafetyError, MissionRejected) as e:
            self.errors[ip] = str(e)
            self.log.emit(f"Дрон {ip}: {e}")
        except Exception as e:
            self.errors[ip] = repr(e)
            self.log.emit(f"Дрон {ip}: ошибка {e!r}")
        finally:
            if started:
                self.landing_until[ip] = time.time() + 3
                link.land_participant(conn)
            self.discard_upload(ip)
            self.flying = False
            self._set_armed(False)                  # arming never survives a flight
            self._set_busy(False)
            self.changed.emit()

    # ---- emergency ---------------------------------------------------------

    def emergency(self):
        """Land everything now. Always safe to call; with no drones it only resets the state."""
        self.abort.set()
        if self.link:
            ips = list(self.link.connections())
            for ip in ips:
                self.landing_until[ip] = time.time() + 3
            self._emergency_threads = [worker for worker in self._emergency_threads if worker.is_alive()]
            worker = threading.Thread(target=self.link.emergency_land, daemon=True)
            self._emergency_threads.append(worker)
            worker.start()
            self.log.emit(f"Аварийная посадка: кадр посадки отправляется дронам: {len(ips)}")
        else:
            self.log.emit("Аварийная посадка: дронов нет, симуляция остановлена")
        self._set_armed(False)
        self.changed.emit()

    def shutdown(self):
        self.disconnect_link()
