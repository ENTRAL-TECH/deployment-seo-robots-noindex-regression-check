#!/usr/bin/env node
// Mock-server test harness for src/actor.js (task 8e21cb02).
// Starts a node http server on 127.0.0.1, runs the actor CLI end-to-end (child process, like a customer would),
// and writes the two test files into the project root:
//   customer-test.json  line 1 = actor stdout (JSON {summary,rows}) for input {criticalPages:[/clean]}
//                       then one "VERDICT ..." line per row, generated from the row values
//   edge-test.json      same, for input {criticalPages:[/noindex]}
// Extra self-checks (robots disallow, canonical elsewhere, missing title/description, X-Robots-Tag, 404,
// determinism) are asserted and written to tests/out/. Exit code 0 only if every assertion holds.
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { verdictLine, CHECK_NAMES } = require('../src/actor.js');

const ROOT = path.resolve(__dirname, '..');
const ACTOR = path.join(ROOT, 'src', 'actor.js');
const OUT = path.join(__dirname, 'out');
const PORT = Number(process.env.MOCK_PORT) || 47613; // fixed so output files are reproducible byte-for-byte
const BASE = 'http://127.0.0.1:' + PORT;

function page(p, { title, desc, canonical, robotsMeta } = {}) {
  return '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n' +
    (title !== undefined ? '<title>' + title + '</title>\n' : '') +
    (desc !== undefined ? '<meta name="description" content="' + desc + '">\n' : '') +
    (canonical !== undefined ? '<link rel="canonical" href="' + canonical + '">\n' : '') +
    (robotsMeta !== undefined ? '<meta name="robots" content="' + robotsMeta + '">\n' : '') +
    '</head>\n<body><h1>' + p + '</h1></body>\n</html>\n';
}

const ROUTES = {
  '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nDisallow: /private/\nAllow: /\n' },
  '/clean': { body: page('/clean', { title: 'Clean page', desc: 'A page that must stay indexable.', canonical: BASE + '/clean' }) },
  '/noindex': { body: page('/noindex', { title: 'Accidentally noindexed', desc: 'Staging robots meta leaked to production.', canonical: BASE + '/noindex', robotsMeta: 'noindex, nofollow' }) },
  // extra self-check pages
  '/private/page': { body: page('/private/page', { title: 'Private', desc: 'Disallowed by robots.txt.', canonical: BASE + '/private/page' }) },
  '/canon-elsewhere': { body: page('/canon-elsewhere', { title: 'Dup', desc: 'Canonical points to home.', canonical: '/' }) },
  '/no-title-desc': { body: page('/no-title-desc', { canonical: '/no-title-desc' }) },
  '/xrobots': { headers: { 'X-Robots-Tag': 'noindex' }, body: page('/xrobots', { title: 'Header noindex', desc: 'X-Robots-Tag header.' }) },
};

function startServer() {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, BASE);
    const r = ROUTES[u.pathname];
    if (!r) { res.writeHead(404, { 'content-type': 'text/html' }); res.end('<html><head><title>404</title></head></html>'); return; }
    res.writeHead(200, Object.assign({ 'content-type': (r.type || 'text/html') + '; charset=utf-8' }, r.headers || {}));
    res.end(r.body);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(PORT, '127.0.0.1', () => resolve(server));
  });
}

function runActor(name, input) {
  const inFile = path.join(OUT, name + '-input.json');
  fs.writeFileSync(inFile, JSON.stringify(input, null, 2) + '\n');
  return inFile;
}

function execActor(inFile) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [ACTOR, inFile], { timeout: 60000 }, (err, stdout, stderr) => {
      if (err) reject(new Error('actor failed: ' + err.message + '\n' + stderr));
      else resolve(stdout);
    });
  });
}

const problems = [];
function expect(cond, msg) { if (!cond) problems.push(msg); console.log((cond ? 'PASS ' : 'FAIL ') + msg); }

function testFile(stdout) {
  const parsed = JSON.parse(stdout);
  const lines = [stdout.trim()];
  for (const row of parsed.rows) lines.push('VERDICT ' + verdictLine(row));
  return { parsed, text: lines.join('\n') + '\n' };
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const server = await startServer();
  try {
    // customer case
    const custIn = runActor('customer', { criticalPages: [BASE + '/clean'], timeoutMs: 5000 });
    const c1 = await execActor(custIn);
    const c2 = await execActor(custIn);
    expect(c1 === c2, 'customer: two runs byte-identical');
    const cust = testFile(c1);
    fs.writeFileSync(path.join(ROOT, 'customer-test.json'), cust.text);
    const cr = cust.parsed.rows[0];
    expect(cust.parsed.rows.length === 1, 'customer: exactly 1 row');
    expect(cr.status === 'pass', 'customer: /clean status pass');
    expect(CHECK_NAMES.every((k) => cr.checks[k] === 'ok'), 'customer: all 5 checks ok');
    expect(Array.isArray(cr.failures) && cr.failures.length === 0, 'customer: failures empty');

    // edge case
    const edgeIn = runActor('edge', { criticalPages: [BASE + '/noindex'], timeoutMs: 5000 });
    const e1 = await execActor(edgeIn);
    const e2 = await execActor(edgeIn);
    expect(e1 === e2, 'edge: two runs byte-identical');
    const edge = testFile(e1);
    fs.writeFileSync(path.join(ROOT, 'edge-test.json'), edge.text);
    const er = edge.parsed.rows[0];
    expect(er.status === 'fail', 'edge: /noindex status fail');
    expect(er.failures.includes('noindex'), 'edge: failures includes "noindex"');
    expect(er.checks.noindex === 'fail' && er.failures.length === 1, 'edge: only the noindex check fails');

    // extra self-checks
    const extraIn = runActor('extra', { criticalPages: ['/private/page', '/canon-elsewhere', '/no-title-desc', '/xrobots', '/gone', '/clean'].map((p) => BASE + p), timeoutMs: 5000 });
    const x = JSON.parse(await execActor(extraIn));
    fs.writeFileSync(path.join(OUT, 'extra-output.json'), JSON.stringify(x, null, 2) + '\n');
    const by = Object.fromEntries(x.rows.map((r) => [new URL(r.url).pathname, r]));
    const f = (p) => by[p].failures.join(',');
    expect(f('/private/page') === 'robots', 'extra: robots.txt Disallow -> failures [robots]');
    expect(f('/canon-elsewhere') === 'canonical', 'extra: canonical elsewhere -> failures [canonical]');
    expect(f('/no-title-desc') === 'title,meta_description', 'extra: missing title+description -> failures [title,meta_description]');
    expect(f('/xrobots') === 'noindex', 'extra: X-Robots-Tag noindex -> failures [noindex]');
    expect(by['/gone'].status === 'fail' && by['/gone'].http_status === 404, 'extra: 404 page -> fail');
    expect(by['/clean'].status === 'pass', 'extra: /clean still pass in mixed input');
    expect(x.summary.total_pages === 6 && x.summary.pass === 1 && x.summary.fail === 5, 'extra: summary 6 pages, 1 pass, 5 fail');
  } finally {
    server.close();
  }
  console.log(problems.length ? 'RESULT: ' + problems.length + ' assertion(s) failed' : 'RESULT: all assertions passed');
  process.exit(problems.length ? 1 : 0);
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
