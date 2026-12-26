#!/usr/bin/env python3
"""Servidor local do Clipador IA — sem limites da Vercel (4,5 MB / 60 s).

Uso:
    pip install -r requirements.txt
    python3 rodar_local.py
Depois abra http://localhost:8000 no Chrome ou Edge.
"""
import importlib.util
import os
from http.server import ThreadingHTTPServer

RAIZ = os.path.dirname(os.path.abspath(__file__))
os.environ["LOCAL_SERVER"] = "1"
PORTA = int(os.environ.get("PORT", "8000"))

spec = importlib.util.spec_from_file_location("download_api", os.path.join(RAIZ, "api", "download.py"))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

if __name__ == "__main__":
    try:
        import yt_dlp  # noqa: F401
    except ImportError:
        raise SystemExit("Dependência ausente. Rode: pip install -r requirements.txt")
    httpd = ThreadingHTTPServer(("127.0.0.1", PORTA), mod.handler)
    print(f"Clipador IA rodando em http://localhost:{PORTA}  (Ctrl+C para parar)")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
