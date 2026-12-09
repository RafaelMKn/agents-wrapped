#!/usr/bin/env node
// Agents Wrapped: unifies local history from Claude Code, Codex, Gemini/Antigravity,
// Hermes, and OpenBot into a single Spotify Wrapped-style story page.
// 100% local, read-only on agent logs, zero npm dependencies (Node 22+ with node:sqlite).
//
//   node wrapped.mjs [--year 2026] [--name Rafael] [--sources all|claude,codex,gemini,hermes,openbot]
//                    [--chat <claude.ai export .zip>] [--out <dir>] [--no-open]
//
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync, spawn } from 'node:child_process';
import {
  SOURCE_META, dayKey, newAgg, mergeAgg, prettyModel, estimateTokenUsd,
} from './common.mjs';
import { scanOpenBot } from './openbot-reader.mjs';
import { scanClaude } from './claude-reader.mjs';
import { scanCodex } from './codex-reader.mjs';
import { scanGemini } from './gemini-reader.mjs';
import { scanHermes } from './hermes-reader.mjs';
import { scanChatExport } from './chat-export.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL = path.resolve(HERE, '..');

// ---------- args ----------
const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf('--' + name);
  return i === -1 ? def : (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true);
};
const YEAR = Number(arg('year', new Date().getFullYear()));
const OPEN = !argv.includes('--no-open');
const CHAT = (v => (v && v !== true ? String(v) : null))(arg('chat', null));
const OUT_DIR = path.resolve(String(arg('out', path.join(os.homedir(), 'agents-wrapped'))));
const ALL_SOURCES = ['openbot', 'hermes', 'claude', 'codex', 'gemini'];
const rawSources = String(arg('sources', 'all')).toLowerCase();
const enabledSources = new Set(
  rawSources === 'all' ? ALL_SOURCES : rawSources.split(',').map(s => s.trim()).filter(s => ALL_SOURCES.includes(s))
);
if (!enabledSources.size) {
  process.stderr.write(`Nenhuma fonte válida em --sources (${rawSources}). Use: all ou lista separada por vírgula de ${ALL_SOURCES.join(',')}.\n`);
  process.exit(2);
}

const log = (...a) => process.stderr.write(a.join(' ') + '\n');
const t0 = Date.now();
log(`Agents Wrapped ${YEAR} · fontes: ${[...enabledSources].join(', ')}`);

const A = newAgg();
const wall = new Uint8Array(367 * 1440);
const mergeWall = m => { for (let i = 0; i < wall.length; i++) wall[i] |= m[i]; };

let ownedIds = { claude: new Set(), codex: new Set(), antigravity: new Set(), hermes: new Set(), opencode: new Set() };
let openbotStats = null;
let hermesStats = null;
let chatStats = null;
let claudeExtraDays = 0;
let claudeFirstDay = null;
const activeFound = [];

// 1. OpenBot first (so we know which provider session IDs belong to OpenBot and avoid double-counting)
if (enabledSources.has('openbot')) {
  const t1 = Date.now();
  const r = scanOpenBot(YEAR);
  if (r.found) {
    ownedIds = r.ownedIds;
    openbotStats = r.stats;
    mergeAgg(A, r.agg);
    mergeWall(r.minuteMap);
    if (r.agg.sources.openbot?.prompts || r.agg.sources.openbot?.sessions) activeFound.push('openbot');
    log(`  openbot: ${r.stats.threads} threads, ${r.agg.prompts} prompts, ${r.stats.skillLoads} skill loads (${((Date.now() - t1) / 1000).toFixed(1)}s)`);
  } else {
    log('  openbot: banco não encontrado (pulado)');
  }
}

// 2. Hermes
if (enabledSources.has('hermes')) {
  const t1 = Date.now();
  const r = scanHermes(YEAR, ownedIds.hermes);
  if (r.found) {
    hermesStats = r.stats;
    mergeAgg(A, r.agg);
    mergeWall(r.minuteMap);
    if (r.agg.sources.hermes?.prompts || r.agg.sources.hermes?.sessions) activeFound.push('hermes');
    log(`  hermes: ${r.stats.totalSessions} sessões (${ownedIds.hermes.size} deduplicadas do OpenBot), ${r.agg.prompts} prompts (${((Date.now() - t1) / 1000).toFixed(1)}s)`);
  } else {
    log('  hermes: banco não encontrado (pulado)');
  }
}

// 3. Claude Code
if (enabledSources.has('claude')) {
  const t1 = Date.now();
  const r = scanClaude(YEAR, ownedIds.claude, enabledSources.has('openbot'));
  if (r.found) {
    claudeExtraDays = r.extraDays;
    claudeFirstDay = r.codeFirstDay;
    mergeAgg(A, r.agg);
    mergeWall(r.minuteMap);
    if (r.agg.sources.claude?.prompts || r.agg.sources.claude?.sessions) activeFound.push('claude');
    log(`  claude: ${r.agg.sources.claude?.sessions || 0} sessões avulsas (${ownedIds.claude.size} via OpenBot), ${r.agg.prompts} prompts (${((Date.now() - t1) / 1000).toFixed(1)}s)`);
  } else {
    log('  claude: pasta não encontrada (pulado)');
  }
}

// 4. Codex
if (enabledSources.has('codex')) {
  const t1 = Date.now();
  const r = scanCodex(YEAR, ownedIds.codex);
  if (r.found) {
    mergeAgg(A, r.agg);
    mergeWall(r.minuteMap);
    if (r.agg.sources.codex?.prompts || r.agg.sources.codex?.sessions) activeFound.push('codex');
    log(`  codex: ${r.agg.sources.codex?.sessions || 0} sessões avulsas (${ownedIds.codex.size} via OpenBot), ${r.agg.prompts} prompts (${((Date.now() - t1) / 1000).toFixed(1)}s)`);
  } else {
    log('  codex: pasta não encontrada (pulado)');
  }
}

// 5. Gemini / Antigravity
if (enabledSources.has('gemini')) {
  const t1 = Date.now();
  const r = scanGemini(YEAR, ownedIds.antigravity, enabledSources.has('openbot'));
  if (r.found) {
    mergeAgg(A, r.agg);
    mergeWall(r.minuteMap);
    if (r.agg.sources.gemini?.prompts || r.agg.sources.gemini?.sessions) activeFound.push('gemini');
    log(`  gemini: ${r.agg.sources.gemini?.sessions || 0} sessões avulsas (${ownedIds.antigravity.size} via OpenBot), ${r.agg.prompts} prompts (${((Date.now() - t1) / 1000).toFixed(1)}s)`);
  } else {
    log('  gemini: pasta não encontrada (pulado)');
  }
}

// 6. Optional claude.ai export
if (CHAT) {
  try {
    const r = scanChatExport(CHAT, YEAR);
    if (r.chat.conversations) {
      chatStats = r.chat;
      mergeAgg(A, r.agg);
      mergeWall(r.minuteMap);
      log(`  claude.ai export: ${r.chat.conversations} chats, ${r.chat.messages} msgs`);
    }
  } catch (e) {
    log(`  claude.ai export ignorado: ${e.message}`);
  }
}

if (!A.prompts && !A.assistantTurns) {
  log(`\nNenhum histórico encontrado para ${YEAR} nas fontes selecionadas.`);
  process.exit(2);
}

// ---------- models & value ----------
const modelRows = {};
let usd = 0, tokIn = 0, tokOut = 0, tokCR = 0, tokCW = 0;
for (const [id, m] of Object.entries(A.models)) {
  const pm = prettyModel(id);
  const calcUsd = estimateTokenUsd(id, m.input || 0, m.output || 0, m.cacheRead || 0, m.cacheWrite || 0);
  const cost = (m.explicitUsd && m.explicitUsd > 0) ? Math.max(m.explicitUsd, calcUsd * 0.25) : calcUsd;
  usd += cost;
  tokIn += m.input || 0; tokOut += m.output || 0; tokCR += m.cacheRead || 0; tokCW += m.cacheWrite || 0;
  const r = (modelRows[pm.name] ||= { name: pm.name, vendor: pm.vendor, family: pm.family, msgs: 0, tokens: 0, output: 0, usd: 0 });
  r.msgs += m.msgs || 0;
  r.tokens += (m.input || 0) + (m.output || 0) + (m.cacheRead || 0) + (m.cacheWrite || 0);
  r.output += m.output || 0;
  r.usd += cost;
}
const totalModelTokens = Object.values(modelRows).reduce((a, r) => a + r.tokens, 0) || 1;
const totalModelMsgs = Object.values(modelRows).reduce((a, r) => a + r.msgs, 0) || 1;
const models = Object.values(modelRows)
  .map(r => ({
    ...r,
    share: totalModelTokens > 1000 ? r.tokens / totalModelTokens : r.msgs / totalModelMsgs,
    usd: Math.round(r.usd),
  }))
  .sort((a, b) => b.share - a.share);

// ---------- sources breakdown ----------
const sourcesList = ALL_SOURCES
  .map(key => {
    const s = A.sources[key];
    if (!s || (!s.sessions && !s.prompts && !s.tokens)) return null;
    return {
      key,
      name: SOURCE_META[key].name,
      color: SOURCE_META[key].color,
      fg: SOURCE_META[key].fg,
      sessions: s.sessions || 0,
      prompts: s.prompts || 0,
      replies: s.replies || 0,
      hours: Math.round((s.minutes || 0) / 6) / 10,
      tokens: s.tokens || 0,
      usd: Math.round(s.usd || 0),
    };
  })
  .filter(Boolean)
  .sort((a, b) => (b.hours * 60 + b.prompts) - (a.hours * 60 + a.prompts));

const totalSourceScore = sourcesList.reduce((a, s) => a + (s.prompts + s.sessions), 0) || 1;
for (const s of sourcesList) s.share = (s.prompts + s.sessions) / totalSourceScore;

// ---------- days & streaks ----------
const activeDayKeys = Object.keys(A.days).filter(k => A.days[k].prompts || A.days[k].msgs).sort();
let longest = 0, cur = 0, prev = null, longestEnd = null;
for (const k of activeDayKeys) {
  const t = Date.parse(k + 'T00:00:00Z');
  cur = prev !== null && t - prev === 864e5 ? cur + 1 : 1;
  if (cur > longest) { longest = cur; longestEnd = k; }
  prev = t;
}

const YEAR_START = new Date(YEAR, 0, 1).getTime();
let wallMinutes = 0;
const wallByDay = {};
for (let i = 0; i < wall.length; i++) {
  if (!wall[i]) continue;
  wallMinutes++;
  const dk = dayKey(new Date(YEAR_START + i * 60000));
  wallByDay[dk] = (wallByDay[dk] || 0) + 1;
}
const activeMinutes = Object.values(A.days).reduce((a, d) => a + (d.minutes || 0), 0);

// ---------- projects ----------
const projMap = {};
for (const s of A.sessions) {
  const k = s.project || 'Outros';
  const p = (projMap[k] ||= { name: k, sessions: 0, prompts: 0, minutes: 0, tokens: 0, sources: new Set() });
  p.sessions++; p.prompts += s.prompts; p.minutes += s.activeMin; p.tokens += s.tokens;
  if (s.source) p.sources.add(s.source);
}
const projects = Object.values(projMap)
  .filter(p => p.prompts > 0 || p.minutes > 0)
  .sort((a, b) => (b.minutes * 2 + b.prompts) - (a.minutes * 2 + a.prompts));

// ---------- use cases & langs ----------
const catMap = {};
for (const s of A.sessions) {
  const w = Math.max(1, s.prompts);
  catMap[s.cat || 'Outros'] = (catMap[s.cat || 'Outros'] || 0) + w;
}
const catTotal = Object.values(catMap).reduce((a, b) => a + b, 0) || 1;
const useCases = Object.entries(catMap).sort((a, b) => b[1] - a[1]).map(([name, n]) => ({ name, count: n, share: n / catTotal }));

const top = (obj, n = 8) => Object.entries(obj || {}).sort((a, b) => b[1] - a[1]).slice(0, n).map(([name, count]) => ({ name, count }));
const langTotal = Object.values(A.langs || {}).reduce((a, b) => a + b, 0) || 1;
const langs = top(A.langs, 8).map(x => ({ ...x, share: x.count / langTotal }));

const biggest = activeDayKeys.reduce((best, k) => (!best || (A.days[k].prompts || 0) > (A.days[best].prompts || 0) ? k : best), null);
const longestSession = A.sessions.reduce((b, s) => (!b || s.activeMin > b.activeMin ? s : b), null);
const sessionLens = A.sessions.map(s => s.activeMin).filter(x => x > 0).sort((a, b) => a - b);
const medianSession = sessionLens.length ? sessionLens[Math.floor(sessionLens.length / 2)] : 0;

// ---------- personality (PT-BR) ----------
const hoursTotal = A.hours.reduce((a, b) => a + b, 0) || 1;
const nightHours = (A.hours[22] + A.hours[23] + A.hours[0] + A.hours[1] + A.hours[2] + A.hours[3]) / hoursTotal;
const earlyHours = (A.hours[5] + A.hours[6] + A.hours[7] + A.hours[8]) / hoursTotal;
const toolTotal = Object.values(A.tools || {}).reduce((a, b) => a + b, 0) || 1;
const editCount = (A.tools.Edit || 0) + (A.tools.Write || 0);
const readCount = (A.tools.Read || 0) + (A.tools.Search || 0);
const sessionsN = Math.max(1, A.sessions.length);
const clamp = x => Math.max(0, Math.min(1, x));
const caseShare = name => useCases.find(u => u.name === name)?.share || 0;

const traits = {
  build: clamp(editCount / Math.max(1, editCount + readCount)),
  night: clamp(nightHours * 2.6),
  early: clamp(earlyHours * 3),
  delegate: clamp((A.subagentsSpawned || 0) / sessionsN / 1.5 + (sourcesList.length >= 4 ? 0.3 : 0)),
  marathon: clamp(medianSession / 45),
  speed: clamp(1 - medianSession / 30),
  polite: clamp(((A.please || 0) + (A.thanks || 0)) / Math.max(1, A.prompts) * 2.5),
  automator: clamp((Object.values(A.skills || {}).reduce((a, b) => a + b, 0) + (openbotStats?.routineRuns || 0) + (hermesStats?.crons || 0)) / 180),
  variety: clamp(projects.length / 25),
  research: clamp((A.webSearches + A.webFetches) / Math.max(1, A.prompts) * 2.5),
};

const ARCHETYPES = [
  { key: 'orchestrator', name: 'O Maestro', score: traits.delegate * 0.7 + traits.automator * 0.55 + (sourcesList.length >= 4 ? 0.25 : 0), colors: ['#6C4BFF', '#C8F43A'],
    tagline: 'Você não conversa com uma IA. Você rege uma orquestra.',
    desc: 'Claude, Codex, Gemini, Hermes e OpenBot trabalhando em paralelo sob a sua batuta. Enquanto outros abrem um chat, você coordena uma equipe inteira.' },
  { key: 'night-owl', name: 'A Coruja do Código', score: traits.night * 0.95, colors: ['#1A1B41', '#FF7AB8'],
    tagline: 'Seu melhor trabalho começa quando a cidade apaga a luz.',
    desc: 'A madrugada foi o seu horário nobre. Pouco ruído, muito foco e sessões longas virando a noite com seus agentes.' },
  { key: 'architect', name: 'O Arquiteto', score: traits.automator * 0.85 + caseShare('Automações & Agentes') * 0.7, colors: ['#0F3B2D', '#FFC53D'],
    tagline: 'Você constrói os sistemas que constroem o resto.',
    desc: 'Skills, rotinas, conectores e agentes sob medida. Você transformou suas IAs em uma infraestrutura própria.' },
  { key: 'builder', name: 'O Construtor', score: traits.build * 0.75 + caseShare('Apps & Frontend') * 0.6, colors: ['#E2653A', '#FFC53D'],
    tagline: 'Menos conversa, mais entrega em produção.',
    desc: 'Seus agentes passaram o ano editando código, subindo features e transformando ideia em produto real.' },
  { key: 'marathoner', name: 'O Maratonista', score: traits.marathon * 0.85, colors: ['#0EAD69', '#3BCEAC'],
    tagline: 'Você não abre uma sessão. Você se muda para ela.',
    desc: 'Sessões profundas e contínuas. Quando você pega um problema, fica nele até resolver do começo ao fim.' },
  { key: 'detective', name: 'O Detetive', score: caseShare('Caça a Bugs') * 1.6 + traits.research * 0.2, colors: ['#2EC4B6', '#CBF3F0'],
    tagline: 'Nenhum bug sobrevive ao seu interrogatório.',
    desc: 'Stack traces, logs e auditorias. Erros não te assustam — eles apenas mostram onde olhar.' },
  { key: 'explorer', name: 'O Explorador', score: traits.variety * 0.6 + traits.research * 0.3, colors: ['#FB8500', '#8ECAE6'],
    tagline: 'Um projeto novo a cada piscar de olhos.',
    desc: 'Curiosidade é o seu sistema operacional. Você circulou por mais projetos e frentes que a maioria em anos.' },
  { key: 'diplomat', name: 'O Diplomata', score: traits.polite * 0.85, colors: ['#FF8FAB', '#FFE5EC'],
    tagline: 'Educação impecável, até com máquinas.',
    desc: 'Se um dia as IAs dominarem o mundo, você está garantido na lista VIP de quem sempre disse "por favor" e "obrigado".' },
];

const persona = ARCHETYPES.reduce((b, a) => (a.score > b.score ? a : b));
const runnerUp = ARCHETYPES.filter(a => a !== persona).reduce((b, a) => (a.score > b.score ? a : b));
const meanHour = A.hours.reduce((a, n, h) => a + n * h, 0) / hoursTotal;
const code = [
  traits.build >= 0.3 ? 'C' : 'E',
  traits.delegate >= 0.35 ? 'O' : 'S',
  traits.night > traits.early || meanHour >= 15 ? 'N' : 'D',
  medianSession >= 20 ? 'M' : 'R',
].join('');
const codeLegend = {
  C: ['Construtor', 'Mais código e entrega que leitura.'],
  E: ['Explorador', 'Investiga fundo antes de mexer.'],
  O: ['Orquestrador', 'Delega para agentes e subagentes.'],
  S: ['Solo', 'Você e a IA, um a um.'],
  N: ['Noturno', 'Seu pico é tarde ou de madrugada.'],
  D: ['Diurno', 'Seu pico é de manhã ou cedo.'],
  M: ['Maratona', 'Sessões longas e profundas.'],
  R: ['Rápido', 'Sessões curtas e cirúrgicas.'],
};

// ---------- name ----------
let name = arg('name', null);
if (!name || name === true) {
  try { name = execSync('git config --global user.name', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim().split(/\s+/)[0]; } catch {}
  if (!name) { try { name = os.userInfo().username; } catch { name = 'Você'; } }
  name = name.charAt(0).toUpperCase() + name.slice(1);
}

// ---------- assemble ----------
const heat = {};
for (const k of activeDayKeys) heat[k] = A.days[k].prompts || Math.max(1, Math.round((A.days[k].msgs || 0) / 4));
const peakHour = A.hours.indexOf(Math.max(...A.hours));
const fmtHour = h => `${String(h).padStart(2, '0')}h`;
const clockLabel = peakHour >= 21 || peakHour < 4 ? 'Coruja da Madrugada'
  : peakHour < 10 ? 'Madrugador Produtivo'
  : peakHour < 13 ? 'Construtor da Manhã'
  : peakHour < 18 ? 'Motor da Tarde'
  : 'Entregador da Noite';

const firstDay = activeDayKeys[0] || null;
const perDay = activeDayKeys.length ? usd / activeDayKeys.length : 0;

const data = {
  version: 2,
  kind: 'agents-wrapped',
  year: YEAR,
  name,
  generatedAt: new Date().toISOString(),
  coverage: {
    firstDay,
    lastDay: activeDayKeys.at(-1) || null,
    codeFirstDay: claudeFirstDay,
    fromHistoryDays: claudeExtraDays,
    files: A.files,
    sourcesEnabled: [...enabledSources],
    sourcesActive: activeFound,
    deduplicatedFromOpenBot: {
      claude: ownedIds.claude.size,
      codex: ownedIds.codex.size,
      gemini: ownedIds.antigravity.size,
      hermes: ownedIds.hermes.size,
    },
    chat: !!chatStats,
  },
  totals: {
    sessions: A.sessions.length,
    prompts: A.prompts || 0,
    replies: A.assistantTurns || 0,
    activeHours: Math.round(wallMinutes / 60),
    minutes: Math.round(wallMinutes),
    aiHours: Math.round(activeMinutes / 60),
    activeDays: activeDayKeys.length,
    longestStreak: longest,
    streakEnd: longestEnd,
    tokens: tokIn + tokOut + tokCR + tokCW,
    input: tokIn, output: tokOut, cacheRead: tokCR, cacheWrite: tokCW,
    aiWords: A.aiWords || 0,
    promptWords: A.promptWords || 0,
    linesWritten: A.linesWritten || 0,
    filesTouched: A.filesTouched || 0,
    subagents: A.subagentsSpawned || 0,
    commits: A.gitCommits || 0,
    pushes: A.gitPushes || 0,
    webSearches: A.webSearches || 0,
    webFetches: A.webFetches || 0,
    toolCalls: toolTotal,
    projects: projects.length,
    medianSessionMin: medianSession,
    chats: chatStats?.conversations || 0,
  },
  sources: sourcesList,
  openbot: openbotStats,
  hermes: hermesStats,
  chat: chatStats,
  value: {
    usd: Math.round(usd),
    perActiveDay: Math.round(perDay * 100) / 100,
  },
  models: models.slice(0, 8),
  projects: projects.slice(0, 6).map(p => ({
    name: p.name,
    hours: Math.round(p.minutes / 6) / 10,
    sessions: p.sessions,
    prompts: p.prompts,
    sources: [...p.sources],
  })),
  skills: top(A.skills, 6),
  slash: top(A.slash, 6),
  tools: top(A.tools, 8),
  mcp: top(Object.fromEntries(Object.entries(A.mcp || {}).filter(([k]) => !/^[0-9a-f]{8}-[0-9a-f]{4}/i.test(k))), 5),
  langs,
  useCases: useCases.slice(0, 8),
  clock: { hours: A.hours, peakHour, peakLabel: fmtHour(peakHour), label: clockLabel },
  weekdays: A.weekdays,
  heat,
  biggestDay: biggest ? {
    date: biggest,
    prompts: A.days[biggest].prompts,
    hours: Math.round((wallByDay[biggest] || 0) / 6) / 10,
    aiHours: Math.round(A.days[biggest].minutes / 6) / 10,
    sessions: A.days[biggest].sessions,
  } : null,
  longestSession: longestSession ? {
    project: longestSession.project,
    source: SOURCE_META[longestSession.source]?.name || longestSession.source,
    minutes: longestSession.activeMin,
    date: dayKey(new Date(longestSession.start)),
    prompts: longestSession.prompts,
  } : null,
  receipts: {
    absolutelyRight: A.absolutelyRight || 0,
    greatQuestion: A.greatQuestion || 0,
    please: A.please || 0,
    thanks: A.thanks || 0,
    sorry: A.sorry || 0,
    swears: A.swears || 0,
    pushback: A.pushback || 0,
    interrupts: A.interrupts || 0,
    allCaps: A.allCaps || 0,
    questions: A.questions || 0,
    wow: A.wow || 0,
  },
  firstPrompt: A.firstPrompt ? {
    date: dayKey(new Date(A.firstPrompt.ts)),
    text: A.firstPrompt.text,
    project: A.firstPrompt.project,
    source: A.firstPrompt.source || null,
  } : null,
  personality: {
    key: persona.key,
    name: persona.name,
    tagline: persona.tagline,
    desc: persona.desc,
    colors: persona.colors,
    runnerUp: runnerUp.name,
    code,
    legend: code.split('').map(c => ({ letter: c, word: codeLegend[c][0], line: codeLegend[c][1] })),
    traits: [
      { label: 'Construtor', value: traits.build },
      { label: 'Noturno', value: traits.night },
      { label: 'Orquestrador', value: traits.delegate },
      { label: 'Maratonista', value: traits.marathon },
    ],
  },
};

// ---------- render ----------
fs.mkdirSync(OUT_DIR, { recursive: true });
const jsonPath = path.join(OUT_DIR, `agents-wrapped-${YEAR}.json`);
fs.writeFileSync(jsonPath, JSON.stringify(data, null, 2));
const tpl = fs.readFileSync(path.join(SKILL, 'assets', 'template.html'), 'utf8');
const html = tpl.replace('/*__WRAPPED_DATA__*/null', JSON.stringify(data).replace(/</g, '\\u003c'));
const htmlPath = path.join(OUT_DIR, `agents-wrapped-${YEAR}.html`);
fs.writeFileSync(htmlPath, html);

const t = data.totals;
log('');
log(`Pronto em ${((Date.now() - t0) / 1000).toFixed(1)}s: ${t.prompts.toLocaleString('pt-BR')} prompts, ${t.activeHours.toLocaleString('pt-BR')}h ativas (${t.aiHours.toLocaleString('pt-BR')}h de IA), ${t.activeDays} dias ativos, top modelo ${models[0]?.name || 'n/a'}, personalidade "${persona.name}".`);
log(`Fontes ativas: ${sourcesList.map(s => `${s.name} (${s.sessions} sessões, ${s.prompts} prompts)`).join(' · ')}`);
console.log(htmlPath);

if (OPEN) {
  try {
    if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', htmlPath], { detached: true, stdio: 'ignore' }).unref();
    else if (process.platform === 'darwin') spawn('open', [htmlPath], { detached: true, stdio: 'ignore' }).unref();
    else spawn('xdg-open', [htmlPath], { detached: true, stdio: 'ignore' }).unref();
  } catch {}
}
