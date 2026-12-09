// Agents Wrapped: read-only scanner for OpenAI Codex (~/.codex/sessions & archived_sessions).
// For sessions owned by OpenBot (skipIds), only harvests toolbox & language stats (zero double-counting).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  GAP_CAP_MS, categorize, dayKey, inc, newAgg, scorePrompt, scoreReply,
  touchSource, markMinuteRange, cleanProjectName, normalizeToolName,
  langFromPath, stripSystemWrappers, isBoilerplatePrompt, estimateTokenUsd,
} from './common.mjs';

export function defaultCodexDir() {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

function walkJsonl(dir, year, out) {
  if (!fs.existsSync(dir)) return out;
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkJsonl(p, year, out);
    else if (e.name.endsWith('.jsonl')) {
      try {
        const st = fs.statSync(p);
        if (new Date(st.mtimeMs).getFullYear() >= year) out.push({ p, size: st.size });
      } catch {}
    }
  }
  return out;
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const c of content) {
    if (!c) continue;
    if (typeof c === 'string') parts.push(c);
    else if (typeof c.text === 'string') parts.push(c.text);
  }
  return parts.join('\n');
}

export function scanCodex(year, skipIds = new Set(), codexDir = defaultCodexDir()) {
  const A = newAgg();
  const minuteMap = new Uint8Array(367 * 1440);
  if (!codexDir || !fs.existsSync(codexDir)) return { agg: A, minuteMap, found: false };

  const files = [];
  walkJsonl(path.join(codexDir, 'sessions'), year, files);
  walkJsonl(path.join(codexDir, 'archived_sessions'), year, files);
  if (!files.length) return { agg: A, minuteMap, found: true };

  const YEAR_START = new Date(year, 0, 1).getTime();
  const src = touchSource(A, 'codex');
  const day = k => (A.days[k] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0 });
  const seenSessions = new Set();
  const fileSet = new Set();

  for (const { p: file, size } of files) {
    const base = path.basename(file, '.jsonl');
    const uuidMatch = base.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
    let sessionId = uuidMatch ? uuidMatch[1] : base;
    if (seenSessions.has(sessionId)) continue;
    seenSessions.add(sessionId);

    const toolsOnly = skipIds.has(sessionId);
    A.files++; A.bytes += size;
    if (!toolsOnly) src.files++;

    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const lines = raw.split('\n');

    const S = {
      id: sessionId, project: null, cwd: null, model: 'gpt-6.2-sol',
      start: 0, end: 0, activeMs: 0, last: 0, prompts: 0, msgs: 0, tokens: 0,
      text: '', textPrompts: 0, days: new Set(), hasTokenUsageRecords: false,
    };

    let lastTotalTokens = { in: 0, out: 0, cr: 0, cw: 0 };

    for (const line of lines) {
      if (!line || line[0] !== '{') continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }

      const ts = o.timestamp ? Date.parse(o.timestamp) : 0;
      const inYear = ts ? new Date(ts).getFullYear() === year : true;
      const t = o.type;
      const p = o.payload && typeof o.payload === 'object' ? o.payload : {};

      if (t === 'session_meta') {
        if (p.id && skipIds.has(String(p.id))) {
          // Catch cases where filename lacked UUID
          if (!toolsOnly) { S.skipAll = true; break; }
        }
        if (p.cwd) { S.cwd = p.cwd; S.project = cleanProjectName(p.cwd); }
        continue;
      }

      if (t === 'turn_context') {
        if (p.model) S.model = String(p.model);
        if (p.cwd && !S.cwd) { S.cwd = p.cwd; S.project = cleanProjectName(p.cwd); }
        continue;
      }

      if (!inYear) continue;

      const touchTime = () => {
        if (toolsOnly || !ts) return null;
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

      // Tool calls (always harvested, even for toolsOnly)
      if (t === 'response_item' && (p.type === 'function_call' || p.type === 'custom_tool_call')) {
        const rawName = p.name || '';
        const ns = p.namespace || null;
        const norm = normalizeToolName(rawName, ns);
        if (norm) inc(A.tools, norm);
        if (norm === 'WebSearch') A.webSearches++;
        if (norm === 'WebFetch') A.webFetches++;
        if (norm === 'Subagents' && !toolsOnly) A.subagentsSpawned++;

        const rawInput = p.arguments || p.input || '';
        if (typeof rawInput === 'string' && rawInput) {
          if (/\bgit\s+commit\b/.test(rawInput)) A.gitCommits++;
          if (/\bgit\s+push\b/.test(rawInput)) A.gitPushes++;
          // Detect file paths in JSON args or apply_patch
          const pathMatches = rawInput.match(/(?:"(?:path|file_path|filename)"\s*:\s*"([^"]+)"|\*\*\* (?:Update|Add) File:\s*([^\n]+))/g);
          if (pathMatches) {
            for (const pm of pathMatches) {
              const fp = pm.replace(/^.*(?::\s*"?|File:\s*)/, '').replace(/"$/, '').trim();
              if (fp) {
                fileSet.add(fp);
                const lg = langFromPath(fp);
                if (lg) inc(A.langs, lg);
              }
            }
          }
          if (rawName === 'apply_patch' || norm === 'Write' || norm === 'Edit') {
            A.linesWritten += Math.min(500, rawInput.split('\n').length);
          }
        }
        continue;
      }

      if (toolsOnly) continue;

      // Token usage records (preferred exact per-response record)
      if (t === 'token_usage_record' && p.usage) {
        S.hasTokenUsageRecords = true;
        const u = p.usage;
        const cr = Number(u.cached_input_tokens || 0);
        const inp = Math.max(0, Number(u.input_tokens || 0) - cr);
        const cw = Number(u.cache_write_input_tokens || 0);
        const out = Number(u.output_tokens || 0);
        const tot = inp + cr + cw + out;
        if (tot > 0) {
          const model = p.model || S.model || 'gpt-6.2-sol';
          const m = (A.models[model] ||= { msgs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, explicitUsd: 0 });
          m.msgs++; m.input += inp; m.output += out; m.cacheRead += cr; m.cacheWrite += cw;
          S.tokens += tot; src.tokens += tot;
          src.usd += estimateTokenUsd(model, inp, out, cr, cw);
          const tk = touchTime();
          if (tk) day(tk.dk).tokens += tot;
        }
        continue;
      }

      // Fallback token_count event for older Codex sessions without token_usage_record
      if (t === 'event_msg' && p.type === 'token_count' && !S.hasTokenUsageRecords && p.info?.total_token_usage) {
        const tu = p.info.total_token_usage;
        const crTot = Number(tu.cached_input_tokens || 0);
        const inTot = Math.max(0, Number(tu.input_tokens || 0) - crTot);
        const cwTot = Number(tu.cache_write_input_tokens || 0);
        const outTot = Number(tu.output_tokens || 0);
        const dIn = Math.max(0, inTot - lastTotalTokens.in);
        const dCr = Math.max(0, crTot - lastTotalTokens.cr);
        const dCw = Math.max(0, cwTot - lastTotalTokens.cw);
        const dOut = Math.max(0, outTot - lastTotalTokens.out);
        lastTotalTokens = { in: inTot, out: outTot, cr: crTot, cw: cwTot };
        const tot = dIn + dCr + dCw + dOut;
        if (tot > 0) {
          const model = S.model || 'gpt-6.2-sol';
          const m = (A.models[model] ||= { msgs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, explicitUsd: 0 });
          m.msgs++; m.input += dIn; m.output += dOut; m.cacheRead += dCr; m.cacheWrite += dCw;
          S.tokens += tot; src.tokens += tot;
          src.usd += estimateTokenUsd(model, dIn, dOut, dCr, dCw);
          const tk = touchTime();
          if (tk) day(tk.dk).tokens += tot;
        }
        continue;
      }

      // User & Assistant messages
      if (t === 'response_item' && p.type === 'message') {
        if (p.role === 'user') {
          const clean = stripSystemWrappers(extractText(p.content)).trim();
          if (!clean || isBoilerplatePrompt(clean)) continue;
          const tk = touchTime();
          if (!tk) continue;
          A.prompts++; src.prompts++; S.prompts++; day(tk.dk).prompts++;
          A.hours[tk.d.getHours()]++; A.weekdays[tk.d.getDay()]++;
          inc(A.entrypoints, 'codex');
          const words = scorePrompt(A, clean);
          if (S.textPrompts < 3) { S.text += ' ' + clean.slice(0, 1500); S.textPrompts++; }
          if (!A.firstPrompt || ts < A.firstPrompt.ts) {
            A.firstPrompt = { ts, text: clean.replace(/\s+/g, ' ').slice(0, 160), project: S.project || 'Codex', source: 'Codex' };
          }
          if (!A.longestPrompt || words > A.longestPrompt.words) A.longestPrompt = { ts, words };
        } else if (p.role === 'assistant') {
          const text = extractText(p.content).trim();
          const tk = touchTime();
          if (!tk) continue;
          S.msgs++; A.assistantTurns++; src.replies++; day(tk.dk).msgs++;
          if (text) scoreReply(A, text);
        }
      }
    }

    if (toolsOnly || S.skipAll) continue;
    if (!S.prompts && !S.msgs) continue;
    src.sessions++;
    for (const k of S.days) day(k).sessions++;
    A.sessions.push({
      source: 'codex', project: S.project || 'Codex', cwd: S.cwd,
      start: S.start, end: S.end, activeMin: Math.round(S.activeMs / 60000),
      prompts: S.prompts, msgs: S.msgs, tokens: S.tokens, entry: 'codex',
      cat: categorize(S.text), weekday: new Date(S.start).getDay(),
    });
  }

  A.filesTouched += fileSet.size;
  return { agg: A, minuteMap, found: true };
}
