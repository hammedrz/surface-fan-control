// Opens the settings window outside GNOME Shell, for development:
//
//     SURFACE_FAN_SOCKET=/path/to/control.sock gjs -m tests/settings-standalone.js
//
// Pair it with a simulated daemon:  daemon/surface-fan-daemon.py --simulate --socket ... --settings ...
// With SFC_SELFTEST=1 it also edits a preset and the custom curve, resets the preset, and prints what happened.

import Adw from 'gi://Adw?version=1';
import GLib from 'gi://GLib';

const here = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);
const {SettingsUi} = await import(`file://${here}/../extension/surface-fan-control@hamed/settingsUi.js`);
const {getStatus} = await import(`file://${here}/../extension/surface-fan-control@hamed/client.js`);

const {movePoint} = await import(`file://${here}/../extension/surface-fan-control@hamed/curveDraw.js`);

const sleep = ms => new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => (resolve(), GLib.SOURCE_REMOVE)));

async function selfTest(ui) {
    const state = async label => {
        const {settings} = await getStatus();
        const p3 = settings.presets[2];
        print(`${label}: mode=${settings.mode} preset=${settings.preset} | preset3=${p3.name} cpu=${JSON.stringify(p3.cpu)} ` +
            `skin=${JSON.stringify(p3.skin)} | custom.cpu=${JSON.stringify(settings.custom.cpu)}`);
        return settings;
    };
    const settle = async () => {
        await sleep(700);
        await ui.applied;
    };
    await ui.ready;
    await state('start');
    print(`editing: ${ui._names.get_string(ui._chooser.selected)}; rows cpu=${ui._cpu._rows.length} skin=${ui._skin._rows.length}`);

    movePoint(ui._cpu.points, 1, 66, 7000, 1);          // as if the middle CPU point was dragged
    ui._cpu.plot._changed();
    await settle();
    await state('after dragging a preset-3 point');

    ui._nameRow.text = 'Evening';
    ui._cpu._addPoint();
    await settle();
    await state('after rename + add point');
    print(`chooser label: ${ui._names.get_string(2)}; rows cpu=${ui._cpu._rows.length}`);

    ui._skinSwitch.active = false;
    await settle();
    await state('surface table off');
    ui._skinSwitch.active = true;
    await settle();

    await ui._useNow();
    await state('after "Use now"');
    print(`in-use row: ${ui._inUseRow.title}; use button visible=${ui._useButton.visible}`);
    await sleep(3000);                                  // time for a screenshot with the live marker

    ui._chooser.selected = 5;                           // the custom curve
    await sleep(100);
    print(`editing: ${ui._names.get_string(ui._chooser.selected)}; name row visible=${ui._nameRow.visible}; ` +
        `reset row visible=${ui._resetRow.visible}; in-use: ${ui._inUseRow.title}`);
    movePoint(ui._cpu.points, 0, 50, 4000, 1);
    ui._cpu.plot._changed();
    await settle();
    await ui._useNow();
    await state('custom edited and in use');

    ui._chooser.selected = 2;
    await sleep(100);
    await ui._reset();
    const s = await state('preset 3 reset');
    const {default_presets: d} = await getStatus();
    print(`preset 3 equals shipped: ${JSON.stringify(s.presets[2]) === JSON.stringify(d[2])}`);
    print('SELFTEST DONE');
}

const app = new Adw.Application({application_id: 'io.github.surfacefancontrol.SettingsTest'});
app.connect('activate', () => {
    const window = new Adw.PreferencesWindow({application: app, title: 'Surface Fan Control'});
    window.set_default_size(720, 900);
    const ui = new SettingsUi(window);
    window.present();
    if (GLib.getenv('SFC_SELFTEST'))
        selfTest(ui).catch(e => print(`SELFTEST FAILED: ${e.message}\n${e.stack}`));
});
// runAsync, not run: this module uses top-level await, and promises would not settle inside run()
await app.runAsync([]);
