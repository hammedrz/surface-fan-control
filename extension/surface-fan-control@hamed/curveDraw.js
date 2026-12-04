// Fan-curve maths and drawing shared by the top-bar popup (St) and the editor window (GTK).
// Works on a plain cairo context, so it imports no UI library.

export const AXES = {
    cpu: {xMin: 30, xMax: 100, xTick: 10, xStep: 1, digits: 0},
    skin: {xMin: 40, xMax: 53, xTick: 1, xStep: 0.1, digits: 1},
};

export const COLORS = {
    cpu: [0.21, 0.52, 0.89],
    skin: [0.96, 0.47, 0.0],
    live: [0.18, 0.76, 0.49],
};

const RPM_TICKS = [0, 2000, 4000, 6000, 8000];

/** Minimum rpm a table asks for at temperature t (flat beyond its ends). */
export function interp(points, t) {
    if (!points || points.length === 0)
        return 0;
    if (t <= points[0][0])
        return points[0][1];
    for (let i = 1; i < points.length; i++) {
        const [t0, r0] = points[i - 1], [t1, r1] = points[i];
        if (t <= t1)
            return r0 + (r1 - r0) * (t - t0) / (t1 - t0);
    }
    return points.at(-1)[1];
}

/** Keep a table valid after an edit: temperatures rise, rpm never falls. */
export function normalize(points, minGap) {
    points.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < points.length; i++) {
        if (points[i][0] < points[i - 1][0] + minGap)
            points[i][0] = +(points[i - 1][0] + minGap).toFixed(1);
        if (points[i][1] < points[i - 1][1])
            points[i][1] = points[i - 1][1];
    }
    return points;
}

/** Move one point; its neighbours are pushed so rpm never falls as the temperature rises. */
export function movePoint(points, index, t, rpm, gap) {
    if (index > 0)
        t = Math.max(t, +(points[index - 1][0] + gap).toFixed(1));
    if (index < points.length - 1)
        t = Math.min(t, +(points[index + 1][0] - gap).toFixed(1));
    points[index] = [t, rpm];
    for (let i = index + 1; i < points.length; i++)
        points[i][1] = Math.max(points[i][1], rpm);
    for (let i = index - 1; i >= 0; i--)
        points[i][1] = Math.min(points[i][1], rpm);
}

/** Maps between temperature / rpm and pixels for one plot. */
export class Geometry {
    constructor(axis, rpmMax, width, height, compact = false) {
        this.axis = axis;
        this.rpmMax = rpmMax;
        this.compact = compact;
        const m = compact ? {left: 30, right: 8, top: 8, bottom: 16} : {left: 48, right: 12, top: 10, bottom: 24};
        this.x0 = m.left;
        this.y0 = m.top;
        this.w = Math.max(10, width - m.left - m.right);
        this.h = Math.max(10, height - m.top - m.bottom);
    }

    toPixel(t, rpm) {
        const {xMin, xMax} = this.axis;
        const tt = Math.min(xMax, Math.max(xMin, t));
        return [this.x0 + (tt - xMin) / (xMax - xMin) * this.w, this.y0 + this.h - rpm / this.rpmMax * this.h];
    }

    toValue(x, y) {
        const {xMin, xMax, xStep} = this.axis;
        const t = xMin + (x - this.x0) / this.w * (xMax - xMin);
        const rpm = (this.y0 + this.h - y) / this.h * this.rpmMax;
        return [
            +(Math.round(Math.min(xMax, Math.max(xMin, t)) / xStep) * xStep).toFixed(1),
            Math.round(Math.min(this.rpmMax, Math.max(0, rpm)) / 100) * 100,
        ];
    }

    /** Index of the point under (x, y), or -1. */
    pointAt(points, x, y, radius) {
        let best = -1, bestDistance = radius;
        points.forEach(([t, rpm], i) => {
            const [px, py] = this.toPixel(t, rpm);
            const d = Math.hypot(px - x, py - y);
            if (d < bestDistance)
                [best, bestDistance] = [i, d];
        });
        return best;
    }
}

/**
 * Draw one plot.
 *
 * @param cr       cairo context
 * @param {Geometry} g
 * @param {object} o
 * @param {number[]} o.fg        text / grid colour [r, g, b]
 * @param {number} o.release     rpm at or below which the fan is left to the EC (0 = don't show)
 * @param {Array}  o.curves      [{points, color, alpha = 1, dashed = false, handles = false, width = 2}]
 * @param {number} [o.fixedRpm]  draw a flat line at this rpm (fixed mode)
 * @param {object} [o.live]      {temp, fanRpm, on: the table that is asking (or null),
 *                               target: an explicit rpm asked for instead (fixed speed), winner: bool}
 */
export function drawPlot(cr, g, o) {
    const {xMin, xMax, xTick} = g.axis;
    const [fr, fg, fb] = o.fg;
    const ink = alpha => cr.setSourceRGBA(fr, fg, fb, alpha);
    const fontSize = g.compact ? 9 : 10;
    const bottom = g.y0 + g.h;

    if (o.release > 0) {
        const [, y] = g.toPixel(xMin, o.release);
        ink(0.06);
        cr.rectangle(g.x0, y, g.w, bottom - y);
        cr.fill();
    }

    cr.setLineWidth(1);
    cr.setFontSize(fontSize);
    for (const rpm of RPM_TICKS) {
        if (rpm > g.rpmMax)
            continue;
        const [, y] = g.toPixel(xMin, rpm);
        ink(0.12);
        cr.moveTo(g.x0, Math.round(y) + 0.5);
        cr.lineTo(g.x0 + g.w, Math.round(y) + 0.5);
        cr.stroke();
        ink(0.6);
        const text = g.compact ? (rpm === 0 ? '0' : `${rpm / 1000}k`) : `${rpm}`;
        cr.moveTo(g.x0 - 5 - cr.textExtents(text).width, y + fontSize / 3);
        cr.showText(text);
    }
    const tick = g.compact && xTick < 2 ? 2 : xTick;
    for (let t = Math.ceil(xMin / tick) * tick; t <= xMax + 1e-6; t += tick) {
        const [x] = g.toPixel(t, 0);
        ink(0.12);
        cr.moveTo(Math.round(x) + 0.5, g.y0);
        cr.lineTo(Math.round(x) + 0.5, bottom);
        cr.stroke();
        ink(0.6);
        const text = `${+t.toFixed(1)}°`;
        cr.moveTo(x - cr.textExtents(text).width / 2, bottom + fontSize + 3);
        cr.showText(text);
    }
    if (o.release > 0 && !g.compact) {
        const [, y] = g.toPixel(xMin, o.release);
        ink(0.5);
        cr.moveTo(g.x0 + 6, y + 13);
        cr.showText(`up to ${o.release} rpm: fan left to the EC`);
    }

    if (o.fixedRpm) {
        const [, y] = g.toPixel(xMin, o.fixedRpm);
        ink(0.85);
        cr.setLineWidth(2);
        cr.moveTo(g.x0, y);
        cr.lineTo(g.x0 + g.w, y);
        cr.stroke();
    }

    for (const curve of o.curves) {
        const points = curve.points;
        if (!points || points.length < 2)
            continue;
        const [r, gg, b] = curve.color;
        const alpha = curve.alpha ?? 1;
        cr.setSourceRGBA(r, gg, b, alpha);
        cr.setLineWidth(curve.width ?? 2);
        cr.setDash(curve.dashed ? [5, 4] : [], 0);
        let [x, y] = g.toPixel(xMin, points[0][1]);
        cr.moveTo(x, y);
        for (const [t, rpm] of points) {
            [x, y] = g.toPixel(t, rpm);
            cr.lineTo(x, y);
        }
        [x, y] = g.toPixel(xMax, points.at(-1)[1]);
        cr.lineTo(x, y);
        cr.stroke();
        cr.setDash([], 0);
        if (!curve.handles)
            continue;
        for (const [t, rpm] of points) {
            [x, y] = g.toPixel(t, rpm);
            cr.arc(x, y, g.compact ? 5 : 6, 0, 2 * Math.PI);
            cr.setSourceRGBA(r, gg, b, alpha);
            cr.fillPreserve();
            cr.setSourceRGBA(1, 1, 1, 0.9 * alpha);
            cr.setLineWidth(1.5);
            cr.stroke();
        }
    }

    const live = o.live;
    if (live && live.temp !== null && live.temp !== undefined) {
        // Where the machine is now, at the current temperature:
        //   - the big green dot is the fan's real speed,
        //   - the small light dot is what this table (or the fixed speed) asks for,
        //   - the green line between them is how far apart the two are.
        const [lr, lg, lb] = COLORS.live;
        const [x] = g.toPixel(live.temp, 0);
        const target = live.target ?? (live.on && live.on.length >= 2 ? interp(live.on, live.temp) : null);
        const hasFan = live.fanRpm !== null && live.fanRpm !== undefined;
        const yFan = hasFan ? g.toPixel(live.temp, Math.min(g.rpmMax, live.fanRpm))[1] : null;
        const yTarget = target === null ? null : g.toPixel(live.temp, Math.min(g.rpmMax, target))[1];

        ink(0.18);                                   // a faint guide at the temperature
        cr.setLineWidth(1);
        cr.moveTo(Math.round(x) + 0.5, g.y0);
        cr.lineTo(Math.round(x) + 0.5, bottom);
        cr.stroke();

        if (yFan !== null && yTarget !== null) {
            cr.setSourceRGBA(lr, lg, lb, 1);
            cr.setLineWidth(2.5);
            cr.moveTo(x, yFan);
            cr.lineTo(x, yTarget);
            cr.stroke();
        }
        if (yTarget !== null) {
            cr.arc(x, yTarget, live.winner ? 4.5 : 3.5, 0, 2 * Math.PI);
            ink(1);
            cr.fillPreserve();
            cr.setSourceRGBA(0, 0, 0, 0.6);
            cr.setLineWidth(1.5);
            cr.stroke();
        }
        if (yFan !== null) {
            cr.arc(x, yFan, 6, 0, 2 * Math.PI);
            cr.setSourceRGBA(lr, lg, lb, 1);
            cr.fillPreserve();
            cr.setSourceRGBA(0, 0, 0, 0.6);
            cr.setLineWidth(1.5);
            cr.stroke();
        }
    }
}
