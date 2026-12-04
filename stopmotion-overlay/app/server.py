"""Flask backend for the stop-motion overlay page.

The page itself is fully client-side; the server only:
  * serves the static page/assets, and
  * validates candidate PNG uploads (signature + IHDR + practical size cap)
    before the client spends a full-size decode on them.

No uploaded image is ever written to disk or retained.
"""

from __future__ import annotations

import struct

from flask import Flask, jsonify, render_template, request

# 64 MiB cap per upload: a full-size stop-motion frame is nowhere near that.
MAX_UPLOAD_BYTES = 64 * 1024 * 1024

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
VALID_BIT_DEPTHS = {1, 2, 4, 8, 16}
VALID_COLOR_TYPES = {0, 2, 3, 4, 6}


class PngValidationError(ValueError):
    pass


def validate_png(data: bytes) -> dict:
    """Validate a PNG from its in-memory bytes.

    Returns {"width": w, "height": h, "color_type": c, "bit_depth": b}.
    Raises PngValidationError with a human-readable Chinese message otherwise.
    Only the signature and IHDR chunk are inspected; full pixel decoding is
    done by the browser, which is the authority on image decodeability.
    """
    if not data:
        raise PngValidationError("空文件")
    if not data.startswith(PNG_SIGNATURE):
        raise PngValidationError("不是 PNG 文件（文件头签名不匹配）")
    if len(data) < 8 + 4 + 4 + 13 + 4:
        raise PngValidationError("PNG 数据不完整，缺少 IHDR 数据块")

    # IHDR must be the first chunk: 4-byte length, 4-byte type, 13-byte data.
    (ihdr_len,) = struct.unpack(">I", data[8:12])
    ihdr_type = data[12:16]
    if ihdr_type != b"IHDR" or ihdr_len != 13:
        raise PngValidationError("PNG 结构无效：首个数据块不是 IHDR")

    ihdr = data[16:29]
    width, height, bit_depth, color_type, compression, filter_method, interlace = (
        struct.unpack(">IIBBBBB", ihdr)
    )
    if width == 0 or height == 0:
        raise PngValidationError("PNG 尺寸为零")
    if width > 65535 or height > 65535:
        raise PngValidationError("PNG 尺寸超出支持范围（单边最大 65535 像素）")
    if bit_depth not in VALID_BIT_DEPTHS:
        raise PngValidationError("PNG 位深无效: %r" % bit_depth)
    if color_type not in VALID_COLOR_TYPES:
        raise PngValidationError("PNG 颜色类型无效: %r" % color_type)
    if compression != 0 or filter_method != 0:
        raise PngValidationError("PNG 压缩/滤波方式不受支持")
    if interlace not in (0, 1):
        raise PngValidationError("PNG 隔行扫描标志无效")
    # A valid PNG stream always ends with an empty IEND chunk (12 bytes:
    # 4-byte zero length, "IEND", 4-byte CRC).
    if len(data) < 29 + 4 + 12:
        raise PngValidationError("PNG 数据被截断")
    if data[-12:-8] != b"\x00\x00\x00\x00" or data[-8:-4] != b"IEND":
        raise PngValidationError("PNG 数据不完整：缺少 IEND 结束块")

    return {
        "width": width,
        "height": height,
        "bit_depth": bit_depth,
        "color_type": color_type,
        "interlaced": interlace == 1,
    }


def create_app() -> Flask:
    app = Flask(__name__, static_folder="static", template_folder="templates")
    app.config["MAX_CONTENT_LENGTH"] = MAX_UPLOAD_BYTES

    @app.get("/")
    def index():
        return render_template("index.html")

    @app.post("/api/validate")
    def api_validate():
        role = (request.form.get("role") or "").lower()
        if role not in ("ref", "try"):
            return jsonify(ok=False, reason="缺少 role 参数（ref/try）"), 400
        upload = request.files.get("image")
        if upload is None:
            return jsonify(ok=False, reason="缺少 image 文件字段"), 400
        data = upload.read()
        try:
            info = validate_png(data)
        except PngValidationError as exc:
            return jsonify(ok=False, reason=str(exc), role=role), 422
        return jsonify(ok=True, role=role, size_bytes=len(data), **info)

    @app.errorhandler(413)
    def too_large(_err):
        return (
            jsonify(
                ok=False,
                reason="文件超过 %d MiB 上限" % (MAX_UPLOAD_BYTES // (1024 * 1024)),
            ),
            413,
        )

    return app


app = create_app()
