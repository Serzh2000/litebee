import builtins
import struct
import threading
import time
from math import cos, hypot, pi
from types import SimpleNamespace

import pytest

from fake_remote import FakeRemote
from litebee import cli, flight, remote, wing
from litebee import show as show_model
from litebee.loader import ShowLoadError, run_show_source
from litebee.mission import CMD_CIRCLEALT, CMD_MOVEXYZ, Mission, MissionStep
from litebee.safety import SafetyError, check_mission, check_position, check_show
from litebee.show import Show, UploadUnsupported, drone_to_mission


@pytest.mark.parametrize("change", ["running", "stale"])
@pytest.mark.parametrize("when", ["upload directly", "before clear", "before start"])
def test_followup_02_checks_telemetry_before_interfering_with_mission(change, when, monkeypatch):
    from litebee.link import DroneConn
    from litebee.mission import rgb_mission

    mission = rgb_mission(1, 2, 3)
    sent = []
    conn = DroneConn("test", SimpleNamespace(sendall=sent.append), 0)

    def receive(checksum, running=0):
        conn._set_telemetry(SimpleNamespace(running=running, checksum=checksum, battery_v=8,
                                           clock=0, as_dict=lambda: {}))

    def change_telemetry():
        if change == "running":
            receive(conn.snapshot().checksum, running=1)
        else:
            conn.last_rx -= 4

    receive(0)
    if when != "before start":
        change_telemetry()

    def deliver_after_last_write(_):
        if sent and sent[-1] == mission.frames()[-1]:
            receive(mission.checksum)

    def log(message):
        if message.startswith("Контрольная сумма"):
            change_telemetry()

    monkeypatch.setattr(flight, "time", SimpleNamespace(sleep=deliver_after_last_write, time=time.time,
                                                       monotonic=time.monotonic))
    link = SimpleNamespace(get=lambda _: conn, whitelist=[conn.ip], tick=0,
                           emergency_land=lambda _: sent.append(b"land"))
    timing = flight.Timing(telemetry_wait=0, after_clear=0, between_steps=0, after_upload=0.1, land_wait=0)
    with pytest.raises((SafetyError, flight.ConnectionLost), match="выполняет миссию|свежей телеметрии"):
        if when == "upload directly":
            flight.upload_mission(conn, mission, timing)
        else:
            flight.run_mission(link, conn.ip, mission, go=True, hold=0, timing=timing, log=log)
    assert sent == ([flight.proto.clear_mission_frame(), *mission.frames()] if when == "before start" else [])


def test_round5_07_rejects_the_old_matching_checksum():
    from litebee.link import DroneConn
    from litebee.mission import rgb_mission

    mission = rgb_mission(1, 2, 3)
    conn = DroneConn("test", SimpleNamespace(sendall=lambda _: None), 0)
    conn._set_telemetry(SimpleNamespace(running=0, checksum=mission.checksum))
    timing = flight.Timing(after_clear=0, between_steps=0, after_upload=0)
    with pytest.raises(flight.MissionRejected) as error:
        flight.upload_mission(conn, mission, timing)
    assert error.value.got is None


@pytest.mark.parametrize("condition", ["checksum", "battery", "abort", "foreign"])
def test_round5_does_not_start_or_land_before_own_start(condition, monkeypatch):
    from litebee.mission import hop_mission

    mission = hop_mission(80, 1)
    sent = []
    abort = threading.Event()
    t = SimpleNamespace(running=0, checksum=mission.checksum, battery_v=8.0, clock=0, as_dict=lambda: {})
    conn = SimpleNamespace(ip="test", lost=False, last_rx=time.time(), snapshot=lambda: t, send=sent.append)
    link = SimpleNamespace(get=lambda _: conn, whitelist=[conn.ip], tick=0,
                           emergency_land=lambda _: sent.append(flight.proto.ALL_AUTOLAND))

    def upload(*_):
        if condition == "checksum":
            t.checksum += 1
        elif condition == "battery":
            t.battery_v = 7.2
        elif condition == "abort":
            abort.set()
        else:
            t.running = 1
            raise flight.MissionRejected(mission.checksum, None)
        return mission.checksum

    monkeypatch.setattr(flight, "upload_mission", upload)
    monkeypatch.setattr(flight, "watch_mission", lambda *a, **kw: "finished")
    expected = {"checksum": flight.MissionRejected, "battery": SafetyError,
                "abort": flight.Aborted, "foreign": flight.MissionRejected}[condition]
    with pytest.raises(expected):
        flight.run_mission(link, conn.ip, mission, go=condition != "foreign", min_volts=7.5, abort=abort,
                           timing=flight.Timing(telemetry_wait=0, land_wait=0), log=lambda _: None)
    assert sent == []


def test_round5_14_compares_both_sides_of_a_rounded_boundary():
    show = Show("jump")
    show.drone(1).code(13, 0.3).code(16, 0).code(16, 1)
    show.drone(2).code(16, 0.1).code(16, 0.2).code(19, 0).code(19, 1)
    assert show.closest_approaches()[0][0] == 120


def test_round5_15_applies_all_instantaneous_final_positions():
    show = Show("jump")
    drone = show.drone(1).code(13, 1).code(15, 0).code(16, 0)
    assert drone.position_at(show.duration) == (160, 40, 0)


@pytest.mark.parametrize("kind", ["takeoff", "set_z"])
@pytest.mark.parametrize("z", [-1, 65536])
def test_round5_16_rejects_invalid_unsigned_height_with_source_line(kind, z):
    drone = Show("height").drone(1)
    getattr(drone, kind)(z, 1)
    with pytest.raises(UploadUnsupported) as error:
        drone_to_mission(drone)
    assert error.value.line == drone.steps[0].line


def test_round5_22_keeps_original_source_on_failed_conversion(tmp_path):
    from litebee.lbg import LbgError, convert

    src = tmp_path / "bad.lbg"
    src.write_bytes(b"not a zip")
    dst = tmp_path / "show.py"
    dst.write_text("previous source", encoding="utf-8")
    with pytest.raises(LbgError):
        convert(src, dst)
    assert dst.read_text(encoding="utf-8") == "previous source"


def test_followup_05_rejects_a_zero_duration_first_leg_when_the_drone_must_move():
    mission = drone_to_mission(Show("start").drone(1).takeoff(80, 1).code(13, 0))
    check_position(mission, SimpleNamespace(x=40, y=40))
    with pytest.raises(SafetyError, match="Первый перелёт к клетке 13"):
        check_position(mission, SimpleNamespace(x=60, y=40))


@pytest.mark.parametrize("seconds", [0, 1])
def test_followup_06_compares_both_sides_of_shared_jump(seconds):
    show = Show("jump")
    show.drone(1).code(13, seconds).code(16, 0)
    show.drone(2).code(16, seconds).code(19, 0)
    assert show.closest_approaches() == [(120, 0, 1, 2)]


def test_followup_07_compacts_instantaneous_led_steps(monkeypatch):
    show = Show("light")
    for number, cell in [(1, 13), (2, 16)]:
        drone = show.drone(number).code(cell, 1)
        for _ in range(5000):
            drone.rgb("black")
    original = show_model._segment_position
    calls = 0

    def counted(segment, time):
        nonlocal calls
        calls += 1
        assert calls < 100_000
        return original(segment, time)

    monkeypatch.setattr(show_model, "_segment_position", counted)
    assert show.closest_approaches() == [(120, 0, 1, 2)]


def test_followup_08_reports_original_out_of_range_height_and_line():
    drone = Show("height").drone(1).code_z(13, 65536, 1)
    line = drone.steps[0].line
    with pytest.raises(UploadUnsupported, match=f"строка {line}") as error:
        drone_to_mission(drone)
    assert error.value.line == line


def test_followup_09_uses_first_code_z_for_start_cell_hint():
    show = Show("start")
    drone = show.drone(1).code_z(13, 80, 1).code(26, 1)
    assert any(f.level == "info" and f.line == drone.steps[0].line and "поставьте дрон на клетку 13" in f.message
               for f in check_show(show))


def test_followup_10_detects_arc_leaving_mat_between_chords():
    show = Show("arc")
    drone = show.drone(1).code(0, 1).circle(1, 0, 55, 0.8, "cw")
    assert any(f.level == "error" and f.line == drone.steps[-1].line and "полёт выходит за рабочую область" in f.message
               for f in check_show(show))


@pytest.fixture
def simulated_wing(tmp_path, monkeypatch):
    fake = FakeRemote(drone_linked=True, version=(123, 111))
    monkeypatch.setattr(cli, "LAND_FLAG", str(tmp_path / "LAND_NOW"))
    monkeypatch.setattr(wing, "DEFAULT_TIMING", wing.WingTiming(0, 0.05, 0, 0, 0, 0, 0.01))
    monkeypatch.setattr(remote, "open_link", lambda *a, **kw: remote.RemoteLink(fake, allow_commands=kw["allow_commands"]))
    args = ["wing-fly", "--go", "--forward", "10", "--land-flag", str(tmp_path / "LAND_NOW")]
    return fake, args


@pytest.mark.parametrize("abort", [False, True])
def test_01_wing_log_failure_cannot_prevent_landing(simulated_wing, monkeypatch, abort):
    fake, args = simulated_wing
    real_open = builtins.open

    def failing_log(path, *a, **kw):
        if "flight_logs" in str(path) and wing.takeoff_msg() in fake.commands:
            raise OSError("disk full")
        return real_open(path, *a, **kw)

    def stop_after_takeoff(_, payload):
        if abort and payload == wing.takeoff_msg():
            with real_open(args[-1], "w"):
                pass

    fake.on_command = stop_after_takeoff
    monkeypatch.setattr(builtins, "open", failing_log)
    try:
        assert cli.main(args) == int(abort)
    finally:
        assert fake.commands[-3:] == [wing.land_msg()] * 3


def test_02_mission_lands_if_telemetry_stops_on_open_socket(monkeypatch):
    conn = SimpleNamespace(ip="test", lost=False, last_rx=time.time())
    conn.snapshot = lambda: SimpleNamespace(running=0, z=80, battery_v=8, as_dict=lambda: {})
    participants = []
    link = SimpleNamespace(get=lambda ip: conn, whitelist=["test"], land_participant=participants.append)
    for name in ("preflight", "upload_mission"):
        monkeypatch.setattr(flight, name, lambda *a, **kw: None)
    monkeypatch.setattr(flight, "start_mission", lambda *a, **kw: setattr(conn, "last_rx", time.time() - 4))
    mission = SimpleNamespace(total_seconds=0, can_fly=True)
    timing = flight.Timing(telemetry_wait=0, run_margin=0.05, land_wait=0, poll=0.001)
    with pytest.raises(flight.ConnectionLost):
        flight.run_mission(link, conn.ip, mission, go=True, timing=timing, log=lambda _: None)
    assert len(participants) == 1 and participants[0] is conn


def test_04_wing_validates_selected_speed_before_takeoff(simulated_wing):
    fake, args = simulated_wing
    args[3] = "50"
    assert cli.main(args + ["--speed", "5"]) == 1
    assert fake.commands == []


def test_05_empty_remote_packets_are_silence(simulated_wing, monkeypatch):
    fake, args = simulated_wing
    monkeypatch.setattr(wing, "SILENCE_S", 0.08)

    def disconnect(_, payload):
        if payload == wing.takeoff_msg():
            fake.packet = bytes(30)

    fake.on_command = disconnect
    assert cli.main(args) == 1
    assert fake.commands[-3:] == [wing.land_msg()] * 3


def test_06_cli_reports_failed_start_timeout(simulated_wing, monkeypatch, capsys):
    link = SimpleNamespace(wait_for=lambda *a: None, close=lambda: None)
    monkeypatch.setattr(cli, "_link", lambda *a: link)
    monkeypatch.setattr(cli, "run_mission", lambda *a, **kw: flight.FlightResult(started=True, outcome="timeout"))
    args = SimpleNamespace(cmd="hop", drone=["test"], land_flag=simulated_wing[1][-1])
    assert cli._run(args, None, True) == 1
    assert "timeout" in capsys.readouterr().out


def test_07_closest_approach_between_ticks():
    show = Show("crossing")
    show.drone(1).code(13, 0).takeoff(80, 1).code(15, 0.9)
    show.drone(2).code(27, 0).takeoff(124, 1).code(25, 0.9)
    distance, t, a, b = show.closest_approaches()[0]
    assert (a, b) == (1, 2)
    assert (distance, t) == pytest.approx((hypot(40, 44), 1.45))
    assert any(f.level == "warn" and "сближаются" in f.message for f in check_show(show))


def test_07_orbit_chord_and_stationary_tail():
    show = Show("chord")
    show.drone(1).code(13, 0).circle(1, 13, 15, 0.9)
    show.drone(2).code(26, 0)
    distance, t, _, _ = show.closest_approaches()[0]
    assert (distance, t) == pytest.approx((40 * (1 - cos(pi / 18)), 0.45))


@pytest.mark.parametrize("kind", ["circle", "circle_z"])
def test_08_checks_circle_speed(kind):
    show = Show("fast circle")
    d = show.drone(1).takeoff(70, 1).code(13, 1)
    getattr(d, kind)(*((1, 13, 15, 1) if kind == "circle" else (13, 14, 80, 1)))
    assert any(f.level == "warn" and "быстрее порога" in f.message and f.line == d.steps[-1].line
               for f in check_show(show))


def test_09_circle_before_first_cell_warns():
    show = Show("unknown start")
    d = show.drone(1).takeoff(80, 1).circle(1, 13, 15, 1).code(13, 1)
    assert any(f.level == "warn" and "круг без стартовой клетки" in f.message and f.line == d.steps[1].line
               for f in check_show(show))


def test_09_circle_z_requires_a_position_fix():
    d = Show("circle").drone(1).takeoff(80, 1).circle_z(13, 15, 0, 1)
    with pytest.raises(SafetyError, match="нет позиции по коврику"):
        check_position(drone_to_mission(d), SimpleNamespace(x=0, y=0))


def test_10_land_on_holds_height_after_circles():
    d = Show("landing").drone(1).takeoff(80, 1).code(13, 1)
    d.circle_z(13, 15, 20, 2).circle_z(13, 15, -5, 2).land_on(13)
    assert d.steps[-3].args["z"] == 95


@pytest.mark.parametrize("kind", ["code_z", "circle_z"])
def test_13_negative_altitude_refused_on_source_line(kind):
    show = Show("negative altitude")
    d = show.drone(1).takeoff(80, 1).code(13, 1)
    getattr(d, kind)(*((13, -1, 1) if kind == "code_z" else (13, 15, -81, 1)))
    line = d.steps[-1].line
    with pytest.raises(UploadUnsupported, match=f"строка {line}"):
        drone_to_mission(d)
    assert any(f.level == "error" and f.line == line for f in check_show(show))


@pytest.mark.parametrize("cmd, offset", [(CMD_MOVEXYZ, 4), (CMD_CIRCLEALT, 6)])
def test_13_negative_height_in_packed_mission_is_refused(cmd, offset):
    data = bytearray(12)
    struct.pack_into("<h", data, offset, -1)
    assert any(f.level == "error" and "высота ниже 0 см" in f.message
               for f in check_mission(Mission([MissionStep(cmd, 10, data)])))


def test_14_timeline_overflow_is_reported_without_traceback():
    show = Show("long")
    d = show.drone(1).calibrate(6554)
    with pytest.raises(UploadUnsupported, match=f"6553.*строка {d.steps[0].line}"):
        drone_to_mission(d)
    assert any(f.line == d.steps[0].line and "6553" in f.message for f in check_show(show))


@pytest.mark.parametrize("number", ["01", True, 0, -1, 1.5])
def test_26_invalid_drone_number_reports_source_line(number):
    with pytest.raises(ValueError, match=r"Номер дрона.*строка \d+"):
        Show("invalid").drone(number)


def test_26_show_loader_reports_invalid_number_with_line_once():
    with pytest.raises(ShowLoadError) as error:
        run_show_source("from litebee_show import Show\nshow = Show('invalid')\nshow.drone('01')\n")
    assert error.value.line == 3
    assert str(error.value) == "ValueError: Номер дрона должен быть целым числом от 1 (строка 3)"


@pytest.mark.parametrize("threshold", [float("nan"), float("inf"), -float("inf")])
def test_10_rejects_nonfinite_battery_thresholds(threshold):
    from litebee.safety import check_battery

    with pytest.raises(SafetyError, match="конечным"):
        check_battery(6.5, threshold)
    with pytest.raises(SafetyError, match="конечным"):
        wing.WingFlight(None, min_volts=threshold)


@pytest.mark.parametrize("command", ["hop", "wing-fly"])
def test_10_cli_rejects_nan_before_opening_link(command, monkeypatch):
    def unexpected(*args, **kwargs):
        pytest.fail("opened a link with an invalid battery threshold")

    monkeypatch.setattr(cli, "_link", unexpected)
    monkeypatch.setattr(remote, "open_link", unexpected)
    args = SimpleNamespace(cmd=command, min_volts=float("nan"), height=80, hover=1, max_height=150, go=False,
                           forward=10, right=0, speed=15, serial=None)
    handler = cli.cmd_hop if command == "hop" else cli.cmd_wing_fly
    assert handler(args) == 1


def test_13_checks_vertical_distance_of_first_xyz_move():
    d = Show("climb").drone(1)
    d.takeoff(50, 1)
    d.code_z(15, 130, 1)
    mission = drone_to_mission(d)
    check_position(mission, SimpleNamespace(x=120, y=40))
    with pytest.raises(SafetyError, match="113 см/с"):
        check_position(mission, SimpleNamespace(x=40, y=40))


@pytest.mark.parametrize("call", ["circle(1, 13, 15, 4, rotate={})", "circle_z(13, 15, 20, 4, rotate={})"])
def test_14_circle_direction_matches_the_simulator_and_reports_invalid_input(call):
    source = "from litebee import Show\nshow = Show('turn')\nd = show.drone(1)\nd.takeoff(50, 1)\nd.code(13, 1)\nd." + call
    for direction, expected, wire in [("'CW'", "cw", 0), ("'CCW'", "ccw", 1), ("0", "cw", 0), ("1", "ccw", 1)]:
        d = run_show_source(source.format(direction)).drones[1]
        assert d.steps[-1].args["rotate"] == expected
        assert show_model.circle_geometry(d.steps[-1], 40, 40)[-1] == (-pi if wire == 0 else pi)
        if call.startswith("circle_z"):
            assert drone_to_mission(d).steps[-1].data[8] == wire
    with pytest.raises(ShowLoadError, match="строка 6") as error:
        run_show_source(source.format("'clockwise'"))
    assert error.value.line == 6


@pytest.mark.parametrize(("x", "y", "cell"), [(20, 40, 13), (60, 40, 14), (40, 20, 13), (40, 60, 25),
                                               (-20, 440, 132), (440, -20, 11), (460, 40, None), (40, 460, None),
                                               (-21, 40, None), (40, -21, None)])
def test_16_cell_midpoints(x, y, cell):
    from litebee import protocol

    assert protocol.decode_telemetry(protocol.encode_telemetry(x=x, y=y, z=0, volts=8, running=0,
                                                              checksum=0)).cell == cell


@pytest.mark.parametrize("invalid", ["count", "command"])
def test_17_unencodable_mission_never_clears_the_drone(invalid):
    from litebee.link import DroneConn
    from litebee.mission import rgb_mission

    mission = rgb_mission(1, 2, 3)
    if invalid == "count":
        mission.steps *= 256
    else:
        mission.steps[0].cmd = 256
    sent = []
    conn = DroneConn("test", SimpleNamespace(sendall=sent.append), 0)
    conn._set_telemetry(SimpleNamespace(running=0))
    with pytest.raises(ValueError):
        flight.upload_mission(conn, mission, timing=flight.Timing(after_clear=0))
    assert sent == []


@pytest.mark.parametrize("reconnect_before_cleanup", [True, False])
def test_05_automatic_landing_follows_only_the_original_board(monkeypatch, reconnect_before_cleanup):
    from litebee.link import DroneConn, Link
    from litebee.mission import hop_mission
    from litebee.protocol import ALL_AUTOLAND, encode_telemetry, frame

    link = Link("127.0.0.1", tcp_port=0, udp_remote_port=0)
    ip = link.pc_ip
    mission = hop_mission(80, 1)
    original_id, other_id = (1, 23, 4, 5), (12, 3, 4, 5)
    original_frames, other_frames, matching_frames = [], [], []

    def connect(id_bytes, sent):
        payload = encode_telemetry(x=0, y=0, z=0, volts=8, running=0, checksum=mission.checksum,
                                   id_bytes=id_bytes)
        packets = iter((frame([len(payload), 0, 1, 8, *payload]), None))
        def recv(_):
            packet = next(packets)
            if packet is None:
                conn.lost = True
                return b""
            return packet
        conn = DroneConn(ip, SimpleNamespace(recv=recv, sendall=sent.append), 0)
        link.drones[ip] = conn
        link._reader(conn)
        conn.lost = False
        return conn

    original = connect(original_id, original_frames)
    link.whitelist = {ip}
    monkeypatch.setattr(flight, "upload_mission", lambda *_: mission.checksum)
    monkeypatch.setattr(link, "_spawn", lambda target, *args: target(*args))

    def watch(*args, **kwargs):
        original.lost = True
        if reconnect_before_cleanup:
            connect(original_id, matching_frames)
        raise flight.ConnectionLost("test disconnect")

    monkeypatch.setattr(flight, "watch_mission", watch)
    with pytest.raises(flight.ConnectionLost):
        flight.run_mission(link, ip, mission, go=True, timing=flight.Timing(telemetry_wait=0, land_wait=0),
                           log=lambda _: None)
    if not reconnect_before_cleanup:
        connect(other_id, other_frames)
        connect(original_id, matching_frames)
    assert ALL_AUTOLAND not in other_frames
    assert matching_frames.count(ALL_AUTOLAND) == 3


def test_05_replacement_during_landing_never_uses_the_new_socket(monkeypatch):
    from litebee.link import DroneConn, Link
    from litebee.mission import hop_mission
    from litebee.protocol import ALL_AUTOLAND, decode_telemetry, encode_telemetry

    link = Link("127.0.0.1", tcp_port=0, udp_remote_port=0, whitelist={"127.0.0.1"})
    ip = link.pc_ip
    mission = hop_mission(80, 1)
    original_frames, foreign_frames = [], []

    def connection(sent, id_bytes):
        conn = DroneConn(ip, SimpleNamespace(sendall=sent.append), 0)
        conn._set_telemetry(decode_telemetry(encode_telemetry(x=0, y=0, z=0, volts=8, running=0,
                                                              checksum=mission.checksum, id_bytes=id_bytes)))
        return conn

    original = connection(original_frames, (1, 23, 4, 5))
    foreign = connection(foreign_frames, (12, 3, 4, 5))
    link.drones[ip] = original
    get = link.get
    cleanup = False

    def replace_after_lookup(ip):
        current = get(ip)
        if cleanup:
            link.drones[ip] = foreign
        return current

    def watch(*args, **kwargs):
        nonlocal cleanup
        cleanup = True
        raise flight.Aborted("test abort")

    monkeypatch.setattr(link, "get", replace_after_lookup)
    monkeypatch.setattr(flight, "watch_mission", watch)
    monkeypatch.setattr(flight, "upload_mission", lambda *_: mission.checksum)
    with pytest.raises(flight.Aborted):
        flight.run_mission(link, ip, mission, go=True, timing=flight.Timing(telemetry_wait=0, land_wait=0),
                           log=lambda _: None)
    assert ALL_AUTOLAND not in foreign_frames
