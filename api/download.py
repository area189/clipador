# Proxy leve de mídia do YouTube via yt-dlp — roda como função serverless na Vercel.
# - mode=info  -> metadados + URLs diretas (progressivas) do vídeo
# - mode=audio -> faz proxy do melhor áudio (para transcrição no navegador)
# - mode=video -> faz proxy do vídeo progressivo <=360p (para exportação; CORS liberado p/ canvas)
# CORREÇÃO: repassa o header Range do cliente e responde 206/Content-Range — sem isso
# o elemento <video> não consegue dar seek e a exportação falhava na maioria dos casos.
import json, os, re, urllib.parse, urllib.request
from http.server import BaseHTTPRequestHandler

CACHE = {}

# Com [tool.vercel] entrypoint, a Vercel envia TODAS as requisições para este handler,
# inclusive a página inicial. Por isso ele também entrega os arquivos do site.
RAIZ = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SITE = {
    "/": ("index.html", "text/html"),
    "/index.html": ("index.html", "text/html"),
    "/js/app.js": ("js/app.js", "text/javascript"),
    "/css/style.css": ("css/style.css", "text/css"),
}

def extrair(url):
    import yt_dlp
    opts = {"quiet": True, "no_warnings": True, "skip_download": True, "noplaylist": True}
    with yt_dlp.YoutubeDL(opts) as y:
        info = y.extract_info(url, download=False)
    fmts = info.get("formats", []) or []
    prog = [f for f in fmts if f.get("vcodec") not in (None, "none") and f.get("acodec") not in (None, "none")]
    prog.sort(key=lambda f: f.get("height") or 0)
    v360 = [f for f in prog if (f.get("height") or 9999) <= 360]
    v720 = [f for f in prog if (f.get("height") or 9999) <= 720]
    aud = [f for f in fmts if (f.get("vcodec") in (None, "none")) and f.get("acodec") not in (None, "none")]
    aud.sort(key=lambda f: f.get("abr") or 0, reverse=True)
    def pegar(fs):
        for f in fs:
            if f.get("url"):
                return {"url": f["url"], "ext": f.get("ext", ""), "height": f.get("height")}
        return None
    return {
        "title": info.get("title", "")[:120],
        "duration": int(info.get("duration") or 0),
        "thumb": ((info.get("thumbnails") or [{}])[-1] or {}).get("url", ""),
        "video360": pegar(v360) or pegar(v720),
        "audio": pegar(aud[:3]),
    }

class handler(BaseHTTPRequestHandler):
    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.send_header("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges")

    def do_OPTIONS(self):
        self.send_response(204); self._cors(); self.end_headers()

    def _json(self, codigo, obj):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(codigo); self._cors()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _proxy(self, alvo, teto_bytes=150_000_000):
        headers = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"}
        # repassa Range para permitir seek no player e retomadas de download
        rng = self.headers.get("Range")
        if rng and re.match(r"^bytes=\d+-\d*$", rng.strip()):
            headers["Range"] = rng.strip()
        req = urllib.request.Request(alvo["url"], headers=headers)
        with urllib.request.urlopen(req, timeout=60) as r:
            if r.status == 206:
                self.send_response(206)
                cr = r.headers.get("Content-Range")
                if cr: self.send_header("Content-Range", cr)
            else:
                # origem ignorou o Range: responde 200 completo com Accept-Ranges fake,
                # o player ainda consegue fazer range sobre o buffer parcial na maioria dos casos
                self.send_response(200)
            self._cors()
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Accept-Ranges", "bytes")
            tamanho = r.headers.get("Content-Length")
            if tamanho: self.send_header("Content-Length", tamanho)
            self.end_headers()
            while True:
                b = r.read(1 << 16)
                if not b: break
                self.wfile.write(b)

    def _arquivo(self, nome, tipo):
        with open(os.path.join(RAIZ, nome), "rb") as f:
            body = f.read()
        self.send_response(200)
        self.send_header("Content-Type", tipo + "; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        try:
            caminho = urllib.parse.urlparse(self.path).path
            if caminho in SITE:
                return self._arquivo(*SITE[caminho])
            if caminho.rstrip("/") != "/api/download":
                return self._json(404, {"error": "Página não encontrada."})
            p = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            url = (p.get("url") or [""])[0].strip()
            modo = (p.get("mode") or ["info"])[0].strip()
            if url and not re.match(r"^https?://", url):
                url = "https://" + url
            host = urllib.parse.urlparse(url).hostname or ""
            if not re.search(r"(^|\.)(youtube\.com|youtu\.be)$", host):
                return self._json(400, {"error": "URL do YouTube inválida."})
            dados = CACHE.get(url)
            if not dados:
                dados = extrair(url)
                CACHE[url] = dados
            if not dados.get("audio"):
                return self._json(422, {"error": "Vídeo sem formatos acessíveis (pode ser privado, com DRM ou live ainda sem replay disponível)."})
            if modo == "info":
                pub = dict(dados)
                pub.pop("video360", None); pub.pop("audio", None)
                pub["ok360"] = bool(dados.get("video360"))
                return self._json(200, pub)
            alvo = dados["audio"] if modo == "audio" else dados.get("video360")
            if not alvo:
                return self._json(422, {"error": "Este vídeo não tem versão progressiva para exportar. O preview ainda funciona."})
            self._proxy(alvo)
        except (BrokenPipeError, ConnectionResetError):
            pass  # cliente cancelou (troca de seek) — normal
        except Exception as e:
            try:
                return self._json(502, {"error": "Falha ao buscar o vídeo: " + str(e)[:200]})
            except Exception:
                pass

    def log_message(self, *a):
        pass
