#!/usr/bin/env node
// Deployment SEO Robots & Noindex Regression Check — local actor core (task 8e21cb02).
// Plain Node.js (v18+), no third-party dependencies.
//
// The robots.txt and noindex logic is reused unchanged from
// /home/entral/projects/apify-deployment-seo-robots-noindex-regression-check/actor/main.js
// (parseRobots, patternToRegex, robotsDecision, getRobots, metaNoindex, headerNoindex,
// fetchText, stableStringify, input clamps). This file adds canonical, title and
// meta_description checks and the pass/fail contract below.
//
// Input (local: JSON file path as argv[2] or JSON on stdin; platform: default KV store INPUT):
//   { "criticalPages": ["https://example.com/pricing"], "timeoutMs": 15000, "maxPages": 50 }
//
// One row per page (sorted by url):
//   { "url", "status": "pass"|"fail",
//     "checks": { "noindex", "robots", "canonical", "title", "meta_description" }  each "ok"|"fail"|"error",
//     "failures": [names of checks that are not "ok", in the fixed check order],
//     "http_status", "final_url", "noindex_source", "robots_rule", "robots_txt_http_status",
//     "canonical", "title", "meta_description", "evidence" }
// Check rules:
//   noindex           ok = no noindex/none in <meta name=robots|googlebot> or X-Robots-Tag (generic/googlebot scope)
//   robots            ok = robots.txt (User-agent: *) does not disallow the path; 4xx robots.txt = no rules;
//                     "error" when robots.txt is not evaluable (5xx / network)
//   canonical         ok = no canonical declared, or every declared canonical (<link rel=canonical>, HTTP Link
//                     header) resolves to the page's final URL (fragment ignored); "fail" if it points elsewhere
//   title             ok = <title> present and non-empty after trimming
//   meta_description  ok = <meta name="description"> present with non-empty content
//   A page that does not answer 2xx (or cannot be fetched) gets "error" on the HTML-based checks.
// status "pass" only when all five checks are "ok"; otherwise "fail".
// Same input against an unchanged site => byte-identical output (stable key order, sorted rows).

'use strict';

const fs = require('fs');

function fail(msg) {
  process.stderr.write('ERROR: ' + msg + '\n');
  process.exit(2);
}

const API_BASE = (process.env.SRNRC_API_BASE || 'https://api.apify.com').replace(/\/+$/, '');
const UA = 'entral-deployment-seo-robots-noindex-regression-check/1.1';
const CHECK_NAMES = ['noindex', 'robots', 'canonical', 'title', 'meta_description'];

// ---- platform I/O (unchanged from reference) -------------------------------

function platformMode() {
  return !!(process.env.ACTOR_DEFAULT_KEY_VALUE_STORE_ID || process.env.APIFY_DEFAULT_KEY_VALUE_STORE_ID);
}

function platformEnv() {
  const token = process.env.APIFY_TOKEN;
  const kv = process.env.ACTOR_DEFAULT_KEY_VALUE_STORE_ID || process.env.APIFY_DEFAULT_KEY_VALUE_STORE_ID;
  const ds = process.env.ACTOR_DEFAULT_DATASET_ID || process.env.APIFY_DEFAULT_DATASET_ID;
  if (!token || !kv || !ds) fail('platform mode requires APIFY_TOKEN, ACTOR_DEFAULT_KEY_VALUE_STORE_ID and ACTOR_DEFAULT_DATASET_ID');
  return { token, kv, ds };
}

async function readPlatformInput() {
  const e = platformEnv();
  const key = process.env.ACTOR_INPUT_KEY || 'INPUT';
  const url = API_BASE + '/v2/key-value-stores/' + e.kv + '/records/' + encodeURIComponent(key);
  const res = await fetch(url, { headers: { authorization: 'Bearer ' + e.token } });
  if (!res.ok) fail('reading platform input failed: HTTP ' + res.status);
  const body = await res.json();
  const wrapped = body && typeof body === 'object' && !Array.isArray(body) && body.criticalPages === undefined && body.data && typeof body.data === 'object';
  const raw = wrapped ? (body.data.value !== undefined ? body.data.value : body.data) : body;
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (e2) { fail('platform input is not valid JSON: ' + e2.message); }
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) fail('platform input must be a JSON object');
  return raw;
}

const CHUNK = 500;
async function pushRows(rows) {
  const e = platformEnv();
  const url = API_BASE + '/v2/datasets/' + e.ds + '/items';
  for (let i = 0; i < rows.length; i += CHUNK) {
    const body = JSON.stringify(rows.slice(i, i + CHUNK));
    let lastErr = '';
    let done = false;
    for (let attempt = 1; attempt <= 3 && !done; attempt++) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { authorization: 'Bearer ' + e.token, 'content-type': 'application/json' },
          body,
        });
        if (res.ok) { done = true; break; }
        lastErr = 'HTTP ' + res.status + ': ' + (await res.text()).slice(0, 300);
      } catch (err) {
        lastErr = (err.cause && err.cause.code) || err.message;
      }
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
    if (!done) fail('pushing rows to dataset failed: ' + lastErr);
  }
}

function readInput() {
  let raw = null;
  if (process.argv[2]) {
    const p = process.argv[2];
    try { raw = fs.readFileSync(p, 'utf8'); }
    catch (e) { fail('cannot read input file ' + p + ': ' + e.message); }
  } else {
    try { raw = fs.readFileSync(0, 'utf8'); }
    catch (e) { fail('no input: pass a JSON file path as argv[2] or pipe JSON on stdin'); }
  }
  let obj;
  try { obj = JSON.parse(raw); }
  catch (e) { fail('input is not valid JSON: ' + e.message); }
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) fail('input must be a JSON object');
  return obj;
}

function normUrl(u) {
  return String(u).trim().replace(/\s+/g, '');
}

async function fetchText(url, timeoutMs) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      redirect: 'follow',
      headers: { 'user-agent': UA, accept: 'text/html,text/plain;q=0.9,*/*;q=0.5' },
    });
    const text = await res.text();
    return { status: res.status, text, finalUrl: res.url || url, headers: res.headers };
  } finally {
    clearTimeout(t);
  }
}

function errReason(e, timeoutMs) {
  return e.name === 'AbortError' ? 'timeout after ' + timeoutMs + 'ms' : ((e.cause && e.cause.code) || e.message);
}

// ---- robots.txt (unchanged from reference) ---------------------------------

function parseRobots(text) {
  const rules = [];
  let inStar = false;
  let prevWasAgent = false;
  for (const lineRaw of String(text).split(/\r?\n/)) {
    const line = lineRaw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const field = m[1].toLowerCase();
    const value = m[2].trim();
    if (field === 'user-agent') {
      if (!prevWasAgent) inStar = false;
      if (value === '*') inStar = true;
      prevWasAgent = true;
      continue;
    }
    prevWasAgent = false;
    if (!inStar) continue;
    if (field === 'allow' || field === 'disallow') {
      if (value === '') continue;
      rules.push({ allow: field === 'allow', pattern: value });
    }
  }
  return rules;
}

function patternToRegex(p) {
  let anchored = false;
  if (p.endsWith('$')) { anchored = true; p = p.slice(0, -1); }
  const src = p.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp('^' + src + (anchored ? '$' : ''));
}

function robotsDecision(rules, pathAndQuery) {
  let best = null;
  for (const r of rules) {
    let re;
    try { re = patternToRegex(r.pattern); } catch (e) { continue; }
    if (!re.test(pathAndQuery)) continue;
    if (!best || r.pattern.length > best.pattern.length || (r.pattern.length === best.pattern.length && r.allow && !best.allow)) best = r;
  }
  if (!best) return { disallowed: false, rule: null };
  return { disallowed: !best.allow, rule: (best.allow ? 'Allow: ' : 'Disallow: ') + best.pattern };
}

const robotsCache = new Map();
async function getRobots(origin, timeoutMs) {
  if (robotsCache.has(origin)) return robotsCache.get(origin);
  let out;
  try {
    const r = await fetchText(origin + '/robots.txt', timeoutMs);
    if (r.status >= 200 && r.status < 300) out = { http: r.status, rules: parseRobots(r.text), evaluable: true };
    else if (r.status >= 400 && r.status < 500) out = { http: r.status, rules: [], evaluable: true };
    else out = { http: r.status, rules: [], evaluable: false, reason: 'robots.txt HTTP ' + r.status };
  } catch (e) {
    out = { http: null, rules: [], evaluable: false, reason: 'robots.txt ' + errReason(e, timeoutMs) };
  }
  robotsCache.set(origin, out);
  return out;
}

// ---- noindex detection (unchanged from reference) --------------------------

function hasNoindexToken(content) {
  const toks = String(content).toLowerCase().split(/[\s,]+/).filter(Boolean);
  return toks.includes('noindex') || toks.includes('none');
}

function metaNoindex(html) {
  const re = /<meta\b[^>]*>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const tag = m[0];
    const nm = tag.match(/\bname\s*=\s*["']?([\w-]+)["']?/i);
    if (!nm || !/^(robots|googlebot)$/i.test(nm[1])) continue;
    const cm = tag.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const content = cm ? (cm[1] !== undefined ? cm[1] : cm[2] !== undefined ? cm[2] : cm[3]) : '';
    if (hasNoindexToken(content)) return 'meta ' + nm[1].toLowerCase() + ' "' + content.trim() + '"';
  }
  return null;
}

function headerNoindex(headers) {
  const v = headers && headers.get ? headers.get('x-robots-tag') : null;
  if (!v) return null;
  let scopeOk = true;
  for (const part of String(v).split(',')) {
    let p = part.trim();
    const sm = p.match(/^([A-Za-z0-9-]+)\s*:\s*(.*)$/);
    if (sm && !/^unavailable_after$/i.test(sm[1])) {
      scopeOk = /^(googlebot|\*)$/i.test(sm[1]);
      p = sm[2];
    }
    if (scopeOk && hasNoindexToken(p)) return 'X-Robots-Tag "' + v.trim() + '"';
  }
  return null;
}

// ---- new: canonical / title / meta description -----------------------------

function headOf(html) {
  const s = String(html);
  const end = s.search(/<\/head\s*>/i);
  return end >= 0 ? s.slice(0, end) : s.slice(0, 200000);
}

function attr(tag, name) {
  const re = new RegExp('\\b' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i');
  const m = tag.match(re);
  if (!m) return null;
  return m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3];
}

function decodeEntities(s) {
  return String(s)
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
}

function extractTitle(html) {
  const m = headOf(html).match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i);
  if (!m) return null;
  return decodeEntities(m[1]).replace(/\s+/g, ' ').trim();
}

function extractMetaDescription(html) {
  const re = /<meta\b[^>]*>/gi;
  const head = headOf(html);
  let m;
  while ((m = re.exec(head)) !== null) {
    const nm = attr(m[0], 'name');
    if (nm && nm.trim().toLowerCase() === 'description') {
      const c = attr(m[0], 'content');
      return c === null ? '' : decodeEntities(c).replace(/\s+/g, ' ').trim();
    }
  }
  return null;
}

// Canonical hrefs from <link rel="canonical"> in <head> and from the HTTP Link header.
function extractCanonicals(html, headers) {
  const out = [];
  const re = /<link\b[^>]*>/gi;
  const head = headOf(html);
  let m;
  while ((m = re.exec(head)) !== null) {
    const rel = attr(m[0], 'rel');
    if (!rel || !rel.toLowerCase().split(/\s+/).includes('canonical')) continue;
    const href = attr(m[0], 'href');
    out.push({ href: href === null ? '' : decodeEntities(href).trim(), source: 'link' });
  }
  const lh = headers && headers.get ? headers.get('link') : null;
  if (lh) {
    for (const part of String(lh).split(/,(?=\s*<)/)) {
      const lm = part.match(/^\s*<([^>]*)>(.*)$/);
      if (!lm) continue;
      const relm = lm[2].match(/;\s*rel\s*=\s*"?([^";]+)"?/i);
      if (relm && relm[1].toLowerCase().split(/\s+/).includes('canonical')) out.push({ href: lm[1].trim(), source: 'Link header' });
    }
  }
  return out;
}

function comparableUrl(u) {
  const x = new URL(u);
  x.hash = '';
  return x.href;
}

function canonicalCheck(canonicals, finalUrl) {
  if (!canonicals.length) return { result: 'ok', value: null, note: 'no canonical declared' };
  const self = comparableUrl(finalUrl);
  const resolved = [];
  for (const c of canonicals) {
    let abs;
    try { abs = c.href ? comparableUrl(new URL(c.href, finalUrl).href) : null; } catch (e) { abs = null; }
    if (!abs) return { result: 'fail', value: c.href, note: 'invalid canonical href "' + c.href + '" (' + c.source + ')' };
    resolved.push(abs);
    if (abs !== self) return { result: 'fail', value: abs, note: 'canonical points elsewhere: ' + abs + ' (' + c.source + ')' };
  }
  return { result: 'ok', value: resolved[0], note: 'self-canonical' };
}

// ---- rows -------------------------------------------------------------------

function makeRow(url, checks, extra) {
  const failures = CHECK_NAMES.filter((k) => checks[k] !== 'ok');
  const orderedChecks = {};
  for (const k of CHECK_NAMES) orderedChecks[k] = checks[k];
  return {
    url: url,
    status: failures.length ? 'fail' : 'pass',
    checks: orderedChecks,
    failures: failures,
    http_status: extra.http_status === undefined ? null : extra.http_status,
    final_url: extra.final_url === undefined ? null : extra.final_url,
    noindex_source: extra.noindex_source === undefined ? null : extra.noindex_source,
    robots_rule: extra.robots_rule === undefined ? null : extra.robots_rule,
    robots_txt_http_status: extra.robots_txt_http_status === undefined ? null : extra.robots_txt_http_status,
    canonical: extra.canonical === undefined ? null : extra.canonical,
    title: extra.title === undefined ? null : extra.title,
    meta_description: extra.meta_description === undefined ? null : extra.meta_description,
    evidence: extra.evidence,
  };
}

const ALL_ERROR = { noindex: 'error', robots: 'error', canonical: 'error', title: 'error', meta_description: 'error' };

async function checkPage(url, timeoutMs) {
  let u;
  try { u = new URL(url); } catch (e) { u = null; }
  if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) {
    return makeRow(url, ALL_ERROR, { evidence: 'not an absolute http(s) URL' });
  }
  const robots = await getRobots(u.origin, timeoutMs);
  let robotsResult = 'error';
  let rule = null;
  if (robots.evaluable) {
    const d = robotsDecision(robots.rules, u.pathname + u.search);
    robotsResult = d.disallowed ? 'fail' : 'ok';
    rule = d.rule;
  }
  const robotsEv = robots.evaluable
    ? 'robots.txt HTTP ' + robots.http + ': ' + (robotsResult === 'fail' ? 'DISALLOWED' : 'allowed') + (rule ? ' (' + rule + ')' : '')
    : 'robots.txt not evaluable (' + robots.reason + ')';

  let r;
  try {
    r = await fetchText(url, timeoutMs);
  } catch (e) {
    return makeRow(url, Object.assign({}, ALL_ERROR, { robots: robotsResult }), {
      robots_rule: rule, robots_txt_http_status: robots.http,
      evidence: errReason(e, timeoutMs) + '; ' + robotsEv,
    });
  }
  const is2xx = r.status >= 200 && r.status < 300;
  const hdr = headerNoindex(r.headers);
  const isHtml = /html/i.test(r.headers.get('content-type') || '') || /<html|<head|<meta/i.test(r.text.slice(0, 5000));
  const meta = isHtml ? metaNoindex(r.text) : null;
  const src = hdr || meta;

  const checks = { noindex: 'error', robots: robotsResult, canonical: 'error', title: 'error', meta_description: 'error' };
  const extra = {
    http_status: r.status, final_url: r.finalUrl, noindex_source: src,
    robots_rule: rule, robots_txt_http_status: robots.http,
  };
  const ev = ['HTTP ' + r.status + ' from ' + r.finalUrl, robotsEv];
  if (!is2xx) {
    if (src) checks.noindex = 'fail';
    ev.push('page not 2xx: HTML checks not evaluable');
  } else {
    checks.noindex = src ? 'fail' : 'ok';
    ev.push(src ? 'NOINDEX via ' + src : 'no noindex found');
    const html = isHtml ? r.text : '';
    const can = canonicalCheck(extractCanonicals(html, r.headers), r.finalUrl);
    checks.canonical = can.result;
    extra.canonical = can.value;
    ev.push(can.note);
    const title = extractTitle(html);
    checks.title = title ? 'ok' : 'fail';
    extra.title = title;
    ev.push(title === null ? 'no <title>' : title ? 'title present' : 'empty <title>');
    const desc = extractMetaDescription(html);
    checks.meta_description = desc ? 'ok' : 'fail';
    extra.meta_description = desc;
    ev.push(desc === null ? 'no meta description' : desc ? 'meta description present' : 'empty meta description');
  }
  extra.evidence = ev.join('; ');
  return makeRow(url, checks, extra);
}

function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const keys = Object.keys(v).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}

// Human-readable verdict for one row, built only from the row's own values.
function verdictLine(row) {
  const checks = '{' + CHECK_NAMES.map((k) => JSON.stringify(k) + ': ' + JSON.stringify(row.checks[k])).join(', ') + '}';
  let s = row.url + ' => status: ' + JSON.stringify(row.status);
  for (const f of row.failures) s += ' and failures includes ' + JSON.stringify(f);
  return s + ' and checks: ' + checks;
}

async function run(input) {
  const timeoutMs = Math.max(1000, Math.min(60000, Number(input.timeoutMs) || 15000));
  const maxPages = Math.max(1, Math.min(500, Number(input.maxPages) || 50));
  const pagesIn = Array.isArray(input.criticalPages) ? input.criticalPages.map(normUrl).filter(Boolean) : [];
  if (!pagesIn.length) throw new Error('criticalPages must be a non-empty array of absolute URLs');
  const pages = [...new Set(pagesIn)].sort().slice(0, maxPages);
  const rows = [];
  for (const p of pages) rows.push(await checkPage(p, timeoutMs));
  rows.sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
  const summary = { total_pages: rows.length, pass: 0, fail: 0 };
  for (const k of CHECK_NAMES) summary[k + '_not_ok'] = 0;
  for (const r of rows) {
    summary[r.status]++;
    for (const f of r.failures) summary[f + '_not_ok']++;
  }
  return { summary, rows };
}

async function main() {
  const onPlatform = platformMode();
  const input = onPlatform ? await readPlatformInput() : readInput();
  let out;
  try { out = await run(input); } catch (e) { fail(e.message); }
  if (onPlatform) {
    await pushRows(out.rows);
    process.stdout.write('summary ' + stableStringify(out.summary) + '\n');
    process.stdout.write('pushed ' + out.rows.length + ' dataset rows\n');
    return;
  }
  process.stdout.write(stableStringify(out) + '\n');
}

if (require.main === module) {
  main().catch((e) => {
    process.stderr.write('FATAL: ' + ((e && e.stack) || e) + '\n');
    process.exit(1);
  });
} else {
  module.exports = {
    CHECK_NAMES, run, checkPage, verdictLine, stableStringify,
    parseRobots, robotsDecision, metaNoindex, headerNoindex,
    extractTitle, extractMetaDescription, extractCanonicals, canonicalCheck,
  };
}
