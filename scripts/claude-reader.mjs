// Agents Wrapped: read-only scanner for Claude Code (~/.claude/projects, history.jsonl, stats-cache.json).
// Sessions owned by OpenBot (skipIds) only harvest tools & language stats (zero double-counting).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  GAP_CAP_MS, categorize, dayKey, inc, newAgg, scorePrompt, scoreReply,
  touchSource, markMinuteRange, cleanProjectName, normalizeToolName,
  langFromPath, stripSystemWrappers, isBoilerplatePrompt, estimateTokenUsd,
} from './common.mjs';

const BUILTIN_SLASH = new Set([
  '/clear', '/compact', '/model', '/config', '/help', '/resume', '/login', '/logout', '/cost', '/status',
  '/exit', '/quit', '/memory', '/permissions', '/doctor', '/init', '/mcp', '/hooks', '/agents', '/context', '/usage', '/rewind',
  '/effort', '/fast', '/vim', '/theme', '/terminal-setup', '/ide', '/add-dir', '/export', '/bug', '/feedback', '/release-notes',
  '/statusline', '/upgrade', '/plugin', '/plugins', '/output-style', '/todos', '/tasks', '/bashes', '/privacy-settings', '/rename',
  '/stats', '/insights', '/goal', '/loop', '/sandbox', '/btw', '/copy', '/skills', '/remote-control', '/install-github-app',
]);

export function defaultClaudeDir() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

function walkJsonl(dir, year, out) {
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

function humanText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts = [];
  for (const b of content) {
    if (!b) continue;
    if (b.type === 'tool_result') return null;
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
  }
  if (!parts.length) return null;
  const human = parts.filter(t => !t.trimStart().startsWith('<system-reminder>'));
  return human.length ? human.join('\n') : null;
}

export function scanClaude(year, skipIds = new Set(), openbotActive = false, claudeDir = defaultClaudeDir()) {
  const A = newAgg();
  const minuteMap = new Uint8Array(367 * 1440);
  const projectsDir = path.join(claudeDir, 'projects');
  if (!fs.existsSync(projectsDir)) return { agg: A, minuteMap, found: false, codeFirstDay: null, extraDays: 0 };

  const files = walkJsonl(projectsDir, year, []);
  const YEAR_START = new Date(year, 0, 1).getTime();
  const src = touchSource(A, 'claude');
  const day = k => (A.days[k] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0 });

  const seenMsgIds = new Set();
  const seenPrompts = new Set();
  const fileSet = new Set();

  for (const { p: file, size } of files) {
    const isSub = /[\\/]subagents[\\/]/.test(file);
    const sessionId = path.basename(file, '.jsonl');
    const rawProject = file.split(/[\\/]projects[\\/]/)[1]?.split(/[\\/]/)[0] || 'unknown';
    const isOpenBotProject = openbotActive && /-OpenBot-Agents-agent-/i.test(rawProject);
    const toolsOnly = skipIds.has(sessionId) || isOpenBotProject;

    A.files++; A.bytes += size;
    if (isSub) A.subagentFiles++;
    if (!toolsOnly) src.files++;

    const S = {
      id: sessionId, project: rawProject, cwd: null, start: 0, end: 0, activeMs: 0,
      prompts: 0, msgs: 0, tokens: 0, entry: null, text: '', textPrompts: 0, last: 0, days: new Set(),
    };

    const touch = ts => {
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

    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of raw.split('\n')) {
      if (!line || line[0] !== '{') continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }

      if (!S.cwd && o.cwd) S.cwd = o.cwd;
      if (!S.entry && o.entrypoint) S.entry = o.entrypoint;
      if (o.version && !toolsOnly) inc(A.versions, o.version);

      const ts = o.timestamp ? Date.parse(o.timestamp) : 0;
      if (!ts || new Date(ts).getFullYear() !== year) continue;

      if (o.type === 'assistant' && o.message) {
        const m = o.message;
        const blocks = Array.isArray(m.content) ? m.content : [];

        // Always harvest tools & langs
        for (const b of blocks) {
          if (!b || b.type !== 'tool_use') continue;
          const rawName = b.name || '';
          const norm = normalizeToolName(rawName);
          if (norm) inc(A.tools, norm);
          if (rawName.startsWith('mcp__')) {
            const parts = rawName.split('__');
            inc(A.mcp, parts[1] || 'mcp');
          }
          const inp = b.input || {};
          if (rawName === 'Skill' && inp.skill && !toolsOnly) inc(A.skills, inp.skill);
          if ((rawName === 'Task' || rawName === 'Agent') && !toolsOnly) {
            A.subagentsSpawned++;
            if (inp.subagent_type) inc(A.agentTypes, inp.subagent_type);
          }
          if (rawName === 'WebSearch') A.webSearches++;
          if (rawName === 'WebFetch') A.webFetches++;
          if (rawName === 'Bash' && typeof inp.command === 'string') {
            if (/\bgit\s+commit\b/.test(inp.command)) A.gitCommits++;
            if (/\bgit\s+push\b/.test(inp.command)) A.gitPushes++;
          }
          const fp = inp.file_path || inp.path || inp.notebook_path;
          if (typeof fp === 'string') {
            fileSet.add(fp);
            const lg = langFromPath(fp);
            if (lg) inc(A.langs, lg);
          }
          if (rawName === 'Write' && typeof inp.content === 'string') A.linesWritten += inp.content.split('\n').length;
          if (rawName === 'Edit' && typeof inp.new_string === 'string') A.linesWritten += inp.new_string.split('\n').length;
        }

        if (toolsOnly) continue;

        const tk = touch(ts);
        if (m.id && seenMsgIds.has(m.id)) continue;
        if (m.id) seenMsgIds.add(m.id);

        S.msgs++; A.assistantTurns++; src.replies++;
        if (tk) day(tk.dk).msgs++;

        const u = m.usage;
        if (u && m.model && m.model !== '<synthetic>') {
          const inp = Number(u.input_tokens || 0);
          const out = Number(u.output_tokens || 0);
          const cr = Number(u.cache_read_input_tokens || 0);
          const cw = Number(u.cache_creation_input_tokens || 0);
          const tot = inp + out + cr + cw;
          const mod = (A.models[m.model] ||= { msgs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, explicitUsd: 0 });
          mod.msgs++; mod.input += inp; mod.output += out; mod.cacheRead += cr; mod.cacheWrite += cw;
          S.tokens += tot; src.tokens += tot;
          src.usd += estimateTokenUsd(m.model, inp, out, cr, cw);
          if (tk) day(tk.dk).tokens += tot;
        }

        for (const b of blocks) {
          if (b && b.type === 'text' && typeof b.text === 'string' && b.text.trim()) scoreReply(A, b.text);
        }
        continue;
      }

      if (toolsOnly || isSub) continue;

      if (o.type === 'user' && o.message && !o.isMeta) {
        const rawTxt = humanText(o.message.content);
        if (!rawTxt) continue;
        if (/^\[Request interrupted by user/i.test(rawTxt.trim())) { A.interrupts++; continue; }
        const cmdMatch = rawTxt.match(/<command-name>([^<]+)<\/command-name>/);
        if (cmdMatch) {
          const cmd = cmdMatch[1].trim();
          A.slashPrompts++;
          if (!BUILTIN_SLASH.has(cmd)) inc(A.slash, cmd.replace(/^\//, ''));
          continue;
        }
        const clean = stripSystemWrappers(rawTxt).trim();
        if (!clean || isBoilerplatePrompt(clean)) continue;
        const pKey = `${sessionId}:${ts}:${clean.slice(0, 40)}`;
        if (seenPrompts.has(pKey)) continue;
        seenPrompts.add(pKey);

        const tk = touch(ts);
        if (!tk) continue;
        A.prompts++; src.prompts++; S.prompts++; day(tk.dk).prompts++;
        A.hours[tk.d.getHours()]++; A.weekdays[tk.d.getDay()]++;
        inc(A.entrypoints, S.entry || 'claude-cli');
        const words = scorePrompt(A, clean);
        if (S.textPrompts < 3) { S.text += ' ' + clean.slice(0, 1500); S.textPrompts++; }
        const proj = cleanProjectName(S.cwd) || cleanProjectName(S.project) || 'Claude Code';
        if (!A.firstPrompt || ts < A.firstPrompt.ts) {
          A.firstPrompt = { ts, text: clean.replace(/\s+/g, ' ').slice(0, 160), project: proj, source: 'Claude Code' };
        }
        if (!A.longestPrompt || words > A.longestPrompt.words) A.longestPrompt = { ts, words };
      }
    }

    if (toolsOnly || isSub) continue;
    if (!S.prompts && !S.msgs) continue;
    src.sessions++;
    for (const k of S.days) day(k).sessions++;
    A.sessions.push({
      source: 'claude', project: cleanProjectName(S.cwd) || cleanProjectName(S.project) || 'Claude Code',
      cwd: S.cwd, start: S.start, end: S.end, activeMin: Math.round(S.activeMs / 60000),
      prompts: S.prompts, msgs: S.msgs, tokens: S.tokens, entry: S.entry || 'claude-cli',
      cat: categorize(S.text), weekday: new Date(S.start).getDay(),
    });
  }

  A.filesTouched += fileSet.size;

  // Fill older days from history.jsonl and stats-cache.json when transcripts were pruned
  const transcriptDays = new Set(Object.keys(A.days).filter(k => A.days[k].prompts || A.days[k].msgs));
  let extraDays = 0;
  try {
    const histFile = path.join(claudeDir, 'history.jsonl');
    if (fs.existsSync(histFile)) {
      for (const l of fs.readFileSync(histFile, 'utf8').split('\n')) {
        if (!l) continue;
        let o; try { o = JSON.parse(l); } catch { continue; }
        const d = new Date(o.timestamp);
        if (d.getFullYear() !== year) continue;
        const k = dayKey(d);
        if (transcriptDays.has(k)) continue;
        const t = stripSystemWrappers(String(o.display || '')).trim();
        if (!t || isBoilerplatePrompt(t)) continue;
        const dd = day(k);
        dd.prompts++; A.prompts++; src.prompts++;
        A.hours[d.getHours()]++; A.weekdays[d.getDay()]++;
        if (!A.firstPrompt || d.getTime() < A.firstPrompt.ts) {
          A.firstPrompt = { ts: d.getTime(), text: t.replace(/\s+/g, ' ').slice(0, 160), project: cleanProjectName(o.project) || 'Claude Code', source: 'Claude Code' };
        }
      }
    }
  } catch {}
  try {
    const scFile = path.join(claudeDir, 'stats-cache.json');
    if (fs.existsSync(scFile)) {
      const sc = JSON.parse(fs.readFileSync(scFile, 'utf8'));
      for (const a of sc.dailyActivity || []) {
        if (!a.date?.startsWith(String(year)) || transcriptDays.has(a.date)) continue;
        const dd = day(a.date);
        if (!dd.sessions && a.sessionCount) { dd.sessions = a.sessionCount; src.sessions += a.sessionCount; }
        if (!dd.msgs && a.messageCount) dd.msgs = Math.round(a.messageCount / 2);
      }
    }
  } catch {}
  for (const k of Object.keys(A.days)) if (!transcriptDays.has(k)) extraDays++;

  const codeDayKeys = Object.keys(A.days).filter(k => A.days[k].prompts || A.days[k].msgs).sort();
  return { agg: A, minuteMap, found: true, codeFirstDay: codeDayKeys[0] || null, extraDays };
}
