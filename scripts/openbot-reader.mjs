// Agents Wrapped: read-only scanner for OpenBot (~/.config/OpenBot/openbot.db).
// Uses Node's built-in node:sqlite (read-only). Also exports external session IDs owned
// by OpenBot so Claude/Codex/Gemini/Hermes readers never double-count them.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  GAP_CAP_MS, categorize, dayKey, inc, newAgg, scorePrompt, scoreReply,
  touchSource, markMinuteRange, isBoilerplatePrompt, estimateTokenUsd,
} from './common.mjs';

export function defaultOpenBotDbPath() {
  if (process.env.OPENBOT_DB_PATH) return process.env.OPENBOT_DB_PATH;
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  const candidates = [
    path.join(xdg, 'OpenBot', 'openbot.db'),
    path.join(os.homedir(), 'Library', 'Application Support', 'OpenBot', 'openbot.db'),
    path.join(os.homedir(), '.openbot', 'openbot.db'),
  ];
  return candidates.find(p => fs.existsSync(p)) || candidates[0];
}

export function scanOpenBot(year, dbPath = defaultOpenBotDbPath()) {
  const A = newAgg();
  const minuteMap = new Uint8Array(367 * 1440);
  const ownedIds = { claude: new Set(), codex: new Set(), antigravity: new Set(), hermes: new Set(), opencode: new Set() };
  const stats = { agents: [], providers: [], routineRuns: 0, exchanges: 0, skillLoads: 0, totalAgents: 0, threads: 0 };

  if (!dbPath || !fs.existsSync(dbPath)) return { agg: A, minuteMap, ownedIds, stats, found: false };

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return { agg: A, minuteMap, ownedIds, stats, found: false };
  }

  const YEAR_START = new Date(year, 0, 1).getTime();
  const YEAR_END = new Date(year + 1, 0, 1).getTime();
  const src = touchSource(A, 'openbot');
  const day = k => (A.days[k] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0 });

  try {
    // 1. Collect all external provider session IDs owned by OpenBot (for deduplication)
    try {
      for (const row of db.prepare('SELECT provider, external_session_id FROM projection_provider_sessions WHERE external_session_id IS NOT NULL').iterate()) {
        const prov = String(row.provider || '').toLowerCase();
        if (ownedIds[prov]) ownedIds[prov].add(String(row.external_session_id));
      }
    } catch {}

    // 2. Load agent metadata
    const agentNames = new Map();
    try {
      for (const row of db.prepare('SELECT agent_id, agent_json FROM projection_agents').iterate()) {
        try {
          const j = JSON.parse(row.agent_json);
          agentNames.set(row.agent_id, j.name || row.agent_id);
        } catch {
          agentNames.set(row.agent_id, row.agent_id);
        }
      }
      stats.totalAgents = agentNames.size;
    } catch {}

    const threadToAgent = new Map();
    const threadTitles = new Map();
    try {
      for (const row of db.prepare('SELECT thread_id, agent_id, title FROM projection_threads').iterate()) {
        threadToAgent.set(row.thread_id, row.agent_id);
        if (row.title) threadTitles.set(row.thread_id, row.title);
      }
    } catch {}

    const agentAgg = new Map();
    const touchAgent = aid => {
      const name = agentNames.get(aid) || 'OpenBot';
      let o = agentAgg.get(name);
      if (!o) { o = { name, turns: 0, prompts: 0, tokens: 0, usd: 0 }; agentAgg.set(name, o); }
      return o;
    };

    // 3. Usage records (models, tokens, costs, provider breakdown)
    const provAgg = new Map();
    const yearPrefix = `${year}-`;
    try {
      const stmt = db.prepare('SELECT agent_id, provider, model, occurred_at, tokens_json, estimated_cost_usd FROM agent_usage_records WHERE occurred_at >= ? AND occurred_at < ?');
      for (const row of stmt.iterate(`${year}-01-01`, `${year + 1}-01-01`)) {
        const ts = Date.parse(row.occurred_at);
        if (!ts || ts < YEAR_START || ts >= YEAR_END) continue;
        let tj = {};
        try { tj = JSON.parse(row.tokens_json || '{}'); } catch {}
        const inp = Number(tj.uncachedInput || tj.input || 0);
        const cr = Number(tj.cachedInput || tj.cacheRead || 0);
        const cw = Number(tj.cacheCreation || tj.cacheWrite || 0);
        const out = Number(tj.output || 0);
        const tot = inp + cr + cw + out;
        const model = row.model || row.provider || 'unknown';
        const explicitUsd = row.estimated_cost_usd != null ? Number(row.estimated_cost_usd) : null;
        const usd = explicitUsd != null && explicitUsd > 0 ? explicitUsd : estimateTokenUsd(model, inp, out, cr, cw);

        const m = (A.models[model] ||= { msgs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, explicitUsd: 0 });
        m.msgs++; m.input += inp; m.output += out; m.cacheRead += cr; m.cacheWrite += cw;
        if (explicitUsd != null && explicitUsd > 0) m.explicitUsd += explicitUsd;

        const dk = dayKey(new Date(ts));
        day(dk).tokens += tot;
        src.tokens += tot;
        src.usd += usd;

        const ag = touchAgent(row.agent_id);
        ag.tokens += tot; ag.usd += usd;

        const prov = String(row.provider || 'other').toLowerCase();
        const po = provAgg.get(prov) || { name: prov, records: 0, tokens: 0, usd: 0 };
        po.records++; po.tokens += tot; po.usd += usd;
        provAgg.set(prov, po);
      }
    } catch {}

    // 4. Skills loaded in OpenBot
    try {
      const stmt = db.prepare('SELECT skill, occurred_at FROM agent_usage_skill_loads WHERE occurred_at >= ? AND occurred_at < ?');
      for (const row of stmt.iterate(`${year}-01-01`, `${year + 1}-01-01`)) {
        if (!row.skill) continue;
        inc(A.skills, String(row.skill));
        stats.skillLoads++;
      }
    } catch {}

    // 5. Routine runs
    try {
      const row = db.prepare('SELECT COUNT(*) AS n FROM projection_routine_runs WHERE created_at >= ? AND created_at < ?').get(`${year}-01-01`, `${year + 1}-01-01`);
      stats.routineRuns = Number(row?.n || 0);
    } catch {}

    // 6. Turns (active wall-clock time per thread + per-agent turns)
    const threadSessions = new Map();
    const touchThread = tid => {
      let s = threadSessions.get(tid);
      if (!s) {
        const aid = threadToAgent.get(tid);
        const agName = agentNames.get(aid) || 'OpenBot';
        s = {
          threadId: tid, agentName: agName, project: `OpenBot · ${agName}`,
          start: 0, end: 0, activeMs: 0, prompts: 0, msgs: 0, text: '', textPrompts: 0, days: new Set(), last: 0,
        };
        threadSessions.set(tid, s);
      }
      return s;
    };

    try {
      const stmt = db.prepare('SELECT thread_id, started_at, completed_at FROM projection_turns WHERE started_at >= ? AND started_at < ? ORDER BY started_at ASC');
      for (const row of stmt.iterate(`${year}-01-01`, `${year + 1}-01-01`)) {
        const sTs = Date.parse(row.started_at);
        if (!sTs || sTs < YEAR_START || sTs >= YEAR_END) continue;
        const eTs = row.completed_at ? Math.min(Date.parse(row.completed_at) || sTs, sTs + GAP_CAP_MS) : sTs;
        const dur = Math.max(0, Math.min(eTs - sTs, GAP_CAP_MS));
        const S = touchThread(row.thread_id);
        const aid = threadToAgent.get(row.thread_id);
        if (aid) touchAgent(aid).turns++;
        if (!S.start || sTs < S.start) S.start = sTs;
        if (eTs > S.end) S.end = eTs;
        const dk = dayKey(new Date(sTs));
        S.days.add(dk);
        if (dur > 0) {
          S.activeMs += dur;
          day(dk).minutes += dur / 60000;
          src.minutes += dur / 60000;
          markMinuteRange(minuteMap, YEAR_START, sTs, sTs + dur);
        } else {
          markMinuteRange(minuteMap, YEAR_START, sTs, sTs);
        }
      }
    } catch {}

    // 7. Thread messages (human prompts, assistant replies, agent-to-agent exchanges)
    try {
      const stmt = db.prepare('SELECT thread_id, author, item_type, created_at, message_json FROM projection_thread_messages WHERE created_at >= ? AND created_at < ? ORDER BY created_at ASC');
      for (const row of stmt.iterate(`${year}-01-01`, `${year + 1}-01-01`)) {
        const ts = Date.parse(row.created_at);
        if (!ts || ts < YEAR_START || ts >= YEAR_END) continue;
        const d = new Date(ts), dk = dayKey(d);
        const S = touchThread(row.thread_id);
        S.days.add(dk);
        if (!S.start || ts < S.start) S.start = ts;
        if (ts > S.end) S.end = ts;

        if (row.author === 'agent' && row.item_type === 'agent-exchange') {
          stats.exchanges++;
          A.subagentsSpawned++;
          continue;
        }

        let text = '';
        try {
          const mj = JSON.parse(row.message_json || '{}');
          text = typeof mj.text === 'string' ? mj.text.trim() : '';
        } catch {}

        if (row.author === 'user') {
          if (row.item_type === 'agent_welcome' || row.item_type === 'routine') continue;
          if (!text || isBoilerplatePrompt(text)) continue;
          A.prompts++; src.prompts++; S.prompts++; day(dk).prompts++;
          A.hours[d.getHours()]++; A.weekdays[d.getDay()]++;
          inc(A.entrypoints, 'openbot');
          const aid = threadToAgent.get(row.thread_id);
          if (aid) touchAgent(aid).prompts++;

          const words = scorePrompt(A, text);
          if (S.textPrompts < 3) { S.text += ' ' + text.slice(0, 1500); S.textPrompts++; }
          if (!A.firstPrompt || ts < A.firstPrompt.ts) {
            A.firstPrompt = { ts, text: text.replace(/\s+/g, ' ').slice(0, 160), project: `OpenBot (${S.agentName})`, source: 'OpenBot' };
          }
          if (!A.longestPrompt || words > A.longestPrompt.words) A.longestPrompt = { ts, words };
          markMinuteRange(minuteMap, YEAR_START, ts, ts);
        } else if (row.author === 'assistant') {
          if (row.item_type === 'final_answer' || row.item_type === 'agentMessage') {
            S.msgs++; A.assistantTurns++; src.replies++; day(dk).msgs++;
            if (text) scoreReply(A, text);
          } else if (row.item_type === 'commentary' && text) {
            A.aiWords += text.split(/\s+/).filter(Boolean).length;
          }
        }
      }
    } catch {}

    // Finalize sessions from active threads
    for (const S of threadSessions.values()) {
      if (!S.prompts && !S.msgs) continue;
      stats.threads++;
      src.sessions++;
      for (const k of S.days) day(k).sessions++;
      A.sessions.push({
        source: 'openbot', project: S.project, cwd: null,
        start: S.start, end: S.end, activeMin: Math.round(S.activeMs / 60000),
        prompts: S.prompts, msgs: S.msgs, tokens: 0, entry: 'openbot',
        cat: categorize(S.text), weekday: new Date(S.start).getDay(),
      });
    }

    src.files = stats.threads;
    A.files += 1;
    A.bytes += fs.statSync(dbPath).size;

    stats.agents = [...agentAgg.values()]
      .filter(a => a.turns > 0 || a.prompts > 0)
      .sort((a, b) => (b.turns + b.prompts) - (a.turns + a.prompts))
      .slice(0, 8)
      .map(a => ({ name: a.name, turns: a.turns, prompts: a.prompts, usd: Math.round(a.usd) }));

    stats.providers = [...provAgg.values()]
      .sort((a, b) => b.tokens - a.tokens)
      .map(p => ({ name: p.name, records: p.records, tokens: p.tokens, usd: Math.round(p.usd) }));
  } finally {
    try { db.close(); } catch {}
  }

  return { agg: A, minuteMap, ownedIds, stats, found: true };
}
