# Surface Fan Control

Fan speed control for Microsoft Surface devices on Linux, from the GNOME top bar.

- **Automatic**: the fan is left to the device's embedded controller (EC).
- **Five presets**, 1 (gentle) to 5 (maximum). Each can be edited.
- **One custom curve**. Drag a point on the curves in the popup and the app switches to it.
- **Fixed speed**.

Every curve has two tables: minimum fan speed by **CPU temperature** and by **surface temperature** (the EC's skin
sensor `I_VTS1`). The fan follows whichever asks for more.

Status: early. Made and tested on one Surface Pro 8 with GNOME Shell 50 and the
[linux-surface](https://github.com/linux-surface/linux-surface) kernel. For other models see
[Which models](#which-models).

![The popup: both tables of the curve with the live marker, and the mode bar](docs/popup-simulated.png)

*The popup, captured in a test shell with a simulated fan.*

## What it can and cannot do

The EC runs the fan on its own curve. It also accepts a "minimum fan speed" request and then uses whichever is
faster. This project sends that request. So it can make the fan **faster** than the EC would, never slower, and the
EC's own protection stays in place.

On the Surface Pro 8 the EC ignores a request of 0; a request of 3000 rpm hands the fan back to the EC's own curve.
That value ("hand-back speed") can be changed in the editor window under Advanced.

## Which models

Only the **Surface Pro 8** has been tested. Everything else in this section is theory: it is what should follow from
how the app works, and nobody has tried it. If you try it on another model, please open an issue and say what
happened.

The app needs three things from a device:

1. a fan;
2. an embedded controller that is reached through the Surface Aggregator Module, with the `surface_aggregator_cdev`
   kernel module available (linux-surface kernel);
3. an EC that obeys the "minimum fan speed" request (Surface Aggregator category `FAN`, command `0x0b`).

The third point is the uncertain one. The table below goes by which Surface models Windows itself sends that request
on, as worked out by the [linux-surface-power](https://github.com/larsschellhas/linux-surface-power) project from
Microsoft's own configuration for each model (its notes on fan outputs). That Windows uses the request on a model is
a good sign that its EC understands it; it is not proof that this app works there.

| Model | Expectation | Why |
|---|---|---|
| Surface Pro 8 | **Works** (tested) | The fan follows the request; 0 is ignored and 3000 rpm hands the fan back. |
| Surface Laptop Studio 2 | Should work, first fan only | Windows uses the request on both fans; a tester of linux-surface-power reported that it moves the fan. This app only drives fan 1. |
| Surface Laptop Studio (1st) | Should work, first fan only | Windows uses the request on this model. Not tried on Linux. |
| Surface Laptop Go 2, Laptop Go 3 | Should work | Windows uses the request on these models. Not tried on Linux. |
| Surface Pro 9 (Intel), Pro 10, Pro 11 (Intel), Laptop 5, Laptop 6, Laptop 7 (Intel) | Unknown | They have a fan and the same kind of EC, but Windows controls their fan with other requests (fan profiles and noise limits). Their ECs may or may not accept a minimum speed. |
| Surface Book 3, Laptop 3, Laptop 4, Pro 7+ (models with a fan) | Unknown | Same kind of EC; Microsoft's configuration for them has no fan request at all. |
| Surface Laptop 7 and Pro 11 with Snapdragon | Not as it is | Windows uses the request there, but the daemon looks for an x86 CPU temperature sensor and has never run on ARM. |
| Fanless models: Surface Go line, Pro X, Pro 9 5G, the fanless Pro 7 / Pro 7+ variants | No | There is no fan to control. |
| Older models whose EC is not driven by the Surface Aggregator driver | No | The daemon has no way to reach the EC. |

Other things that differ between models:

- **Hand-back speed.** On the Pro 8 a request of 0 is ignored and 3000 rpm returns the fan to the EC's own curve.
  Another EC may treat 0 as "no minimum". The value is adjustable (editor window, Advanced).
- **Surface sensor.** The surface table uses the EC sensor named `I_VTS1`. Where a device has no sensor of that
  name, only the CPU table is used.
- **Top speed.** Requests are capped at 8000 rpm in every mode. Near 8500 rpm the Pro 8's EC drives the fan at full
  power, and on one device the fan then dropped to about 227 rpm and stayed there; whether that was the cause is not
  proven. The EC's own curve is not affected by this limit and still goes to full power at 52 °C. A model with a
  different fan may have a different sensible maximum.

If the daemon cannot use a device it says why: `surface-fanctl` prints the problem, for example that the EC does not
answer the fan speed request.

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

- At the top are the two tables of the curve in use, each with a live marker at the temperature now: the big green
  dot is the fan's real speed, the small light dot is what that table asks for, and the green line joins the two.
- Drag a point on either plot to change the curve. What you see becomes the custom curve and the bar moves to
  **Custom**. The presets are not changed by this.
- The bar below picks the mode: **Auto**, presets **1–5**, **Custom**, **Fixed**. **Fixed** shows a slider.
- **Edit presets…** opens a window where the five presets and the custom curve can be edited point by point,
  renamed, and reset to how they shipped.
- **Restart fan service** restarts the background service, or starts it if it is stopped. GNOME asks for your password.

The service also comes back by itself, after about 5 seconds, if it crashes or is ended from a system monitor (it is
listed there as `python3`). To stop it on purpose use `sudo systemctl stop surface-fan-control`.

From a terminal:

```bash
surface-fanctl              # fan speed, temperatures, mode
surface-fanctl preset 4
surface-fanctl fixed 7000
surface-fanctl custom
surface-fanctl auto
```

## How often it talks to the EC

The temperatures are read every second, but a new speed is requested only when it matters: at most every 10 s, only
for a change of 400 rpm or more, and downwards only after the curve has asked for less for 30 s. So the speed asked for
can be up to 300 rpm away from the curve. The current request is repeated every 10 minutes and after a suspend. A
change of settings is sent at once (at most every 2 s).

## Known limits

- Any local user can change the fan mode: the control socket is open to all users of the machine.
- One fan only (fan 1). Devices with two fans are not handled.
- The fan request is the one Windows uses on some Surface models, found by the
  [linux-surface-power](https://github.com/larsschellhas/linux-surface-power) project. Its effect has been measured
  here on a Surface Pro 8 only; see [Which models](#which-models).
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

MIT. See [LICENSE](LICENSE).
