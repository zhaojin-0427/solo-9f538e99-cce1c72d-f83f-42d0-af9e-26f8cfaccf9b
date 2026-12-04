"""Backend tests: PNG validation helper and the /api/validate endpoint.

Run after installing requirements, e.g.:
  python3 -m venv .venv && . .venv/bin/activate && pip install -r requirements.txt
  python -m pytest tests/server_test.py -q
or without pytest:
  python tests/server_test.py
"""

from __future__ import annotations

import io
import os
import struct
import sys
import zlib

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from app.server import PngValidationError, validate_png  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
FIXTURES = os.path.join(HERE, "..", "fixtures")


def make_png(width=8, height=6, color_type=2, bit_depth=8, interlace=0):
    def chunk(tag, data):
        return (
            struct.pack(">I", len(data))
            + tag
            + data
            + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
        )

    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}.get(color_type, 3)
    row = bytes([120]) * (width * channels)
    raw = b"".join(b"\x00" + row for _ in range(height))
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, bit_depth,
                                     color_type, 0, 0, interlace))
        + chunk(b"IDAT", zlib.compress(raw))
        + chunk(b"IEND", b"")
    )


def test_validate_png_accepts_real_fixtures():
    for name in ("ref.png", "try.png"):
        with open(os.path.join(FIXTURES, name), "rb") as fh:
            info = validate_png(fh.read())
        assert info["width"] == 400 and info["height"] == 300


def test_validate_png_rejects_non_png_and_truncated():
    with open(os.path.join(FIXTURES, "not-png.txt"), "rb") as fh:
        try:
            validate_png(fh.read())
        except PngValidationError:
            pass
        else:
            raise AssertionError("text file should be rejected")
    with open(os.path.join(FIXTURES, "truncated.png"), "rb") as fh:
        try:
            validate_png(fh.read())
        except PngValidationError:
            pass
        else:
            raise AssertionError("truncated PNG should be rejected")


def test_validate_png_rejects_bad_headers():
    for kwargs, fragment in (
        (dict(width=0, height=8), "zero"),
        (dict(color_type=9), "color type"),
        (dict(bit_depth=7), "bit depth"),
    ):
        try:
            validate_png(make_png(**kwargs))
        except PngValidationError:
            pass
        else:
            raise AssertionError("expected rejection for " + fragment)


def test_endpoint_happy_path_and_errors():
    from app.server import create_app

    client = create_app().test_client()

    resp = client.get("/")
    assert resp.status_code == 200
    assert "叠图对位".encode() in resp.data

    good = make_png(12, 9)
    resp = client.post(
        "/api/validate",
        data={"role": "ref", "image": (io.BytesIO(good), "frame.png")},
        content_type="multipart/form-data",
    )
    assert resp.status_code == 200, resp.data
    body = resp.get_json()
    assert body["ok"] is True and body["width"] == 12 and body["height"] == 9

    resp = client.post(
        "/api/validate",
        data={"role": "ref", "image": (io.BytesIO(b"not png"), "x.png")},
        content_type="multipart/form-data",
    )
    assert resp.status_code == 422
    assert resp.get_json()["ok"] is False

    resp = client.post(
        "/api/validate",
        data={"image": (io.BytesIO(good), "frame.png")},
        content_type="multipart/form-data",
    )
    assert resp.status_code == 400

    resp = client.post(
        "/api/validate",
        data={"role": "try"},
        content_type="multipart/form-data",
    )
    assert resp.status_code == 400


if __name__ == "__main__":
    fns = [v for k, v in sorted(globals().items()) if k.startswith("test_") and callable(v)]
    for fn in fns:
        fn()
        print("  ok -", fn.__name__)
    print(f"\n{len(fns)} server tests passed")
