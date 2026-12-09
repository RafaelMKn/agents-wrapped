---
name: agents-wrapped
description: Gera uma retrospectiva interativa estilo Spotify Wrapped combinando o histórico local de Claude Code, Codex, Gemini (Antigravity), Hermes e OpenBot — sem duplicar sessões, 100% local e sem envio de dados. Use quando o usuário pedir "agents wrapped", "/agents-wrapped", "meu wrapped de agentes", "retrospectiva das IAs" ou um resumo anual unificado dos agentes locais.
argument-hint: [--year 2026] [--name Rafael] [--sources all|claude,codex,gemini,hermes,openbot] [--chat <export.zip>] [--out <dir>] [--no-open]
---

# Agents Wrapped

Gera uma página HTML autossuficiente estilo Spotify Wrapped (até 24 slides interativos, trilha sonora sintetizada via Web Audio e card 1080×1920 compartilhável em 4 cores) unificando o histórico local dos seus agentes de IA:

- **OpenBot** (`openbot.db`, modo somente leitura) — agentes, turnos, prompts, skills, rotinas e registros de uso.
- **Hermes** (`~/.hermes/state.db`, modo somente leitura) — sessões em desktop, CLI, subagentes, cron, Slack e WhatsApp.
- **Claude Code** (`~/.claude/projects/**/*.jsonl` + `history.jsonl`) — sessões avulsas e histórico complementar (+ export opcional do claude.ai via `--chat`).
- **Codex** (`~/.codex/sessions` e `~/.codex/archived_sessions`) — sessões avulsas, modelos e tokens.
- **Gemini / Antigravity** (`~/.gemini/antigravity-cli/brain` e `~/.gemini/antigravity-acp/brain`) — transcrições e metadados de workspace.

## Deduplicação automática

Sessões de Claude Code, Codex, Gemini ACP e Hermes iniciadas pelo OpenBot são identificadas pela tabela `projection_provider_sessions` do OpenBot. Elas são creditadas uma única vez ao OpenBot (preservando modelo, tokens e agente), enquanto os leitores dos provedores extraem apenas uso de ferramentas e linguagens — evitando contagem dupla de horas, prompts ou tokens.

## Como executar

1. Verifique que o Node 22+ está disponível (usa `node:sqlite` nativo, sem `npm install`):

   ```bash
   node --version
   ```

2. Execute o gerador apontando para a pasta desta skill:

   ```bash
   node "<pasta-da-skill>/scripts/wrapped.mjs" [--year 2026] [--name Rafael] [--sources all] [--no-open]
   ```

   Opções úteis:
   - `--sources claude,codex,gemini,hermes,openbot`: filtra fontes específicas (padrão `all`).
   - `--out <pasta>`: define o diretório de saída (padrão `~/agents-wrapped/`).
   - `--chat <export.zip>`: adiciona chats exportados do claude.ai.
   - `--no-open`: gera os arquivos sem abrir o navegador automaticamente.

3. Leia o JSON gerado ao lado do HTML (`agents-wrapped-<ano>.json`) e dê ao usuário um teaser curto (horas ativas, fontes combinadas, top modelo e personalidade) junto com o caminho do arquivo HTML.

## Privacidade

- Todos os bancos SQLite são abertos em modo somente leitura (`readOnly: true`).
- Nenhum arquivo de credenciais, token, `.env` ou cofre é lido.
- Nenhum dado sai da máquina. O HTML final carrega apenas fontes do Google Fonts ao ser aberto no navegador.
- A página completa exibe o primeiro prompt do ano e nomes de projetos; o card 1080×1920 compartilhável omite prompts e nomes de projetos.
