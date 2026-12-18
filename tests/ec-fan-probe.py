#!/usr/bin/env python3
"""Probe the Surface EC's fan interface directly, bypassing the daemon. Needs root.

For working out why the fan speed reads wrong or the fan does not follow, and for
trying the app's requests on a model nobody has tested yet.

    sudo python3 -I tests/ec-fan-probe.py | tee ec-fan-probe.log

What it does:
  1. reads the fan speed several times, with different answer sizes, raw bytes shown;
  2. reads the temperature sensors (to show the EC link itself is fine);
  3. asks for a minimum of 7500 rpm for 20 s, then 3000 rpm for 20 s, reading the speed
     every 2 s. LISTEN to the fan during this step: does it get louder, then quieter?

Only step 3 changes anything, and it ends on 3000 rpm, the value that hands the fan back
to the EC on a Surface Pro 8. Pass --read-only to skip step 3.
"""
import ctypes, fcntl, os, struct, sys, time


class SsamRequest(ctypes.Structure):                 # struct ssam_cdev_request, 40 bytes
    _pack_ = 1
    _layout_ = "ms"
    _fields_ = [("tc", ctypes.c_uint8), ("tid", ctypes.c_uint8),
                ("cid", ctypes.c_uint8), ("iid", ctypes.c_uint8),
                ("flags", ctypes.c_uint16), ("status", ctypes.c_int16),
                ("p_data", ctypes.c_uint64), ("p_len", ctypes.c_uint16), ("p_pad", ctypes.c_uint8 * 6),
                ("r_data", ctypes.c_uint64), ("r_len", ctypes.c_uint16), ("r_pad", ctypes.c_uint8 * 6)]


SSAM_CDEV_REQUEST = (3 << 30) | (40 << 16) | (0xA5 << 8) | 1
TC_TMP, TC_FAN, TID_SAM, HAS_RESPONSE = 0x03, 0x05, 0x01, 0x01
fd = os.open("/dev/surface/aggregator", os.O_RDWR)


def read(tc, cid, iid, size):
    """Returns (description, bytes or None)."""
    buf = ctypes.create_string_buffer(size)
    req = SsamRequest(tc=tc, tid=TID_SAM, cid=cid, iid=iid, flags=HAS_RESPONSE,
                      r_data=ctypes.addressof(buf), r_len=size)
    try:
        fcntl.ioctl(fd, SSAM_CDEV_REQUEST, req)
    except OSError as e:
        return f"ioctl failed: {e.strerror}", None
    if req.status != 0:
        return f"request status {req.status}", None
    data = buf.raw[:req.r_len]
    return f"{req.r_len} bytes: {data.hex(' ') or '(none)'}", data


def write_u16(tc, cid, iid, value):
    payload = ctypes.create_string_buffer(struct.pack("<H", value), 2)
    req = SsamRequest(tc=tc, tid=TID_SAM, cid=cid, iid=iid, flags=0,
                      p_data=ctypes.addressof(payload), p_len=2)
    try:
        fcntl.ioctl(fd, SSAM_CDEV_REQUEST, req)
    except OSError as e:
        return f"ioctl failed: {e.strerror}"
    return "acknowledged" if req.status == 0 else f"request status {req.status}"


def rpm_now():
    _, data = read(TC_FAN, 0x01, 1, 2)
    return struct.unpack("<H", data)[0] if data and len(data) >= 2 else None


def cpu_temp():
    for zone in sorted(os.listdir("/sys/class/thermal")):
        try:
            with open(f"/sys/class/thermal/{zone}/type") as f:
                if f.read().strip() == "x86_pkg_temp":
                    with open(f"/sys/class/thermal/{zone}/temp") as t:
                        return int(t.read()) / 1000
        except OSError:
            pass
    return None


print(f"kernel {os.uname().release}   {time.strftime('%Y-%m-%d %H:%M:%S')}")
print("\n== 1. fan speed reads (FAN 0x01)")
for size in (2, 4, 8):
    print(f"fan 1, room for {size} bytes -> {read(TC_FAN, 0x01, 1, size)[0]}")
for iid in (0, 2):
    print(f"instance {iid}, room for 4 bytes -> {read(TC_FAN, 0x01, iid, 4)[0]}")
for _ in range(5):
    time.sleep(1)
    print(f"{time.strftime('%H:%M:%S')}  fan 1: {rpm_now()} rpm   CPU {cpu_temp()} C")

print("\n== 2. temperature sensors (TMP)")
desc, mask = read(TC_TMP, 0x04, 0, 2)
print(f"sensor list -> {desc}")
for iid in range(1, 17):
    _, name = read(TC_TMP, 0x0e, iid, 21)
    _, temp = read(TC_TMP, 0x01, iid, 2)
    if temp and len(temp) >= 2:
        label = name[3:].split(b"\0")[0].decode("ascii", "replace") if name and len(name) > 3 else "?"
        print(f"  sensor {iid:2d} {label:8s} {(struct.unpack('<H', temp)[0] - 2731) / 10:.1f} C")

if "--read-only" in sys.argv:
    sys.exit(0)

print("\n== 3. minimum fan speed (FAN 0x0b). LISTEN to the fan now.")
try:
    for rpm, seconds in ((7500, 20), (3000, 20)):
        print(f"ask for at least {rpm} rpm: {write_u16(TC_FAN, 0x0b, 1, rpm)}", flush=True)
        for _ in range(seconds // 2):
            time.sleep(2)
            print(f"{time.strftime('%H:%M:%S')}  asked {rpm}: fan reads {rpm_now()} rpm   CPU {cpu_temp()} C", flush=True)
finally:
    print(f"final request 3000 rpm: {write_u16(TC_FAN, 0x0b, 1, 3000)}")
print("DONE")
