#!/usr/bin/env python3
"""Tests for the daemon's settings validation and fan logic. No hardware, no root.

    python3 tests/test_daemon.py
"""
import copy, importlib.machinery, importlib.util, json, os, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
_path = os.path.join(HERE, "..", "daemon", "surface-fan-daemon.py")
_loader = importlib.machinery.SourceFileLoader("fand", _path)
_spec = importlib.util.spec_from_loader("fand", _loader)
fand = importlib.util.module_from_spec(_spec)
_loader.exec_module(fand)

D = fand.DEFAULT_SETTINGS
CURVE = {"cpu": [[60, 3000], [80, 8000]], "skin": [[47, 3000], [50, 8000]]}


def presets_with(index, **change):
    presets = copy.deepcopy(fand.DEFAULT_PRESETS)
    presets[index].update(change)
    return presets


class Settings(unittest.TestCase):
    def test_defaults_are_valid(self):
        self.assertEqual(fand.clean_settings({}, D), D)
        self.assertEqual(fand.clean_settings(copy.deepcopy(D), D), D)

    def test_shipped_presets_have_two_tables_and_get_more_aggressive(self):
        self.assertEqual(len(fand.DEFAULT_PRESETS), 5)
        for p in fand.DEFAULT_PRESETS:
            self.assertGreaterEqual(len(fand.clean_curve(p["cpu"], "cpu", False)), 2)
            self.assertGreaterEqual(len(fand.clean_curve(p["skin"], "skin", False)), 2)
        for a, b in zip(fand.DEFAULT_PRESETS, fand.DEFAULT_PRESETS[1:]):
            for t in range(40, 100, 5):
                self.assertGreaterEqual(fand.interp(b["cpu"], t), fand.interp(a["cpu"], t))
            for t10 in range(420, 520, 5):
                self.assertGreaterEqual(fand.interp(b["skin"], t10 / 10), fand.interp(a["skin"], t10 / 10))

    def test_mode_changes(self):
        s = fand.clean_settings({"mode": "preset", "preset": 5}, D)
        self.assertEqual((s["mode"], s["preset"]), ("preset", 5))
        s = fand.clean_settings({"mode": "fixed", "fixed_rpm": 6049}, D)
        self.assertEqual(s["fixed_rpm"], 6000)
        s = fand.clean_settings({"mode": "custom"}, D)                 # the custom curve always exists
        self.assertEqual(s["mode"], "custom")

    def test_custom_curve(self):
        s = fand.clean_settings({"custom": CURVE, "mode": "custom"}, D)
        self.assertEqual(s["custom"]["cpu"], [[60.0, 3000], [80.0, 8000]])
        s = fand.clean_settings({"custom": {"cpu": [[55.4, 3149], [75, 8000]]}}, s)   # no surface table
        self.assertEqual(s["custom"], {"cpu": [[55.4, 3100], [75.0, 8000]], "skin": []})
        self.assertEqual(s["mode"], "custom")

    def test_editing_presets(self):
        edited = presets_with(1, name="Evening", cpu=[[50, 3000], [70, 7900]])
        s = fand.clean_settings({"presets": edited}, D)
        self.assertEqual(s["presets"][1]["name"], "Evening")
        self.assertEqual(s["presets"][1]["cpu"], [[50.0, 3000], [70.0, 7900]])
        self.assertEqual(s["presets"][0], fand.clean_settings({}, D)["presets"][0])
        self.assertNotEqual(fand.DEFAULT_PRESETS[1]["name"], "Evening")            # shipped values untouched
        back = fand.clean_settings({"presets": copy.deepcopy(fand.DEFAULT_PRESETS)}, s)
        self.assertEqual(back["presets"], D["presets"])

    def test_refusals(self):
        bad = [{"mode": "turbo"}, {"fixed_rpm": 8100}, {"preset": 6}, {"preset": 2.5}, {"fixed_rpm": 9000}, {"fixed_rpm": 500},
               {"fixed_rpm": "fast"}, {"fixed_rpm": True}, {"release_rpm": 0}, {"nonsense": 1},
               {"custom": {"cpu": [[60, 3000]]}},                     # one point
               {"custom": {"cpu": [[80, 3000], [60, 8000]]}},         # temperatures fall
               {"custom": {"cpu": [[60, 8000], [80, 3000]]}},         # rpm falls
               {"custom": {"cpu": [[60, 3000], [80, 9000]]}},         # too fast
               {"custom": {"cpu": [[60, 3000], [200, 8000]]}},        # absurd temperature
               {"custom": {"skin": CURVE["skin"]}},                   # no CPU table
               {"custom": {"cpu": CURVE["cpu"], "extra": []}},
               {"custom": [CURVE]},
               {"presets": fand.DEFAULT_PRESETS[:4]},                 # must stay five
               {"presets": presets_with(0, name="")},
               {"presets": presets_with(0, name="n" * 41)},
               {"presets": presets_with(2, cpu=[[60, 3000]])},
               {"presets": presets_with(4, bonus=1)}]
        for b in bad:
            with self.assertRaises(ValueError, msg=str(b)[:80]):
                fand.clean_settings(b, D)
        with self.assertRaises(ValueError):
            fand.clean_settings([1, 2], D)

    def test_settings_file(self):
        msgs = []
        self.assertEqual(fand.load_settings("/nonexistent/settings.json", msgs.append), D)
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "sub", "settings.json")
            s = fand.clean_settings({"mode": "preset", "preset": 2, "custom": CURVE}, D)
            fand.save_settings(path, s, msgs.append)
            self.assertEqual(fand.load_settings(path, msgs.append), s)
            with open(path, "w") as f:                                 # a file from an older layout
                json.dump({"mode": "fixed", "fixed_rpm": 7000, "customs": {}, "custom_active": ""}, f)
            old = fand.load_settings(path, msgs.append)
            self.assertEqual((old["mode"], old["fixed_rpm"]), ("fixed", 7000))
            with open(path, "w") as f:
                f.write("{ not json")
            self.assertEqual(fand.load_settings(path, msgs.append), D)
        self.assertEqual(len(msgs), 1)

    def test_no_speed_above_the_limit(self):
        self.assertEqual(fand.RPM_MAX, 8000)
        for p in fand.DEFAULT_PRESETS:
            self.assertLessEqual(max(rpm for t in ("cpu", "skin") for _, rpm in p[t]), 8000)

    def test_file_with_higher_speeds_is_lowered_not_dropped(self):
        stored = copy.deepcopy(D)
        stored.update(mode="custom", fixed_rpm=8500)
        stored["custom"] = {"cpu": [[60.0, 4800], [73.0, 6500], [88.0, 8500]], "skin": [[43.0, 4500], [47.0, 8500]]}
        stored["presets"][4].update(name="Mine", cpu=[[50.0, 4500], [62.0, 8400], [72.0, 8500]])
        msgs = []
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "settings.json")
            with open(path, "w") as f:
                json.dump(stored, f)
            s = fand.load_settings(path, msgs.append)
        self.assertEqual((s["mode"], s["fixed_rpm"]), ("custom", 8000))
        self.assertEqual(s["custom"], {"cpu": [[60.0, 4800], [73.0, 6500], [88.0, 8000]],
                                       "skin": [[43.0, 4500], [47.0, 8000]]})
        self.assertEqual(s["presets"][4]["name"], "Mine")
        self.assertEqual(s["presets"][4]["cpu"], [[50.0, 4500], [62.0, 8000], [72.0, 8000]])
        self.assertEqual(msgs, ["lowered 5 stored speed(s) to the 8000 rpm limit"])


class Logic(unittest.TestCase):
    def make(self, **over):
        return fand.FanLogic(fand.clean_settings(over, D))

    def settle(self, logic, cpu, skin, n=40):
        for _ in range(n):
            rpm = logic.want(cpu, skin)
        return rpm

    def test_auto_and_fixed(self):
        self.assertEqual(self.settle(self.make(), 95, 51), 3000)
        self.assertEqual(self.settle(self.make(mode="fixed", fixed_rpm=7200), 30, 30), 7200)

    def test_preset_takes_the_higher_of_its_two_tables(self):
        lg = self.make(mode="preset", preset=3)
        self.assertEqual(self.settle(lg, 40, 40), 3000)                 # both cool: handed back
        self.assertEqual(lg.reason, "curve-idle")
        self.assertEqual(self.settle(lg, 85, 40), 8000)                 # CPU table wins
        self.assertEqual(lg.reason, "cpu")
        lg = self.make(mode="preset", preset=3)
        self.assertEqual(self.settle(lg, 40, 50), 8000)                 # surface table wins
        self.assertEqual(lg.reason, "skin")
        lg = self.make(mode="preset", preset=3)
        self.assertEqual(self.settle(lg, 72, 48.5), 5500)               # equal: either
        lg = self.make(mode="preset", preset=3)
        self.assertEqual(self.settle(lg, 66, 50), 8000)                 # 4300 by CPU, 8000 by surface
        self.assertEqual(lg.reason, "skin")

    def test_edited_preset_is_used(self):
        lg = self.make(mode="preset", preset=1, presets=presets_with(0, cpu=[[40, 7800], [50, 7800]]))
        self.assertEqual(self.settle(lg, 45, 30), 7800)

    def test_custom_mode(self):
        lg = self.make(mode="custom", custom=CURVE)
        self.assertEqual(self.settle(lg, 70, 30), 5500)
        self.assertEqual(self.settle(self.make(mode="custom", custom={"cpu": CURVE["cpu"]}), 40, 60), 3000)

    def test_no_surface_sensor(self):
        lg = self.make(mode="preset", preset=5)
        self.assertEqual(self.settle(lg, 72, None), 8000)

    def drive(self, lg, temps, start=0.0):
        """Feed one CPU temperature per second; returns [(time, rpm)] of the requests."""
        sent = []
        for i, cpu in enumerate(temps, 1):
            rpm = lg.due(cpu, None, start + i)
            if rpm is not None:
                lg.record(rpm, start + i)
                sent.append((start + i, rpm))
        return sent

    def test_timing(self):
        lg = self.make(mode="preset", preset=3)
        sent = self.drive(lg, [40] * 5 + [90] * 60 + [40] * 120)
        self.assertEqual(sent[0], (1.0, 3000))                          # first reading sends at once
        self.assertTrue(all(b[0] - a[0] >= fand.SEND_GAP for a, b in zip(sent, sent[1:])))
        self.assertTrue(all(abs(b[1] - a[1]) >= fand.MIN_CHANGE for a, b in zip(sent, sent[1:])))
        up = [s for s in sent if 5 < s[0] <= 65]
        self.assertEqual(up[-1][1], 8000)
        self.assertLessEqual(up[0][0], 12.0)                            # heat is answered within about the gap
        down = [s for s in sent if s[0] > 65]
        self.assertGreaterEqual(down[0][0], 65 + fand.DOWN_HOLD)        # slowing down waits
        self.assertEqual(sent[-1][1], 3000)
        self.assertLessEqual(len(down), 3)                              # and is not done in many small steps

    def test_small_changes_are_not_sent(self):
        lg = self.make(mode="preset", preset=3)                         # about 200 rpm per degree at 66 C
        sent = self.drive(lg, [66, 67, 65, 66, 67] * 60)
        self.assertEqual(len(sent), 1)

    def test_short_dips_do_not_slow_the_fan(self):
        lg = self.make(mode="preset", preset=3)
        self.drive(lg, [85] * 60)
        self.assertEqual(self.drive(lg, ([60] * 15 + [85] * 15) * 10, 60.0), [])

    def test_slow_cooling_is_followed_and_released(self):
        lg = self.make(mode="preset", preset=3)
        sent = self.drive(lg, [85 - i / 20 for i in range(600)] + [55] * 120)
        self.assertEqual(sent[-1][1], 3000)                             # handed back even after a last small step
        rpms = [r for _, r in sent][1:]
        self.assertEqual(rpms, sorted(rpms, reverse=True))

    def test_settings_change_applies_without_the_waits(self):
        lg = self.make(mode="fixed", fixed_rpm=8000)
        lg.record(lg.due(50, None, 1.0), 1.0)
        lg.update_settings(fand.clean_settings({"mode": "auto"}, lg.settings))
        self.assertIsNone(lg.due(50, None, 1.5))                        # two changes in a row: one request
        self.assertEqual(lg.due(50, None, 3.0), 3000)                   # no hold, no minimum change
        lg.record(3000, 3.0)
        lg.update_settings(fand.clean_settings({"fixed_rpm": 5000}, lg.settings))
        self.assertIsNone(lg.due(50, None, 20.0))                       # nothing changes for the fan: no request

    def test_repeat(self):
        lg = self.make()
        lg.record(lg.due(50, None, 1.0), 1.0)
        self.assertIsNone(lg.due(50, None, 600.0))
        self.assertEqual(lg.due(50, None, 601.0), 3000)
        lg.record(3000, 601.0)
        lg.force = True                                                 # back from a suspend
        self.assertEqual(lg.due(50, None, 602.0), 3000)

    def test_failed_request_waits_before_the_next_try(self):
        lg = self.make()
        self.assertEqual(lg.due(50, None, 1.0), 3000)
        lg.failed(1.0)
        self.assertIsNone(lg.due(50, None, 2.0))
        self.assertEqual(lg.due(50, None, 1.0 + fand.SEND_GAP), 3000)


class Watch(unittest.TestCase):
    def run_for(self, watch, start, seconds, rpm, asked, release=3000):
        lines = []
        for t in range(start, start + seconds):
            lines += watch.check(float(t), rpm, 60.0, 44.0, asked, "skin", release)
        return lines

    def test_first_reading_then_quiet(self):
        w = fand.FanWatch()
        lines = self.run_for(w, 0, 100, 6000, 6000)
        self.assertEqual(len(lines), 1)
        self.assertTrue(lines[0].startswith("fan watch: fan 6000 rpm, asked 6000"))

    def test_jump_is_logged(self):
        w = fand.FanWatch()
        self.run_for(w, 0, 5, 6000, 6000)
        self.assertEqual(self.run_for(w, 5, 5, 5500, 6000), [])          # small change: nothing
        lines = self.run_for(w, 10, 5, 4800, 6000)
        self.assertEqual(len(lines), 1)
        self.assertIn("changed from 6000 rpm", lines[0])

    def test_stall_warns_once_then_recovers(self):
        w = fand.FanWatch()
        self.run_for(w, 0, 5, 7000, 7200)
        lines = self.run_for(w, 5, 120, 226, 7200)
        warnings = [l for l in lines if l.startswith("WARNING")]
        self.assertEqual(len(warnings), 1)
        self.assertIn("for 60 s", warnings[0])
        lines = self.run_for(w, 125, 5, 7100, 7200)
        self.assertTrue(any("no longer behind" in l for l in lines))

    def test_no_stall_when_handed_back_to_the_ec(self):
        w = fand.FanWatch()
        lines = self.run_for(w, 0, 300, 0, 3000)                          # auto: EC may idle the fan
        self.assertFalse(any(l.startswith("WARNING") for l in lines))

    def test_status_every_ten_minutes(self):
        w = fand.FanWatch()
        lines = self.run_for(w, 0, 1801, 4000, 4000)
        self.assertEqual(sum(l.startswith("fan status:") for l in lines), 3)

    def test_missing_readings(self):
        w = fand.FanWatch()
        self.assertEqual(w.check(0.0, None, None, None, None, "starting", 3000), [])
        self.assertIn("CPU ? C", w.check(1.0, 3000, None, None, None, "auto", 3000)[0])


if __name__ == "__main__":
    unittest.main(verbosity=1)
