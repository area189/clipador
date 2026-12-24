# Clipador IA (Área 189) — v0.3 (desbloqueado e corrigido)

Cole o link de um vídeo/live (com replay disponível) do YouTube **ou envie um arquivo** do seu computador
e receba os melhores momentos em 9:16 ou 16:9, com gancho e legendas, prontos para exportar em `.webm`.

## Como rodar (recomendado: servidor local, sem as travas da Vercel)

O script `rodar_local.py` (de propósito NÃO se chama `server.py`, para a Vercel não tentar usá-lo como entrypoint) usa Python puro + `yt-dlp`, sem limite de 4,5 MB por resposta nem de 60 segundos:

```bash
pip install -r requirements.txt
python3 rodar_local.py
```

Abra **http://localhost:8000** no **Chrome ou Edge** (necessários para MediaRecorder na exportação).

### Se o YouTube pedir "Sign in to confirm you're not a bot" (anti-bot)

IPs de nuvem (Vercel, AWS etc.) e às vezes redes compartilhadas sofrem esse bloqueio do YouTube. Soluções:

1. **Rodar via `python3 rodar_local.py`** no seu computador (IP residencial costuma passar direto).
2. Exportar seus cookies do YouTube (extensão "Get cookies.txt LOCALLY" no Chrome, estando logado no YouTube)
   e salvar o arquivo como **`cookies.txt` na raiz deste projeto** (já está no `.gitignore` — não suba para o GitHub).
3. Na Vercel: cadastrar o conteúdo de `cookies.txt` na variável de ambiente **`YOUTUBE_COOKIES`** (Settings → Environment Variables).
4. Opcional: variável `YOUTUBE_PLAYER_CLIENT` (ex.: `android,web`) para mudar o cliente usado pelo yt-dlp.

## O que estava bloqueando e foi corrigido

- **Desvio do site inteiro para o Python**: `pyproject.toml` tinha `[tool.vercel] entrypoint`, fazendo a função
  serverless servir HTML/JS/CSS e derrubando rotas estáticas. Removido; a Vercel volta a servir os arquivos estáticos pela CDN.
- **Teto de resposta de ~4,5 MB da Vercel**: o proxy antigo tentava despejar o áudio/vídeo inteiro de uma vez e a
  requisição morria. Agora o proxy sempre responde blocos de **até 4 MiB com `206 Partial Content`** e o navegador
  baixa o áudio em **4 conexões paralelas** (barras de progresso em MB reais). O `<video>` também recebe `Content-Type`
  correto de mídia para tocar e dar seek.
- **Limite artificial de 1h nos links e de 2 GB nos arquivos**: removidos. A transcrição agora roda em **segmentos
  de 10 minutos**, mantendo a memória sob controle em vídeos longos (o limite real passa a ser a RAM do navegador).
- **Whisper não transcrevia por callback (bug da v0.2)**: no `transformers.js` 2.17, `chunk_callback` recebe **tokens crus**
  (`{tokens, stride}`), não objetos `{text}`. O código tentava ler `c.text` do callback e nunca coletava nada.
  Agora os textos e timestamps vêm de `saida.chunks` (que tem timestamps corretos) e o `chunk_callback` é usado
  só para contar as janelas processadas — dando **progresso real** de 26% a 76%.
- **Momentos perto do fim descartados**: antes `if (fim > durTotal) continue` jogava fora os trechos do final do vídeo.
  Corrigido com ajuste de janela e `fim = min(durTotal, ...)`. A regra anti-sobreposição exigia 20s de margem extra,
  impedindo achar a quantidade pedida em vídeos curtos — agora usa apenas sobreposição real de conteúdo (e completa a cota).
- **Seek/preview e faixas de início/fim**: slider de início/fim não atualizava a prévia e podia cruzar os limites.
  Corrigido, com escape de HTML nos textos (evita quebrar o card com aspas/`<`).
- **Exportação travando para sempre**: adicionado guarda contra `seeked` duplo, timeout de carregamento e reabilitação
  garantida do botão em `finally`.

## Deploy na Vercel (opcional)

1. Suba os arquivos para um repositório GitHub (sem `cookies.txt`) e importe na Vercel.
2. Se o YouTube bloquear o IP da Vercel com anti-bot, configure `YOUTUBE_COOKIES` — ou prefira o `server.py` local,
   que é mais rápido e não tem teto de download/timeout.

## Limitações naturais (não são bloqueios do código)

- Exportação em `.webm` (VP8/VP9 + Opus), gravada em tempo real pelo navegador. Para MP4:
  `ffmpeg -i clip.webm clip.mp4`.
- A qualidade da imagem exportada de links segue o formato progressivo (até 360p) acessível sem mesclagem ffmpeg no servidor.
- MKV com áudio AC3/EAC3 pode não ser decodificado pelo Chrome; nesses casos converta antes:
  `ffmpeg -i entrada.mkv -c:v copy -c:a aac saida.mp4`.

## Nota sobre deploy na Vercel (correção do erro PYTHON_ENTRYPOINT_NOT_FOUND)

A Vercel procura `server.py` na raiz automaticamente. Por isso o script local foi renomeado para
`rodar_local.py` e o `pyproject.toml` declara explicitamente:

```toml
[tool.vercel]
entrypoint = "api.download:handler"
```

Além disso, `api/download.py` também entrega `index.html`, `css/` e `js/` se a requisição passar pela função,
evitando página em branco em qualquer modo de roteamento da Vercel.


## Novidades profissionais da v0.4

- **Legendas sincronizadas pelo tempo real do Whisper**: em vez de dividir o tempo igualmente entre frases, mostra o texto correspondente ao instante exato do trecho (`timestamp` do segmento). Se você editar manualmente no card, o modo manual passa a valer.
- **Sem corte de palavras no vídeo**: fonte auto-ajustável (`ajustarTexto`) e quebra de linha inteligente — nada de `slice(0, 3)` escondendo o final da frase.
- **Presets de estilo de legenda**: Clássico amarelo, Caixa preta estilo creator (pílula preta arredondada + texto branco), Neon verde e Minimalista branco.
- **Modo de enquadramento**: *Corte vertical direto* com slider individual de posição (0–100% para posicionar o rosto) ou *Fundo desfocado* (borrão da cena ao fundo + vídeo 16:9 inteiro sem cortar nada).
- **Whisper Tiny ou Base**: opção `whisper-base` (~145 MB) para legendas mais precisas em PT-BR.
- **Duração alvo configurável** (~20s, ~30s, ~45s, ~60s) e **palavras-chave do nicho** com peso extra no score (score exibido de 0 a 100).
- **Qualidade 720p (4 Mbps) ou Full HD 1080p (8 Mbps)** e **exportação em MP4 quando o Chrome suporta** (cai automaticamente para WebM caso contrário).
- **Exportação individual por card** + botão **Exportar este clip**, sem precisar rodar a fila inteira.
- **Exportação `.SRT` real** (individual ou em lote para os selecionados), com timestamps ajustados ao início de cada clip — pronta para importar no **CapCut, Premiere ou DaVinci Resolve**.
