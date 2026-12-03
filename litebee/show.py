"""Describe a LiteBee Wing formation show in Python and check it offline.

Mirrors the blocks of the LiteBee Go "litebeeWingFormation" extension:
position is a QR-mat cell number (code = col + 12 * row, 40 cm cells), heights
are in cm, step durations in seconds. Nothing here talks to a drone.

Model assumptions (they are guesses, not measured):
  * the start position is not in the project files; a drone is assumed to
    begin under its first target cell, on the ground;
  * landing takes LAND_SECONDS (3 s) in the simulation (in an uploaded mission
    the autoLand step adds no time, as in tools/legacy/drone_hop.py);
  * circle: the centre is the midpoint of the two cells, `count` is in half
    turns, and which way "cw" turns on the mat is a guess;
  * every move is a straight line at constant speed.
"""
import sys
from bisect import bisect_left
import struct
from dataclasses import dataclass, field
from itertools import combinations
from math import atan2, cos, dist, isfinite, pi, sin, sqrt, tau
from typing import List, Optional

from .mission import (CELL_CM, CMD_AUTOLAND, CMD_CALIBRATE, CMD_CIRCLEALT, CMD_MOVEXY, CMD_MOVEXYZ, CMD_RGB, CMD_TAKEOFF, CMD_MOVEZ,
                      COLOR_BY_INDEX, COLORS, GRID_CELLS, GRID_W, Mission, MissionStep, rgb_data, ticks,
                      xy_data, z_data)

LAND_SECONDS = 3.0  # not in the project files; assumption
MAX_SHOW_STEPS = 10000  # a show with more steps is refused (runaway loop in the show code)


class ShowTooLarge(ValueError):
    """The show has more than MAX_SHOW_STEPS steps."""

    def __init__(self, limit=MAX_SHOW_STEPS):
        super().__init__(f"Шоу содержит больше {limit} шагов. Проверьте циклы в коде")


class UploadUnsupported(Exception):
    """The drone's program contains steps whose wire layout is not verified on a live drone."""

    def __init__(self, message, line=None):
        super().__init__(message)
        self.line = line


def cell_xy(code):
    """QR cell number -> (x, y) in cm (cell centre order: col, row)."""
    return (code % GRID_W) * CELL_CM, (code // GRID_W) * CELL_CM


def circle_geometry(step, x, y):
    (ax, ay), (bx, by) = cell_xy(step.args["cell1"]), cell_xy(step.args["cell2"])
    cx, cy = (ax + bx) / 2, (ay + by) / 2
    radius = dist((x, y), (cx, cy))
    sweep = (-1 if step.args["rotate"] == "cw" else 1) * pi * step.args.get("count", 1)
    return cx, cy, radius, sweep


def circle_extrema(step, x, y):
    """XY extrema inside the arc, between its endpoints."""
    cx, cy, radius, sweep = circle_geometry(step, x, y)
    start = atan2(y - cy, x - cx)
    for angle in (0, pi / 2, pi, 3 * pi / 2):
        offset = (angle - start if sweep >= 0 else start - angle) % tau
        if offset <= abs(sweep):
            yield cx + radius * cos(angle), cy + radius * sin(angle)


def _color(color):
    """Accept a colour name, an index 0-7 (LiteBee Go RGB block) or an (r, g, b) tuple."""
    if isinstance(color, str):
        if color not in COLORS:
            raise ValueError(f"Неизвестный цвет {color!r}. Доступны: {', '.join(COLORS)}")
        return color, COLORS[color]
    if isinstance(color, int):
        if not 0 <= color < len(COLOR_BY_INDEX):
            raise ValueError("Номер цвета должен быть от 0 до 7")
        name = COLOR_BY_INDEX[color]
        return name, COLORS[name]
    r, g, b = (int(v) for v in color)
    if not all(0 <= v <= 255 for v in (r, g, b)):
        raise ValueError("Компоненты цвета должны быть от 0 до 255")
    return f"#{r:02x}{g:02x}{b:02x}", (r, g, b)


def first_cell_move(steps):
    """First move to a mat cell in the show, if there is one."""
    return next((step for step in steps if step.kind in ("code", "code_z")), None)


def _circle_direction(rotate):
    if rotate in (0, 1):
        return "cw" if rotate == 0 else "ccw"
    if isinstance(rotate, str) and rotate.lower() in ("cw", "ccw"):
        return rotate.lower()
    raise ValueError("Направление круга должно быть cw, ccw, 0 или 1")


def _caller_line():
    """Source line of the user's call into the DSL (first frame outside this module)."""
    f = sys._getframe(1)
    while f and f.f_globals.get("__name__") == __name__:
        f = f.f_back
    return f.f_lineno if f else None


@dataclass
class Step:
    kind: str
    seconds: float
    args: dict = field(default_factory=dict)
    line: Optional[int] = None


class Drone:
    def __init__(self, number):
        self.number = number
        self.steps: List[Step] = []

    def _add(self, kind, seconds, **args):
        if float(seconds) < 0:
            raise ValueError("Время шага не может быть отрицательным")
        if len(self.steps) >= MAX_SHOW_STEPS:
            raise ShowTooLarge()
        self.steps.append(Step(kind, float(seconds), args, _caller_line()))
        return self

    def calibrate(self, seconds):
        return self._add("calibrate", seconds)

    def takeoff(self, z, seconds):
        return self._add("takeoff", seconds, z=float(z))

    def rgb(self, color):
        name, rgb = _color(color)
        return self._add("rgb", 0, color=name, rgb=rgb)

    def rgb_value(self, r, g, b):
        return self.rgb((r, g, b))

    def code(self, cell, seconds):
        return self._add("code", seconds, cell=int(cell))

    def code_s(self, cells, seconds):
        """Move through several cells; `cells` is a list or a '12 23 27' string; time is split evenly."""
        cells = [int(c) for c in (cells.split() if isinstance(cells, str) else cells)]
        if not cells:
            raise ValueError("Список клеток пуст")
        for c in cells:
            self._add("code", float(seconds) / len(cells), cell=c)
        return self

    def code_z(self, cell, z, seconds):
        return self._add("code_z", seconds, cell=int(cell), z=float(z))

    def set_z(self, z, seconds):
        return self._add("set_z", seconds, z=float(z))

    def circle(self, count, cell1, cell2, seconds, rotate="cw"):
        rotate = _circle_direction(rotate)
        return self._add("circle", seconds, count=int(count), cell1=int(cell1),
                         cell2=int(cell2), rotate=rotate)

    def circle_z(self, cell1, cell2, dz, seconds, rotate="cw"):
        """Half turn while rising by dz cm."""
        rotate = _circle_direction(rotate)
        return self._add("circle_z", seconds, cell1=int(cell1), cell2=int(cell2),
                         dz=float(dz), rotate=rotate)

    def buzz(self, note, seconds):
        """Play one buzzer note for `seconds`; the drone does not move or change colour.

        `note` is a name from litebee.buzzer.NOTE_NAMES ('C3', 'CS3', ...). Validated here so a
        typo is caught in the editor, not after upload. Needs a buzzer module wired to the drone's
        position module (docs/firmware/BUZZER_EXTENSION.md) and is sent LIVE while connected
        (litebee.buzzer.play_live / `python -m litebee buzz-live`): the upload-mission wire layout
        for a buzzer step is not proven on a live drone, so drone_to_mission refuses it.
        """
        from .buzzer import note_index
        note_index(note)  # raises ValueError early for a bad name
        return self._add("buzz", seconds, note=str(note).strip().upper())

    def land(self):
        return self._add("land", LAND_SECONDS)

    def _height(self):
        """Height after the steps so far, None before takeoff."""
        dz = 0
        for s in reversed(self.steps):
            if s.kind in ("takeoff", "set_z", "code_z"):
                return s.args["z"] + dz
            if s.kind == "circle_z":
                dz += s.args["dz"]
        return None

    def land_on(self, cell, seconds=2, low=35):
        """Land on the centre of a cell: fly over it, hold still to settle, go down to `low` cm, then land.

        A drone that lands where it happens to be ends up a few cm off the cell (its position is good to
        about 10-15 cm). Settling and a slow descent over the cell keep the error small."""
        z = self._height()
        if z is None:
            raise ValueError("land_on: сначала нужен взлёт")
        self.code(cell, seconds)
        self.set_z(z, 1.5)
        self.set_z(low, 2.5)
        return self.land()

    @property
    def duration(self):
        return sum(s.seconds for s in self.steps)

    def path(self):
        """Piecewise-linear [(t0, t1, (x0,y0,z0), (x1,y1,z1), kind, step_index)] segments."""
        first = next((s for s in self.steps if "cell" in s.args), None)
        x, y = cell_xy(first.args["cell"]) if first else (0.0, 0.0)
        z, t, out = 0.0, 0.0, []
        for idx, s in enumerate(self.steps):
            t1, nx, ny, nz = t + s.seconds, x, y, z
            if s.kind in ("takeoff", "set_z"):
                nz = s.args["z"]
            elif s.kind == "code":
                nx, ny = cell_xy(s.args["cell"])
            elif s.kind == "code_z":
                (nx, ny), nz = cell_xy(s.args["cell"]), s.args["z"]
            elif s.kind == "land":
                nz = 0.0
            elif s.kind in ("circle", "circle_z"):
                # Per the app's own docs: the centre is the midpoint of the two
                # cells and `count` is in half turns, so a drone orbits through
                # its current position. Which way "cw" turns on the mat is a guess.
                cx, cy, r, sweep = circle_geometry(s, x, y)
                a_start = atan2(y - cy, x - cx)
                dz = s.args.get("dz", 0.0)
                n = max(8, int(s.seconds * 10))
                for i in range(n):
                    a0, a1 = a_start + sweep * i / n, a_start + sweep * (i + 1) / n
                    out.append((t + s.seconds * i / n, t + s.seconds * (i + 1) / n,
                                (cx + r * cos(a0), cy + r * sin(a0), z + dz * i / n),
                                (cx + r * cos(a1), cy + r * sin(a1), z + dz * (i + 1) / n),
                                s.kind, idx))
                x, y = cx + r * cos(a_start + sweep), cy + r * sin(a_start + sweep)
                z += dz
                t = t1
                continue
            out.append((t, t1, (x, y, z), (nx, ny, nz), s.kind, idx))
            x, y, z, t = nx, ny, nz, t1
        return out

    def position_at(self, t, path=None):
        path = path or self.path()
        return _position(path, [seg[1] for seg in path], t)

    def step_at(self, t):
        """The Step being executed at time t (None for an empty program)."""
        path = self.path()
        if not path:
            return None
        i = bisect_left([seg[1] for seg in path], t)
        return self.steps[path[min(i, len(path) - 1)][5]]

    def color_at(self, t):
        """(name, (r, g, b)) of the LED at time t; the LED is off until the first rgb step."""
        cur = ("black", (0, 0, 0))
        now = 0.0
        for s in self.steps:
            if now > t:
                break
            if s.kind == "rgb":
                cur = (s.args["color"], s.args["rgb"])
            now += s.seconds
        return cur

    def note_at(self, t):
        """(note name, remaining seconds) of the buzzer step playing at time t, else (None, 0.0)."""
        now = 0.0
        for s in self.steps:
            t1 = now + s.seconds
            if s.kind == "buzz" and now <= t < t1:
                return s.args["note"], t1 - t
            now = t1
        return None, 0.0


def _position(path, ends, t):
    if not path:
        return (0, 0, 0)
    if t >= ends[-1]:
        return path[-1][3]
    i = bisect_left(ends, t)
    return _segment_position(path[i], t)


def _segment_position(segment, t):
    t0, t1, p0, p1 = segment[:4]
    k = 0 if t1 == t0 else (t - t0) / (t1 - t0)
    return tuple(a + (b - a) * k for a, b in zip(p0, p1))


def _approach_path(path, end):
    start, finish = (path[0][2], path[-1][3]) if path else ((0, 0, 0), (0, 0, 0))
    segments = [s for s in path if s[0] < s[1]]
    t = path[-1][1] if path else 0
    if t < end:
        segments.append((t, end, finish, finish))
    return start, finish, segments


TIME_EPSILON = 1e-9


def _pair_approach(path_a, path_b, end_time):
    start_a, finish_a, segments_a = path_a
    start_b, finish_b, segments_b = path_b
    best_sq, best_t = sum((x - y)**2 for x, y in zip(start_a, start_b)), 0.0
    i = j = 0
    while i < len(segments_a) and j < len(segments_b):
        a, b = segments_a[i], segments_b[j]
        lo, hi = max(a[0], b[0]), min(a[1], b[1])
        # Both endpoints of a shared interval use the same side of every jump.
        if hi - lo > TIME_EPSILON:
            start = tuple(x - y for x, y in zip(_segment_position(a, lo), _segment_position(b, lo)))
            end = tuple(x - y for x, y in zip(_segment_position(a, hi), _segment_position(b, hi)))
            delta = tuple(y - x for x, y in zip(start, end))
            length_sq = sum(v * v for v in delta)
            # Minimize the squared length of the relative position on the shared interval.
            k = min(1, max(0, -sum(x * v for x, v in zip(start, delta)) / length_sq)) if length_sq else 0
            distance_sq = sum((x + k * v) ** 2 for x, v in zip(start, delta))
            t = lo + (hi - lo) * k
            if (distance_sq, t) < (best_sq, best_t):
                best_sq, best_t = distance_sq, t
        if a[1] <= b[1] + TIME_EPSILON:
            i += 1
        if b[1] <= a[1] + TIME_EPSILON:
            j += 1
    final_sq = sum((x - y)**2 for x, y in zip(finish_a, finish_b))
    if final_sq < best_sq:
        return sqrt(final_sq), end_time
    return sqrt(best_sq), best_t


class Show:
    def __init__(self, name):
        self.name = name
        self.drones = {}

    def drone(self, number):
        if isinstance(number, bool) or not isinstance(number, int) or number < 1:
            raise ValueError(f"Номер дрона должен быть целым числом от 1 (строка {_caller_line()})")
        return self.drones.setdefault(number, Drone(number))

    @property
    def duration(self):
        return max((d.duration for d in self.drones.values()), default=0.0)

    @property
    def step_count(self):
        return sum(len(d.steps) for d in self.drones.values())

    def paths(self):
        return {n: d.path() for n, d in self.drones.items()}

    def positions_at(self, t, paths=None):
        paths = paths or self.paths()
        return {n: _position(p, [s[1] for s in p], t) for n, p in paths.items()}

    def closest_approaches(self, step=0.1, top=5):
        """Exact minimum on the linear paths. `step` is retained for callers of the sampling API."""
        end = self.duration
        paths = {n: _approach_path(p, end) for n, p in self.paths().items()}
        best = [(*_pair_approach(paths[a], paths[b], end), a, b) for a, b in combinations(sorted(paths), 2)]
        return sorted(best, key=lambda p: (round(p[0] * 1e6), *p[1:]))[:top]

    def report(self):
        lines = [f"Шоу {self.name!r}: дронов {len(self.drones)}"]
        for n, d in sorted(self.drones.items()):
            lines.append(f"  дрон {n:>2}: {len(d.steps):>3} шагов, {d.duration:6.1f} с")
        lines.append("  ближайшие пары (см), модель приблизительная:")
        for d, t, a, b in self.closest_approaches():
            lines.append(f"    {a:>2}-{b:<2} {d:6.1f} см на t={t:5.1f} с")
        return "\n".join(lines)


def drone_to_mission(drone: Drone) -> Mission:
    """Compile a drone's program into a mission, using only step layouts proven on live drones.

    `code` (cell move) becomes a moveXY step, `code_z` a moveXYZ step and `circle_z` a circleAlt step (both flown 2026-11-25). Raises
    UploadUnsupported for circle (not packed here), for a cell outside the
    mat and for more steps than the one-byte step counter of the protocol can number.
    """
    now, steps = 0, []
    height = None          # the height the drone has after the steps so far (None before the take-off)

    def advance(t, line):
        nonlocal now
        now += t
        if now > 0xFFFF:
            raise UploadUnsupported(f"Шоу длиннее 6553 секунд (строка {line})", line)

    def check_height(step, z, limit):
        if z < 0:
            raise UploadUnsupported(f"{step.kind} (строка {step.line}): высота ниже 0 см", step.line)
        if not isfinite(z) or z > limit:
            raise UploadUnsupported(f"{step.kind} (строка {step.line}): высота должна быть числом от 0 до {limit} см",
                                    step.line)

    for s in drone.steps:
        if s.kind == "calibrate":
            advance(ticks(s.seconds), s.line)
            steps.append(MissionStep(CMD_CALIBRATE, now, bytes(12)))
        elif s.kind == "takeoff":
            check_height(s, s.args["z"], 0xffff)
            advance(ticks(s.seconds), s.line)
            steps.append(MissionStep(CMD_TAKEOFF, now, z_data(s.args["z"])))
            height = s.args["z"]
        elif s.kind == "set_z":
            check_height(s, s.args["z"], 0xffff)
            advance(ticks(s.seconds), s.line)
            steps.append(MissionStep(CMD_MOVEZ, now, z_data(s.args["z"])))
            height = s.args["z"]
        elif s.kind == "rgb":
            r, g, b = s.args["rgb"]
            steps.append(MissionStep(CMD_RGB, now, rgb_data(r, g, b)))
        elif s.kind == "code":
            if not 0 <= s.args["cell"] < GRID_CELLS:
                raise UploadUnsupported(f"Клетка {s.args['cell']} (строка {s.line}) вне коврика 0-{GRID_CELLS - 1}")
            advance(ticks(s.seconds), s.line)
            steps.append(MissionStep(CMD_MOVEXY, now, xy_data(s.args["cell"])))
        elif s.kind == "code_z":
            if not 0 <= s.args["cell"] < GRID_CELLS:
                raise UploadUnsupported(f"Клетка {s.args['cell']} (строка {s.line}) вне коврика 0-{GRID_CELLS - 1}")
            check_height(s, s.args["z"], 0x7fff)
            advance(ticks(s.seconds), s.line)
            row, col = divmod(int(s.args["cell"]), GRID_W)
            data = struct.pack("<hhh", CELL_CM * row, CELL_CM * col, int(round(s.args["z"]))) + bytes(6)
            steps.append(MissionStep(CMD_MOVEXYZ, now, data))
            height = s.args["z"]
        elif s.kind == "circle_z":
            for c in (s.args["cell1"], s.args["cell2"]):
                if not 0 <= c < GRID_CELLS:
                    raise UploadUnsupported(f"Клетка {c} (строка {s.line}) вне коврика 0-{GRID_CELLS - 1}")
            if height is None:
                raise UploadUnsupported(f"circle_z (строка {s.line}): сначала нужен взлёт, от высоты считается подъём")
            # the half turn takes the whole step, the drone orbits through its current position; the height on the
            # wire is ABSOLUTE (the DSL's dz is a rise: current height + dz)
            t = ticks(s.seconds)
            (r1, c1), (r2, c2) = divmod(int(s.args["cell1"]), GRID_W), divmod(int(s.args["cell2"]), GRID_W)
            advance(t, s.line)
            height += s.args["dz"]
            check_height(s, height, 0x7fff)
            data = struct.pack("<hhHhB", CELL_CM * (r1 + r2) // 2, CELL_CM * (c1 + c2) // 2, t, int(round(height)),
                               1 if s.args["rotate"] == "ccw" else 0) + bytes(3)
            steps.append(MissionStep(CMD_CIRCLEALT, now, data))
        elif s.kind == "land":
            steps.append(MissionStep(CMD_AUTOLAND, now, bytes(12)))
            height = None
        else:
            raise UploadUnsupported(
                f"Шаг {s.kind!r} (строка {s.line}) пока нельзя загрузить: его формат не проверен на живом дроне "
                "(загружаются калибровка, взлёт, высота, посадка, цвет, движение по клеткам code, code_z и круг с подъёмом circle_z)")
    if not steps:
        raise UploadUnsupported("У дрона нет шагов")
    if len(steps) > 255:
        raise UploadUnsupported(f"У дрона {len(steps)} шагов: в миссию помещается не больше 255")
    return Mission(steps)
