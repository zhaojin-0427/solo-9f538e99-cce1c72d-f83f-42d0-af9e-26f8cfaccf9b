"""Generate deterministic PNG fixtures with the Python standard library only.

Run:  python3 tests/make_fixtures.py
Writes into fixtures/:
  ref.png            400x300 reference frame with two distinct scenery dots
  try.png            400x300 shot whose dots are translated, rotated and scaled
  not-png.txt        a text file pretending to be an image
  truncated.png      a valid signature + IHDR but no image data
"""

from __future__ import annotations

import math
import os
import struct
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "fixtures")

WIDTH, HEIGHT = 400, 300

# Two scenery anchor points in the reference frame (full-pixel coords).
REF_MARKS = [(90, 80), (300, 210)]
# Same two physical points as they land in the test-shot camera framing.
TRY_MARKS = [(120, 60), (250, 240)]


def blank_rgb(width, height, color=(28, 32, 40)):
    row = bytes(color) * width
    return [bytearray(b"\x00" + row) for _ in range(height)]


def fill_circle(rows, cx, cy, radius, color):
    for y in range(max(0, cy - radius), min(len(rows), cy + radius + 1)):
        for x in range(max(0, cx - radius), min(len(rows[0]) // 4, cx + radius + 1)):
            if (x - cx) ** 2 + (y - cy) ** 2 <= radius**2:
                off = 1 + x * 3
                rows[y][off : off + 3] = bytes(color)


def add_grid(rows, step=40):
    for y in range(len(rows)):
        for x in range(len(rows[0]) // 4):
            if x % step == 0 or y % step == 0:
                off = 1 + x * 3
                rows[y][off : off + 3] = bytes((48, 56, 70))


def write_png(path, width, height, rows):
    raw = b"".join(bytes(r) for r in rows)

    def chunk(tag, data):
        return (
            struct.pack(">I", len(data))
            + tag
            + data
            + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
        )

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)  # RGB, no interlace
    payload = b"\x89PNG\r\n\x1a\n"
    payload += chunk(b"IHDR", ihdr)
    payload += chunk(b"IDAT", zlib.compress(raw, 9))
    payload += chunk(b"IEND", b"")
    with open(path, "wb") as fh:
        fh.write(payload)


def main():
    os.makedirs(OUT, exist_ok=True)

    ref = blank_rgb(WIDTH, HEIGHT)
    add_grid(ref)
    fill_circle(ref, REF_MARKS[0][0], REF_MARKS[0][1], 10, (224, 164, 88))
    fill_circle(ref, REF_MARKS[1][0], REF_MARKS[1][1], 10, (111, 183, 217))
    write_png(os.path.join(OUT, "ref.png"), WIDTH, HEIGHT, ref)

    shot = blank_rgb(WIDTH, HEIGHT, (32, 30, 28))
    add_grid(shot, step=36)
    fill_circle(shot, TRY_MARKS[0][0], TRY_MARKS[0][1], 8, (224, 164, 88))
    fill_circle(shot, TRY_MARKS[1][0], TRY_MARKS[1][1], 8, (111, 183, 217))
    write_png(os.path.join(OUT, "try.png"), WIDTH, HEIGHT, shot)

    with open(os.path.join(OUT, "not-png.txt"), "wb") as fh:
        fh.write(b"this is plainly not a PNG file\n")

    ihdr = struct.pack(">IIBBBBB", WIDTH, HEIGHT, 8, 2, 0, 0, 0)
    truncated = b"\x89PNG\r\n\x1a\n" + struct.pack(">I", 13) + b"IHDR" + ihdr
    truncated += struct.pack(">I", zlib.crc32(b"IHDR" + ihdr) & 0xFFFFFFFF)
    # Deliberately no IDAT/IEND.
    with open(os.path.join(OUT, "truncated.png"), "wb") as fh:
        fh.write(truncated)

    print("fixtures written to", os.path.abspath(OUT))
    print("reference marks:", REF_MARKS)
    print("test-shot marks:", TRY_MARKS)
    print("expected scale:",
          math.dist(REF_MARKS[0], REF_MARKS[1]) / math.dist(TRY_MARKS[0], TRY_MARKS[1]))


if __name__ == "__main__":
    main()
