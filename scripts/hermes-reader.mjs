// Agents Wrapped: read-only scanner for Hermes (~/.hermes/state.db).
// Skips sessions already owned by OpenBot (passed via skipIds).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  GAP_CAP_MS, categorize, dayKey, inc, newAgg, scorePrompt, scoreReply,
  touchSource, markMinuteRange, cleanProjectName, normalizeToolName,
  langFromPath, isBoilerplatePrompt, stripSystemWrappers, estimateTokenUsd,
} from './common.mjs';

export function defaultHermesDbPath() {
  return process.env.HERMES_STATE_DB || path.join(os.homedir(), '.hermes', 'state.db');
}

export function scanHermes(year, skipIds = new Set(), dbPath = defaultHermesDbPath()) {
  const A = newAgg();
  const minuteMap = new Uint8Array(367 * 1440);
  const stats = { channels: [], totalSessions: 0, subagents: 0, crons: 0 };

  if (!dbPath || !fs.existsSync(dbPath)) return { agg: A, minuteMap, stats, found: false };

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return { agg: A, minuteMap, stats, found: false };
  }

  const YEAR_START_SEC = new Date(year, 0, 1).getTime() / 1000;
  const YEAR_END_SEC = new Date(year + 1, 0, 1).getTime() / 1000;
  const YEAR_START = YEAR_START_SEC * 1000;
  const src = touchSource(A, 'hermes');
  const day = k => (A.days[k] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0 });

  try {
    // 1. Load Hermes sessions in target year (skipping OpenBot-owned sessions)
    const sessionsMap = new Map();
    const channels = {};
    const sessStmt = db.prepare(`
      SELECT id, source, model, cwd, started_at, ended_at, parent_session_id,
             input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
             estimated_cost_usd
      FROM sessions
      WHERE started_at >= ? AND started_at < ?
    `);
    for (const row of sessStmt.iterate(YEAR_START_SEC, YEAR_END_SEC)) {
      const sid = String(row.id);
      if (skipIds.has(sid)) continue;
      const ch = String(row.source || 'cli').toLowerCase();
      inc(channels, ch);
      if (ch === 'subagent' || row.parent_session_id) {
        stats.subagents++;
        A.subagentsSpawned++;
      }
      if (ch === 'cron') stats.crons++;

      sessionsMap.set(sid, {
        id: sid,
        channel: ch,
        isSub: ch === 'subagent' || !!row.parent_session_id,
        isCron: ch === 'cron',
        project: cleanProjectName(row.cwd) || 'Hermes Workspace',
        cwd: row.cwd || null,
        model: row.model || null,
        start: Math.round(Number(row.started_at) * 1000),
        end: row.ended_at ? Math.round(Number(row.ended_at) * 1000) : Math.round(Number(row.started_at) * 1000),
        activeMs: 0, last: 0, prompts: 0, msgs: 0, tokens: 0, text: '', textPrompts: 0, days: new Set(),
        fallbackIn: Number(row.input_tokens || 0),
        fallbackOut: Number(row.output_tokens || 0),
        fallbackCR: Number(row.cache_read_tokens || 0),
        fallbackCW: Number(row.cache_write_tokens || 0),
        fallbackUsd: Number(row.estimated_cost_usd || 0),
      });
    }

    if (!sessionsMap.size) return { agg: A, minuteMap, stats, found: true };
    stats.totalSessions = sessionsMap.size;

    // 2. Per-model token usage from session_model_usage (more accurate than sessions summary)
    const hasUsageTable = new Set();
    try {
      const uStmt = db.prepare(`
        SELECT session_id, model, api_call_count, input_tokens, output_tokens,
               cache_read_tokens, cache_write_tokens, estimated_cost_usd
        FROM session_model_usage
      `);
      for (const r of uStmt.iterate()) {
        const S = sessionsMap.get(String(r.session_id));
        if (!S) continue;
        hasUsageTable.add(S.id);
        const inp = Number(r.input_tokens || 0);
        const out = Number(r.output_tokens || 0);
        const cr = Number(r.cache_read_tokens || 0);
        const cw = Number(r.cache_write_tokens || 0);
        const tot = inp + out + cr + cw;
        const model = r.model || S.model || 'unknown';
        const explicitUsd = Number(r.estimated_cost_usd || 0);
        const usd = explicitUsd > 0 ? explicitUsd : estimateTokenUsd(model, inp, out, cr, cw);

        const m = (A.models[model] ||= { msgs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, explicitUsd: 0 });
        m.msgs += Number(r.api_call_count || 1);
        m.input += inp; m.output += out; m.cacheRead += cr; m.cacheWrite += cw;
        if (explicitUsd > 0) m.explicitUsd += explicitUsd;

        S.tokens += tot;
        src.tokens += tot;
        src.usd += usd;
        day(dayKey(new Date(S.start))).tokens += tot;
      }
    } catch {}

    // Fallback to sessions table tokens for sessions absent from session_model_usage
    for (const S of sessionsMap.values()) {
      if (hasUsageTable.has(S.id)) continue;
      const tot = S.fallbackIn + S.fallbackOut + S.fallbackCR + S.fallbackCW;
      if (!tot) continue;
      const model = S.model || 'unknown';
      const usd = S.fallbackUsd > 0 ? S.fallbackUsd : estimateTokenUsd(model, S.fallbackIn, S.fallbackOut, S.fallbackCR, S.fallbackCW);
      const m = (A.models[model] ||= { msgs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, explicitUsd: 0 });
      m.msgs += 1; m.input += S.fallbackIn; m.output += S.fallbackOut; m.cacheRead += S.fallbackCR; m.cacheWrite += S.fallbackCW;
      if (S.fallbackUsd > 0) m.explicitUsd += S.fallbackUsd;
      S.tokens += tot;
      src.tokens += tot;
      src.usd += usd;
      day(dayKey(new Date(S.start))).tokens += tot;
    }

    // 3. Stream messages in target year for prompts, replies, active time, and tools
    const fileSet = new Set();
    const msgStmt = db.prepare(`
      SELECT session_id, role, content, tool_calls, timestamp
      FROM messages
      WHERE timestamp >= ? AND timestamp < ? AND role IN ('user', 'assistant')
      ORDER BY session_id, timestamp ASC
    `);
    for (const row of msgStmt.iterate(YEAR_START_SEC, YEAR_END_SEC)) {
      const S = sessionsMap.get(String(row.session_id));
      if (!S) continue;
      const ts = Math.round(Number(row.timestamp) * 1000);
      if (!ts) continue;
      const d = new Date(ts), dk = dayKey(d);
      if (!S.start || ts < S.start) S.start = ts;
      if (ts > S.end) S.end = ts;
      if (S.last && ts > S.last) {
        const add = Math.min(ts - S.last, GAP_CAP_MS);
        S.activeMs += add;
        day(dk).minutes += add / 60000;
        src.minutes += add / 60000;
        markMinuteRange(minuteMap, YEAR_START, ts - add, ts);
      } else {
        markMinuteRange(minuteMap, YEAR_START, ts, ts);
      }
      if (ts > S.last) S.last = ts;
      S.days.add(dk);

      const content = typeof row.content === 'string' ? row.content : '';

      if (row.role === 'user' && !S.isSub && !S.isCron) {
        const clean = stripSystemWrappers(content).trim();
        if (!clean || isBoilerplatePrompt(clean)) continue;
        A.prompts++; src.prompts++; S.prompts++; day(dk).prompts++;
        A.hours[d.getHours()]++; A.weekdays[d.getDay()]++;
        inc(A.entrypoints, `hermes:${S.channel}`);
        const words = scorePrompt(A, clean);
        if (S.textPrompts < 3) { S.text += ' ' + clean.slice(0, 1500); S.textPrompts++; }
        if (!A.firstPrompt || ts < A.firstPrompt.ts) {
          A.firstPrompt = { ts, text: clean.replace(/\s+/g, ' ').slice(0, 160), project: S.project, source: 'Hermes' };
        }
        if (!A.longestPrompt || words > A.longestPrompt.words) A.longestPrompt = { ts, words };
      } else if (row.role === 'assistant') {
        S.msgs++; A.assistantTurns++; src.replies++; day(dk).msgs++;
        if (content) scoreReply(A, content);

        if (row.tool_calls && row.tool_calls.length > 4) {
          try {
            const tcs = JSON.parse(row.tool_calls);
            if (Array.isArray(tcs)) {
              for (const tc of tcs) {
                const rawName = tc?.function?.name || tc?.name || '';
                if (!rawName) continue;
                const norm = normalizeToolName(rawName);
                inc(A.tools, norm);
                if (norm === 'WebSearch') A.webSearches++;
                if (norm === 'WebFetch') A.webFetches++;

                let args = tc?.function?.arguments || tc?.arguments || {};
                if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
                if (args && typeof args === 'object') {
                  if (norm === 'Skill' || rawName === 'skill_view' || rawName === 'load_skill') {
                    const sk = args.name || args.skill || args.skill_name;
                    if (sk) inc(A.skills, String(sk));
                  }
                  const fp = args.path || args.file_path || args.filename;
                  if (typeof fp === 'string') {
                    fileSet.add(fp);
                    const lg = langFromPath(fp);
                    if (lg) inc(A.langs, lg);
                  }
                  const cmd = args.command || args.cmd || args.code || '';
                  if (typeof cmd === 'string') {
                    if (/\bgit\s+commit\b/.test(cmd)) A.gitCommits++;
                    if (/\bgit\s+push\b/.test(cmd)) A.gitPushes++;
                  }
                  if (typeof args.content === 'string') A.linesWritten += args.content.split('\n').length;
                }
              }
            }
          } catch {}
        }
      }
    }

    A.filesTouched += fileSet.size;

    for (const S of sessionsMap.values()) {
      if (S.isSub) continue;
      if (!S.prompts && !S.msgs) continue;
      src.sessions++;
      for (const k of S.days) day(k).sessions++;
      A.sessions.push({
        source: 'hermes', project: S.project, cwd: S.cwd,
        start: S.start, end: S.end, activeMin: Math.round(S.activeMs / 60000),
        prompts: S.prompts, msgs: S.msgs, tokens: S.tokens, entry: `hermes:${S.channel}`,
        cat: categorize(S.text), weekday: new Date(S.start).getDay(),
      });
    }

    src.files = stats.totalSessions;
    A.files += 1;
    A.bytes += fs.statSync(dbPath).size;
    stats.channels = Object.entries(channels).sort((a, b) => b[1] - a[1]).map(([name, sessions]) => ({ name, sessions }));
  } finally {
    try { db.close(); } catch {}
  }

  return { agg: A, minuteMap, stats, found: true };
}
