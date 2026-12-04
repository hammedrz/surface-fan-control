# Surface Fan Control

Fan speed control for Microsoft Surface devices on Linux, from the GNOME top bar.

- **Automatic**: the fan is left to the device's embedded controller (EC).
- **Five presets**, 1 (gentle) to 5 (maximum). Each can be edited.
- **One custom curve**. Drag a point on the curves in the popup and the app switches to it.
- **Fixed speed**.

Every curve has two tables: minimum fan speed by **CPU temperature** and by **surface temperature** (the EC's skin
sensor `I_VTS1`). The fan follows whichever asks for more.

Status: early. Made and tested on one Surface Pro 8 with GNOME Shell 50 and the
[linux-surface](https://github.com/linux-surface/linux-surface) kernel.

## What it can and cannot do

The EC runs the fan on its own curve. It also accepts a "minimum fan speed" request and then uses whichever is
faster. This project sends that request. So it can make the fan **faster** than the EC would, never slower, and the
EC's own protection stays in place.

On the Surface Pro 8 the EC ignores a request of 0; a request of 3000 rpm hands the fan back to the EC's own curve.
That value ("hand-back speed") can be changed in the editor window under Advanced.

## Parts

| Path | What it is |
|---|---|
| `daemon/surface-fan-daemon.py` | Root service. Reads the temperatures and the fan speed, applies the chosen mode, keeps the settings. |
| `daemon/surface-fan-control.service` | systemd unit for it. |
| `cli/surface-fanctl` | Command-line client: `surface-fanctl`, `surface-fanctl preset 3`, `surface-fanctl fixed 6000`, … |
| `extension/surface-fan-control@hamed/` | GNOME Shell extension: the top-bar button, its popup, and the editor window. |
| `tests/` | Unit tests for the daemon, and a way to run the editor window outside the shell. |

The extension and the command-line client talk to the daemon over a UNIX socket,
`/run/surface-fan-control/control.sock`, one JSON object per line. Settings are kept in
`/var/lib/surface-fan-control/settings.json`.

## Requirements

- A Surface whose EC is reachable through the Surface Aggregator Module, with the `surface_aggregator_cdev` kernel
  module (part of the linux-surface kernel). The service loads the module itself.
- Python 3.10 or newer (standard library only).
- GNOME Shell 50 for the extension. The popup uses the gesture classes that came with recent Shell versions, so
  older versions are not expected to work.

## Install

```bash
./install.sh
```

Run it as your normal user. It copies the extension into your home, installs and starts the service (it asks for
your password for that part), and prints the fan's state. Then log out and back in once, so GNOME Shell loads the
extension. The fan button appears in the top bar, next to Top Processes or Vitals if you have them.

To remove everything: `./uninstall.sh`.

## Using it

Click the fan button:

- At the top are the two tables of the curve in use. The vertical line is the temperature now, the green dot is
  what that table asks for, and the dotted green line is the fan's real speed.
- Drag a point on either plot to change the curve. What you see becomes the custom curve and the bar moves to
  **Custom**. The presets are not changed by this.
- The bar below picks the mode: **Auto**, presets **1–5**, **Custom**, **Fixed**. **Fixed** shows a slider.
- **Edit presets…** opens a window where the five presets and the custom curve can be edited point by point,
  renamed, and reset to how they shipped.

From a terminal:

```bash
surface-fanctl              # fan speed, temperatures, mode
surface-fanctl preset 4
surface-fanctl fixed 7000
surface-fanctl custom
surface-fanctl auto
```

## Known limits

- Any local user can change the fan mode: the control socket is open to all users of the machine.
- One fan only (fan 1). Devices with two fans are not handled.
- The fan request is the one Windows uses on these devices, found by the
  [linux-surface-power](https://github.com/larsschellhas/linux-surface-power) project. Its effect has been measured
  here on a Surface Pro 8 only.
- If you run another tool that sends fan requests to the EC, the two will fight. Turn one of them off.

## Development

```bash
python3 tests/test_daemon.py                         # daemon logic, no hardware needed

# a simulated daemon and the editor window, no root needed (run from a directory with a short path)
python3 daemon/surface-fan-daemon.py --simulate --socket ./fan.sock --settings ./settings.json &
SURFACE_FAN_SOCKET=./fan.sock gjs -m tests/settings-standalone.js
SURFACE_FAN_SOCKET=./fan.sock cli/surface-fanctl
```

## License

Not chosen yet.
