// GTK 4 widget: a fan-curve plot with draggable points and a live marker. Used by the editor window.

import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';
import Gdk from 'gi://Gdk';

import {Geometry, drawPlot, movePoint, normalize} from './curveDraw.js';

const GRAB_RADIUS = 16;

export const CurvePlot = GObject.registerClass(
class CurvePlot extends Gtk.DrawingArea {
    /**
     * @param {object} o
     * @param {object} o.axis          one of curveDraw.AXES
     * @param {number} o.rpmMax        top of the rpm axis
     * @param {number} o.release       rpm at or below which the fan is left to the EC
     * @param {Array}  o.points        the table being edited: [[temperature, rpm], ...]
     * @param {number[]} o.color       [r, g, b]
     * @param {number} o.maxPoints
     * @param {Function} o.onChange    called after the table changed
     */
    _init(o) {
        super._init({content_height: 190, hexpand: true});
        this._o = o;
        this._drag = null;
        this._live = null;
        this.set_draw_func((_area, cr, width, height) => this._draw(cr, width, height));
        this.set_cursor(Gdk.Cursor.new_from_name('crosshair', null));
        this.set_tooltip_text('Drag a point to move it. Double-click to add a point. Right-click a point to remove it.');

        const drag = new Gtk.GestureDrag();
        drag.connect('drag-begin', (_g, x, y) => {
            const index = this._geometry().pointAt(this.points, x, y, GRAB_RADIUS);
            this._drag = index < 0 ? null : {index, x, y};
        });
        drag.connect('drag-update', (_g, dx, dy) => {
            if (!this._drag)
                return;
            const [t, rpm] = this._geometry().toValue(this._drag.x + dx, this._drag.y + dy);
            movePoint(this.points, this._drag.index, t, rpm, this._o.axis.xStep);
            this._changed();
        });
        drag.connect('drag-end', () => (this._drag = null));
        this.add_controller(drag);

        const click = new Gtk.GestureClick({button: 0});
        click.connect('pressed', (gesture, nPress, x, y) => {
            const button = gesture.get_current_button();
            const index = this._geometry().pointAt(this.points, x, y, GRAB_RADIUS);
            if (button === Gdk.BUTTON_SECONDARY && index >= 0)
                this._remove(index);
            else if (button === Gdk.BUTTON_PRIMARY && nPress === 2 && index < 0)
                this._add(x, y);
        });
        this.add_controller(click);
    }

    get points() {
        return this._o.points;
    }

    setPoints(points) {
        this._o.points = points;
        this.queue_draw();
    }

    /** Show where the machine is now: {temp, fanRpm}. */
    setLive(live) {
        this._live = live;
        this.queue_draw();
    }

    _geometry() {
        return new Geometry(this._o.axis, this._o.rpmMax, this.get_width(), this.get_height());
    }

    _add(x, y) {
        const points = this.points;
        if (points.length >= this._o.maxPoints)
            return;
        const [t, rpm] = this._geometry().toValue(x, y);
        if (points.some(p => Math.abs(p[0] - t) < this._o.axis.xStep))
            return;
        points.push([t, rpm]);
        normalize(points, this._o.axis.xStep);
        this._changed();
    }

    _remove(index) {
        if (this.points.length <= 2)
            return;
        this.points.splice(index, 1);
        this._changed();
    }

    _changed() {
        this.queue_draw();
        this._o.onChange?.();
    }

    _draw(cr, width, height) {
        const fg = this.get_color();
        drawPlot(cr, new Geometry(this._o.axis, this._o.rpmMax, width, height), {
            fg: [fg.red, fg.green, fg.blue],
            release: this._o.release,
            curves: [{points: this.points, color: this._o.color, handles: true, width: 2.5}],
            live: this._live ? {...this._live, on: this.points} : null,
        });
        cr.$dispose();
    }
});
