from pathlib import Path
from types import SimpleNamespace

import pytest

from litebee import link
from litebee.live import height_frame
from litebee.loader import load_show
from litebee.safety import SafetyError, check_show
from litebee.show import Show
from tools.firmware.archive_paths import output_path
from tools.gen_gallery import Plan, clean, tags_of


ROOT = Path(__file__).resolve().parents[1]


def test_emergency_landing_sends_to_every_drone_before_sleeping(monkeypatch):
    events = []
    connections = {
        str(i): SimpleNamespace(send=lambda frame, i=i: events.append((i, frame)))
        for i in range(10)
    }
    monkeypatch.setattr(link.time, "sleep", lambda delay: events.append(delay))
    sender = SimpleNamespace(connections=lambda: connections)
    assert link.Link.emergency_land(sender) == 10
    round_events = [(i, link.ALL_AUTOLAND) for i in range(10)]
    assert events == round_events + [0.1] + round_events + [0.1] + round_events


@pytest.mark.parametrize("stem", ["circle_f2_01", "circle_f4_01", "circle_f4_02", "circle_f6_01"])
def test_gallery_full_circle_stays_on_mat(stem):
    show = load_show(ROOT / "shows" / "gallery" / f"{stem}.py")
    assert not [f for f in check_show(show, max_height_cm=150) if f.level != "info"]
    coords = [v for path in show.paths().values() for seg in path for pos in seg[2:4] for v in pos[:2]]
    assert min(coords) >= -20 and max(coords) <= 460, (min(coords), max(coords))


def test_gallery_clean_rejects_arc_leaving_declared_area():
    plan = Plan("outside", "", "", "quarter", [])
    plan.add(0, 100, "red", [("circle", (2, 26, 39, 30, "cw"))], 0)
    assert not clean(plan)


def test_manual_height_has_a_hard_ceiling():
    assert height_frame(200, 250) == height_frame(200)
    with pytest.raises(SafetyError, match="200"):
        height_frame(201, 250)


def test_archive_destinations_stay_in_their_canonical_output_root(tmp_path):
    root = (tmp_path / "extracted").resolve()
    assert output_path(root, "nested/file.txt") == root / "nested" / "file.txt"
    with pytest.raises(ValueError, match="каталога вывода"):
        output_path(root, tmp_path / "extracted-backup" / "file.txt")


@pytest.mark.parametrize("stem", ["quarter_buzzer_duet", "quarter_buzzer_scale"])
def test_gallery_buzzer_tags(stem):
    tags = tags_of(load_show(ROOT / "shows" / f"{stem}.py"))
    assert "Зуммер" in tags
    assert "Только свет" not in tags


def test_circle_speed_uses_one_half_turn():
    show = Show("circle")
    d = show.drone(1).takeoff(70, 1).code(13, 1)
    d.circle(4, 13, 15, 2)
    slow_line = d.steps[-1].line
    d.circle(2, 13, 15, 1)
    speed_warnings = [f for f in check_show(show) if f.level == "warn" and "быстрее порога" in f.message]
    assert [f.line for f in speed_warnings] == [d.steps[-1].line]
    assert speed_warnings[0].line != slow_line
    assert "полуоборот" in speed_warnings[0].message
