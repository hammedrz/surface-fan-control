// The editor window: change the five presets and the custom curve.
// Pure GTK 4 / libadwaita, so it can also be run outside GNOME Shell for testing.
// Every edit is sent to the fan service a moment after it is made; there is no Save button.

import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import GLib from 'gi://GLib';

import {getStatus, setSettings, formatRpm, formatTemp} from './client.js';
import {AXES, COLORS, interp, normalize} from './curveDraw.js';
import {CurvePlot} from './curvePlot.js';

const APPLY_MS = 400;
const LIVE_SECONDS = 2;
const CUSTOM = 5;                       // index of "Custom curve" in the chooser, after the five presets

const clone = value => JSON.parse(JSON.stringify(value));

/** One of the two tables of a curve: a plot, a row per point, and an "add" row. */
class TableEditor {
    constructor({group, axis, color, limits, release, onChange}) {
        this._group = group;
        this._axis = axis;
        this._limits = limits;
        this._onChange = onChange;
        this._rows = [];
        this._syncing = false;
        this.points = [];

        this.plot = new CurvePlot({
            axis, rpmMax: limits.rpm_max, release, color, maxPoints: limits.max_points,
            points: this.points, onChange: () => this._pointsChanged(),
        });
        this.plot.margin_top = 6;
        this.plot.margin_bottom = 6;
        this.plot.margin_start = 6;
        this.plot.margin_end = 6;
        this._plotRow = new Adw.PreferencesRow({activatable: false, child: this.plot});
        group.add(this._plotRow);

        this._addRow = new Adw.ActionRow({title: 'Add point', activatable: true});
        this._addRow.add_prefix(new Gtk.Image({icon_name: 'list-add-symbolic'}));
        this._addRow.connect('activated', () => this._addPoint());
        group.add(this._addRow);
    }

    /** Show another table (no change is reported). */
    setPoints(points) {
        this.points = points;
        this.plot.setPoints(points);
        this._rebuildRows();
    }

    setSensitive(sensitive) {
        this._sensitive = sensitive;
        this._plotRow.sensitive = sensitive;
        this._addRow.sensitive = sensitive && this.points.length < this._limits.max_points;
        for (const {row} of this._rows)
            row.sensitive = sensitive;
    }

    _pointsChanged() {
        if (this._rows.length !== this.points.length)
            this._rebuildRows();
        else
            this._syncRows();
        this._onChange?.();
    }

    _rebuildRows() {
        for (const {row} of this._rows)
            this._group.remove(row);
        this._group.remove(this._addRow);
        this._rows = this.points.map((_point, index) => this._makeRow(index));
        for (const {row} of this._rows)
            this._group.add(row);
        this._group.add(this._addRow);
        this._syncRows();
        this.setSensitive(this._sensitive ?? true);
    }

    _makeRow(index) {
        const {xStep, digits} = this._axis;
        const row = new Adw.ActionRow({title: `Point ${index + 1}`});
        const temp = Gtk.SpinButton.new_with_range(this._limits.temp_min, this._limits.temp_max, xStep);
        temp.digits = digits;
        temp.valign = Gtk.Align.CENTER;
        temp.width_chars = 5;
        const rpm = Gtk.SpinButton.new_with_range(0, this._limits.rpm_max, 100);
        rpm.valign = Gtk.Align.CENTER;
        rpm.width_chars = 5;
        const remove = new Gtk.Button({
            icon_name: 'user-trash-symbolic', valign: Gtk.Align.CENTER,
            css_classes: ['flat'], tooltip_text: 'Remove this point',
        });
        row.add_suffix(temp);
        row.add_suffix(new Gtk.Label({label: '°C', css_classes: ['dim-label']}));
        row.add_suffix(rpm);
        row.add_suffix(new Gtk.Label({label: 'rpm', css_classes: ['dim-label']}));
        row.add_suffix(remove);

        temp.connect('value-changed', () => {
            if (this._syncing)
                return;
            this.points[index][0] = +temp.value.toFixed(1);
            normalize(this.points, xStep);
            this._afterRowEdit();
        });
        rpm.connect('value-changed', () => {
            if (this._syncing)
                return;
            const value = Math.round(rpm.value / 100) * 100;
            this.points[index][1] = value;
            for (let i = index + 1; i < this.points.length; i++)
                this.points[i][1] = Math.max(this.points[i][1], value);
            for (let i = index - 1; i >= 0; i--)
                this.points[i][1] = Math.min(this.points[i][1], value);
            this._afterRowEdit();
        });
        remove.connect('clicked', () => {
            if (this.points.length <= 2)
                return;
            this.points.splice(index, 1);
            this.plot.queue_draw();
            this._pointsChanged();
        });
        return {row, temp, rpm, remove};
    }

    _afterRowEdit() {
        this._syncRows();
        this.plot.queue_draw();
        this._onChange?.();
    }

    _syncRows() {
        this._syncing = true;
        this.points.forEach(([t, rpm], i) => {
            const r = this._rows[i];
            if (!r)
                return;
            r.temp.value = t;
            r.rpm.value = rpm;
            r.remove.sensitive = this.points.length > 2;
        });
        this._syncing = false;
    }

    _addPoint() {
        const points = this.points;
        if (points.length >= this._limits.max_points)
            return;
        // put the new point in the middle of the widest gap
        let at = 0, widest = -1;
        for (let i = 0; i < points.length - 1; i++) {
            const gap = points[i + 1][0] - points[i][0];
            if (gap > widest)
                [at, widest] = [i, gap];
        }
        const {xStep} = this._axis;
        if (widest < 2 * xStep)
            return;
        const t = +(Math.round((points[at][0] + points[at + 1][0]) / 2 / xStep) * xStep).toFixed(1);
        const rpm = Math.round((points[at][1] + points[at + 1][1]) / 200) * 100;
        points.splice(at + 1, 0, [t, rpm]);
        this.plot.queue_draw();
        this._pointsChanged();
    }
}

export class SettingsUi {
    constructor(window) {
        this._window = window;
        this._reply = null;
        this._which = 2;            // 0..4 = preset 1..5, CUSTOM = the custom curve
        this._edit = null;          // working copy: {name, cpu, skin, useSkin, spareSkin}
        this._loading = false;
        this._applyTimer = 0;
        this._liveTimer = 0;
        this._releaseTimer = 0;
        this._closed = false;
        window.connect('close-request', () => {
            this._closed = true;
            for (const key of ['_applyTimer', '_liveTimer', '_releaseTimer']) {
                if (this[key])
                    GLib.source_remove(this[key]);
                this[key] = 0;
            }
            return false;
        });
        // The pages must exist as soon as the window is built; their content arrives with the daemon's reply.
        this._curvesPage = new Adw.PreferencesPage({title: 'Curves', icon_name: 'document-edit-symbolic'});
        this._advancedPage = new Adw.PreferencesPage({title: 'Advanced', icon_name: 'emblem-system-symbolic'});
        window.add(this._curvesPage);
        window.add(this._advancedPage);
        this.ready = this._load();
    }

    async _load() {
        try {
            this._reply = await getStatus();
        } catch (e) {
            this._showUnavailable(e);
            return;
        }
        const {settings} = this._reply;
        this._buildCurvesPage();
        this._buildAdvancedPage();
        // start on what the fan follows now
        this._select(settings.mode === 'custom' ? CUSTOM : settings.preset - 1);
        this._liveTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, LIVE_SECONDS, () => {
            this._refreshLive();
            return GLib.SOURCE_CONTINUE;
        });
        this._showLive();
    }

    _toast(text) {
        if (!this._closed)
            this._window.add_toast(new Adw.Toast({title: text, timeout: 4}));
    }

    _showUnavailable(error) {
        const page = this._curvesPage;
        const group = new Adw.PreferencesGroup();
        const status = new Adw.StatusPage({
            icon_name: 'dialog-warning-symbolic',
            title: 'The fan service is not reachable',
            description: `${error.message}\n\nCheck it with:  systemctl status surface-fan-control`,
        });
        const retry = new Gtk.Button({label: 'Try again', halign: Gtk.Align.CENTER, css_classes: ['pill', 'suggested-action']});
        retry.connect('clicked', () => {
            page.remove(group);
            this.ready = this._load();
        });
        status.set_child(retry);
        group.add(status);
        page.add(group);
    }

    // ----------------------------------------------------------- curves page
    _chooserNames() {
        return [...this._reply.settings.presets.map((p, i) => `Preset ${i + 1} · ${p.name}`), 'Custom curve'];
    }

    _buildCurvesPage() {
        const {limits, settings, status} = this._reply;
        const page = this._curvesPage;

        const pick = new Adw.PreferencesGroup({
            title: 'Curve to edit',
            description: 'Every curve has two tables: minimum fan speed by CPU temperature and by surface temperature. ' +
                'The fan follows whichever asks for more. The EC keeps its own curve and can always go faster. ' +
                'Changes take effect as you make them.',
        });
        // One list for the window's lifetime: replacing a ComboRow's model from inside its own
        // "selected" notification is not safe, so labels are updated in place (_syncChooser).
        this._names = Gtk.StringList.new(this._chooserNames());
        this._chooser = new Adw.ComboRow({title: 'Curve', model: this._names});
        this._chooser.connect('notify::selected', () => {
            if (!this._loading)
                this._select(this._chooser.selected);
        });
        this._nameRow = new Adw.EntryRow({title: 'Name'});
        this._nameRow.connect('changed', () => {
            if (this._loading || !this._edit)
                return;
            this._edit.name = this._nameRow.text;
            this._queueApply();
        });
        this._inUseRow = new Adw.ActionRow({title: ''});
        this._useButton = new Gtk.Button({label: 'Use now', valign: Gtk.Align.CENTER, css_classes: ['suggested-action']});
        this._useButton.connect('clicked', () => this._useNow());
        this._inUseRow.add_suffix(this._useButton);
        this._resetRow = new Adw.ActionRow({title: 'Reset to the shipped preset', activatable: true});
        this._resetRow.add_prefix(new Gtk.Image({icon_name: 'edit-undo-symbolic'}));
        this._resetRow.connect('activated', () => this._reset());
        pick.add(this._chooser);
        pick.add(this._nameRow);
        pick.add(this._inUseRow);
        pick.add(this._resetRow);
        page.add(pick);

        this._cpuGroup = new Adw.PreferencesGroup({title: 'By CPU temperature'});
        this._cpu = new TableEditor({
            group: this._cpuGroup, axis: AXES.cpu, color: COLORS.cpu, limits,
            release: settings.release_rpm, onChange: () => this._queueApply(),
        });
        page.add(this._cpuGroup);

        this._skinGroup = new Adw.PreferencesGroup({
            title: 'By surface temperature',
            description: status.skin === null
                ? 'This device reports no surface sensor, so this table is ignored.'
                : 'The EC\'s surface (skin) sensor I_VTS1. On a Surface Pro 8 the EC throttles the CPU hard above 52 °C.',
        });
        this._skinSwitch = new Adw.SwitchRow({title: 'Use the surface sensor', active: true});
        this._skinSwitch.connect('notify::active', () => {
            this._skin.setSensitive(this._skinSwitch.active);
            if (this._loading || !this._edit)
                return;
            this._edit.useSkin = this._skinSwitch.active;
            this._queueApply();
        });
        this._skinGroup.add(this._skinSwitch);
        this._skin = new TableEditor({
            group: this._skinGroup, axis: AXES.skin, color: COLORS.skin, limits,
            release: settings.release_rpm, onChange: () => this._queueApply(),
        });
        page.add(this._skinGroup);
    }

    /** Load preset 1-5 (0..4) or the custom curve (CUSTOM) into the editor. */
    _select(which) {
        this._flushApply();
        const {settings, default_presets: defaults} = this._reply;
        const isCustom = which === CUSTOM;
        const saved = isCustom ? settings.custom : settings.presets[which];
        this._which = which;
        this._loading = true;
        if (this._chooser.selected !== which)
            this._chooser.selected = which;
        this._edit = {
            name: isCustom ? '' : saved.name,
            cpu: clone(saved.cpu),
            useSkin: saved.skin.length >= 2,
            // a table to start from if the surface sensor is switched on later
            skin: saved.skin.length >= 2 ? clone(saved.skin) : clone(defaults[isCustom ? 2 : which].skin),
        };
        this._nameRow.visible = !isCustom;
        this._nameRow.text = this._edit.name;
        this._resetRow.visible = !isCustom;
        this._cpu.setPoints(this._edit.cpu);
        this._skin.setPoints(this._edit.skin);
        this._skinSwitch.active = this._edit.useSkin;
        this._skin.setSensitive(this._edit.useSkin);
        this._loading = false;
        this._showInUse();
        this._showLive();
    }

    _isInUse() {
        const {settings} = this._reply;
        return this._which === CUSTOM ? settings.mode === 'custom'
            : settings.mode === 'preset' && settings.preset === this._which + 1;
    }

    _showInUse() {
        const inUse = this._isInUse();
        this._inUseRow.title = inUse ? 'The fan follows this curve now' : 'Not in use';
        this._useButton.visible = !inUse;
    }

    // ------------------------------------------------------------- applying
    _queueApply() {
        if (this._loading || this._closed)
            return;
        if (this._applyTimer)
            GLib.source_remove(this._applyTimer);
        this._applyTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, APPLY_MS, () => {
            this._applyTimer = 0;
            this.applied = this._apply();
            return GLib.SOURCE_REMOVE;
        });
    }

    /** Send a pending edit now (before switching to another curve). */
    _flushApply() {
        if (!this._applyTimer)
            return;
        GLib.source_remove(this._applyTimer);
        this._applyTimer = 0;
        this.applied = this._apply();
    }

    _patch() {
        const {settings} = this._reply;
        const curve = {cpu: clone(this._edit.cpu), skin: this._edit.useSkin ? clone(this._edit.skin) : []};
        if (this._which === CUSTOM)
            return {custom: curve};
        const presets = clone(settings.presets);
        const name = this._edit.name.trim() || settings.presets[this._which].name;    // never save an empty name
        presets[this._which] = {name, ...curve};
        return {presets};
    }

    async _apply(extra = {}) {
        const which = this._which;
        try {
            this._reply = await setSettings({...this._patch(), ...extra});
        } catch (e) {
            this._toast(`Not saved: ${e.message}`);
            return false;
        }
        if (this._closed)
            return true;
        this._syncChooser();
        if (which === this._which)
            this._showInUse();
        return true;
    }

    /** Keep the chooser's labels in step with renamed presets, without changing the selection. */
    _syncChooser() {
        const wanted = this._chooserNames();
        const was = this._loading;
        this._loading = true;
        wanted.forEach((label, i) => {
            if (this._names.get_string(i) !== label)
                this._names.splice(i, 1, [label]);
        });
        if (this._chooser.selected !== this._which)
            this._chooser.selected = this._which;
        this._loading = was;
    }

    async _useNow() {
        if (this._applyTimer) {
            GLib.source_remove(this._applyTimer);
            this._applyTimer = 0;
        }
        const mode = this._which === CUSTOM ? {mode: 'custom'} : {mode: 'preset', preset: this._which + 1};
        if (await this._apply(mode))
            this._toast(this._which === CUSTOM ? 'The fan now follows the custom curve'
                : `The fan now follows preset ${this._which + 1}`);
    }

    async _reset() {
        if (this._which === CUSTOM)
            return;
        if (this._applyTimer) {
            GLib.source_remove(this._applyTimer);
            this._applyTimer = 0;
        }
        const presets = clone(this._reply.settings.presets);
        presets[this._which] = clone(this._reply.default_presets[this._which]);
        try {
            this._reply = await setSettings({presets});
        } catch (e) {
            this._toast(`Not reset: ${e.message}`);
            return;
        }
        this._syncChooser();
        this._select(this._which);
        this._toast(`Preset ${this._which + 1} is back to how it shipped`);
    }

    // ----------------------------------------------------------------- live
    async _refreshLive() {
        if (this._closed)
            return;
        try {
            const reply = await getStatus();
            // only the readings: the settings here are the ones being edited
            this._reply = {...this._reply, status: reply.status};
            if (!this._applyTimer)
                this._reply.settings = reply.settings;
        } catch {
            return;
        }
        if (!this._closed) {
            this._showLive();
            this._showInUse();
        }
    }

    _showLive() {
        if (!this._cpu || !this._edit)
            return;
        const {status} = this._reply;
        const describe = (name, temp, digits, points, used) => {
            if (temp === null)
                return name;
            const asks = used ? `this table asks ${formatRpm(Math.round(interp(points, temp) / 100) * 100)}` : 'not used';
            return `${name} · now ${formatTemp(temp, digits)}, ${asks}`;
        };
        this._cpuGroup.title = describe('By CPU temperature', status.cpu, 0, this._edit.cpu, true);
        this._skinGroup.title = describe('By surface temperature', status.skin, 1, this._edit.skin, this._edit.useSkin);
        this._cpu.plot.setLive({temp: status.cpu, fanRpm: status.rpm});
        this._skin.plot.setLive(this._edit.useSkin ? {temp: status.skin, fanRpm: status.rpm} : null);
    }

    // -------------------------------------------------------- advanced page
    _buildAdvancedPage() {
        const {limits, settings} = this._reply;
        const group = new Adw.PreferencesGroup({title: 'Advanced'});
        const release = new Adw.SpinRow({
            title: 'Hand-back speed',
            subtitle: 'The request that returns the fan to the EC\'s own curve. A Surface Pro 8 ignores 0; 3000 rpm works.',
            adjustment: new Gtk.Adjustment({
                lower: limits.rpm_fixed_min, upper: 5000, step_increment: 100, page_increment: 500,
                value: settings.release_rpm,
            }),
        });
        release.connect('notify::value', () => {
            if (this._releaseTimer)
                GLib.source_remove(this._releaseTimer);
            this._releaseTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 600, () => {
                this._releaseTimer = 0;
                setSettings({release_rpm: release.value})
                    .then(reply => {
                        this._reply = reply;
                        this._toast(`Hand-back speed is now ${reply.settings.release_rpm} rpm`);
                    })
                    .catch(e => this._toast(`Not changed: ${e.message}`));
                return GLib.SOURCE_REMOVE;
            });
        });
        group.add(release);

        const resetAll = new Adw.ActionRow({
            title: 'Reset all five presets',
            subtitle: 'Back to how they shipped. The custom curve is kept.',
            activatable: true,
        });
        resetAll.add_prefix(new Gtk.Image({icon_name: 'edit-undo-symbolic'}));
        resetAll.connect('activated', async () => {
            try {
                this._reply = await setSettings({presets: clone(this._reply.default_presets)});
            } catch (e) {
                this._toast(`Not reset: ${e.message}`);
                return;
            }
            this._syncChooser();
            this._select(this._which);
            this._toast('All five presets are back to how they shipped');
        });
        group.add(resetAll);
        this._advancedPage.add(group);
    }
}
