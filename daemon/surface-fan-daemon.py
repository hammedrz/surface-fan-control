#!/usr/bin/env python3
"""surface-fan-daemon: fan control for Microsoft Surface devices on Linux. Needs root.

The Surface embedded controller (EC) runs the fan on its own curve. It also
accepts a "minimum fan speed" request and then uses whichever is faster. This
daemon sends that request, so it can only make the fan faster than the EC's
own curve, never slower.

Modes:
    auto     leave the fan to the EC
    preset   one of five curves, 1 (gentle) to 5 (maximum); each can be edited
    custom   the one custom curve
    fixed    one fixed minimum speed

A curve is two tables, minimum rpm by CPU temperature and by surface (skin)
temperature (the EC sensor I_VTS1, where the device has one). The higher
result wins.

Clients (the top-bar extension, surface-fanctl) talk to the daemon over a UNIX
socket, one JSON object per line:
    {"cmd": "status"}
    {"cmd": "set", "settings": {"mode": "preset", "preset": 3}}
    {"cmd": "set", "settings": {"mode": "custom", "custom": {"cpu": [[60, 3000], [85, 8000]], "skin": []}}}

Verified on a Surface Pro 8. On that EC a request of 0 is ignored; 3000 rpm
hands the fan back to the EC's own curve, so that is the default release value.
"""
import argparse, copy, ctypes, fcntl, glob, json, os, random, selectors, signal, socket, struct, sys, time

VERSION = "0.1.1"
SOCKET_PATH = "/run/surface-fan-control/control.sock"
SETTINGS_PATH = "/var/lib/surface-fan-control/settings.json"
EC_PATH = "/dev/surface/aggregator"
SKIN_SENSOR = "I_VTS1"

RPM_MAX = 8000              # highest speed that can be asked for: near 8500 the EC drives the fan at full power,
                            # and on one Surface Pro 8 the fan then dropped to about 227 rpm and stayed there
RPM_FIXED_MIN = 1000        # lowest fixed speed that can be asked for
TEMP_MIN, TEMP_MAX = 20.0, 110.0
MAX_POINTS = 12
MAX_NAME = 40
PERIOD = 1.0                # s between sensor readings
SEND_GAP = 10.0             # s: at most one fan request per this long
SETTINGS_GAP = 2.0          # s: the same, right after a settings change
MIN_CHANGE = 400            # rpm: a curve asking for less of a change than this is not worth a request
DOWN_HOLD = 30.0            # s: slow the fan down only after the curve has asked for less for this long
REPEAT_EVERY = 600.0        # s: repeat the current request, in case the EC lost it (also sent after a suspend)

# The five presets as shipped, each more aggressive than the one before. Points are [temperature C, minimum rpm].
# Every preset has two tables: by CPU temperature and by surface (skin) temperature. The higher result wins.
DEFAULT_PRESETS = [
    {"name": "Gentle",
     "cpu": [[70, 3000], [80, 5000], [90, 7000]], "skin": [[49.0, 3000], [50.0, 5000], [51.0, 7000]]},
    {"name": "Cool",
     "cpu": [[65, 3000], [78, 5500], [88, 7600]], "skin": [[48.0, 3000], [49.5, 5500], [50.5, 7600]]},
    {"name": "Cooler",
     "cpu": [[60, 3000], [72, 5500], [85, 8000]], "skin": [[47.0, 3000], [48.5, 5500], [50.0, 8000]]},
    {"name": "Aggressive",
     "cpu": [[55, 3500], [68, 6000], [80, 8000]], "skin": [[45.0, 3500], [47.0, 6000], [49.0, 8000]]},
    {"name": "Maximum",
     "cpu": [[50, 4500], [62, 7000], [72, 8000]], "skin": [[43.0, 4500], [45.0, 7000], [47.0, 8000]]},
]

DEFAULT_SETTINGS = {
    "mode": "auto",                 # auto | preset | custom | fixed
    "preset": 3,                    # 1..5
    "fixed_rpm": 6000,
    "presets": copy.deepcopy(DEFAULT_PRESETS),      # the five presets as currently set (editable)
    "custom": {"cpu": copy.deepcopy(DEFAULT_PRESETS[2]["cpu"]),   # the one custom curve
               "skin": copy.deepcopy(DEFAULT_PRESETS[2]["skin"])},
    "release_rpm": 3000,            # the request that hands the fan back to the EC
}


# ------------------------------------------------------------- validation
def _number(value, what):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{what} must be a number")
    return float(value)


def clean_curve(points, what, allow_empty):
    """Validate a list of [temperature, rpm] points; returns it with rpm in steps of 100."""
    if not isinstance(points, list):
        raise ValueError(f"{what} must be a list of [temperature, rpm] points")
    if not points and allow_empty:
        return []
    if not 2 <= len(points) <= MAX_POINTS:
        raise ValueError(f"{what} needs between 2 and {MAX_POINTS} points")
    out = []
    for p in points:
        if not isinstance(p, (list, tuple)) or len(p) != 2:
            raise ValueError(f"{what}: every point is [temperature, rpm]")
        t, rpm = _number(p[0], f"{what} temperature"), _number(p[1], f"{what} rpm")
        if not TEMP_MIN <= t <= TEMP_MAX:
            raise ValueError(f"{what}: temperature {t:g} is outside {TEMP_MIN:g}-{TEMP_MAX:g} C")
        if not 0 <= rpm <= RPM_MAX:
            raise ValueError(f"{what}: {rpm:g} rpm is outside 0-{RPM_MAX}")
        out.append([round(t, 1), int(round(rpm / 100.0)) * 100])
    for a, b in zip(out, out[1:]):
        if b[0] <= a[0]:
            raise ValueError(f"{what}: temperatures must rise from point to point")
        if b[1] < a[1]:
            raise ValueError(f"{what}: rpm must not fall as the temperature rises")
    return out


def clean_two_tables(curve, what):
    return {"cpu": clean_curve(curve.get("cpu"), f"{what}, CPU table", allow_empty=False),
            "skin": clean_curve(curve.get("skin", []), f"{what}, surface table", allow_empty=True)}


def clean_settings(new, current):
    """Merge a partial settings object into the current one. Raises ValueError with a readable reason."""
    if not isinstance(new, dict):
        raise ValueError("settings must be an object")
    unknown = set(new) - set(DEFAULT_SETTINGS)
    if unknown:
        raise ValueError(f"unknown setting: {sorted(unknown)[0]}")
    s = copy.deepcopy(current)
    if "presets" in new:
        if not isinstance(new["presets"], list) or len(new["presets"]) != len(DEFAULT_PRESETS):
            raise ValueError(f"presets must be a list of exactly {len(DEFAULT_PRESETS)} curves")
        presets = []
        for n, preset in enumerate(new["presets"], 1):
            if not isinstance(preset, dict) or set(preset) - {"name", "cpu", "skin"}:
                raise ValueError(f"preset {n} must have 'name', 'cpu' and optionally 'skin'")
            name = preset.get("name")
            if not isinstance(name, str) or not name.strip() or len(name.strip()) > MAX_NAME:
                raise ValueError(f"preset {n}: the name must be 1 to {MAX_NAME} characters")
            presets.append({"name": name.strip(), **clean_two_tables(preset, f"preset {n}")})
        s["presets"] = presets
    if "custom" in new:
        if not isinstance(new["custom"], dict) or set(new["custom"]) - {"cpu", "skin"}:
            raise ValueError("custom must have 'cpu' and optionally 'skin'")
        s["custom"] = clean_two_tables(new["custom"], "custom curve")
    if "mode" in new:
        if new["mode"] not in ("auto", "preset", "custom", "fixed"):
            raise ValueError("mode must be auto, preset, custom or fixed")
        s["mode"] = new["mode"]
    if "preset" in new:
        p = _number(new["preset"], "preset")
        if p not in (1, 2, 3, 4, 5):
            raise ValueError("preset must be 1 to 5")
        s["preset"] = int(p)
    if "fixed_rpm" in new:
        rpm = _number(new["fixed_rpm"], "fixed_rpm")
        if not RPM_FIXED_MIN <= rpm <= RPM_MAX:
            raise ValueError(f"fixed_rpm must be {RPM_FIXED_MIN} to {RPM_MAX}")
        s["fixed_rpm"] = int(round(rpm / 100.0)) * 100
    if "release_rpm" in new:
        rpm = _number(new["release_rpm"], "release_rpm")
        if not RPM_FIXED_MIN <= rpm <= 5000:
            raise ValueError(f"release_rpm must be {RPM_FIXED_MIN} to 5000")
        s["release_rpm"] = int(round(rpm / 100.0)) * 100
    return s


def cap_stored(stored, log):
    """Lower speeds above RPM_MAX in stored settings, so a file from a version with a higher limit stays usable."""
    lowered = 0

    def cap(value):
        nonlocal lowered
        if isinstance(value, (int, float)) and not isinstance(value, bool) and value > RPM_MAX:
            lowered += 1
            return RPM_MAX
        return value

    def cap_tables(curve):
        if isinstance(curve, dict):
            for key in ("cpu", "skin"):
                if isinstance(curve.get(key), list):
                    curve[key] = [[p[0], cap(p[1])] if isinstance(p, list) and len(p) == 2 else p for p in curve[key]]

    if "fixed_rpm" in stored:
        stored["fixed_rpm"] = cap(stored["fixed_rpm"])
    cap_tables(stored.get("custom"))
    if isinstance(stored.get("presets"), list):
        for preset in stored["presets"]:
            cap_tables(preset)
    if lowered:
        log(f"lowered {lowered} stored speed(s) to the {RPM_MAX} rpm limit")
    return stored


def load_settings(path, log):
    try:
        with open(path) as f:
            stored = json.load(f)
        if isinstance(stored, dict):                 # ignore keys this version does not know
            stored = cap_stored({k: v for k, v in stored.items() if k in DEFAULT_SETTINGS}, log)
        return clean_settings(stored, DEFAULT_SETTINGS)
    except FileNotFoundError:
        return copy.deepcopy(DEFAULT_SETTINGS)
    except (OSError, ValueError) as e:
        log(f"settings file {path} unusable ({e}); starting with defaults")
        return copy.deepcopy(DEFAULT_SETTINGS)


def save_settings(path, settings, log):
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(settings, f, indent=2)
        os.replace(tmp, path)
    except OSError as e:
        log(f"could not save settings to {path}: {e}")


# ------------------------------------------------------------------ logic
def interp(points, t):
    """Value of a [[temperature, rpm], ...] table at t, flat beyond its ends."""
    if t <= points[0][0]:
        return points[0][1]
    for (t0, r0), (t1, r1) in zip(points, points[1:]):
        if t <= t1:
            return r0 + (r1 - r0) * (t - t0) / (t1 - t0)
    return points[-1][1]


class FanLogic:
    """Decides which minimum fan speed to ask for, and when to send it. No I/O.

    Requests are kept few: small changes are skipped, and the fan is slowed down in one request once the curve
    has asked for less for DOWN_HOLD seconds, to the highest speed it asked for in that time.
    """

    def __init__(self, settings):
        self.settings = settings
        self.cpu_f = None           # smoothed CPU temperature
        self.skin_f = None          # smoothed skin temperature
        self.sent = None            # last rpm sent
        self.sent_at = None
        self.reason = "auto"
        self.force = True           # send at the next opportunity, even if nothing changed
        self.changed = False        # the settings changed: send any difference, without the usual waits
        self.lower_since = None     # since when the curve has asked for less than was sent
        self.lower_peak = 0         # the most it asked for in that time
        self.retry_at = None        # after a failed request: not before this time

    def update_settings(self, settings):
        self.settings = settings
        self.changed = True
        self.lower_since = None

    def curve(self):
        s = self.settings
        if s["mode"] == "preset":
            return s["presets"][s["preset"] - 1]
        if s["mode"] == "custom":
            return s["custom"]
        return None

    def want(self, cpu, skin):
        """Minimum rpm for these readings (already clamped), and why."""
        s = self.settings
        release = s["release_rpm"]
        if cpu is not None:
            self.cpu_f = cpu if self.cpu_f is None else self.cpu_f + (cpu - self.cpu_f) / 4.0
        if skin is not None:
            self.skin_f = skin if self.skin_f is None else self.skin_f + (skin - self.skin_f) / 3.0
        if s["mode"] == "fixed":
            self.reason = "fixed"
            return s["fixed_rpm"]
        curve = self.curve()
        if curve is None:
            self.reason = "auto"
            return release
        by_cpu = interp(curve["cpu"], self.cpu_f) if self.cpu_f is not None else 0
        by_skin = interp(curve["skin"], self.skin_f) if curve["skin"] and self.skin_f is not None else 0
        rpm = int(round(max(by_cpu, by_skin) / 100.0)) * 100
        if rpm <= release:
            self.reason = "curve-idle"
            return release
        self.reason = "cpu" if by_cpu >= by_skin else "skin"
        return min(RPM_MAX, rpm)

    def due(self, cpu, skin, now):
        """The rpm to send now, or None."""
        want = self.want(cpu, skin)
        if self.retry_at is not None and now < self.retry_at:
            return None
        if self.sent is None or self.force:
            return want
        since = now - self.sent_at
        if self.changed:
            if want == self.sent:
                self.changed = False
            elif since >= SETTINGS_GAP:
                return want
            else:
                return None
        if want >= self.sent:
            self.lower_since = None
        elif self.lower_since is None:
            self.lower_since, self.lower_peak = now, want
        else:
            self.lower_peak = max(self.lower_peak, want)
        if since >= SEND_GAP:
            if want - self.sent >= MIN_CHANGE:
                return want
            if self.lower_since is not None and now - self.lower_since >= DOWN_HOLD:
                target = self.lower_peak
                if self.sent - target >= MIN_CHANGE or target <= self.settings["release_rpm"]:
                    return target
                self.lower_since, self.lower_peak = now, want       # too small a drop: look again
        return self.sent if since >= REPEAT_EVERY else None

    def record(self, rpm, now):
        self.sent, self.sent_at = rpm, now
        self.force = self.changed = False
        self.lower_since = self.retry_at = None

    def failed(self, now):
        """The EC did not acknowledge the request: wait the usual gap before the next try."""
        self.retry_at = now + SEND_GAP


class FanWatch:
    """Decides what to write to the journal about the fan, so a stall can be dated later. No I/O.

    - a line when the reading moves by JUMP_RPM or more from the last logged reading,
    - a warning once the reading has stayed below half the request for STALL_AFTER seconds,
      and a line when it follows again,
    - a status line every STATUS_EVERY seconds.
    """
    JUMP_RPM = 1000
    STALL_AFTER = 60.0
    STATUS_EVERY = 600.0

    def __init__(self):
        self.logged_rpm = None
        self.low_since = None
        self.stalled = False
        self.status_at = None

    @staticmethod
    def _state(rpm, cpu, skin, asked, reason):
        def num(v, fmt):
            return "?" if v is None else format(v, fmt)
        return (f"fan {num(rpm, 'd')} rpm, asked {num(asked, 'd')} ({reason}), "
                f"CPU {num(cpu, '.0f')} C, skin {num(skin, '.1f')} C")

    def check(self, now, rpm, cpu, skin, asked, reason, release):
        """The lines to log for this reading (possibly none)."""
        lines = []
        state = self._state(rpm, cpu, skin, asked, reason)
        if rpm is None:
            return lines
        if self.logged_rpm is None:
            lines.append("fan watch: " + state)
            self.logged_rpm, self.status_at = rpm, now
        elif abs(rpm - self.logged_rpm) >= self.JUMP_RPM:
            lines.append(f"fan speed changed from {self.logged_rpm} rpm: " + state)
            self.logged_rpm = rpm
        # stalled: a real request (above the hand-back value) and the fan well under half of it
        low = asked is not None and asked > release and rpm < asked / 2
        if low:
            if self.low_since is None:
                self.low_since = now
            if not self.stalled and now - self.low_since >= self.STALL_AFTER:
                self.stalled = True
                lines.append(f"WARNING: fan not following the request for {now - self.low_since:.0f} s "
                             f"(the EC may be stuck): " + state)
        else:
            self.low_since = None
            if self.stalled:
                self.stalled = False
                lines.append("fan no longer behind the request: " + state)
        if now - self.status_at >= self.STATUS_EVERY:
            lines.append("fan status: " + state + (" [not following the request]" if self.stalled else ""))
            self.status_at = now
            self.logged_rpm = rpm
        return lines


# ------------------------------------------------- Surface EC (SAM) via cdev
class SsamRequest(ctypes.Structure):                 # struct ssam_cdev_request, 40 bytes
    _pack_ = 1
    _layout_ = "ms"
    _fields_ = [("tc", ctypes.c_uint8), ("tid", ctypes.c_uint8),
                ("cid", ctypes.c_uint8), ("iid", ctypes.c_uint8),
                ("flags", ctypes.c_uint16), ("status", ctypes.c_int16),
                ("p_data", ctypes.c_uint64), ("p_len", ctypes.c_uint16), ("p_pad", ctypes.c_uint8 * 6),
                ("r_data", ctypes.c_uint64), ("r_len", ctypes.c_uint16), ("r_pad", ctypes.c_uint8 * 6)]


SSAM_CDEV_REQUEST = (3 << 30) | (40 << 16) | (0xA5 << 8) | 1     # _IOWR(0xA5, 1, 40 bytes)
TC_TMP, TC_FAN, TID_SAM, HAS_RESPONSE = 0x03, 0x05, 0x01, 0x01


class Ec:
    """The real embedded controller, through the Surface Aggregator debug device."""
    simulated = False

    def __init__(self, path=EC_PATH):
        self.fd = os.open(path, os.O_RDWR)
        self.skin_iid = self._find(SKIN_SENSOR)

    def _get(self, tc, cid, iid, rsp_len):
        buf = ctypes.create_string_buffer(rsp_len)
        req = SsamRequest(tc=tc, tid=TID_SAM, cid=cid, iid=iid, flags=HAS_RESPONSE,
                          r_data=ctypes.addressof(buf), r_len=rsp_len)
        try:
            fcntl.ioctl(self.fd, SSAM_CDEV_REQUEST, req)
        except OSError:
            return None
        if req.status != 0 or req.r_len == 0:
            return None
        return buf.raw[:req.r_len]

    def _find(self, name):
        for iid in range(1, 17):
            r = self._get(TC_TMP, 0x0e, iid, 21)     # 3 unknown bytes + 18-char name
            if r and len(r) > 3 and r[3:].split(b"\0")[0].decode("ascii", "replace").strip() == name:
                return iid
        return None

    def skin_temp(self):
        if self.skin_iid is None:
            return None
        r = self._get(TC_TMP, 0x01, self.skin_iid, 2)        # tenths of a kelvin
        if r is None or len(r) < 2:
            return None
        t = (struct.unpack("<H", r)[0] - 2731) / 10
        return t if 0 < t < 120 else None

    def fan_rpm(self):
        r = self._get(TC_FAN, 0x01, 1, 2)
        return struct.unpack("<H", r)[0] if r and len(r) >= 2 else None

    def set_fan_min(self, rpm):
        """Ask for a minimum fan speed (fan 1). True if the EC acknowledged it."""
        payload = ctypes.create_string_buffer(struct.pack("<H", int(rpm)), 2)
        req = SsamRequest(tc=TC_FAN, tid=TID_SAM, cid=0x0b, iid=1, flags=0,
                          p_data=ctypes.addressof(payload), p_len=2)
        try:
            fcntl.ioctl(self.fd, SSAM_CDEV_REQUEST, req)
        except OSError:
            return False
        return req.status == 0


class FakeEc:
    """A stand-in for development without hardware or root (--simulate)."""
    simulated = True

    def __init__(self):
        self.floor, self.rpm, self.t0 = 3000, 3000.0, time.monotonic()

    def _phase(self):
        return ((time.monotonic() - self.t0) % 120) / 120.0

    def cpu_temp(self):
        return round(48 + 40 * abs(2 * self._phase() - 1) + random.uniform(-1, 1), 1)

    def skin_temp(self):
        return round(45 + 6.5 * abs(2 * self._phase() - 1), 1)

    def fan_rpm(self):
        own = 0 if self.skin_temp() < 46 else 2500 + (self.skin_temp() - 46) * 800
        target = max(own, self.floor)
        self.rpm += max(-250.0, min(250.0, target - self.rpm))
        return int(self.rpm + random.uniform(-15, 15)) if self.rpm > 50 else 0

    def set_fan_min(self, rpm):
        if rpm >= 1000:                              # like the Pro 8: very low requests are ignored
            self.floor = rpm
        return True


def find_cpu_temp_path():
    for zone in glob.glob("/sys/class/thermal/thermal_zone*"):
        try:
            with open(zone + "/type") as f:
                if f.read().strip() == "x86_pkg_temp":
                    return zone + "/temp"
        except OSError:
            pass
    for name in glob.glob("/sys/class/hwmon/hwmon*/name"):
        try:
            with open(name) as f:
                if f.read().strip() in ("coretemp", "k10temp"):
                    return os.path.dirname(name) + "/temp1_input"
        except OSError:
            pass
    return None


def read_millidegrees(path):
    try:
        with open(path) as f:
            return int(f.read()) / 1000
    except (OSError, ValueError, TypeError):
        return None


# ------------------------------------------------------------------ daemon
def log(msg):
    print(msg, flush=True)


class Daemon:
    def __init__(self, args):
        self.args = args
        self.settings = load_settings(args.settings, log)
        self.logic = FanLogic(self.settings)
        self.watch = FanWatch()
        self.ec = None
        self.cpu_path = None if args.simulate else find_cpu_temp_path()
        self.status = {"rpm": None, "cpu": None, "skin": None, "asked": None, "reason": "starting",
                       "ec_ok": False, "error": ""}
        self.fails = 0
        self.slept = time.clock_gettime(time.CLOCK_BOOTTIME) - time.monotonic()     # s spent suspended

    # --- hardware
    def open_ec(self):
        if self.ec is not None:
            return True
        try:
            self.ec = FakeEc() if self.args.simulate else Ec()
        except OSError as e:
            self.status.update(ec_ok=False, error=f"cannot open {EC_PATH}: {e.strerror}")
            return False
        if self.ec.fan_rpm() is None:
            self.status.update(ec_ok=False, error="the EC does not answer the fan speed request")
            self.ec = None
            return False
        log("EC ready" + (" (simulated)" if self.ec.simulated else
                          f"; skin sensor {SKIN_SENSOR} {'found' if self.ec.skin_iid else 'not present'}"))
        self.logic.force = True
        return True

    def tick(self, now):
        if not self.open_ec():
            return
        slept = time.clock_gettime(time.CLOCK_BOOTTIME) - time.monotonic()
        if slept - self.slept > 1.0:                 # back from a suspend: the EC may have forgotten the request
            self.logic.force = True
        self.slept = slept
        cpu = self.ec.cpu_temp() if self.ec.simulated else read_millidegrees(self.cpu_path)
        skin = self.ec.skin_temp()
        send = self.logic.due(cpu, skin, now)
        if send is not None:
            if self.ec.set_fan_min(send):
                self.logic.record(send, now)
                self.fails = 0
            else:
                self.fails += 1
                self.logic.failed(now)
                if self.fails == 3:
                    log("fan request not acknowledged three times in a row")
        rpm = self.ec.fan_rpm()
        for line in self.watch.check(now, rpm, cpu, skin, self.logic.sent, self.logic.reason,
                                     self.settings["release_rpm"]):
            log(line)
        self.status.update(rpm=rpm, cpu=cpu, skin=skin, asked=self.logic.sent, reason=self.logic.reason,
                           ec_ok=rpm is not None and self.fails < 3,
                           error="" if rpm is not None else "the EC stopped answering")

    def release(self):
        if self.ec is not None and self.logic.sent is not None:
            ok = self.ec.set_fan_min(self.settings["release_rpm"])
            log(f"fan handed back to the EC: minimum {self.settings['release_rpm']} rpm "
                f"{'sent' if ok else 'NOT acknowledged'}")

    # --- clients
    def reply(self, request):
        if not isinstance(request, dict):
            raise ValueError("a request is a JSON object")
        cmd = request.get("cmd")
        if cmd == "set":
            self.settings = clean_settings(request.get("settings"), self.settings)
            self.logic.update_settings(self.settings)
            save_settings(self.args.settings, self.settings, log)
            log("settings: " + describe(self.settings))
            self.tick(time.monotonic())              # apply at once
        elif cmd != "status":
            raise ValueError("unknown command; use status or set")
        return {"ok": True, "version": VERSION, "simulated": bool(self.args.simulate),
                "status": self.status, "settings": self.settings, "default_presets": DEFAULT_PRESETS,
                "limits": {"rpm_max": RPM_MAX, "rpm_fixed_min": RPM_FIXED_MIN, "temp_min": TEMP_MIN,
                           "temp_max": TEMP_MAX, "max_points": MAX_POINTS, "max_name": MAX_NAME}}

    def serve(self, conn):
        try:
            conn.settimeout(1.0)
            data = b""
            while b"\n" not in data and len(data) < 65536:
                chunk = conn.recv(4096)
                if not chunk:
                    break
                data += chunk
            try:
                answer = self.reply(json.loads(data.split(b"\n")[0].decode("utf-8")))
            except (ValueError, UnicodeDecodeError) as e:
                answer = {"ok": False, "error": str(e)}
            conn.sendall(json.dumps(answer).encode() + b"\n")
        except OSError:
            pass
        finally:
            conn.close()

    def run(self):
        path = self.args.socket
        os.makedirs(os.path.dirname(path), exist_ok=True)
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass
        server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        server.bind(path)
        os.chmod(path, 0o666)                        # any local user may read the status and change the mode
        server.listen(8)
        sel = selectors.DefaultSelector()
        sel.register(server, selectors.EVENT_READ)
        log(f"surface-fan-daemon {VERSION} listening on {path}; " + describe(self.settings))
        next_tick = time.monotonic()
        try:
            while True:
                now = time.monotonic()
                if now >= next_tick:
                    self.tick(now)
                    next_tick = now + PERIOD
                for _key, _events in sel.select(max(0.0, next_tick - time.monotonic())):
                    conn, _addr = server.accept()
                    self.serve(conn)
        finally:
            self.release()
            server.close()
            try:
                os.unlink(path)
            except OSError:
                pass


def describe(s):
    if s["mode"] == "preset":
        return f"mode preset {s['preset']} ({s['presets'][s['preset'] - 1]['name']})"
    if s["mode"] == "custom":
        return "mode custom curve"
    if s["mode"] == "fixed":
        return f"mode fixed at least {s['fixed_rpm']} rpm"
    return "mode auto (EC's own curve)"


def main():
    ap = argparse.ArgumentParser(description="Fan control daemon for Microsoft Surface devices.")
    ap.add_argument("--socket", default=SOCKET_PATH, help="control socket path")
    ap.add_argument("--settings", default=SETTINGS_PATH, help="where settings are kept")
    ap.add_argument("--simulate", action="store_true", help="no hardware: simulate the EC (for development)")
    args = ap.parse_args()
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    try:
        Daemon(args).run()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
