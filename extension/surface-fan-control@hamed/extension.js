import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as Slider from 'resource:///org/gnome/shell/ui/slider.js';

import {
    SERVICE, getStatus, setSettings, restartService, formatRpm, formatTemp, describeAsked,
} from './client.js';
import {AXES, COLORS, Geometry, drawPlot, interp, movePoint} from './curveDraw.js';

// Sit right after the first of these status-area buttons that exists.
const ANCHOR_ROLES = ['top-processes@hamed', 'vitalsMenu'];
const POLL_OPEN_SECONDS = 1;
const POLL_CLOSED_SECONDS = 5;
const SLIDER_APPLY_MS = 350;
const GRAB_RADIUS = 24;                 // generous: this is also used with a finger
const THUMB_MS = 180;

const clone = value => JSON.parse(JSON.stringify(value));

function hideOrnament(item) {
    if (PopupMenu.Ornament.HIDDEN !== undefined)
        item.setOrnament(PopupMenu.Ornament.HIDDEN);
}

function plainItem() {
    // not clickable, but kept "reactive" so the shell does not grey its content out
    const item = new PopupMenu.PopupBaseMenuItem({activate: false, hover: false, can_focus: false});
    hideOrnament(item);
    return item;
}

function verticalBox(params = {}) {
    const box = new St.BoxLayout(params);
    box.orientation = Clutter.Orientation.VERTICAL;
    return box;
}

/**
 * One fan-curve plot in the popup. Shows a table, the live temperature and fan speed,
 * and lets the user drag the table's points.
 *
 * Signals: 'drag-begin' when a point is grabbed, 'edited' when it is let go.
 */
const PlotArea = GObject.registerClass({
    Signals: {'drag-begin': {}, 'edited': {}},
}, class PlotArea extends St.DrawingArea {
    _init(axis, color) {
        super._init({style_class: 'surface-fan-plot', reactive: true, x_expand: true});
        this._axis = axis;
        this._color = color;
        this._view = {points: [], ghost: false, live: null, fixedRpm: 0, release: 0, rpmMax: 8000};
        this._dragIndex = -1;
        this._grab = null;
        this.dragging = false;

        this._pan = new Clutter.PanGesture();
        this._pan.set_begin_threshold(0);
        this._pan.connect('recognize', () => this._onPanBegin());
        this._pan.connect('pan-update', () => this._onPanUpdate());
        this._pan.connect('end', () => this._onPanEnd());
        this._pan.connect('cancel', () => this._onPanEnd());
        this.add_action(this._pan);
    }

    /** The table as currently drawn (the user's working copy while dragging). */
    get points() {
        return this._view.points;
    }

    /** New data from the daemon. Ignored for the table itself while the user is dragging it. */
    setView(view) {
        if (this.dragging)
            view = {...view, points: this._view.points, ghost: false};
        this._view = view;
        this.queue_repaint();
    }

    _geometry() {
        // outside a repaint the surface size is not available; the actor's own size is the same here
        return new Geometry(this._axis, this._view.rpmMax, this.width, this.height, true);
    }

    _onPanBegin() {
        const {x, y} = this._pan.get_centroid();
        this._dragIndex = this._geometry().pointAt(this._view.points, x, y, GRAB_RADIUS);
        if (this._dragIndex < 0)
            return;
        this._grab = global.stage.grab(this);
        // work on a copy: the table shown may be a preset, which dragging must not change
        this._view = {...this._view, points: clone(this._view.points), ghost: false};
        this.dragging = true;
        this.emit('drag-begin');
        this._onPanUpdate();
    }

    _onPanUpdate() {
        if (this._dragIndex < 0)
            return;
        const {x, y} = this._pan.get_centroid();
        const [t, rpm] = this._geometry().toValue(x, y);
        movePoint(this._view.points, this._dragIndex, t, rpm, this._axis.xStep);
        this.queue_repaint();
    }

    _onPanEnd() {
        if (this._grab) {
            this._grab.dismiss();
            this._grab = null;
        }
        if (this._dragIndex < 0)
            return;
        this._dragIndex = -1;
        this.emit('edited');            // the owner clears `dragging` once the daemon has the new curve
    }

    vfunc_repaint() {
        const cr = this.get_context();
        const [width, height] = this.get_surface_size();
        const c = this.get_theme_node().get_foreground_color();
        const v = this._view;
        drawPlot(cr, new Geometry(this._axis, v.rpmMax, width, height, true), {
            fg: [c.red / 255, c.green / 255, c.blue / 255],
            release: v.release,
            fixedRpm: v.fixedRpm,
            curves: [{
                points: v.points, color: this._color, handles: true,
                alpha: v.ghost ? 0.4 : 1, dashed: v.ghost, width: 2.5,
            }],
            live: v.live,
        });
        cr.$dispose();
    }
});

/**
 * A rounded bar of choices with a highlight that slides to the chosen one.
 *
 * Signal: 'chosen' (id) when the user picks a segment.
 */
const SegmentedBar = GObject.registerClass({
    Signals: {'chosen': {param_types: [GObject.TYPE_STRING]}},
}, class SegmentedBar extends St.Widget {
    _init(segments) {
        super._init({
            style_class: 'surface-fan-bar',
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
        });
        this._selected = null;
        this._thumb = new St.Widget({
            style_class: 'surface-fan-bar-thumb',
            x_align: Clutter.ActorAlign.START,       // with x_expand, or the layout would centre it
            x_expand: true,
            y_align: Clutter.ActorAlign.FILL,
            y_expand: true,
            opacity: 0,
        });
        this.add_child(this._thumb);

        this._box = new St.BoxLayout({x_expand: true, y_expand: true});
        this.add_child(this._box);
        this._buttons = new Map();
        for (const {id, label, tooltip} of segments) {
            const button = new St.Button({
                label, style_class: 'surface-fan-bar-button', x_expand: true, can_focus: true,
                accessible_name: tooltip ?? label,
            });
            button.connect('clicked', () => this.emit('chosen', id));
            this._box.add_child(button);
            this._buttons.set(id, button);
        }
        // The first layout, and any later change of width. Not from inside the allocation itself:
        // moving the highlight there would ask for a new layout while one is running.
        this._laterId = 0;
        this._box.connect('notify::allocation', () => {
            if (this._laterId)
                return;
            const laters = global.compositor.get_laters();
            this._laterId = laters.add(Meta.LaterType.BEFORE_REDRAW, () => {
                this._laterId = 0;
                this._placeThumb(false);
                return GLib.SOURCE_REMOVE;
            });
        });
        this.connect('destroy', () => {
            if (this._laterId)
                global.compositor.get_laters().remove(this._laterId);
            this._laterId = 0;
        });
    }

    select(id, animate = true) {
        if (id === this._selected)
            return;
        this._selected = id;
        for (const [key, button] of this._buttons) {
            if (key === id)
                button.add_style_pseudo_class('checked');
            else
                button.remove_style_pseudo_class('checked');
        }
        this._placeThumb(animate);
    }

    _placeThumb(animate) {
        const button = this._buttons.get(this._selected);
        if (!button || button.width === 0)
            return;
        const x = button.get_allocation_box().x1;
        const place = {translation_x: x, width: button.width, opacity: 255};
        if (!animate && this._thumb.opacity === 255 &&
            this._thumb.translation_x === x && this._thumb.width === button.width)
            return;                                  // already there: nothing to lay out again
        this._thumb.remove_all_transitions();
        if (animate && this._thumb.opacity > 0 && this.mapped) {
            this._thumb.ease({...place, duration: THUMB_MS, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        } else {
            this._thumb.translation_x = place.translation_x;
            this._thumb.width = place.width;
            this._thumb.opacity = 255;
        }
    }
});

const FanButton = GObject.registerClass(
class FanButton extends PanelMenu.Button {
    _init(extension) {
        super._init(0.0, 'Surface Fan Control');
        this._extension = extension;
        this._cancellable = new Gio.Cancellable();
        this._timerId = 0;
        this._sliderApplyId = 0;
        this._busy = false;
        this._gone = false;
        this._restarting = false;
        this._sliderDragging = false;
        this._settingSlider = false;
        this._reply = null;
        this._limits = {rpm_fixed_min: 1000, rpm_max: 8000};

        const box = new St.BoxLayout({style_class: 'panel-status-indicators-box'});
        box.add_child(new St.Icon({
            gicon: Gio.icon_new_for_string(`${extension.path}/icons/fan-symbolic.svg`),
            style_class: 'system-status-icon',
        }));
        this._panelLabel = new St.Label({
            style_class: 'surface-fan-panel-label',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        box.add_child(this._panelLabel);
        this.add_child(box);

        this.menu.box.add_style_class_name('surface-fan-menu');
        this._buildMenu();

        this.menu.connect('open-state-changed', (_menu, open) => {
            if (open)
                this._refreshNow();
        });
        this._refreshNow();
    }

    // ------------------------------------------------------------------ menu
    _buildMenu() {
        // 1. fan speed now, and what is being asked of the EC
        const head = plainItem();
        const headBox = verticalBox({x_expand: true});
        this._rpmLabel = new St.Label({text: '– rpm', style_class: 'surface-fan-rpm'});
        this._askedLabel = new St.Label({text: 'Connecting to the fan service…', style_class: 'surface-fan-detail'});
        headBox.add_child(this._rpmLabel);
        headBox.add_child(this._askedLabel);
        head.add_child(headBox);
        this.menu.addMenuItem(head);

        // 2. the two tables of the curve in use, each with a live marker
        this._cpuPlot = this._addPlot('cpu', AXES.cpu, COLORS.cpu);
        this._skinPlot = this._addPlot('skin', AXES.skin, COLORS.skin);

        // 3. the mode bar: the highlight slides to the chosen one
        const barItem = plainItem();
        this._bar = new SegmentedBar([
            {id: 'auto', label: 'Auto', tooltip: 'Automatic: the EC decides'},
            ...[1, 2, 3, 4, 5].map(n => ({id: `preset${n}`, label: `${n}`, tooltip: `Preset ${n}`})),
            {id: 'custom', label: 'Custom', tooltip: 'Custom curve'},
            {id: 'fixed', label: 'Fixed', tooltip: 'Fixed speed'},
        ]);
        this._bar.connect('chosen', (_bar, id) => this._choose(id));
        barItem.add_child(this._bar);
        this.menu.addMenuItem(barItem);

        const modeItem = plainItem();
        this._modeLabel = new St.Label({text: '', style_class: 'surface-fan-mode', x_expand: true});
        modeItem.add_child(this._modeLabel);
        this.menu.addMenuItem(modeItem);

        // 4. the fixed speed, shown while that mode is chosen
        this._sliderItem = new PopupMenu.PopupBaseMenuItem({activate: false});
        hideOrnament(this._sliderItem);
        this._slider = new Slider.Slider(0);
        this._slider.x_expand = true;
        this._sliderLabel = new St.Label({
            style_class: 'surface-fan-slider-value',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._sliderItem.add_child(this._slider);
        this._sliderItem.add_child(this._sliderLabel);
        this._sliderItem.visible = false;
        this.menu.addMenuItem(this._sliderItem);
        this._slider.connect('drag-begin', () => (this._sliderDragging = true));
        this._slider.connect('drag-end', () => (this._sliderDragging = false));
        this._slider.connect('notify::value', () => this._onSliderMoved());
        this._setSliderRpm(6000);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const edit = new PopupMenu.PopupMenuItem('Edit presets…');
        hideOrnament(edit);
        edit.connect('activate', () => this._extension.openPreferences());
        this.menu.addMenuItem(edit);

        this._restartItem = new PopupMenu.PopupMenuItem('Restart fan service');
        hideOrnament(this._restartItem);
        this._restartItem.connect('activate', () => this._restart());
        this.menu.addMenuItem(this._restartItem);
    }

    _addPlot(key, axis, color) {
        const item = plainItem();
        const box = verticalBox({x_expand: true});
        const titles = new St.BoxLayout({x_expand: true});
        const title = new St.Label({style_class: 'surface-fan-plot-title', x_expand: true});
        const asks = new St.Label({style_class: 'surface-fan-plot-asks'});
        titles.add_child(title);
        titles.add_child(asks);
        const plot = new PlotArea(axis, color);
        plot.connect('drag-begin', () => this._bar.select('custom'));
        plot.connect('edited', () => this._plotEdited());
        box.add_child(titles);
        box.add_child(plot);
        item.add_child(box);
        this.menu.addMenuItem(item);
        plot.item = item;
        plot.titleLabel = title;
        plot.asksLabel = asks;
        plot.key = key;
        return plot;
    }

    // ----------------------------------------------------------- user actions
    _choose(id) {
        this._bar.select(id);
        if (id === 'auto')
            this._apply({mode: 'auto'});
        else if (id === 'custom')
            this._apply({mode: 'custom'});
        else if (id === 'fixed')
            this._apply({mode: 'fixed', fixed_rpm: this._sliderRpm()});
        else
            this._apply({mode: 'preset', preset: Number(id.slice(-1))});
    }

    /** A point was dragged: what is drawn now becomes the custom curve, and the fan follows it. */
    async _plotEdited() {
        const usesSkin = this._skinPlot.item.visible && this._skinPlot.points.length >= 2;
        await this._apply({
            mode: 'custom',
            custom: {cpu: clone(this._cpuPlot.points), skin: usesSkin ? clone(this._skinPlot.points) : []},
        });
        this._cpuPlot.dragging = false;
        this._skinPlot.dragging = false;
        if (this._reply)
            this._show(this._reply);
    }

    /** The menu closes on the click, which leaves the screen free for the password prompt. */
    async _restart() {
        if (this._restarting)
            return;
        this._restarting = true;
        this._restartItem.setSensitive(false);
        try {
            await restartService(this._cancellable);
        } catch (e) {
            if (!this._gone)
                Main.notifyError('The fan service was not restarted', e.message);
        }
        if (this._gone)
            return;
        this._restarting = false;
        this._restartItem.setSensitive(true);
        this._refreshNow();
    }

    _sliderRpm() {
        const {rpm_fixed_min: min, rpm_max: max} = this._limits;
        return Math.round((min + this._slider.value * (max - min)) / 100) * 100;
    }

    _setSliderRpm(rpm) {
        const {rpm_fixed_min: min, rpm_max: max} = this._limits;
        this._settingSlider = true;
        this._slider.value = Math.min(1, Math.max(0, (rpm - min) / (max - min)));
        this._settingSlider = false;
        this._sliderLabel.text = formatRpm(rpm);
    }

    _onSliderMoved() {
        this._sliderLabel.text = formatRpm(this._sliderRpm());
        if (this._settingSlider)
            return;
        if (this._sliderApplyId)
            GLib.source_remove(this._sliderApplyId);
        this._sliderApplyId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SLIDER_APPLY_MS, () => {
            this._sliderApplyId = 0;
            this._apply({mode: 'fixed', fixed_rpm: this._sliderRpm()});
            return GLib.SOURCE_REMOVE;
        });
    }

    // ---------------------------------------------------------------- daemon
    _refreshNow() {
        if (this._timerId) {
            GLib.source_remove(this._timerId);
            this._timerId = 0;
        }
        this._refresh();
    }

    async _refresh() {
        if (this._busy || this._gone)
            return;
        this._busy = true;
        try {
            this._show(await getStatus(this._cancellable));
        } catch (e) {
            if (!this._gone)
                this._showUnavailable(e);
        } finally {
            this._busy = false;
            if (!this._gone && !this._timerId) {
                const seconds = this.menu.isOpen ? POLL_OPEN_SECONDS : POLL_CLOSED_SECONDS;
                this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
                    this._timerId = 0;
                    this._refresh();
                    return GLib.SOURCE_REMOVE;
                });
            }
        }
    }

    async _apply(settings) {
        try {
            this._show(await setSettings(settings, this._cancellable));
        } catch (e) {
            if (this._gone)
                return;
            this._askedLabel.text = `Not changed: ${e.message}`;
            this._askedLabel.add_style_class_name('surface-fan-problem');
        }
    }

    _show(reply) {
        if (this._gone)
            return;
        this._reply = reply;
        const {status, settings, limits} = reply;
        this._limits = limits;

        this._panelLabel.text = status.rpm === null ? '' : `${status.rpm}`;
        this._panelLabel.visible = status.rpm !== null;
        this._rpmLabel.text = formatRpm(status.rpm);
        if (status.ec_ok) {
            this._askedLabel.text = describeAsked(reply) + (reply.simulated ? '  (simulated)' : '');
            this._askedLabel.remove_style_class_name('surface-fan-problem');
        } else {
            this._askedLabel.text = status.error || 'The EC is not answering';
            this._askedLabel.add_style_class_name('surface-fan-problem');
        }

        // which curve to draw: the one in use, or (auto / fixed) the custom curve as a ghost
        const inUse = settings.mode === 'preset' ? settings.presets[settings.preset - 1]
            : settings.mode === 'custom' ? settings.custom : null;
        const curve = inUse ?? settings.custom;
        const dragging = this._cpuPlot.dragging || this._skinPlot.dragging;
        const common = {
            ghost: !inUse, release: settings.release_rpm, rpmMax: limits.rpm_max,
            fixedRpm: settings.mode === 'fixed' ? settings.fixed_rpm : 0,
        };
        this._skinPlot.item.visible = status.skin !== null;
        for (const [plot, temp, name, digits] of [
            [this._cpuPlot, status.cpu, 'CPU', 0], [this._skinPlot, status.skin, 'Surface', 1],
        ]) {
            const points = curve[plot.key];
            plot.setView({
                ...common, points,
                live: {
                    temp, fanRpm: status.rpm, on: inUse ? points : null,
                    target: settings.mode === 'fixed' ? settings.fixed_rpm : null,
                    winner: status.reason === plot.key,
                },
            });
            plot.titleLabel.text = `${name}  ${formatTemp(temp, digits)}`;
            const shown = plot.points;
            plot.asksLabel.text = !inUse && !dragging ? ''
                : shown.length < 2 ? 'not used'
                    : temp === null ? '' : `asks ${formatRpm(Math.round(interp(shown, temp) / 100) * 100)}`;
        }

        if (!dragging) {
            this._bar.select(settings.mode === 'preset' ? `preset${settings.preset}` : settings.mode);
            this._modeLabel.text = {
                auto: 'Automatic · the EC decides. Drag a point above to make your own curve',
                preset: `Preset ${settings.preset} · ${settings.presets[settings.preset - 1].name}`,
                custom: 'Custom curve · drag the points above',
                fixed: 'Fixed speed · the EC can still go faster when hot',
            }[settings.mode];
        } else {
            this._modeLabel.text = 'Custom curve · let go to apply';
        }
        this._sliderItem.visible = settings.mode === 'fixed';
        if (!this._sliderDragging && !this._sliderApplyId)
            this._setSliderRpm(settings.fixed_rpm);
        this._restartItem.label.text = 'Restart fan service';
        this._setReactive(true);
    }

    _showUnavailable(error) {
        this._panelLabel.visible = false;
        this._rpmLabel.text = '– rpm';
        const stopped = error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND) ||
            error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CONNECTION_REFUSED);
        this._askedLabel.text = stopped
            ? `The fan service is not running (${SERVICE})`
            : `Fan service: ${error.message}`;
        this._askedLabel.add_style_class_name('surface-fan-problem');
        this._modeLabel.text = '';
        this._restartItem.label.text = stopped ? 'Start fan service' : 'Restart fan service';
        this._setReactive(false);
    }

    _setReactive(reactive) {
        this._bar.reactive = reactive;
        this._bar.opacity = reactive ? 255 : 110;
        for (const plot of [this._cpuPlot, this._skinPlot]) {
            plot.reactive = reactive;
            plot.opacity = reactive ? 255 : 110;
        }
        this._slider.reactive = reactive;
    }

    destroy() {
        this._gone = true;
        this._cancellable.cancel();
        if (this._timerId) {
            GLib.source_remove(this._timerId);
            this._timerId = 0;
        }
        if (this._sliderApplyId) {
            GLib.source_remove(this._sliderApplyId);
            this._sliderApplyId = 0;
        }
        super.destroy();
    }
});

export default class SurfaceFanControlExtension extends Extension {
    enable() {
        this._button = new FanButton(this);
        Main.panel.addToStatusArea(this.uuid, this._button, -1, 'left');

        // Follow the anchor: if it is (re)added or moved later, slot back in right after it.
        this._placeId = 0;
        for (const box of [Main.panel._leftBox, Main.panel._centerBox, Main.panel._rightBox]) {
            box.connectObject('child-added', (_box, child) => {
                if (child !== this._button?.container)
                    this._queuePlace();
            }, this);
        }
        this._place();
    }

    _queuePlace() {
        if (this._placeId)
            return;
        this._placeId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._placeId = 0;
            this._place();
            return GLib.SOURCE_REMOVE;
        });
    }

    _place() {
        const role = ANCHOR_ROLES.find(r => Main.panel.statusArea[r]);
        const anchor = role ? Main.panel.statusArea[role].container : null;
        const box = anchor?.get_parent();
        const mine = this._button?.container;
        if (!box || !mine)
            return;
        const index = box.get_children().indexOf(anchor);
        if (mine.get_parent() === box && box.get_children()[index + 1] === mine)
            return;
        mine.get_parent()?.remove_child(mine);
        box.insert_child_above(mine, anchor);
    }

    disable() {
        for (const box of [Main.panel._leftBox, Main.panel._centerBox, Main.panel._rightBox])
            box.disconnectObject(this);
        if (this._placeId) {
            GLib.source_remove(this._placeId);
            this._placeId = 0;
        }
        this._button?.destroy();
        this._button = null;
    }
}
