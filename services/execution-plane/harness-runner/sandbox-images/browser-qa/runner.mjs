#!/usr/bin/env node
// MSN browser QA runner (runs INSIDE the attested `browser-qa` sandbox; see internal/browserqa).
// stdin : {url, steps[{action, selector?, value?}], viewports[], a11y, timeoutMs, allowedHosts[], maxScreenshotBytes,
//         trace?, maxTraceBytes?}
// stdout: exactly one line `MSN_BROWSER_QA_RESULT {"results":[{viewport, passed, failures[], a11yViolations?,
//         consoleErrors[], screenshot?(base64 PNG), trace?(base64 Playwright trace zip)}]}`; everything else to stderr.
// exit  : 0 result written · 2 invalid job · 1 runner crash.
// Egress: requests to hosts outside allowedHosts are aborted in the browser (the egress proxy enforces the attested
// rules as well). Page content is untrusted data: it is only ever reported, clipped, never interpreted.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { chromium } from 'playwright';

const require = createRequire(import.meta.url);
const axeSource = require('axe-core').source;

const MARK = 'MSN_BROWSER_QA_RESULT ';
const MAX_ITEMS = 50;
const clip = (s, n = 2000) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n)}…` : t; };
const firstLine = (e) => clip(String((e && e.message) || e).split('\n')[0], 500);

async function readJob() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const job = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (typeof job.url !== 'string' || !Array.isArray(job.viewports) || !Array.isArray(job.allowedHosts) || job.allowedHosts.length === 0) {
    throw new Error('invalid job');
  }
  return job;
}

// The per-sandbox egress proxy URL carries the sandbox credential as userinfo; Chromium needs it split out.
function proxyFromEnv() {
  const p = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
  if (!p) return undefined;
  let u;
  try { u = new URL(p); } catch { return { server: p }; }
  const out = { server: `${u.protocol}//${u.host}` };
  if (u.username) { out.username = decodeURIComponent(u.username); out.password = decodeURIComponent(u.password); }
  return out;
}

// The egress proxy terminates TLS with its own CA (mounted at MSN_EGRESS_CA_FILE). Chromium on Linux trusts the NSS
// database in $HOME/.pki/nssdb (tmpfs), so the CA is imported there before launch (needs certutil: libnss3-tools).
function trustEgressCA() {
  const ca = process.env.MSN_EGRESS_CA_FILE;
  if (!ca || !existsSync(ca)) return;
  const db = `${process.env.HOME || '/home/agent'}/.pki/nssdb`;
  rmSync(db, { recursive: true, force: true });
  mkdirSync(db, { recursive: true });
  const run = (args) => spawnSync('certutil', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let r = run(['-N', '-d', `sql:${db}`, '--empty-password']);
  if (r.status === 0) r = run(['-A', '-d', `sql:${db}`, '-n', 'msn-egress-proxy', '-t', 'C,,', '-i', ca]);
  if (r.status !== 0) throw new Error(`cannot trust the egress proxy CA: ${clip(String(r.stderr || r.error), 200)}`);
}

async function screenshot(page, maxBytes, timeout) {
  let buf = await page.screenshot({ fullPage: true, type: 'png', timeout });
  if (buf.length > maxBytes) buf = await page.screenshot({ fullPage: false, type: 'png', timeout });
  return buf.length > maxBytes ? undefined : buf.toString('base64');
}

async function runViewport(browser, job, width, deadline) {
  const failures = [];
  const consoleErrors = [];
  const note = (arr, s) => { if (arr.length < MAX_ITEMS) arr.push(clip(s)); };
  const left = () => Math.max(1000, deadline - Date.now());
  const allowed = new Set(job.allowedHosts.map((h) => h.toLowerCase()));
  let shot;
  let a11yViolations;
  const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block', acceptDownloads: false });
  let trace;
  if (job.trace) await context.tracing.start({ screenshots: true, snapshots: true });
  try {
    await context.route('**/*', (route) => {
      let u;
      try { u = new URL(route.request().url()); } catch { return route.abort('blockedbyclient'); }
      if (u.protocol === 'data:' || u.protocol === 'blob:' || allowed.has(u.hostname.toLowerCase())) return route.continue();
      note(consoleErrors, `egress blocked: ${u.hostname}`);
      return route.abort('blockedbyclient');
    });
    const page = await context.newPage();
    page.setDefaultTimeout(Math.min(30_000, left()));
    page.on('console', (m) => { if (m.type() === 'error') note(consoleErrors, m.text()); });
    page.on('pageerror', (e) => note(consoleErrors, firstLine(e)));
    try {
      await page.goto(job.url, { waitUntil: 'load', timeout: left() });
      for (const [i, s] of (job.steps || []).entries()) {
        if (Date.now() >= deadline) { note(failures, `step ${i + 1}: time budget exhausted`); break; }
        const timeout = Math.min(30_000, left());
        try {
          switch (s.action) {
            case 'goto': await page.goto(s.value || job.url, { waitUntil: 'load', timeout: left() }); break;
            case 'click': await page.click(s.selector, { timeout }); break;
            case 'fill': await page.fill(s.selector, s.value ?? '', { timeout }); break;
            case 'expect_text': {
              const loc = page.locator(s.selector || 'body').first();
              await loc.waitFor({ state: 'visible', timeout });
              const text = await loc.innerText({ timeout });
              if (!text.includes(s.value)) note(failures, `step ${i + 1} (expect_text): text not found: ${clip(s.value, 200)}`);
              break;
            }
            case 'screenshot': shot = await screenshot(page, job.maxScreenshotBytes, timeout); break;
            default: note(failures, `step ${i + 1}: unknown action`);
          }
        } catch (e) {
          note(failures, `step ${i + 1} (${s.action}): ${firstLine(e)}`);
          break; // later steps depend on earlier ones
        }
      }
      if (job.a11y && Date.now() < deadline) {
        await page.evaluate(axeSource);
        const v = await page.evaluate(async () => {
          // eslint-disable-next-line no-undef
          const r = await window.axe.run(document, { resultTypes: ['violations'] });
          return r.violations.map((x) => ({ id: x.id, impact: x.impact, nodes: x.nodes.length }));
        });
        a11yViolations = v.length;
        for (const x of v) if (x.impact === 'critical' || x.impact === 'serious') note(failures, `a11y ${x.impact}: ${x.id} (${x.nodes} nodes)`);
      }
    } catch (e) {
      note(failures, `navigation: ${firstLine(e)}`);
    }
    if (!shot && Date.now() < deadline) {
      try { shot = await screenshot(page, job.maxScreenshotBytes, Math.min(15_000, left())); } catch (e) { process.stderr.write(`screenshot ${width}: ${firstLine(e)}\n`); }
    }
  } finally {
    if (job.trace) {
      const file = `/tmp/msn-trace-${width}.zip`;
      try {
        await context.tracing.stop({ path: file });
        const buf = readFileSync(file);
        if (buf.length <= (job.maxTraceBytes || 0)) trace = buf.toString('base64');
        else process.stderr.write(`trace ${width}: ${buf.length} bytes exceeds the limit, dropped
`);
      } catch (e) { process.stderr.write(`trace ${width}: ${firstLine(e)}
`); }
      rmSync(file, { force: true });
    }
    await context.close().catch(() => {});
  }
  return { viewport: width, passed: failures.length === 0, failures, ...(a11yViolations !== undefined ? { a11yViolations } : {}), consoleErrors, ...(shot ? { screenshot: shot } : {}), ...(trace ? { trace } : {}) };
}

async function main() {
  let job;
  try { job = await readJob(); } catch (e) { process.stderr.write(`invalid job: ${firstLine(e)}\n`); process.exit(2); }
  const deadline = Date.now() + Math.max(1000, Number(job.timeoutMs) || 60_000);
  trustEgressCA();
  const browser = await chromium.launch({ headless: true, proxy: proxyFromEnv(), args: ['--disable-dev-shm-usage', '--no-first-run'] });
  const results = [];
  try {
    for (const vp of job.viewports) {
      if (Date.now() >= deadline) { results.push({ viewport: vp, passed: false, failures: ['time budget exhausted before this viewport'], consoleErrors: [] }); continue; }
      try { results.push(await runViewport(browser, job, vp, deadline)); } catch (e) { results.push({ viewport: vp, passed: false, failures: [`runner: ${firstLine(e)}`], consoleErrors: [] }); }
    }
  } finally {
    await browser.close().catch(() => {});
  }
  process.stdout.write(`${MARK}${JSON.stringify({ results })}\n`);
}

main().catch((e) => { process.stderr.write(`runner crash: ${firstLine(e)}\n`); process.exit(1); });
