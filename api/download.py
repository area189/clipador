# Proxy de mídia do YouTube via yt-dlp — Vercel serverless e/ou servidor local (server.py).
# - mode=info  -> metadados + disponibilidade de áudio/vídeo
# - mode=audio -> proxy do melhor áudio com suporte a Range (bytes=...)
# - mode=video -> proxy de vídeo progressivo <=360p com suporte a Range (seek + CORS p/ canvas)
#
# CORREÇÕES E DESBLOQUEIOS:
# 1. Remove o truque [tool.vercel] que desviava o site inteiro para a função Python.
# 2. Limita cada resposta do proxy a 4 MiB por padrão (abaixo do teto de 4,5 MB da Vercel).
#    O navegador baixa o áudio em blocos paralelos via Range e o <video> faz seek normalmente.
# 3. Content-Type real de mídia (video/mp4, audio/webm etc.) — essencial para o <video> tocar.
# 4. Cache com validade (URLs do googlevideo expiram em ~6h) e suporte a cookies do YouTube
#    (cookies.txt local, YOUTUBE_COOKIES_FILE ou variável de ambiente YOUTUBE_COOKIES)
#    para contornar o bloqueio "Sign in to confirm you're not a bot".
import glob, hashlib, json, mimetypes, os, re, shutil, subprocess, tempfile, threading, time, urllib.error, urllib.parse, urllib.request
from http.server import BaseHTTPRequestHandler

CACHE = {}
CACHE_TTL = 1800  # 30 min
MAX_CHUNK = 4 * 1024 * 1024  # 4 MiB por resposta
RAIZ = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
COOKIE_TMP = "/tmp/clipador-yt-cookies.txt"

MIME_POR_EXT = {
    "m4a": "audio/mp4", "mp4": "video/mp4", "webm": "audio/webm",
    "weba": "audio/webm", "mp3": "audio/mpeg", "ogg": "audio/ogg",
}


def _cookiefile():
    env_txt = os.environ.get("YOUTUBE_COOKIES", "").strip()
    if env_txt and "\t" in env_txt:
        with open(COOKIE_TMP, "w", encoding="utf-8") as f:
            f.write(env_txt + "\n")
        return COOKIE_TMP
    env_file = os.environ.get("YOUTUBE_COOKIES_FILE", "").strip()
    if env_file and os.path.isfile(env_file):
        return env_file
    local = os.path.join(RAIZ, "cookies.txt")
    return local if os.path.isfile(local) else None


def extrair(url):
    import yt_dlp
    opts = {
        "quiet": True, "no_warnings": True, "skip_download": True, "noplaylist": True,
        "retries": 3, "fragment_retries": 3, "extractor_retries": 3, "socket_timeout": 25,
        "http_headers": {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"},
    }
    cf = _cookiefile()
    if cf:
        opts["cookiefile"] = cf
    clients = os.environ.get("YOUTUBE_PLAYER_CLIENT", "").strip()
    if clients:
        opts["extractor_args"] = {"youtube": {"player_client": [c.strip() for c in clients.split(",") if c.strip()]}}
    with yt_dlp.YoutubeDL(opts) as y:
        info = y.extract_info(url, download=False)
    fmts = info.get("formats", []) or []
    prog = [f for f in fmts if f.get("vcodec") not in (None, "none") and f.get("acodec") not in (None, "none")]
    prog.sort(key=lambda f: f.get("height") or 0)
    v360 = [f for f in prog if (f.get("height") or 9999) <= 360]
    v720 = [f for f in prog if (f.get("height") or 9999) <= 720]
    aud = [f for f in fmts if (f.get("vcodec") in (None, "none")) and f.get("acodec") not in (None, "none")]

    def rank_audio(f):
        pref = 1 if f.get("ext") == "m4a" else 0
        return (pref, f.get("abr") or 0)
    aud.sort(key=rank_audio, reverse=True)

    def pegar(fs):
        for f in fs:
            if f.get("url"):
                ext = f.get("ext", "mp4")
                return {"url": f["url"], "ext": ext, "height": f.get("height"),
                        "mime": MIME_POR_EXT.get(ext, "video/mp4" if f.get("height") else "audio/mp4")}
        return None
    return {
        "title": info.get("title", "")[:120],
        "duration": int(info.get("duration") or 0),
        "thumb": ((info.get("thumbnails") or [{}])[-1] or {}).get("url", ""),
        "video360": pegar(v360) or pegar(v720),
        "audio": pegar(aud[:5]),
    }


def obter_dados(url):
    agora = time.time()
    hit = CACHE.get(url)
    if hit and agora - hit[0] < CACHE_TTL:
        return hit[1]
    dados = extrair(url)
    CACHE[url] = (agora, dados)
    return dados



BAIXADOS_DIR = os.path.join(tempfile.gettempdir(), "clipador-baixados")
BAIXADOS_LOCK = threading.Lock()

def garantir_download_local(url, modo):
    """Baixa mídia com o motor nativo do yt-dlp para o disco local (apenas modo LOCAL_SERVER).
    Evita os stalls/502 de múltiplos pedidos Range simultâneos ao googlevideo. Retorna caminho."""
    os.makedirs(BAIXADOS_DIR, exist_ok=True)
    chave = hashlib.md5(f"{modo}|{url}".encode()).hexdigest()[:12]
    for arq in glob.glob(os.path.join(BAIXADOS_DIR, chave + "_*")):
        if os.path.isfile(arq) and os.path.getsize(arq) > 1024 and not arq.endswith((".part", ".ytdl")):
            return arq
    with BAIXADOS_LOCK:
        for arq in glob.glob(os.path.join(BAIXADOS_DIR, chave + "_*")):
            if os.path.isfile(arq) and os.path.getsize(arq) > 1024 and not arq.endswith((".part", ".ytdl")):
                return arq
        import yt_dlp
        formato = ("bestaudio[ext=m4a]/bestaudio/best" if modo == "audio"
                   else "best[height<=360][vcodec!=none][acodec!=none]/best[height<=720][vcodec!=none][acodec!=none]/best")
        opts = {
            "quiet": True, "no_warnings": True, "noplaylist": True, "overwrites": False, "continuedl": True,
            "retries": 10, "fragment_retries": 10, "extractor_retries": 5, "socket_timeout": 30,
            "outtmpl": os.path.join(BAIXADOS_DIR, chave + "_%(ext)s"),
            "format": formato,
            "http_headers": {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"},
        }
        cf = _cookiefile()
        if cf:
            opts["cookiefile"] = cf
        clients = os.environ.get("YOUTUBE_PLAYER_CLIENT", "").strip()
        if clients:
            opts["extractor_args"] = {"youtube": {"player_client": [c.strip() for c in clients.split(",") if c.strip()]}}
        with yt_dlp.YoutubeDL(opts) as y:
            info = y.extract_info(url, download=True)
            caminho = y.prepare_filename(info)
            if info.get("requested_downloads"):
                caminho = info["requested_downloads"][0].get("filepath") or caminho
        if not os.path.isfile(caminho):
            cand = [f for f in glob.glob(os.path.join(BAIXADOS_DIR, chave + "_*")) if not f.endswith((".part", ".ytdl"))]
            if not cand:
                raise RuntimeError("O download do yt-dlp não gerou arquivo.")
            caminho = max(cand, key=os.path.getmtime)
        return caminho


PCM_DIR = os.path.join(tempfile.gettempdir(), "clipador-pcm")

def ffmpeg_exe():
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        pass
    ff = shutil.which("ffmpeg")
    if ff:
        return ff
    raise RuntimeError("FFmpeg não encontrado. Rode: pip install imageio-ffmpeg")

def converter_pcm_f32(src_path, max_min, chave):
    """Decodifica áudio via FFmpeg (fora do navegador!) para Float32 mono 16 kHz.
    Corta a duração na ENTRADA — nunca carrega horas de áudio descomprimido na RAM do Chrome."""
    os.makedirs(PCM_DIR, exist_ok=True)
    # limpa caches antigos (> 2h) para não encher o disco
    try:
        for f in glob.glob(os.path.join(PCM_DIR, "*.f32")):
            if time.time() - os.path.getmtime(f) > 7200:
                os.remove(f)
    except Exception:
        pass
    out = os.path.join(PCM_DIR, f"{chave}.f32")
    if os.path.isfile(out) and os.path.getsize(out) > 64000 and not max_min:
        return out
    cmd = [ffmpeg_exe(), "-y", "-hide_banner", "-loglevel", "error"]
    if max_min and float(max_min) > 0:
        cmd += ["-t", str(int(float(max_min) * 60))]  # limita ANTES de abrir/decodificar tudo
    cmd += ["-i", src_path, "-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", out]
    r = subprocess.run(cmd, capture_output=True, timeout=900)
    if r.returncode != 0 or not os.path.isfile(out):
        detalhe = (r.stderr or b"").decode("utf-8", "ignore")[-350:]
        raise RuntimeError("FFmpeg não conseguiu converter o áudio: " + detalhe)
    # alinha tamanho em múltiplos de 4 bytes (Float32)
    tam = os.path.getsize(out)
    if tam % 4:
        with open(out, "r+b") as f:
            f.truncate(tam - (tam % 4))
    return out

class handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Range, Content-Type")
        self.send_header("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges, Content-Length, Content-Type")

    def do_POST(self):
        try:
            u = urllib.parse.urlparse(self.path)
            caminho = u.path.rstrip("/")
            if caminho != "/api/local-pcm-upload" or os.environ.get("LOCAL_SERVER") != "1":
                return self._json(404, {"error": "Rota indisponível."})
            p = urllib.parse.parse_qs(u.query)
            max_min = (p.get("maxMin") or ["30"])[0]
            ext = re.sub(r"[^a-zA-Z0-9]", "", (p.get("ext") or ["mp4"])[0])[:8] or "mp4"
            os.makedirs(PCM_DIR, exist_ok=True)
            src = os.path.join(PCM_DIR, f"upload_{hashlib.md5(os.urandom(8)).hexdigest()[:10]}.{ext}")
            restante = int(self.headers.get("Content-Length") or 0)
            with open(src, "wb") as f:
                while restante > 0:
                    b = self.rfile.read(min(1 << 20, restante))
                    if not b: break
                    f.write(b)
                    restante -= len(b)
            pcm_file = converter_pcm_f32(src, max_min, "conv_" + os.path.basename(src))
            try: os.remove(src)
            except Exception: pass
            return self._enviar_pcm(pcm_file)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:
            try:
                return self._json(500, {"error": str(e)[:350]})
            except Exception:
                pass

    def do_OPTIONS(self):
        self.send_response(204); self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _json(self, codigo, obj):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(codigo); self._cors()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _servir_arquivo_local(self, caminho, mime):
        """Serve arquivo do disco local com suporte exato a Range e 206 — zero latência de rede externa."""
        tamanho_total = os.path.getsize(caminho)
        rng = (self.headers.get("Range") or "").strip()
        m = re.match(r"^bytes=(\d+)-(\d*)$", rng)
        start = int(m.group(1)) if m else 0
        fim_ped = int(m.group(2)) if (m and m.group(2)) else (tamanho_total - 1)
        start = min(start, max(0, tamanho_total - 1))
        fim = min(fim_ped, tamanho_total - 1, start + MAX_CHUNK - 1)
        if start >= tamanho_total or fim < start:
            self.send_response(416); self._cors()
            self.send_header("Content-Range", f"bytes */{tamanho_total}")
            self.send_header("Content-Length", "0")
            self.end_headers(); return
        qtd = fim - start + 1
        self.send_response(206)
        self._cors()
        self.send_header("Content-Type", mime)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Range", f"bytes {start}-{fim}/{tamanho_total}")
        self.send_header("Content-Length", str(qtd))
        self.end_headers()
        with open(caminho, "rb") as f:
            f.seek(start)
            restante = qtd
            while restante > 0:
                b = f.read(min(65536, restante))
                if not b: break
                self.wfile.write(b)
                restante -= len(b)

    def _proxy(self, alvo):
        headers = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"}
        rng = (self.headers.get("Range") or "").strip()
        m = re.match(r"^bytes=(\d+)-(\d*)$", rng)
        start = int(m.group(1)) if m else 0
        pedido_fim = int(m.group(2)) if (m and m.group(2)) else None
        # Sempre limita o bloco a MAX_CHUNK: respeita pedidos menores e quebra pedidos gigantes
        # para nunca estourar o limite de resposta da Vercel nem a memória da função.
        fim = start + MAX_CHUNK - 1 if pedido_fim is None else min(pedido_fim, start + MAX_CHUNK - 1)
        headers["Range"] = f"bytes={start}-{fim}"
        r = None
        ultimo_erro = None
        for tentativa in range(3):
            req = urllib.request.Request(alvo["url"], headers=headers)
            try:
                r = urllib.request.urlopen(req, timeout=40)
                break
            except urllib.error.HTTPError as e:
                ultimo_erro = e
                break  # erro HTTP definitivo (ex.: 416) — não adianta repetir igual
            except Exception as e:
                ultimo_erro = e
                time.sleep(1 + tentativa)
        if r is None:
            if isinstance(ultimo_erro, urllib.error.HTTPError):
                e = ultimo_erro
                self.send_response(e.code)
                self._cors()
                cr = e.headers.get("Content-Range") if e.headers else None
                if cr: self.send_header("Content-Range", cr)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            raise ultimo_erro  # timeout/conexão caída: do_GET devolve 502 em JSON limpo
        with r:
            mime = (r.headers.get("Content-Type") or alvo.get("mime") or "application/octet-stream").split(";")[0]
            if r.status == 206:
                self.send_response(206)
                self._cors()
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("Content-Type", mime)
                cr = r.headers.get("Content-Range")
                if cr:
                    self.send_header("Content-Range", cr)
                    mm = re.search(r"/(\d+)$", cr)
                    if mm:
                        # garante Content-Length exato do bloco repassado
                        mm2 = re.search(r"bytes (\d+)-(\d+)/", cr)
                        if mm2:
                            self.send_header("Content-Length", str(int(mm2.group(2)) - int(mm2.group(1)) + 1))
                        else:
                            tamanho = r.headers.get("Content-Length")
                            if tamanho: self.send_header("Content-Length", tamanho)
                else:
                    tamanho = r.headers.get("Content-Length")
                    if tamanho: self.send_header("Content-Length", tamanho)
            else:
                # origem ignorou Range: envia stream normal
                self.send_response(200)
                self._cors()
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("Content-Type", mime)
                tamanho = r.headers.get("Content-Length")
                if tamanho: self.send_header("Content-Length", tamanho)
            self.end_headers()
            while True:
                b = r.read(1 << 16)
                if not b:
                    break
                self.wfile.write(b)

    def _enviar_pcm(self, caminho):
        tam = os.path.getsize(caminho)
        self.close_connection = True
        self.send_response(200)
        self._cors()
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(tam))
        self.send_header("Connection", "close")
        self.end_headers()
        with open(caminho, "rb") as f:
            while True:
                b = f.read(1 << 20)
                if not b: break
                self.wfile.write(b)

    def _arquivo_estatico(self, caminho):
        # Usado apenas no servidor local (server.py). Na Vercel os estáticos são servidos pela CDN.
        rel = "index.html" if caminho in ("/", "/index.html") else urllib.parse.unquote(caminho).lstrip("/")
        # Só os arquivos do site: nunca expor cookies.txt, código ou outros arquivos da pasta.
        if rel not in ("index.html", "js/app.js", "css/style.css"):
            return self._json(404, {"error": "Arquivo não encontrado."})
        full = os.path.realpath(os.path.join(RAIZ, rel))
        if not full.startswith(RAIZ + os.sep) or not os.path.isfile(full):
            return self._json(404, {"error": "Arquivo não encontrado."})
        tipos = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
                 ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8"}
        ext = os.path.splitext(full)[1].lower()
        tipo = tipos.get(ext) or mimetypes.guess_type(full)[0] or "application/octet-stream"
        with open(full, "rb") as f:
            body = f.read()
        self.send_response(200)
        self.send_header("Content-Type", tipo)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        cabecalhos_enviados = False
        try:
            u = urllib.parse.urlparse(self.path)
            caminho = u.path.rstrip("/") or "/"
            if caminho == "/api/local-status":
                eh_local = os.environ.get("LOCAL_SERVER") == "1"
                return self._json(200 if eh_local else 404, {"local": eh_local})
            if caminho == "/api/local-pcm":
                if os.environ.get("LOCAL_SERVER") != "1":
                    return self._json(404, {"error": "Disponível apenas no servidor local."})
                p = urllib.parse.parse_qs(u.query)
                url = (p.get("url") or [""])[0].strip()
                if url and not re.match(r"^https?://", url, re.I):
                    url = "https://" + url
                host = (urllib.parse.urlparse(url).hostname or "").lower()
                if not re.search(r"(^|\.)(youtube\.com|youtu\.be)$", host):
                    return self._json(400, {"error": "URL do YouTube inválida."})
                max_min = (p.get("maxMin") or ["30"])[0]
                # 1) yt-dlp baixa mídia compacta pro disco (uma vez, cacheado)
                src = garantir_download_local(url, "audio")
                # 2) FFmpeg converte só os minutos pedidos p/ PCM mono 16k — zero RAM de navegador
                chave = hashlib.md5(f"{src}|{max_min}|{os.path.getsize(src)}".encode()).hexdigest()[:16]
                pcm_file = converter_pcm_f32(src, max_min, chave)
                return self._enviar_pcm(pcm_file)
            if caminho != "/api/download":
                # Fallback estático: garante que o site abra tanto pela CDN da Vercel
                # quanto se o entrypoint Python receber todas as requisições.
                return self._arquivo_estatico(u.path)
            p = urllib.parse.parse_qs(u.query)
            url = (p.get("url") or [""])[0].strip()
            modo = (p.get("mode") or ["info"])[0].strip()
            if url and not re.match(r"^https?://", url, re.I):
                url = "https://" + url
            host = (urllib.parse.urlparse(url).hostname or "").lower()
            if not re.search(r"(^|\.)(youtube\.com|youtu\.be)$", host):
                return self._json(400, {"error": "URL do YouTube inválida."})
            dados = obter_dados(url)
            if not dados.get("audio"):
                return self._json(422, {"error": "Vídeo sem formatos de áudio acessíveis (privado, DRM, live ainda sem replay ou bloqueio de bot — tente cookies.txt)."})
            if modo == "info":
                pub = {"title": dados["title"], "duration": dados["duration"], "thumb": dados["thumb"],
                       "ok360": bool(dados.get("video360"))}
                return self._json(200, pub)
            alvo = dados["audio"] if modo == "audio" else dados.get("video360")
            if not alvo:
                return self._json(422, {"error": "Este vídeo não tem versão progressiva para exportar. A prévia continua funcionando."})
            if os.environ.get("LOCAL_SERVER") == "1":
                local = garantir_download_local(url, "audio" if modo == "audio" else "video")
                ext_local = os.path.splitext(local)[1].lstrip(".").lower()
                mime_local = MIME_POR_EXT.get(ext_local) or mimetypes.guess_type(local)[0] or alvo.get("mime")
                self._servir_arquivo_local(local, mime_local)
            else:
                self._proxy(alvo)
            cabecalhos_enviados = True
        except (BrokenPipeError, ConnectionResetError):
            pass  # cliente cancelou seek/download — normal
        except Exception as e:
            try:
                if not cabecalhos_enviados:
                    msg = str(e)
                    if "Sign in to confirm" in msg or "bot" in msg.lower():
                        msg = "YouTube pediu verificação anti-bot. Exporte cookies do navegador para cookies.txt na raiz do projeto (ou configure YOUTUBE_COOKIES na Vercel) e rode pelo server.py local. Detalhe: " + msg[:160]
                    return self._json(502, {"error": "Falha ao buscar o vídeo: " + msg[:350]})
            except Exception:
                pass

    def log_message(self, fmt, *args):
        if os.environ.get("LOCAL_SERVER") == "1":
            super().log_message(fmt, *args)
