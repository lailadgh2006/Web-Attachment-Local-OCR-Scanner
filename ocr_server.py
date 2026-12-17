import base64
import io
import json
import os
import shutil
import subprocess
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from PIL import Image, ImageOps

HOST = "127.0.0.1"
PORT = 8765


def find_tesseract():
    env_path = os.environ.get("TESSERACT_CMD")
    if env_path and os.path.isfile(env_path):
        return env_path

    which_cmd = shutil.which("tesseract")
    if which_cmd:
        return which_cmd

    candidates = [
        r"C:\Program Files\Tesseract-OCR\tesseract.exe",
        r"C:\Program Files (x86)\Tesseract-OCR\tesseract.exe",
        os.path.expanduser(r"~\AppData\Local\Programs\Tesseract-OCR\tesseract.exe"),
    ]
    for c in candidates:
        if os.path.isfile(c):
            return c
    return None


def decode_data_url(data_url: str) -> bytes:
    if "," in data_url:
        _, b64 = data_url.split(",", 1)
    else:
        b64 = data_url
    return base64.b64decode(b64)


def render_images_from_bytes(raw_bytes: bytes):
    if raw_bytes.startswith(b"%PDF-"):
        try:
            import pypdfium2 as pdfium
        except ImportError as exc:
            raise RuntimeError(
                "Tệp là PDF nhưng thiếu thư viện pypdfium2. Hãy chạy: py -3 -m pip install pypdfium2"
            ) from exc

        pdf = pdfium.PdfDocument(raw_bytes)
        pages = []
        max_pages = min(len(pdf), 8)
        for idx in range(max_pages):
            page = pdf[idx]
            bitmap = page.render(scale=2.0)
            pil_img = bitmap.to_pil().convert("RGB")
            pages.append(pil_img)
            page.close()
        pdf.close()
        return pages

    img = Image.open(io.BytesIO(raw_bytes)).convert("RGB")
    return [img]


def prepare_for_ocr(img: Image.Image) -> Image.Image:
    w, h = img.size
    if max(w, h) < 1000:
        scale = 1200.0 / max(w, h)
        img = img.resize((max(1, int(w * scale)), max(1, int(h * scale))), Image.Resampling.LANCZOS)
    gray = ImageOps.grayscale(img)
    return ImageOps.autocontrast(gray)


def ocr_single_image(tess_cmd: str, img: Image.Image) -> str:
    processed = prepare_for_ocr(img)
    with tempfile.TemporaryDirectory() as tmpdir:
        in_path = os.path.join(tmpdir, "page.png")
        out_base = os.path.join(tmpdir, "out")
        processed.save(in_path, format="PNG")

        for lang in ("vie+eng", "eng"):
            for psm in ("6", "11"):
                cmd = [tess_cmd, in_path, out_base, "-l", lang, "--psm", psm]
                proc = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
                if proc.returncode == 0:
                    txt_path = out_base + ".txt"
                    if os.path.isfile(txt_path):
                        with open(txt_path, "r", encoding="utf-8", errors="replace") as f:
                            text = f.read().strip()
                        if text:
                            return text
        return ""


def run_ocr_on_bytes(raw_bytes: bytes) -> str:
    tess_cmd = find_tesseract()
    if not tess_cmd:
        raise RuntimeError("Không tìm thấy tesseract.exe. Hãy cài Tesseract OCR 5.x.")

    images = render_images_from_bytes(raw_bytes)
    chunks = []
    for idx, img in enumerate(images, start=1):
        page_text = ocr_single_image(tess_cmd, img)
        if page_text:
            chunks.append(f"[Trang {idx}] {page_text}")
    return "\n".join(chunks).strip()


class OcrHandler(BaseHTTPRequestHandler):
    def _send_json(self, code: int, payload: dict):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self._send_json(200, {"ok": True})

    def do_GET(self):
        if self.path.rstrip("/") == "/health":
            tess = find_tesseract()
            self._send_json(
                200,
                {
                    "status": "ok",
                    "version": "1.6.0",
                    "tesseract_found": bool(tess),
                    "tesseract_path": tess or "",
                },
            )
        else:
            self._send_json(404, {"error": "Not found"})

    def do_POST(self):
        if self.path.rstrip("/") != "/ocr":
            self._send_json(404, {"error": "Not found"})
            return

        try:
            length = int(self.headers.get("Content-Length", "0"))
            raw_body = self.rfile.read(length)
            data = json.loads(raw_body.decode("utf-8"))
            data_url = data.get("data_url", "")

            if not data_url:
                self._send_json(400, {"error": "Thiếu data_url"})
                return

            raw_bytes = decode_data_url(data_url)
            text = run_ocr_on_bytes(raw_bytes)
            self._send_json(200, {"ok": True, "text": text})
        except Exception as exc:
            self._send_json(500, {"ok": False, "error": str(exc), "text": ""})

    def log_message(self, fmt, *args):
        print(f"[OCR] {fmt % args}")


def main():
    print(f"Local OCR Server v1.6.0 lắng nghe tại http://{HOST}:{PORT}")
    server = ThreadingHTTPServer((HOST, PORT), OcrHandler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nĐã dừng OCR server.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
