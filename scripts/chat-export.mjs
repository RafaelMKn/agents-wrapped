// Agents Wrapped: optional claude.ai export reader (zip, unzipped folder, or conversations.json).
// Adapted from nateherkai/claude-wrapped (MIT). Read-only; nothing leaves the computer.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  GAP_CAP_MS, categorize, dayKey, inc, newAgg, scorePrompt, scoreReply,
  touchSource, markMinuteRange,
} from './common.mjs';

function readZip(file) {
  const buf = fs.readFileSync(file);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip file');
  let count = buf.readUInt16LE(eocd + 10), cdOff = buf.readUInt32LE(eocd + 16);
  const z64 = eocd - 20;
  if ((cdOff === 0xffffffff || count === 0xffff) && z64 >= 0 && buf.readUInt32LE(z64) === 0x07064b50) {
    const rec = Number(buf.readBigUInt64LE(z64 + 8));
    if (rec >= 0 && rec + 56 <= buf.length && buf.readUInt32LE(rec) === 0x06064b50) {
      count = Number(buf.readBigUInt64LE(rec + 32));
      cdOff = Number(buf.readBigUInt64LE(rec + 48));
    }
  }
  const entries = new Map();
  let off = cdOff;
  for (let i = 0; i < count && off + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    let comp = buf.readUInt32LE(off + 20), uncomp = buf.readUInt32LE(off + 24);
    const nlen = buf.readUInt16LE(off + 28), elen = buf.readUInt16LE(off + 30), clen = buf.readUInt16LE(off + 32);
    let loc = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nlen);
    if (comp === 0xffffffff || uncomp === 0xffffffff || loc === 0xffffffff) {
      let eo = off + 46 + nlen; const end = eo + elen;
      while (eo + 4 <= end) {
        const id = buf.readUInt16LE(eo), sz = buf.readUInt16LE(eo + 2); eo += 4;
        if (id === 0x0001) {
          let p = eo;
          if (uncomp === 0xffffffff && p + 8 <= eo + sz) { uncomp = Number(buf.readBigUInt64LE(p)); p += 8; }
          if (comp === 0xffffffff && p + 8 <= eo + sz) { comp = Number(buf.readBigUInt64LE(p)); p += 8; }
          if (loc === 0xffffffff && p + 8 <= eo + sz) loc = Number(buf.readBigUInt64LE(p));
          break;
        }
        eo += sz;
      }
    }
    off += 46 + nlen + elen + clen;
    const base = path.posix.basename(name);
    if (!entries.has(base) && (base === 'conversations.json' || base === 'projects.json')) {
      entries.set(base, () => {
        if (buf.readUInt32LE(loc) !== 0x04034b50) throw new Error(`bad zip entry for ${name}`);
        const dOff = loc + 30 + buf.readUInt16LE(loc + 26) + buf.readUInt16LE(loc + 28);
        const slice = buf.subarray(dOff, dOff + comp);
        if (method === 0) return slice;
        if (method === 8) return zlib.inflateRawSync(slice);
        throw new Error(`unsupported zip compression ${method}`);
      });
    }
  }
  return entries;
}

function findFile(dir, base, depth = 0) {
  if (depth > 3) return null;
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of ents) if (e.isFile() && e.name === base) return path.join(dir, e.name);
  for (const e of ents) if (e.isDirectory()) { const r = findFile(path.join(dir, e.name), base, depth + 1); if (r) return r; }
  return null;
}

function loadExport(inputPath) {
  const p = path.resolve(inputPath);
  if (!fs.existsSync(p)) throw new Error(`can't find ${p}`);
  const parse = (buf, label) => { try { return JSON.parse(buf.toString('utf8')); } catch (e) { throw new Error(`${label} isn't valid JSON (${e.message})`); } };
  const st = fs.statSync(p);
  if (st.isDirectory()) {
    const c = findFile(p, 'conversations.json');
    if (!c) throw new Error(`no conversations.json inside ${p}`);
    const pj = findFile(p, 'projects.json');
    return { conversations: parse(fs.readFileSync(c), 'conversations.json'), projects: pj ? parse(fs.readFileSync(pj), 'projects.json') : null };
  }
  const head = Buffer.alloc(2);
  { const fd = fs.openSync(p, 'r'); fs.readSync(fd, head, 0, 2, 0); fs.closeSync(fd); }
  if (head[0] === 0x50 && head[1] === 0x4b) {
    const z = readZip(p);
    if (!z.has('conversations.json')) throw new Error(`no conversations.json inside ${path.basename(p)}`);
    return { conversations: parse(z.get('conversations.json')(), 'conversations.json'), projects: z.has('projects.json') ? parse(z.get('projects.json')(), 'projects.json') : null };
  }
  const pj = path.join(path.dirname(p), 'projects.json');
  return { conversations: parse(fs.readFileSync(p), path.basename(p)), projects: fs.existsSync(pj) ? parse(fs.readFileSync(pj), 'projects.json') : null };
}

function messageText(m) {
  if (typeof m.text === 'string' && m.text.trim()) return m.text;
  if (Array.isArray(m.content)) {
    return m.content.filter(b => b && (b.type === 'text' || b.type === undefined) && typeof b.text === 'string').map(b => b.text).join('\n');
  }
  return typeof m.content === 'string' ? m.content : '';
}

export function scanChatExport(inputPath, year) {
  const { conversations, projects } = loadExport(inputPath);
  const list = Array.isArray(conversations) ? conversations : (Array.isArray(conversations?.conversations) ? conversations.conversations : null);
  if (!list) throw new Error('conversations.json does not contain a list of chats');

  const A = newAgg();
  const src = touchSource(A, 'claude');
  const YEAR_START = new Date(year, 0, 1).getTime();
  const minuteMap = new Uint8Array(367 * 1440);
  const day = k => (A.days[k] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0 });
  const chat = { conversations: 0, messages: 0, artifacts: 0, attachments: 0, webSearches: 0, projects: 0, longest: null };

  for (const conv of list) {
    if (!conv || typeof conv !== 'object') continue;
    const raw = (Array.isArray(conv.chat_messages) && conv.chat_messages) || (Array.isArray(conv.messages) && conv.messages) || [];
    const msgs = raw.filter(m => m && typeof m === 'object')
      .map(m => ({ m, ts: Date.parse(m.created_at || m.updated_at || m.timestamp || conv.created_at) }))
      .filter(x => x.ts && new Date(x.ts).getFullYear() === year)
      .sort((a, b) => a.ts - b.ts);
    if (!msgs.length) continue;

    const S = { start: msgs[0].ts, end: msgs.at(-1).ts, activeMs: 0, prompts: 0, msgs: 0, text: '', textPrompts: 0, days: new Set() };
    let last = 0;
    for (const { m, ts } of msgs) {
      const d = new Date(ts), dk = dayKey(d);
      if (last && ts > last) {
        const add = Math.min(ts - last, GAP_CAP_MS);
        S.activeMs += add; day(dk).minutes += add / 60000; src.minutes += add / 60000;
        markMinuteRange(minuteMap, YEAR_START, ts - add, ts);
      } else {
        markMinuteRange(minuteMap, YEAR_START, ts, ts);
      }
      if (ts > last) last = ts;
      S.days.add(dk);
      const sender = String(m.sender || m.role || m.author?.role || m.author || '').toLowerCase();
      const text = messageText(m).trim();
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b?.type !== 'tool_use') continue;
        if (/artifact/i.test(b.name || '') && (b.input?.command || 'create') === 'create') chat.artifacts++;
        if (/web_search/i.test(b.name || '')) { chat.webSearches++; A.webSearches++; }
      }
      chat.attachments += (m.attachments?.length || 0) + (m.files?.length || 0);
      const model = m.model || conv.model;
      if (sender === 'assistant') {
        chat.messages++; S.msgs++; A.assistantTurns++; src.replies++; day(dk).msgs++;
        if (text) scoreReply(A, text);
        if (typeof model === 'string' && model) (A.models[model] ||= { msgs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, explicitUsd: 0 }).msgs++;
      } else if (sender === 'human' || sender === 'user') {
        chat.messages++;
        if (!text) continue;
        A.prompts++; src.prompts++; S.prompts++; day(dk).prompts++;
        A.hours[d.getHours()]++; A.weekdays[d.getDay()]++;
        inc(A.entrypoints, 'claude.ai');
        const words = scorePrompt(A, text);
        if (S.textPrompts < 3) { S.text += ' ' + text.slice(0, 1500); S.textPrompts++; }
        if (!A.firstPrompt || ts < A.firstPrompt.ts) A.firstPrompt = { ts, text: text.replace(/\s+/g, ' ').slice(0, 160), project: 'claude.ai', source: 'Claude App' };
        if (!A.longestPrompt || words > A.longestPrompt.words) A.longestPrompt = { ts, words };
      }
    }
    if (!S.prompts) continue;
    chat.conversations++; src.sessions++;
    for (const k of S.days) day(k).sessions++;
    if (!chat.longest || msgs.length > chat.longest.messages) {
      chat.longest = { name: String(conv.name || '').trim().slice(0, 80) || 'Chat sem título', messages: msgs.length, date: dayKey(new Date(S.start)) };
    }
    A.sessions.push({
      source: 'claude', project: 'claude.ai', cwd: null, start: S.start, end: S.end,
      activeMin: Math.round(S.activeMs / 60000), prompts: S.prompts, msgs: S.msgs,
      tokens: 0, entry: 'claude.ai', cat: categorize(S.text), weekday: new Date(S.start).getDay(),
    });
  }
  if (Array.isArray(projects)) chat.projects = projects.filter(p => !p?.created_at || new Date(p.created_at).getFullYear() === year).length;
  return { agg: A, minuteMap, chat };
}
