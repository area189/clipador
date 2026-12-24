# Clipador IA (Área 189) — v0.2

Cole o link de uma live/vídeo do YouTube **ou envie um arquivo** do seu computador
e receba automaticamente os melhores momentos em formato de clip vertical (9:16)
ou horizontal (16:9), com gancho e legendas automáticas, prontos para
Shorts / TikTok / Reels.

## Novidades da v0.2 (erros corrigidos)

- **Envio de arquivo**: MP4, WebM, MKV, MOV, MP3, WAV, M4A… até ~2 GB. Todo o
  processamento (transcrição, momentos, legendas e exportação) acontece
  localmente no navegador — nada sobe para a rede.
- **Erro corrigido**: callback de progresso do Whisper lia `x[0].progress`
  (sempre `undefined`); o correto em transformers.js é `output[1].progress[0]`.
  Agora a barra de progresso da transcrição funciona de verdade.
- **Erro corrigido**: `encontrarMomentos` calculava a duração ajustada do clip
  (`alvo`) mas gravava o `fim` antigo — clipes ficavam fora de sincronia com o
  score. Corrigido para usar `fim = ini + alvo`.
- **Erro corrigido**: proxy de vídeo (`api/download.py`) não repassava o header
  `Range`. Sem isso o `<video>` não conseguia dar seek e a exportação falhava.
  Agora repassa Range e responde `206/Content-Range`.
- **Erro corrigido**: vazamento de `AudioContext` na exportação (um contexto
  novo por clip, nunca fechado). Agora fecha ao terminar + `actx.resume()`
  dentro do gesto do usuário (política de autoplay).
- **Melhoria**: `chunk_callback` do Whisper libera memória chunk a chunk em
  vídeos longos; reamostragem PCM agora faz média em vez de decimação simples
  (menos aliasing); faixas de início/fim agora atualizam os limites uma da outra;
  seleção de idioma (PT/EN/ES/auto); perguntas entram como gancho; prévia local
  com media fragment `#t=ini,fim` e pausa automática no fim; tratamento de
  `BrokenPipeError` no proxy (seek cancela a conexão — é normal).

## Como funciona

| Etapa | Onde roda |
|---|---|
| Download do áudio/vídeo (yt-dlp) | Função serverless Python na Vercel (`api/download.py`) — apenas para links |
| Transcrição (Whisper) | No navegador, via transformers.js (Xenova) — sem custo de API |
| Detecção de momentos | No navegador: energia de áudio (RMS) + palavras-chave na transcrição |
| Preview | YouTube embutido (links) ou `<video>` local (arquivos) |
| Exportação | Canvas + MediaRecorder: crop 9:16/16:9, gancho e legendas queimados → .webm |

## Deploy na Vercel

1. Suba este projeto para um repositório GitHub (ou compacte e arraste em https://vercel.com/new).
2. A Vercel detecta `api/download.py` + `requirements.txt` automaticamente (runtime Python).
3. Pronto. Nenhuma variável de ambiente é necessária.

## Limitações

- Apenas vídeos públicos do YouTube, de preferência até 1h.
- Exportação em .webm (VP8/VP9) e em tempo real (um clip de 30s grava em 30s).
  Para MP4: `ffmpeg -i clip.webm clip.mp4` ou HandBrake.
- A qualidade da exportação segue o formato progressivo 360p do YouTube.
- Arquivos enviados: navegadores não decodificam todos os codecs (ex.: MKV com
  AC3 pode falhar no Chrome). Em caso de erro, converta para MP4/H.264+AAC antes.
- A transcrição usa whisper-tiny (multilíngue); o primeiro carregamento baixa
  ~75 MB e fica em cache do navegador.
- Baixar vídeos do YouTube pode violar os Termos de Serviço da plataforma.
  Use apenas com conteúdo próprio ou devidamente autorizado.

## Estrutura

```
index.html        interface (link ou arquivo)
css/style.css     tema escuro + abas e dropzone
js/app.js         fluxo completo (áudio → whisper → momentos → preview/export)
api/download.py   proxy yt-dlp (info / audio / video, com suporte a Range)
requirements.txt  yt-dlp
vercel.json       maxDuration da função + headers
```
