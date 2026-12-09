# Agents Wrapped

Retrospectiva anual interativa estilo Spotify Wrapped que unifica seus históricos locais de **OpenBot**, **Hermes**, **Claude Code**, **Codex** e **Gemini / Antigravity** em uma única história HTML autossuficiente + card 1080×1920 para compartilhar.

Baseado no fork MIT de [`nateherkai/claude-wrapped`](https://github.com/nateherkai/claude-wrapped), reescrito para múltiplos agentes, PT-BR, zero dependências externas e sem marca de terceiros.

## Requisitos

- **Node.js 22+** (usa `node:sqlite` nativo em modo somente leitura — não precisa de `npm install`).

## Uso

```bash
node scripts/wrapped.mjs
```

Opções:

```bash
node scripts/wrapped.mjs \
  --year 2026 \
  --name Rafael \
  --sources all \
  --out ~/agents-wrapped \
  --no-open
```

- `--sources`: `all` ou combinação separada por vírgula (`openbot,hermes,claude,codex,gemini`).
- `--chat <export.zip>`: inclui também um export do claude.ai.
- Saída gerada: `agents-wrapped-<ano>.html` (autossuficiente) e `agents-wrapped-<ano>.json`.

## Fontes lidas (somente leitura)

| Fonte | Origem local | Deduplicação |
| --- | --- | --- |
| OpenBot | `~/.config/OpenBot/openbot.db` | Fonte primária para sessões orquestradas |
| Hermes | `~/.hermes/state.db` | Ignora sessões `acp` já registradas no OpenBot |
| Claude Code | `~/.claude/projects/**/*.jsonl`, `history.jsonl` | Ignora sessões via OpenBot (coleta só ferramentas/linguagens) |
| Codex | `~/.codex/{sessions,archived_sessions}/**/*.jsonl` | Ignora sessões via OpenBot (coleta só ferramentas/linguagens) |
| Gemini | `~/.gemini/{antigravity-cli,antigravity-acp}/brain/**` | Ignora sessões ACP/subagentes via OpenBot (coleta só ferramentas/linguagens) |

## Licença

MIT.
