// Agents Wrapped: shared aggregation, text scoring (PT-BR + EN), model normalization,
// and pricing across Claude Code, Codex, Gemini/Antigravity, Hermes, and OpenBot.
import path from 'node:path';

export const GAP_CAP_MS = 10 * 60 * 1000; // idle gaps > 10 min do not count as active time

export const SOURCE_META = {
  openbot: { key: 'openbot', name: 'OpenBot', color: '#C8F43A', fg: '#161412' },
  hermes:  { key: 'hermes',  name: 'Hermes',  color: '#6C4BFF', fg: '#FFF8EE' },
  claude:  { key: 'claude',  name: 'Claude Code', color: '#E2653A', fg: '#161412' },
  codex:   { key: 'codex',   name: 'Codex',   color: '#10A37F', fg: '#FFF8EE' },
  gemini:  { key: 'gemini',  name: 'Gemini',  color: '#55C6F5', fg: '#161412' },
};

export const LANGS = {
  ts: 'TypeScript', tsx: 'TypeScript', js: 'JavaScript', jsx: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript',
  py: 'Python', ipynb: 'Python', rb: 'Ruby', go: 'Go', rs: 'Rust', java: 'Java', kt: 'Kotlin', swift: 'Swift',
  c: 'C', h: 'C', cpp: 'C++', cc: 'C++', hpp: 'C++', cs: 'C#', php: 'PHP', scala: 'Scala', dart: 'Dart',
  lua: 'Lua', r: 'R', jl: 'Julia', ex: 'Elixir', exs: 'Elixir', sol: 'Solidity', zig: 'Zig', vue: 'Vue', svelte: 'Svelte',
  html: 'HTML', htm: 'HTML', css: 'CSS', scss: 'CSS', sass: 'CSS', less: 'CSS',
  md: 'Markdown', mdx: 'Markdown', txt: 'Plain text', rst: 'Plain text',
  json: 'JSON', jsonl: 'JSON', yaml: 'YAML', yml: 'YAML', toml: 'TOML', xml: 'XML', csv: 'CSV', tsv: 'CSV',
  sql: 'SQL', sh: 'Shell', bash: 'Shell', zsh: 'Shell', ps1: 'PowerShell', bat: 'Shell', dockerfile: 'Docker',
  svg: 'SVG', tf: 'Terraform', prisma: 'Prisma', graphql: 'GraphQL', gql: 'GraphQL',
};

export const CATEGORIES = [
  ['Apps & Frontend', /\b(build|app|website|site|landing|component|frontend|front-end|react|next\.?js|ui|page|feature|implement|dashboard|prototype|mvp|extension|tela|página|pagina|interface|criar app|construir)\b/gi],
  ['Caça a Bugs', /\b(bug|bugs|error|errors|fix|fixing|broken|crash|crashing|failing|fails|doesn'?t work|not working|issue|traceback|exception|stack trace|debug|erro|erros|corrig|quebr|falh|não funciona|nao funciona|consert)\b/gi],
  ['Automações & Agentes', /\b(automate|automation|workflow|n8n|zapier|make\.com|agent|agents|cron|schedule|webhook|integration|mcp|pipeline|bot|scrape|skill|skills|openbot|hermes|agente|agentes|automação|automacao|rotina|fluxo)\b/gi],
  ['Escrita & Conteúdo', /\b(write|writing|rewrite|script|post|linkedin|email|copy|blog|article|caption|newsletter|youtube|outline|tweet|thread|hook|title|proposal|escrev|texto|artigo|proposta|roteiro|conteúdo|conteudo|mensagem)\b/gi],
  ['Dados & Análise', /\b(data|analy[sz]e|analysis|csv|spreadsheet|sheet|excel|chart|report|metrics|sql|database|numbers|stats|forecast|dados|análise|analise|planilha|relatório|relatorio|métricas|metricas|banco)\b/gi],
  ['Pesquisa & Estudo', /\b(research|explain|what is|how does|how do|learn|compare|summari[sz]e|understand|teach|why does|find out|pesquis|explic|como funciona|compar|resum|entend|estud|investig)\b/gi],
  ['Design & Mídia', /\b(design|logo|thumbnail|image|images|video|animation|animate|color|font|style|brand|branding|figma|render|photo|music|vídeo|imagem|animação|animacao|paleta|layout|identidade|motion)\b/gi],
  ['DevOps & Infra', /\b(deploy|deployment|install|setup|set up|config|configure|server|docker|podman|git|github|vercel|netlify|env|ssh|vps|aws|domain|dns|ci|servidor|instalar|configurar|infra|traefik|nginx|linux)\b/gi],
  ['Refatoração & Organização', /\b(refactor|clean ?up|organi[sz]e|rename|simplify|restructure|migrate|migration|tidy|refator|limp|organiz|migr|reestrutur|simplific)\b/gi],
  ['Testes & Auditoria', /\b(test|tests|testing|review|audit|verify|check|qa|lint|coverage|testa|teste|revis|audit|verific|validar|valida|confer)\b/gi],
];

export function categorize(text) {
  if (!text) return 'Outros';
  const t = text.toLowerCase();
  let cat = null, best = 0;
  for (const [name, re] of CATEGORIES) {
    re.lastIndex = 0;
    const m = t.match(re);
    if (m && m.length > best) { best = m.length; cat = name; }
  }
  return cat || 'Outros';
}

export const pad = n => (n < 10 ? '0' + n : '' + n);
export const dayKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const inc = (o, k, n = 1) => { if (k) o[k] = (o[k] || 0) + n; };

export function wordCount(s) {
  let n = 0, inWord = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const ws = c === 32 || c === 10 || c === 9 || c === 13;
    if (!ws && !inWord) { n++; inWord = true; } else if (ws) inWord = false;
  }
  return n;
}

export function newAgg() {
  return {
    files: 0, bytes: 0, subagentFiles: 0,
    models: {},               // model -> { msgs, input, output, cacheRead, cacheWrite, explicitUsd }
    sources: {},              // sourceKey -> { sessions, prompts, replies, minutes, tokens, usd, files }
    tools: {}, skills: {}, slash: {}, mcp: {}, agentTypes: {}, langs: {},
    hours: new Array(24).fill(0), weekdays: new Array(7).fill(0),
    days: {},                 // YYYY-MM-DD -> { prompts, msgs, minutes, tokens, sessions }
    sessions: [],
    prompts: 0, promptWords: 0, slashPrompts: 0,
    please: 0, thanks: 0, sorry: 0, swears: 0, pushback: 0, allCaps: 0, questions: 0, wow: 0,
    interrupts: 0, absolutelyRight: 0, greatQuestion: 0, aiWords: 0, assistantTurns: 0,
    gitCommits: 0, gitPushes: 0, webSearches: 0, webFetches: 0, subagentsSpawned: 0, todoUpdates: 0,
    linesWritten: 0, filesTouched: 0,
    entrypoints: {}, versions: {},
    firstPrompt: null, longestPrompt: null,
  };
}

export function touchSource(A, key) {
  return (A.sources[key] ||= { sessions: 0, prompts: 0, replies: 0, minutes: 0, tokens: 0, usd: 0, files: 0 });
}

export function markMinuteRange(minuteMap, yearStart, from, to) {
  const a = Math.max(0, Math.floor((from - yearStart) / 60000));
  const b = Math.min(minuteMap.length - 1, Math.floor((to - yearStart) / 60000));
  for (let i = a; i <= b; i++) minuteMap[i] = 1;
}

// Strips OpenBot/ACP/system wrappers so only real human text is scored or quoted.
export function stripSystemWrappers(text) {
  if (!text || typeof text !== 'string') return '';
  let s = text;
  const blocks = [
    /<openbot-developer-instructions>[\s\S]*?<\/openbot-developer-instructions>/gi,
    /<openbot_saved_memories>[\s\S]*?<\/openbot_saved_memories>/gi,
    /<openbot_saved_memories_update>[\s\S]*?<\/openbot_saved_memories_update>/gi,
    /<openbot_section_teammates>[\s\S]*?<\/openbot_section_teammates>/gi,
    /<openbot_saved_logins>[\s\S]*?<\/openbot_saved_logins>/gi,
    /<openbot_session_reload>[\s\S]*?<\/openbot_session_reload>/gi,
    /<system-reminder>[\s\S]*?<\/system-reminder>/gi,
    /<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi,
    /<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi,
    /<environment_context>[\s\S]*?<\/environment_context>/gi,
    /<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi,
  ];
  for (const re of blocks) s = s.replace(re, ' ');
  s = s.replace(/<\/?USER_REQUEST>/gi, ' ').trim();
  return s;
}

export function isBoilerplatePrompt(text) {
  if (!text) return true;
  const t = text.trim();
  if (!t || t.length < 2) return true;
  if (/^(Your ongoing role is:|<local-command-|<command-name>|<task-notification>|\[Request interrupted|This session is being continued|Base directory for this skill:|# AGENTS\.md instructions)/i.test(t)) return true;
  return false;
}

export function scorePrompt(A, prompt) {
  const words = wordCount(prompt);
  A.promptWords += words;
  const low = prompt.toLowerCase();
  if (/\b(please|pls|plz|por favor|pfv|pfvr)\b/.test(low)) A.please++;
  if (/\b(thank you|thanks|thx|ty|appreciate it|obrigad[oa]|valeu|vlw|tmj)\b/.test(low)) A.thanks++;
  if (/\b(sorry|my bad|apologies|desculp\w*|foi mal)\b/.test(low)) A.sorry++;
  if (/\b(wtf|wth|ffs|fuck\w*|shit\w*|damn\w*|goddamn|ugh+|bruh|caralho|porra|merda|puta|cacete|pqp)\b/.test(low)) A.swears++;
  if (/\b(that'?s wrong|still (not|broken|doesn'?t|isn'?t)|not what i (asked|wanted)|doesn'?t work|try again|you broke|nope|t[aá] errado|est[aá] errado|ainda n[aã]o|n[aã]o funcion\w*|quebrou|tenta de novo)\b/.test(low)) A.pushback++;
  if (/\b(wow|awesome|amazing|brilliant|nailed it|perfect|love it|perfeito|sensacional|incr[ií]vel|genial|show de bola|mandou bem|top demais)\b/.test(low)) A.wow++;
  if (prompt.includes('?')) A.questions++;
  const letters = prompt.replace(/[^a-zA-ZÀ-ÿ]/g, '');
  if (letters.length >= 12 && letters === letters.toUpperCase()) A.allCaps++;
  return words;
}

export function scoreReply(A, text) {
  A.aiWords += wordCount(text);
  const low = text.toLowerCase();
  if (/you'?re absolutely right|voc[eê] tem (toda )?raz[aã]o|faz total sentido/.test(low)) A.absolutelyRight++;
  if (/great question|excellent question|[oó]tima pergunta|excelente pergunta/.test(low)) A.greatQuestion++;
}

export function langFromPath(fp) {
  if (!fp || typeof fp !== 'string') return null;
  const base = path.basename(fp).toLowerCase();
  if (base === 'dockerfile') return 'Docker';
  const ext = base.includes('.') ? base.split('.').pop() : '';
  return LANGS[ext] || null;
}

export function cleanProjectName(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let p = raw.trim().replace(/^file:\/\//i, '');
  try { p = decodeURIComponent(p); } catch {}
  p = p.replace(/[\\/]+$/, '');
  if (!p) return null;
  // Worktrees live under <repo>/.claude/worktrees/<name>; credit the repo.
  p = p.split(/[\\/]\.claude[\\/]worktrees[\\/]/)[0];
  // Ignore generic home or OpenBot agent workspace dirs as "projects"
  if (/\/OpenBot\/Agents\/agent-[0-9a-f-]+$/i.test(p)) return 'OpenBot Agents';
  if (/\/OpenBot\/Shared$/i.test(p)) return 'OpenBot Shared';
  if (/\/\.hermes(\/|$)/i.test(p)) return 'Hermes Workspace';
  const base = path.basename(p).replace(/[-_][0-9a-f]{6,}$/i, '');
  if (!base || base === 'home' || base === 'rafalmuraro' || base === 'tmp' || base === 'scratch') return null;
  return base;
}

export function normalizeToolName(rawName, namespace = null) {
  if (!rawName || typeof rawName !== 'string') return null;
  const ns = namespace ? String(namespace).toLowerCase() : '';
  const n = rawName.trim();
  const low = n.toLowerCase();

  if (ns === 'openbot' || low.startsWith('mcp_openbot_') || low.startsWith('openbot.') || ['tool_call', 'tool_search', 'tool_describe', 'list_agents', 'send_message'].includes(low)) return 'OpenBot';
  if (ns === 'composio' || low.startsWith('mcp_composio_') || low.startsWith('mcp__')) return 'MCP';
  if (low.startsWith('mcp_')) return 'MCP';

  if (['bash', 'run_command', 'exec', 'exec_command', 'shell', 'terminal', 'execute_code', 'write_stdin'].includes(low)) return 'Terminal';
  if (['read', 'read_file', 'view_file', 'cat', 'read_resource'].includes(low)) return 'Read';
  if (['edit', 'edit_file', 'multi_edit', 'replace_file_content', 'apply_patch', 'patch'].includes(low)) return 'Edit';
  if (['write', 'write_file', 'write_to_file', 'create_file'].includes(low)) return 'Write';
  if (['grep', 'grep_search', 'ripgrep', 'find_by_name', 'glob', 'list_dir', 'search_files'].includes(low)) return 'Search';
  if (['websearch', 'web_search', 'search_web', 'tavily_search'].includes(low)) return 'WebSearch';
  if (['webfetch', 'web_fetch', 'web_extract', 'read_url_content', 'fetch_url'].includes(low)) return 'WebFetch';
  if (['task', 'agent', 'invoke_subagent', 'delegate_task', 'spawn_agent', 'swarm'].includes(low)) return 'Subagents';
  if (['skill', 'skills_load', 'use_skill', 'skill_view', 'skills_list', 'load_skill'].includes(low)) return 'Skill';
  if (['todowrite', 'update_steps', 'todo'].includes(low)) return 'Plan/Todo';
  if (low.includes('browser') || low.includes('playwright')) return 'Browser';
  return n;
}

const cap = s => (s ? s.charAt(0).toUpperCase() + s.slice(1) : '');

export function prettyModel(rawId) {
  if (!rawId || typeof rawId !== 'string') return { vendor: 'other', family: 'other', ver: 0, name: 'Desconhecido' };
  let id = rawId.trim();
  // Strip provider prefixes like "openai-codex:", "anthropic/", "google/"
  id = id.replace(/^(openai-codex|openai|anthropic|google|openrouter|antigravity)[:/]/i, '');
  // Strip date suffixes and context window tags like -900k or [1m]
  const clean = id.replace(/-\d{8}$/, '').replace(/\[.*\]$/, '').replace(/-(900k|1m|200k|high|medium|low)$/i, '');

  // Claude models
  let m = clean.replace(/^claude-/, '').match(/^(opus|sonnet|haiku|fable|mythos)-(\d+)(?:[.-](\d{1,2}))?(?:-|$)/i);
  if (m) {
    const fam = m[1].toLowerCase();
    return { vendor: 'anthropic', family: fam, ver: Number(m[2] + '.' + (m[3] || 0)), name: `Claude ${cap(fam)} ${m[2]}${m[3] ? '.' + m[3] : ''}` };
  }
  m = clean.replace(/^claude-/, '').match(/^(\d+)(?:[.-](\d))?-(opus|sonnet|haiku)/i);
  if (m) {
    const fam = m[3].toLowerCase();
    return { vendor: 'anthropic', family: fam, ver: Number(m[1] + '.' + (m[2] || 0)), name: `Claude ${cap(fam)} ${m[1]}${m[2] ? '.' + m[2] : ''}` };
  }

  // OpenAI / Codex GPT models (e.g. gpt-6.2-sol, gpt-6.1-terra, gpt-5.4, o3, o4-mini)
  m = clean.match(/^gpt-(\d+(?:\.\d+)?)(?:-([a-z0-9]+))?/i);
  if (m) {
    const ver = Number(m[1]);
    const tier = m[2] ? cap(m[2].toLowerCase()) : '';
    const fam = tier ? `gpt-${tier.toLowerCase()}` : 'gpt';
    return { vendor: 'openai', family: fam, ver, name: `GPT-${m[1]}${tier ? ' ' + tier : ''}` };
  }
  if (/^o[134](?:-mini|-pro)?$/i.test(clean)) {
    return { vendor: 'openai', family: 'o-series', ver: 3, name: clean.toUpperCase() };
  }

  // Google Gemini / Antigravity models (e.g. gemini-4-neon, gemini-4-hydrogen, gemini-3.8-flash, gemini-2.5-pro)
  if (/^gemini-antigravity$/i.test(clean)) {
    return { vendor: 'google', family: 'gemini-pro', ver: 3.5, name: 'Gemini (Antigravity)' };
  }
  m = clean.match(/^gemini-(\d+(?:\.\d+)?)(?:-([a-z0-9]+))?/i);
  if (m) {
    const ver = Number(m[1]);
    const tier = m[2] ? cap(m[2].toLowerCase()) : '';
    const fam = /flash|lite|luna/i.test(tier) ? 'gemini-flash' : 'gemini-pro';
    return { vendor: 'google', family: fam, ver, name: `Gemini ${m[1]}${tier ? ' ' + tier : ''}` };
  }

  return { vendor: 'other', family: 'other', ver: 0, name: clean };
}

// Estimated USD per 1M tokens: [input, output, cacheRead]
export function pricePerMillion(pm) {
  switch (pm.family) {
    case 'fable': case 'mythos': return pm.ver >= 5.2 ? [8, 40, 0.2] : [10, 50, 0.25];
    case 'opus': return pm.ver >= 5.5 ? [4, 20, 0.2] : pm.ver >= 4.5 ? [5, 25, 0.5] : [15, 75, 1.5];
    case 'sonnet': return pm.ver >= 5 ? [2, 10, 0.15] : [3, 15, 0.3];
    case 'haiku': return pm.ver >= 5.5 ? [0.1, 0.5, 0.01] : [0.8, 4, 0.08];
    case 'gpt-sol': case 'gpt-astra': return [2.5, 10, 0.25];
    case 'gpt-terra': case 'gpt-luna': case 'gpt-mini': case 'gpt-nano': return [0.4, 1.6, 0.04];
    case 'gpt': case 'o-series': return [2.5, 10, 0.25];
    case 'gemini-flash': return [0.15, 0.6, 0.03];
    case 'gemini-pro': return [1.25, 10, 0.125];
    default: return [1.5, 6, 0.15];
  }
}

export function estimateTokenUsd(modelId, input, output, cacheRead, cacheWrite) {
  const pm = prettyModel(modelId);
  const [pi, po, pr] = pricePerMillion(pm);
  return (input * pi + output * po + cacheRead * pr + cacheWrite * pi * 1.25) / 1e6;
}

export function mergeAgg(acc, p) {
  for (const [k, v] of Object.entries(p)) {
    if (typeof v === 'number') acc[k] = (acc[k] || 0) + v;
    else if (Array.isArray(v) && k === 'sessions') acc[k] = (acc[k] || []).concat(v);
    else if (Array.isArray(v)) acc[k] = (acc[k] || new Array(v.length).fill(0)).map((x, i) => x + v[i]);
    else if (k === 'firstPrompt') { if (v && (!acc[k] || v.ts < acc[k].ts)) acc[k] = v; }
    else if (k === 'longestPrompt') { if (v && (!acc[k] || v.words > acc[k].words)) acc[k] = v; }
    else if (v && typeof v === 'object') {
      acc[k] ||= {};
      for (const [kk, vv] of Object.entries(v)) {
        if (typeof vv === 'number') acc[k][kk] = (acc[k][kk] || 0) + vv;
        else if (vv && typeof vv === 'object') {
          const t = (acc[k][kk] ||= {});
          for (const [a, b] of Object.entries(vv)) {
            if (typeof b === 'number') t[a] = (t[a] || 0) + b;
            else if (b && !t[a]) t[a] = b;
          }
        }
      }
    }
  }
  return acc;
}
