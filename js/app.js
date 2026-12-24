// Clipador IA v0.3 — fluxo: link/arquivo → áudio → Whisper (navegador) → momentos → preview/export
import { pipeline, env } from "@xenova/transformers";
env.allowLocalModels = false;

const $ = (id) => document.getElementById(id);
const API = "/api/download";
const CHUNK_BYTES = 4 * 1024 * 1024; // 4 MiB — abaixo do teto de 4,5 MB da Vercel
const DADOS = {
  modo: null, info: null,
  chunks: [], energia: [], clips: [],
  videoUrl: null, temVideo: false, arquivo: null,
};

const PALAVRAS_HYPE = ["nossa","caramba","uau","meu deus","olha isso","que isso","haha",
  "kkk","kkkk","putz","caraca","inacreditável","inacreditavel","absurdo","ridículo",
  "ridiculo","impossível","impossivel","explodiu","explodeu","mano","velho","sério",
  "serio","mentira","brincadeira","louco","doido","perfeito","incrível","incrivel",
  "genial","épico","epico","ansioso","mal posso esperar","chegou a hora","revelando",
  "segredo","nunca imaginei","você não vai acreditar","voce nao vai acreditar"];

// ---------- util ----------
function ytId(url){ const m = String(url).match(/(?:youtu\.be\/|v=|shorts\/|embed\/|live\/)([\w-]{11})/); return m ? m[1] : null; }
function fmtT(s){ s = Math.max(0, Math.round(s)); return String(Math.floor(s/60)).padStart(2,"0") + ":" + String(s%60).padStart(2,"0"); }
function esc(s){ return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;"); }
function prog(pct, titulo, detalhe){
  $("s-prog").hidden = false;
  $("prog-barra").style.width = Math.min(100, Math.max(0, Math.round(pct))) + "%";
  if (titulo) $("prog-titulo").textContent = titulo;
  if (detalhe !== undefined) $("prog-detalhe").textContent = detalhe;
}
async function fetchJson(url){
  const r = await fetch(url);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || ("Erro HTTP " + r.status));
  return j;
}
function langSel(){
  const v = $("idioma").value;
  return v === "auto" ? null : v;
}

// ---------- upload: seleção / drag & drop ----------
const dz = $("dropzone"), inpArq = $("arquivo");
dz.addEventListener("click", () => inpArq.click());
dz.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); inpArq.click(); } });
["dragenter","dragover"].forEach(ev => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add("sobre"); }));
["dragleave","drop"].forEach(ev => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove("sobre"); }));
dz.addEventListener("drop", (e) => { const f = e.dataTransfer.files && e.dataTransfer.files[0]; if (f) receberArquivo(f); });
inpArq.addEventListener("change", () => { if (inpArq.files[0]) receberArquivo(inpArq.files[0]); });

function receberArquivo(f){
  const ok = /^(video|audio)\//.test(f.type) || /\.(mkv|mov|m4a|webm|mp4|mp3|wav|ogg|flac|m4v|ts)$/i.test(f.name);
  if (!ok){ alert("Formato não reconhecido. Envie um vídeo (MP4, WebM, MKV, MOV…) ou áudio (MP3, WAV, M4A…)."); return; }
  // Limite de 2 GB removido: o limite real é a RAM disponível no navegador.
  DADOS.arquivo = f;
  $("arq-info").hidden = false;
  const tipo = f.type.startsWith("audio/") ? " (áudio — sem exportação de vídeo)" : "";
  $("arq-info").textContent = "📄 " + f.name + " · " + (f.size/1024/1024).toFixed(1) + " MB" + tipo +
    (f.size > 1024*1024*1024 ? " · arquivo grande: o decodificador pode exigir bastante RAM" : "");
  $("btn-analisar-arq").disabled = false;
}

$("aba-link").onclick = () => trocarAba("link");
$("aba-arq").onclick = () => trocarAba("arq");
function trocarAba(qual){
  $("aba-link").classList.toggle("ativa", qual === "link");
  $("aba-arq").classList.toggle("ativa", qual === "arq");
  $("painel-link").hidden = qual !== "link";
  $("painel-arq").hidden = qual !== "arq";
}

// ---------- download de áudio por blocos Range (contorna teto de 4,5 MB da Vercel) ----------
async function baixarAudioBlocos(url){
  const base = API + "?mode=audio&url=" + encodeURIComponent(url);
  const r0 = await fetch(base, { headers: { Range: "bytes=0-" + (CHUNK_BYTES - 1) } });
  if (!r0.ok){
    const j = await r0.json().catch(() => ({}));
    throw new Error(j.error || ("Falha ao baixar áudio (HTTP " + r0.status + ")"));
  }
  const cr = r0.headers.get("Content-Range") || "";
  const mTot = cr.match(/\/(\d+)$/);
  if (r0.status !== 206 || !mTot){
    // fallback: origem não informou tamanho/range — baixa direto
    return await r0.arrayBuffer();
  }
  const total = +mTot[1];
  const out = new Uint8Array(total);
  const primeiro = new Uint8Array(await r0.arrayBuffer());
  out.set(primeiro.subarray(0, Math.min(primeiro.length, total)), 0);
  let baixados = primeiro.length;
  const totalBlocos = Math.ceil(total / CHUNK_BYTES);
  let proximo = 1, falha = null;
  const atualizar = () => {
    const ratio = Math.min(1, baixados / total);
    prog(6 + ratio * 8, "Baixando áudio…", (baixados/1048576).toFixed(1) + " MB de " + (total/1048576).toFixed(1) + " MB");
  };
  atualizar();
  async function worker(){
    while (proximo < totalBlocos && !falha){
      const idx = proximo++;
      const ini = idx * CHUNK_BYTES, fim = Math.min(total, ini + CHUNK_BYTES) - 1;
      try {
        const r = await fetch(base, { headers: { Range: `bytes=${ini}-${fim}` } });
        if (r.status !== 206 && r.status !== 200) throw new Error("HTTP " + r.status);
        const buf = new Uint8Array(await r.arrayBuffer());
        out.set(buf.subarray(0, Math.min(buf.length, fim - ini + 1)), ini);
        baixados += Math.min(buf.length, fim - ini + 1);
        atualizar();
      } catch (e){ falha = e; }
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);
  if (falha) throw falha;
  return out.buffer;
}

// ---------- áudio: decodificar para PCM 16 kHz mono ----------
async function paraPCM16k(buf){
  const AC = window.AudioContext || window.webkitAudioContext;
  const actx = new AC();
  try {
    const audio = await actx.decodeAudioData(buf.slice(0));
    const sr = audio.sampleRate, n = audio.length, ratio = sr / 16000;
    const chans = [];
    for (let c = 0; c < Math.min(2, audio.numberOfChannels); c++) chans.push(audio.getChannelData(c));
    const out = new Float32Array(Math.ceil(n / ratio));
    for (let i = 0; i < out.length; i++){
      const a = Math.floor(i * ratio), b = Math.min(n, Math.floor((i + 1) * ratio));
      let s = 0;
      for (const ch of chans) for (let j = a; j < b; j++) s += ch[j];
      out[i] = (b > a) ? s / ((b - a) * chans.length) : 0;
    }
    return out;
  } finally { actx.close(); }
}

function perfilEnergia(pcm){
  const n = Math.floor(pcm.length / 16000);
  const e = new Array(n).fill(0);
  for (let s = 0; s < n; s++){
    let acc = 0;
    const base = s * 16000;
    for (let i = 0; i < 16000; i += 16){ const v = pcm[base + i] || 0; acc += v * v; }
    e[s] = Math.sqrt(acc / 1000);
  }
  const max = Math.max(...e, 1e-6);
  return e.map(v => v / max);
}

// ---------- transcrição Whisper no navegador ----------
let pipeWhisper = null;
async function transcrever(pcm, durTotal){
  if (!pipeWhisper){
    prog(16, "Carregando modelo Whisper…", "Primeira vez: ~75 MB; depois fica em cache do navegador.");
    pipeWhisper = await pipeline("automatic-speech-recognition", "Xenova/whisper-tiny", {
      progress_callback: (p) => {
        if (p && p.status === "progress" && typeof p.progress === "number")
          prog(16 + (p.progress / 100) * 9, "Baixando modelo Whisper…", Math.round(p.progress) + "%");
      }
    });
  }
  const lang = langSel();
  const chunks = [];
  // Processa em fatias de 10 min para manter a memória estável e o progresso real
  // em vídeos de qualquer duração (sem limite artificial de 1h).
  const SEG_S = 600;
  const segSamples = SEG_S * 16000;
  const nSeg = Math.max(1, Math.ceil(pcm.length / segSamples));
  const saltoS = 20; // janela de 30s com stride 5s => salto de ~20s
  let janelasFeitas = 0;
  const totalJanelas = Math.max(1, Math.ceil(durTotal / saltoS));

  for (let s = 0; s < nSeg; s++){
    const off = s * SEG_S;
    const sub = pcm.subarray(s * segSamples, Math.min(pcm.length, (s + 1) * segSamples));
    const saida = await pipeWhisper(sub, {
      chunk_length_s: 30, stride_length_s: 5, return_timestamps: true,
      task: "transcribe", ...(lang ? { language: lang } : {}),
      chunk_callback: () => {
        // No transformers.js 2.17 chunk_callback recebe tokens crus, sem texto.
        // Usamos apenas para contar janelas processadas (progresso real); o texto
        // com timestamps corretos vem de saida.chunks ao final de cada segmento.
        janelasFeitas++;
        const pct = Math.min(100, Math.round((janelasFeitas / totalJanelas) * 100));
        prog(26 + (janelasFeitas / totalJanelas) * 50, "Transcrevendo com Whisper…",
          pct + "% · trecho " + fmtT(off) + " / " + fmtT(durTotal));
      },
    });
    if (Array.isArray(saida.chunks) && saida.chunks.length){
      for (const c of saida.chunks){
        const t = String(c.text || "").trim();
        const t0 = Array.isArray(c.timestamp) ? (c.timestamp[0] ?? 0) : 0;
        const t1 = Array.isArray(c.timestamp) ? (c.timestamp[1] ?? (t0 + 5)) : (t0 + 5);
        if (t) chunks.push({ ini: off + t0, fim: off + (t1 > t0 ? t1 : t0 + 2), texto: t });
      }
    } else if (saida && saida.text && saida.text.trim()){
      chunks.push({ ini: off, fim: off + Math.min(SEG_S, durTotal - off), texto: saida.text.trim() });
    }
  }
  return chunks;
}

// ---------- pontuação de momentos ----------
function pontuar(texto){
  const t = texto.toLowerCase();
  let p = 0;
  for (const k of PALAVRAS_HYPE) if (t.includes(k)) p += 0.25;
  const exc = (texto.match(/!/g) || []).length;
  p += Math.min(0.2, exc * 0.05);
  if (/[A-ZÁÉÍÓÚÃÕÇ]{4,}/.test(texto)) p += 0.1;
  if (texto.trim().endsWith("?")) p += 0.08;
  return Math.min(1, p);
}
function energiaMedia(energia, ini, fim){
  const a = Math.max(0, Math.floor(ini)), b = Math.min(energia.length - 1, Math.ceil(fim));
  if (b <= a) return 0;
  let s = 0; for (let i = a; i <= b; i++) s += energia[i];
  return s / (b - a + 1);
}
function encontrarMomentos(chunks, energia, qtd, durTotal){
  const cand = [];
  const vistos = new Set();
  for (let i = 0; i < chunks.length; i++){
    let ini = Math.max(0, chunks[i].ini - 2);
    if (durTotal - ini < 30) ini = Math.max(0, durTotal - 30);
    const fim = Math.min(durTotal, ini + 30);
    if (fim - ini < 10) continue;
    const chave = Math.round(ini / 10);
    if (vistos.has(chave)) continue;
    vistos.add(chave);
    const texto = chunks.filter(x => x.fim > ini && x.ini < fim).map(x => x.texto).join(" ");
    const score = 0.55 * energiaMedia(energia, ini, fim) + 0.45 * pontuar(texto);
    cand.push({ ini, fim, score, texto });
  }
  cand.sort((a, b) => b.score - a.score);
  const escolhidos = [];
  // 1ª passada: sem sobreposição de conteúdo (sem exigir margem extra de 20s)
  for (const c of cand){
    if (escolhidos.length >= qtd) break;
    if (escolhidos.some(e => c.ini < e.fim && c.fim > e.ini)) continue;
    escolhidos.push(c);
  }
  // 2ª passada: se o vídeo for curto e ainda faltar quantidade, completa com os próximos melhores
  for (const c of cand){
    if (escolhidos.length >= qtd) break;
    if (!escolhidos.includes(c)) escolhidos.push(c);
  }
  escolhidos.sort((a, b) => a.ini - b.ini);
  return escolhidos.map((c, i) => {
    const legenda = chunks.filter(x => x.fim > c.ini && x.ini < c.fim).map(x => x.texto).join(" ");
    let hook = (legenda.split(/[.!?]/)[0] || "").trim();
    if (hook) hook = hook.charAt(0).toUpperCase() + hook.slice(1);
    hook = hook.slice(0, 60) || ("Momento " + (i + 1));
    return { n: i + 1, ini: Math.round(c.ini), fim: Math.round(c.fim), hook, legenda, sel: true, score: c.score, _st: null };
  });
}

// ---------- UI ----------
function desenharTimeline(){
  const cv = $("timeline"), ctx = cv.getContext("2d");
  const W = cv.width = cv.clientWidth * (window.devicePixelRatio || 1);
  const H = cv.height = 70 * (window.devicePixelRatio || 1);
  const e = DADOS.energia, n = Math.max(1, DADOS.info ? DADOS.info.duration : e.length), bw = W / n;
  ctx.clearRect(0, 0, W, H);
  for (let i = 0; i < e.length; i++){
    const h = Math.max(2, e[i] * (H - 20));
    ctx.fillStyle = "#2a2d33";
    ctx.fillRect((i / n) * W, H - h, Math.max(1, (W / n) - 0.5), h);
  }
  for (const c of DADOS.clips){
    if (!c.sel) continue;
    const x = c.ini / n * W, w = (c.fim - c.ini) / n * W;
    ctx.fillStyle = "rgba(52,168,83,.35)";
    ctx.fillRect(x, 0, w, H);
    ctx.strokeStyle = "#34a853"; ctx.strokeRect(x, 0, w, H);
    ctx.fillStyle = "#fff"; ctx.font = "bold " + (12 * (window.devicePixelRatio||1)) + "px system-ui";
    ctx.fillText("#" + c.n, x + 4, 14 * (window.devicePixelRatio||1));
  }
}

function renderClips(){
  const id = DADOS.modo === "link" ? ytId($("url").value) : null;
  const durTot = DADOS.info ? DADOS.info.duration : 3600;
  $("clips").innerHTML = "";
  for (const c of DADOS.clips){
    const el = document.createElement("div");
    el.className = "clip";
    let preview = "";
    if (id){
      preview = '<iframe class="clip-preview" src="https://www.youtube.com/embed/' + id +
        '?start=' + c.ini + "&end=" + c.fim + '&rel=0" allow="autoplay; encrypted-media" allowfullscreen loading="lazy"></iframe>';
    } else if (DADOS.temVideo){
      preview = '<video class="clip-preview" preload="metadata" playsinline></video>';
    }
    el.innerHTML =
      '<div class="clip-top"><span class="clip-num">' + c.n + '</span>' +
      '<span class="clip-tempo">' + fmtT(c.ini) + " → " + fmtT(c.fim) + " (" + (c.fim - c.ini) + 's)</span>' +
      '<span class="clip-score" title="pontuação de relevância">★ ' + c.score.toFixed(2) + '</span>' +
      '<label class="clip-check"><input type="checkbox" ' + (c.sel ? "checked" : "") + ' data-campo="sel"> incluir no export</label></div>' +
      preview +
      '<label>Gancho (texto que aparece no topo do clip)</label>' +
      '<input type="text" maxlength="80" data-campo="hook" value="' + esc(c.hook) + '">' +
      '<label>Legendas (uma frase por linha; sincronizadas por bloco)</label>' +
      '<textarea data-campo="legenda" rows="3">' + esc(c.legenda) + '</textarea>' +
      '<div class="faixas"><label>Início <input type="range" min="0" max="' + Math.max(0, c.fim - 10) +
        '" value="' + c.ini + '" data-campo="ini"><span class="faixa-val" data-val="ini">' + fmtT(c.ini) + '</span></label>' +
      '<label>Fim <input type="range" min="' + (c.ini + 10) + '" max="' + Math.max(c.ini + 10, Math.min(durTot, c.ini + 180)) +
        '" value="' + c.fim + '" data-campo="fim"><span class="faixa-val" data-val="fim">' + fmtT(c.fim) + '</span></label></div>' +
      '<div class="status" data-status></div>';
    const inIni = el.querySelector('[data-campo="ini"]');
    const inFim = el.querySelector('[data-campo="fim"]');
    const atualizarPreview = () => {
      const vid = el.querySelector("video");
      if (vid) vid.src = DADOS.videoUrl + "#t=" + c.ini + "," + c.fim;
    };
    el.querySelectorAll("[data-campo]").forEach(inp => {
      inp.addEventListener("input", () => {
        const campo = inp.dataset.campo;
        if (campo === "sel"){ c.sel = inp.checked; desenharTimeline(); }
        else if (campo === "hook") c.hook = inp.value;
        else if (campo === "legenda") c.legenda = inp.value;
        else if (campo === "ini"){
          c.ini = Math.min(+inp.value, c.fim - 10);
          inFim.min = c.ini + 10;
          el.querySelector('[data-val="ini"]').textContent = fmtT(c.ini);
          desenharTimeline();
        } else if (campo === "fim"){
          c.fim = Math.max(+inp.value, c.ini + 10);
          inIni.max = Math.max(0, c.fim - 10);
          el.querySelector('[data-val="fim"]').textContent = fmtT(c.fim);
          desenharTimeline();
        }
      });
      if (inp.dataset.campo === "ini" || inp.dataset.campo === "fim")
        inp.addEventListener("change", atualizarPreview);
    });
    const vid = el.querySelector("video");
    if (vid){
      vid.src = DADOS.videoUrl + "#t=" + c.ini + "," + c.fim;
      vid.addEventListener("timeupdate", () => { if (vid.currentTime >= c.fim) vid.pause(); });
    }
    c._st = el.querySelector("[data-status]");
    $("clips").appendChild(el);
  }
}

// ---------- exportação: canvas + MediaRecorder ----------
function mimeSuportado(){
  for (const m of ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"])
    if (window.MediaRecorder && MediaRecorder.isTypeSupported(m)) return m;
  return "";
}
function legendaEm(clip, t){
  const linhas = clip.legenda.split("\n").map(s => s.trim()).filter(Boolean);
  if (!linhas.length) return "";
  const dur = clip.fim - clip.ini, ped = Math.max(1.5, dur / linhas.length);
  const i = Math.min(linhas.length - 1, Math.max(0, Math.floor((t - clip.ini) / ped)));
  return linhas[i];
}
function quebrar(ctx, texto, maxW){
  const palavras = texto.split(/\s+/), linhas = [];
  let linha = "";
  for (const p of palavras){
    const teste = linha ? linha + " " + p : p;
    if (ctx.measureText(teste).width > maxW && linha){ linhas.push(linha); linha = p; }
    else linha = teste;
  }
  if (linha) linhas.push(linha);
  return linhas.slice(0, 3);
}
function desenharFrame(ctx, v, W, H, clip, formato, t){
  const vw = v.videoWidth, vh = v.videoHeight;
  if (!vw) { ctx.fillStyle = "#000"; ctx.fillRect(0, 0, W, H); return; }
  if (formato === "9:16"){
    const cw = Math.min(vw, vh * 9 / 16), ch = vh;
    const sx = Math.max(0, (vw - cw) / 2), sy = 0;
    ctx.drawImage(v, sx, sy, cw, ch, 0, 0, W, H);
  } else {
    ctx.fillStyle = "#000"; ctx.fillRect(0, 0, W, H);
    const esc2 = Math.min(W / vw, H / vh), dw = vw * esc2, dh = vh * esc2;
    ctx.drawImage(v, (W - dw) / 2, (H - dh) / 2, dw, dh);
  }
  ctx.textAlign = "center";
  if (clip.hook){
    ctx.font = "800 " + Math.round(H * 0.055) + "px system-ui, Arial";
    ctx.lineWidth = Math.round(H * 0.009); ctx.strokeStyle = "rgba(0,0,0,.85)";
    ctx.fillStyle = "#fff";
    quebrar(ctx, clip.hook, W * 0.86).forEach((l, i) => {
      const y = H * 0.1 + i * Math.round(H * 0.065);
      ctx.strokeText(l, W / 2, y); ctx.fillText(l, W / 2, y);
    });
  }
  const leg = legendaEm(clip, t);
  if (leg){
    ctx.font = "800 " + Math.round(H * 0.05) + "px system-ui, Arial";
    ctx.lineWidth = Math.round(H * 0.008); ctx.strokeStyle = "rgba(0,0,0,.9)";
    ctx.fillStyle = "#ffe14d";
    const linhas = quebrar(ctx, leg.toUpperCase(), W * 0.88);
    linhas.forEach((l, i) => {
      const y = H * 0.88 - (linhas.length - 1 - i) * Math.round(H * 0.06);
      ctx.strokeText(l, W / 2, y); ctx.fillText(l, W / 2, y);
    });
  }
}
function gravarClip(clip, formato){
  return new Promise((resolve, reject) => {
    const v = document.createElement("video");
    v.crossOrigin = "anonymous"; v.src = DADOS.videoUrl; v.preload = "auto";
    let timer = null, rec = null, raf = 0, actx = null, iniciou = false, pronto = false;
    const timeout = setTimeout(() => { if (!pronto){ limpar(); reject(new Error("Tempo esgotado ao carregar o trecho do vídeo.")); } }, 120000);
    const limpar = () => {
      clearTimeout(timeout);
      clearInterval(timer); cancelAnimationFrame(raf);
      try { v.pause(); v.removeAttribute("src"); v.load(); } catch(e){}
      if (actx){ actx.close().catch(()=>{}); actx = null; }
    };
    v.onerror = () => { if (!iniciou){ limpar(); reject(new Error("não foi possível carregar o vídeo para exportação")); } };
    v.onloadedmetadata = () => { v.currentTime = Math.max(0, clip.ini); };
    v.onseeked = async () => {
      if (iniciou) return; // evita disparo duplicado do seek
      iniciou = true;
      try {
        const W = formato === "9:16" ? 720 : 1280, H = formato === "9:16" ? 1280 : 720;
        const cv = document.createElement("canvas"); cv.width = W; cv.height = H;
        const ctx = cv.getContext("2d");
        const stream = cv.captureStream(30);
        actx = new (window.AudioContext || window.webkitAudioContext)();
        await actx.resume();
        const dest = actx.createMediaStreamDestination();
        actx.createMediaElementSource(v).connect(dest);
        dest.stream.getAudioTracks().forEach(tr => stream.addTrack(tr));
        const mime = mimeSuportado();
        if (!mime){ limpar(); reject(new Error("este navegador não grava vídeo (MediaRecorder)")); return; }
        rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 4000000 });
        const partes = [];
        rec.ondataavailable = (e) => { if (e.data.size) partes.push(e.data); };
        rec.onstop = () => { pronto = true; limpar(); resolve(new Blob(partes, { type: "video/webm" })); };
        loopDraw();
        function loopDraw(){ desenharFrame(ctx, v, W, H, clip, formato, v.currentTime); raf = requestAnimationFrame(loopDraw); }
        rec.start(500);
        await v.play();
        timer = setInterval(() => {
          if (v.currentTime >= clip.fim - 0.15 || v.ended){
            clearInterval(timer); if (rec.state !== "inactive") rec.stop();
          }
        }, 150);
      } catch (e){ limpar(); reject(e); }
    };
  });
}
async function exportar(){
  const clips = DADOS.clips.filter(c => c.sel);
  if (!clips.length){ $("export-status").textContent = "Selecione ao menos um clip."; return; }
  if (!DADOS.temVideo){
    $("export-status").textContent = "Este conteúdo não tem trilha de vídeo — exporte copiando os ganchos/legendas ou converta um vídeo em MP4.";
    return;
  }
  if (!mimeSuportado()){ $("export-status").textContent = "Este navegador não suporta gravação de vídeo (MediaRecorder). Use Chrome ou Edge."; return; }
  $("btn-exportar").disabled = true;
  const formato = $("formato").value;
  const status = $("export-status");
  try {
    for (const c of clips){
      const marcar = (txt, cls) => { if (c._st){ c._st.textContent = txt; c._st.className = "status " + (cls || ""); } };
      try {
        marcar("⏳ gravando… (reproduzindo " + (c.fim - c.ini) + "s em tempo real)");
        const blob = await gravarClip(c, formato);
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = "clip-" + c.n + "-" + c.hook.replace(/[^\w\sà-úÀ-Ú]/g, "").trim().slice(0, 30).replace(/\s+/g, "-").toLowerCase() + ".webm";
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 10000);
        marcar("✓ baixado (" + Math.round(blob.size / 1024 / 1024 * 10) / 10 + " MB)", "ok");
      } catch (e){
        marcar("✗ " + (e.message || e), "erro");
      }
    }
    status.textContent = "Exportação concluída. Para MP4/H.264: ffmpeg -i clip.webm clip.mp4 (ou HandBrake).";
  } finally {
    $("btn-exportar").disabled = false;
  }
}

// ---------- fluxo principal ----------
async function nucleo(pcm, durTotal, baseProg){
  DADOS.energia = perfilEnergia(pcm);
  const chunks = await transcrever(pcm, durTotal);
  if (!chunks.length) throw new Error("Não foi possível transcrever (áudio sem fala clara?).");
  DADOS.chunks = chunks;
  prog(78, "Escolhendo os melhores momentos…");
  DADOS.clips = encontrarMomentos(chunks, DADOS.energia, +$("qtd").value, durTotal);
  if (!DADOS.clips.length) throw new Error("Nenhum momento encontrado — tente outro vídeo.");
  prog(100, "Pronto!", DADOS.clips.length + " clips encontrados. Ajuste, veja a prévia e exporte.");
  return chunks;
}

async function analisarLink(){
  const url = $("url").value.trim();
  const id = ytId(url);
  if (!id){ alert("Cole um link válido do YouTube (watch, youtu.be, shorts ou live)."); return; }
  $("btn-analisar").disabled = true;
  $("s-res").hidden = true;
  try {
    DADOS.modo = "link"; DADOS.arquivo = null;
    prog(2, "Buscando vídeo…", "Consultando formatos disponíveis no YouTube.");
    const info = await fetchJson(API + "?mode=info&url=" + encodeURIComponent(url));
    // Limite artificial de 1h removido — o processamento agora é fatiado em blocos de 10 min.
    DADOS.info = info;
    prog(5, "Iniciando download do áudio…", info.title);
    const ab = await baixarAudioBlocos(url);
    prog(14, "Decodificando áudio…");
    const pcm = await paraPCM16k(ab);
    const durReal = Math.max(info.duration || 0, Math.round(pcm.length / 16000));
    DADOS.info.duration = durReal;
    const chunks = await nucleo(pcm, durReal, 14);

    $("v-thumb").hidden = false;
    $("v-thumb-ph").hidden = true;
    $("v-thumb").src = info.thumb;
    $("v-titulo").textContent = info.title;
    $("v-meta").textContent = fmtT(durReal) + " · " + chunks.length + " blocos transcritos" +
      (info.ok360 ? "" : " · (sem proxy de vídeo: só preview)");
    $("export-status").textContent = "";
    $("s-res").hidden = false;
    DADOS.temVideo = !!info.ok360;
    DADOS.videoUrl = info.ok360 ? API + "?mode=video&url=" + encodeURIComponent(url) : null;
    renderClips(); desenharTimeline();
    if (!info.ok360)
      $("export-status").textContent = "Aviso: este vídeo não tem formato progressivo acessível — o preview continua funcionando.";
  } catch (e){
    prog(0, "Erro", e.message || String(e));
    alert(e.message || e);
  }
  $("btn-analisar").disabled = false;
}

async function analisarArquivo(){
  const f = DADOS.arquivo;
  if (!f){ alert("Escolha um arquivo primeiro."); return; }
  $("btn-analisar-arq").disabled = true;
  $("s-res").hidden = true;
  try {
    DADOS.modo = "arquivo";
    prog(2, "Lendo arquivo local…", f.name);
    const ab = await f.arrayBuffer();
    prog(6, "Decodificando áudio…");
    const pcm = await paraPCM16k(ab);
    const durTotal = Math.round(pcm.length / 16000);
    if (durTotal < 5) throw new Error("Áudio muito curto (mínimo de ~5s) para encontrar momentos.");
    const isAudioOnly = f.type.startsWith("audio/") || /\.(mp3|wav|ogg|flac|m4a)$/i.test(f.name);
    DADOS.info = { title: f.name, duration: durTotal, thumb: "" };
    const chunks = await nucleo(pcm, durTotal, 14);

    $("v-thumb").hidden = true;
    $("v-thumb-ph").hidden = false;
    $("v-titulo").textContent = f.name;
    $("v-meta").textContent = fmtT(durTotal) + " · " + chunks.length + " blocos transcritos" +
      (isAudioOnly ? " · arquivo de áudio (sem exportação de vídeo)" : " · processado 100% localmente");
    $("export-status").textContent = "";
    $("s-res").hidden = false;
    DADOS.temVideo = !isAudioOnly;
    if (DADOS.videoUrl && DADOS.modo === "arquivo") { try { URL.revokeObjectURL(DADOS.videoUrl); } catch(e){} }
    DADOS.videoUrl = URL.createObjectURL(f);
    renderClips(); desenharTimeline();
    if (isAudioOnly)
      $("export-status").textContent = "Arquivo de áudio: momentos e legendas gerados, mas a exportação de vídeo fica desativada (não há imagem para renderizar).";
  } catch (e){
    prog(0, "Erro", e.message || String(e));
    alert(e.message || e);
  }
  $("btn-analisar-arq").disabled = false;
}

$("btn-analisar").onclick = analisarLink;
$("btn-analisar-arq").onclick = analisarArquivo;
$("btn-exportar").onclick = exportar;
$("url").addEventListener("keydown", (e) => { if (e.key === "Enter") analisarLink(); });
$("formato").onchange = () => { if (DADOS.clips.length) desenharTimeline(); };
window.addEventListener("resize", () => { if (DADOS.energia.length) desenharTimeline(); });
