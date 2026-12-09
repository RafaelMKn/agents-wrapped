// Agents Wrapped: read-only scanner for Gemini / Antigravity
// (~/.gemini/antigravity-cli/brain and ~/.gemini/antigravity-acp/brain).
// Conversations owned by OpenBot (or their ACP subagents) only harvest tools/languages.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  GAP_CAP_MS, categorize, dayKey, inc, newAgg, scorePrompt, scoreReply,
  touchSource, markMinuteRange, cleanProjectName, normalizeToolName,
  langFromPath, stripSystemWrappers, isBoilerplatePrompt, estimateTokenUsd,
} from './common.mjs';

export function defaultGeminiDir() {
  return process.env.GEMINI_HOME || path.join(os.homedir(), '.gemini');
}

function loadSummaryMeta(rootDir) {
  const meta = new Map();
  const dbPath = path.join(rootDir, 'conversation_summaries.db');
  if (!fs.existsSync(dbPath)) return meta;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    for (const row of db.prepare('SELECT conversation_id, workspace_uris, parent_conversation_id, title FROM conversation_summaries').iterate()) {
      let workspaces = [];
      try { workspaces = JSON.parse(row.workspace_uris || '[]'); } catch {}
      meta.set(String(row.conversation_id), {
        workspaces: Array.isArray(workspaces) ? workspaces : [],
        parent: row.parent_conversation_id ? String(row.parent_conversation_id) : null,
        title: row.title || null,
      });
    }
  } catch {} finally {
    try { db?.close(); } catch {}
  }
  return meta;
}

function findTranscripts(brainDir, year) {
  const out = [];
  if (!fs.existsSync(brainDir)) return out;
  let dirs;
  try { dirs = fs.readdirSync(brainDir, { withFileTypes: true }); } catch { return out; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const tp = path.join(brainDir, d.name, '.system_generated', 'logs', 'transcript.jsonl');
    if (!fs.existsSync(tp)) continue;
    try {
      const st = fs.statSync(tp);
      if (new Date(st.mtimeMs).getFullYear() >= year) out.push({ id: d.name, file: tp, size: st.size });
    } catch {}
  }
  return out;
}

export function scanGemini(year, skipIds = new Set(), openbotActive = false, geminiDir = defaultGeminiDir()) {
  const A = newAgg();
  const minuteMap = new Uint8Array(367 * 1440);
  if (!geminiDir || !fs.existsSync(geminiDir)) return { agg: A, minuteMap, found: false };

  const roots = [
    { kind: 'gemini-cli', dir: path.join(geminiDir, 'antigravity-cli') },
    { kind: 'gemini-acp', dir: path.join(geminiDir, 'antigravity-acp') },
  ].filter(r => fs.existsSync(r.dir));

  if (!roots.length) return { agg: A, minuteMap, found: false };

  const YEAR_START = new Date(year, 0, 1).getTime();
  const src = touchSource(A, 'gemini');
  const day = k => (A.days[k] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0 });
  const fileSet = new Set();

  for (const root of roots) {
    const meta = loadSummaryMeta(root.dir);
    const items = findTranscripts(path.join(root.dir, 'brain'), year);

    const isOpenBotOwned = id => {
      if (skipIds.has(id)) return true;
      if (!openbotActive || root.kind !== 'gemini-acp') return false;
      // Walk parent chain or detect OpenBot agent workspace
      let cur = id;
      for (let depth = 0; depth < 6 && cur; depth++) {
        if (skipIds.has(cur)) return true;
        const m = meta.get(cur);
        if (!m) break;
        if (m.workspaces.some(w => /\/OpenBot\/Agents\/agent-/i.test(String(w)))) return true;
        cur = m.parent;
      }
      return false;
    };

    for (const { id, file, size } of items) {
      const toolsOnly = isOpenBotOwned(id);
      const m = meta.get(id);
      const isSub = !!(m && m.parent);

      A.files++; A.bytes += size;
      if (isSub) A.subagentFiles++;
      if (!toolsOnly) src.files++;

      let raw;
      try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }
      const lines = raw.split('\n');

      let project = null;
      if (m && m.workspaces.length) {
        for (const w of m.workspaces) {
          const p = cleanProjectName(w);
          if (p) { project = p; break; }
        }
      }

      const S = {
        id, project: project || (root.kind === 'gemini-cli' ? 'Antigravity CLI' : 'Gemini ACP'),
        start: 0, end: 0, activeMs: 0, last: 0, prompts: 0, msgs: 0, tokens: 0,
        text: '', textPrompts: 0, days: new Set(),
      };

      for (const line of lines) {
        if (!line || line[0] !== '{') continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }

        const ts = o.created_at ? Date.parse(o.created_at) : 0;
        if (!ts || new Date(ts).getFullYear() !== year) continue;

        const touchTime = () => {
          if (toolsOnly) return null;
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
          return { d, dk };
        };

        if (o.type === 'PLANNER_RESPONSE') {
          // Tool calls harvested even for toolsOnly
          if (Array.isArray(o.tool_calls)) {
            for (const tc of o.tool_calls) {
              const rawName = tc?.name || '';
              const norm = normalizeToolName(rawName);
              if (norm) inc(A.tools, norm);
              if (norm === 'WebSearch') A.webSearches++;
              if (norm === 'WebFetch') A.webFetches++;
              if (norm === 'Subagents' && !toolsOnly) A.subagentsSpawned++;

              const args = tc?.args && typeof tc.args === 'object' ? tc.args : {};
              const fp = args.Path || args.path || args.TargetFile || args.AbsolutePath || args.file_path;
              if (typeof fp === 'string') {
                fileSet.add(fp);
                const lg = langFromPath(fp);
                if (lg) inc(A.langs, lg);
                const skm = fp.match(/\/skills\/([^/]+)\/SKILL\.md$/i);
                if (skm && !toolsOnly) inc(A.skills, skm[1]);
              }
              const cmd = args.CommandLine || args.command || '';
              if (typeof cmd === 'string') {
                if (/\bgit\s+commit\b/.test(cmd)) A.gitCommits++;
                if (/\bgit\s+push\b/.test(cmd)) A.gitPushes++;
              }
              if (typeof args.Content === 'string') A.linesWritten += args.Content.split('\n').length;
              if (typeof args.Replacement === 'string') A.linesWritten += args.Replacement.split('\n').length;
            }
          }

          if (toolsOnly) continue;

          const tk = touchTime();
          const model = o.model || 'gemini-antigravity';
          const inp = Number(o.input_tokens || 0);
          const cr = Number(o.cache_read_tokens || 0);
          const out = Number(o.output_tokens || 0);
          const tot = inp + cr + out;

          if (tot > 0 || o.content) {
            S.msgs++; A.assistantTurns++; src.replies++;
            if (tk) day(tk.dk).msgs++;
            if (tot > 0) {
              const mod = (A.models[model] ||= { msgs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, explicitUsd: 0 });
              mod.msgs++; mod.input += inp; mod.output += out; mod.cacheRead += cr;
              S.tokens += tot; src.tokens += tot;
              src.usd += estimateTokenUsd(model, inp, out, cr, 0);
              if (tk) day(tk.dk).tokens += tot;
            }
            if (typeof o.content === 'string' && o.content.trim()) scoreReply(A, o.content);
          }
          continue;
        }

        if (toolsOnly) continue;

        if (o.type === 'USER_INPUT' && !isSub) {
          const clean = stripSystemWrappers(typeof o.content === 'string' ? o.content : '').trim();
          if (!clean || isBoilerplatePrompt(clean)) continue;
          const tk = touchTime();
          if (!tk) continue;
          A.prompts++; src.prompts++; S.prompts++; day(tk.dk).prompts++;
          A.hours[tk.d.getHours()]++; A.weekdays[tk.d.getDay()]++;
          inc(A.entrypoints, root.kind);
          const words = scorePrompt(A, clean);
          if (S.textPrompts < 3) { S.text += ' ' + clean.slice(0, 1500); S.textPrompts++; }
          if (!A.firstPrompt || ts < A.firstPrompt.ts) {
            A.firstPrompt = { ts, text: clean.replace(/\s+/g, ' ').slice(0, 160), project: S.project, source: 'Gemini' };
          }
          if (!A.longestPrompt || words > A.longestPrompt.words) A.longestPrompt = { ts, words };
        }
      }

      if (toolsOnly || isSub) continue;
      if (!S.prompts && !S.msgs) continue;
      src.sessions++;
      for (const k of S.days) day(k).sessions++;
      A.sessions.push({
        source: 'gemini', project: S.project, cwd: null,
        start: S.start, end: S.end, activeMin: Math.round(S.activeMs / 60000),
        prompts: S.prompts, msgs: S.msgs, tokens: S.tokens, entry: root.kind,
        cat: categorize(S.text), weekday: new Date(S.start).getDay(),
      });
    }
  }

  A.filesTouched += fileSet.size;
  return { agg: A, minuteMap, found: true };
}
