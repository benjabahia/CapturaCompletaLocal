# Captura Completa Local

Extensão para Chrome (Manifest V3) que captura **a página inteira**, do topo ao fim, e exporta em **PNG** ou **PDF multipáginas** com nome automático. Tudo acontece no seu navegador: sem servidor, sem telemetria, sem bibliotecas de terceiros.

- Um clique no ícone captura a aba ativa.
- Headers fixos aparecem uma só vez; elementos `sticky` ficam na posição natural.
- O visualizador próprio mostra a prévia e duas ações: **PNG** (copiar com `Ctrl+C` ou baixar) e **PDF** (A4, várias páginas, download automático).
- O nome do arquivo vem do título da página: `titulo-da-pagina-2026-12-21.png`.

---

## Estrutura

```
CapturaCompletaLocal/
├── manifest.json      # MV3, permissões mínimas, CSP restrita
├── background.js      # service worker: orquestra a rolagem e as capturas
├── content.js         # injetado só após o clique: mede, rola, oculta fixed
├── viewer.html        # visualizador (aba própria da extensão)
├── viewer.js          # monta o canvas, exporta PNG/PDF
├── viewer.css
├── lib/
│   ├── db.js          # IndexedDB local (quadros da captura como Blobs)
│   ├── filename.js    # slug(título || hostname) + YYYY-MM-DD
│   └── pdf.js         # gerador de PDF próprio (~150 linhas, JPEG/DCTDecode)
├── icons/             # gerados pelo build.py
├── build.py           # "compilador": ícones, validação, auditoria, .zip
└── README.md
```

## Arquitetura (Manifest V3)

```
clique no ícone
   │
   ▼
background.js (service worker)
   ├─ URL bloqueada? (chrome://, about:, Web Store…) ──► viewer com erro claro
   ├─ scripting.executeScript(content.js)              ◄─ só funciona graças ao activeTab
   ├─ prepare(): oculta barra de rolagem, sticky→relative, mede altura/viewport/DPR
   ├─ loop: scrollTo(y) → tabs.captureVisibleTab()     (≥ 550 ms entre chamadas)
   │        a partir da 2ª tela, elementos fixed ficam invisíveis
   ├─ restore(): devolve estilos e posição de rolagem originais
   └─ grava { meta, frames:[{y, Blob PNG}] } no IndexedDB → abre viewer.html?id=…
                                                              │
viewer.js ◄───────────────────────────────────────────────────┘
   ├─ createImageBitmap de cada quadro → <canvas> na escala real (DPR/zoom)
   ├─ PNG: canvas.toBlob → ClipboardItem (copiar) ou chrome.downloads (baixar)
   └─ PDF: fatia o canvas em páginas A4 (margem 10 mm, corte em linha "lisa"
           para não partir texto) → JPEG 92% → lib/pdf.js → chrome.downloads
```

**Decisões principais**

| Tema | Como foi resolvido |
|---|---|
| Limite de mensagens | Os quadros não trafegam por mensagem: vão como `Blob` para o IndexedDB e o visualizador lê de lá. Capturas expiram em 30 min (mantém no máximo 5). |
| Rate limit do `captureVisibleTab` | Intervalo mínimo de 550 ms e nova tentativa automática se o Chrome acusar `MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND`. |
| Headers fixos/sticky | `fixed` aparece só na 1ª tela. `sticky` vira `relative` com `top/left/… = auto`, ocupando o mesmo espaço sem repetir. |
| Lazy-load e rolagem infinita | Espera de dois frames + 150 ms por tela; a altura é medida de novo a cada passo; teto de 80 telas com aviso. |
| Páginas bloqueadas | `chrome://`, `about:`, Web Store e outras extensões: o visualizador abre com a explicação. PDF nativo ou página que recusa scripts: captura só a área visível, com aviso. |
| Canvas gigante | Se passar de 32 000 px ou 250 Mpx, a imagem é reduzida proporcionalmente e o visualizador avisa. |
| Troca de aba no meio | A captura para com mensagem clara (o `captureVisibleTab` pega sempre a aba visível). |
| PDF | Gerador próprio em `lib/pdf.js`: cada página A4 embute um JPEG direto (DCTDecode), sem recompressão nem dependências. |

## Compilador Python (`build.py`)

Requer Python 3.9+ e nada além da biblioteca padrão.

```powershell
python build.py            # gera ícones (se faltarem), valida, audita e cria dist\CapturaCompletaLocal-v1.0.0.zip
python build.py --check    # só valida o manifest e audita o código
python build.py --icons    # regenera os ícones
```

O que ele verifica:

1. `manifest_version` 3 e apenas as permissões `activeTab`, `scripting`, `downloads`, `storage`.
2. Ausência de `host_permissions`, `content_scripts` fixos e `externally_connectable`.
3. CSP sem `unsafe-eval` e sem origens remotas.
4. Nenhum `eval()`, `new Function()`, `setTimeout("string")`, script/import remoto, `XMLHttpRequest` ou `fetch` para `http(s)://`.
5. Todos os arquivos referenciados existem. Se algo falhar, o build para com a lista de problemas.

O `.zip` em `dist/` serve para publicar na Chrome Web Store. Para uso pessoal, basta carregar a pasta (abaixo).

## Como carregar no Chrome

1. Rode `python build.py` uma vez (os ícones já vêm no repositório, então isto é opcional).
2. Abra `chrome://extensions`.
3. Ative o **Modo do desenvolvedor** (canto superior direito).
4. Clique em **Carregar sem compactação** e escolha a pasta do projeto (a que contém `manifest.json`).
5. Fixe o ícone na barra, abra qualquer site e clique nele.

Para capturar arquivos `file://`, ative **Permitir acesso aos URLs de arquivo** nos detalhes da extensão.

Requer Chrome 121 ou mais novo.

## Auditoria de privacidade

| Item | Situação |
|---|---|
| Requisições de rede | **Nenhuma.** O código não chama `fetch`, `XMLHttpRequest`, `WebSocket` nem `sendBeacon`, e a CSP limita `connect-src` a `'self' data: blob:`. |
| Telemetria/analytics | Nenhuma. |
| Scripts remotos | Nenhum: `script-src 'self'` e todo o código está no pacote. |
| `eval` / `new Function` | Não usados (o `build.py` audita). |
| Acesso a sites | Só a aba em que você clicou, só naquele momento (`activeTab`). Não há `host_permissions` nem `<all_urls>`. |
| O que é lido da página | Título, hostname, URL, medidas de layout e as imagens da tela. Nenhum texto, formulário, cookie ou armazenamento do site. |
| Onde os dados ficam | IndexedDB da própria extensão, apagado automaticamente após 30 min (máx. 5 capturas). `chrome.storage.session` guarda apenas uma trava contra clique duplo. |
| Saída | Arquivos em `Downloads` e, se você pedir, a área de transferência. |

Permissões e por que existem:

- `activeTab`: acesso temporário à aba clicada, necessário para `captureVisibleTab` e para injetar o script.
- `scripting`: injeta `content.js` sob demanda (não há content script permanente).
- `downloads`: salva PNG/PDF em `Downloads` com o nome gerado.
- `storage`: `chrome.storage.session` para a trava de captura em andamento.

## Limitações conhecidas

- Páginas cuja rolagem acontece dentro de um contêiner interno (alguns webmails e apps SPA) rolam o contêiner, não a janela: a extensão captura a área visível e avisa.
- Animações e vídeos aparecem como estavam no instante de cada tela.
- A largura capturada é a do viewport; conteúdo com rolagem horizontal não é incluído.
