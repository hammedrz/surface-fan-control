// Talks to surface-fan-daemon over its UNIX socket: one JSON object per line each way.
// Used by the top-bar extension and by the settings window, so it imports no UI library.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export const SOCKET_PATH = GLib.getenv('SURFACE_FAN_SOCKET') ?? '/run/surface-fan-control/control.sock';

Gio._promisify(Gio.SocketClient.prototype, 'connect_async');
Gio._promisify(Gio.OutputStream.prototype, 'write_all_async');
Gio._promisify(Gio.DataInputStream.prototype, 'read_line_async', 'read_line_finish_utf8');

/**
 * Send one request and return the daemon's reply object.
 * Throws if the daemon cannot be reached or refuses the request (the error message says why).
 */
export async function call(request, cancellable = null) {
    const client = new Gio.SocketClient({timeout: 3});
    const connection = await client.connect_async(Gio.UnixSocketAddress.new(SOCKET_PATH), cancellable);
    try {
        const bytes = new TextEncoder().encode(`${JSON.stringify(request)}\n`);
        await connection.get_output_stream().write_all_async(bytes, GLib.PRIORITY_DEFAULT, cancellable);
        const input = new Gio.DataInputStream({base_stream: connection.get_input_stream()});
        const [line] = await input.read_line_async(GLib.PRIORITY_DEFAULT, cancellable);
        if (line === null)
            throw new Error('The fan service sent no reply');
        // bytes or text, depending on which "finish" function GNOME Shell bound first
        const reply = JSON.parse(typeof line === 'string' ? line : new TextDecoder().decode(line));
        if (!reply.ok)
            throw new Error(reply.error ?? 'The fan service refused the request');
        return reply;
    } finally {
        try {
            connection.close(null);
        } catch {
            // already closed
        }
    }
}

export const getStatus = cancellable => call({cmd: 'status'}, cancellable);
export const setSettings = (settings, cancellable) => call({cmd: 'set', settings}, cancellable);

/** "6,240 rpm" */
export function formatRpm(rpm) {
    return rpm === null || rpm === undefined ? '– rpm' : `${Math.round(rpm).toLocaleString('en-US')} rpm`;
}

/** "71 °C" (or one decimal for the skin sensor) */
export function formatTemp(t, decimals = 0) {
    return t === null || t === undefined ? '–' : `${t.toFixed(decimals)} °C`;
}

/** One line saying what the daemon currently asks the EC for. */
export function describeAsked(reply) {
    const {status, settings} = reply;
    if (status.asked === null || status.asked === undefined)
        return 'Nothing asked yet';
    switch (status.reason) {
    case 'fixed':
        return `Asking for at least ${formatRpm(status.asked)}`;
    case 'cpu':
        return `Asking for at least ${formatRpm(status.asked)}, by CPU temperature`;
    case 'skin':
        return `Asking for at least ${formatRpm(status.asked)}, by surface temperature`;
    case 'curve-idle':
        return 'Cool enough: fan left to the EC';
    default:
        return settings.mode === 'auto' ? 'Fan left to the EC' : `Asking for at least ${formatRpm(status.asked)}`;
    }
}
