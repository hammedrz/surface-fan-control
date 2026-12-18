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
        edited = presets_with(1, name="Evening", cpu=[[50, 3000], [70, 8500]])
        s = fand.clean_settings({"presets": edited}, D)
        self.assertEqual(s["presets"][1]["name"], "Evening")
        self.assertEqual(s["presets"][1]["cpu"], [[50.0, 3000], [70.0, 8500]])
        self.assertEqual(s["presets"][0], fand.clean_settings({}, D)["presets"][0])
        self.assertNotEqual(fand.DEFAULT_PRESETS[1]["name"], "Evening")            # shipped values untouched
        back = fand.clean_settings({"presets": copy.deepcopy(fand.DEFAULT_PRESETS)}, s)
        self.assertEqual(back["presets"], D["presets"])

    def test_refusals(self):
        bad = [{"mode": "turbo"}, {"preset": 6}, {"preset": 2.5}, {"fixed_rpm": 9000}, {"fixed_rpm": 500},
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
        lg = self.make(mode="preset", preset=1, presets=presets_with(0, cpu=[[40, 8500], [50, 8500]]))
        self.assertEqual(self.settle(lg, 45, 30), 8500)

    def test_custom_mode(self):
        lg = self.make(mode="custom", custom=CURVE)
        self.assertEqual(self.settle(lg, 70, 30), 5500)
        self.assertEqual(self.settle(self.make(mode="custom", custom={"cpu": CURVE["cpu"]}), 40, 60), 3000)

    def test_no_surface_sensor(self):
        lg = self.make(mode="preset", preset=5)
        self.assertEqual(self.settle(lg, 72, None), 8500)

    def test_timing(self):
        lg = self.make(mode="preset", preset=3)
        t, sent = 0.0, []

        def run(cpu, seconds):
            nonlocal t
            for _ in range(seconds):
                t += 1.0
                rpm = lg.due(cpu, None, t)
                if rpm is not None:
                    lg.record(rpm, t)
                    sent.append((t, rpm))

        run(40, 5)
        self.assertEqual(sent, [(1.0, 3000)])                           # first reading sends at once
        run(90, 30)
        self.assertEqual(sent[-1][1], 8000)
        up = [s for s in sent if s[1] > 3000]
        self.assertTrue(all(b[1] >= a[1] for a, b in zip(up, up[1:])))
        n = len(sent)
        run(40, 120)
        down = sent[n:]
        self.assertTrue(all(a[1] - b[1] <= fand.DOWN_STEP for a, b in zip([sent[n - 1]] + down, down)))
        self.assertTrue(all(b[0] - a[0] >= fand.SEND_GAP for a, b in zip(sent, sent[1:])))
        self.assertEqual(sent[-1][1], 3000)

    def test_settings_change_applies_at_once(self):
        lg = self.make(mode="fixed", fixed_rpm=8000)
        lg.record(lg.due(50, None, 1.0), 1.0)
        lg.update_settings(fand.clean_settings({"mode": "auto"}, lg.settings))
        self.assertEqual(lg.due(50, None, 1.5), 3000)                   # no gap, no slow descent

    def test_repeat(self):
        lg = self.make()
        lg.record(lg.due(50, None, 1.0), 1.0)
        self.assertIsNone(lg.due(50, None, 30.0))
        self.assertEqual(lg.due(50, None, 62.0), 3000)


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
