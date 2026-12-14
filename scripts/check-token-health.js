#!/usr/bin/env node
'use strict';
// Token health alarm. Probes GET /repos/{repo}/traffic/views for every configured repo with the
// same owner->token mapping the sync scripts use, compares with the previous run's saved state
// and exits 2 when something that used to work stopped (or a token is dead / about to expire).
//
// Never prints token values. State file records only repo names, status codes and timestamps.
const fs = require('fs');
const https = require('https');
const { readJsonRecovering } = require('./lib/read-json-recovering');

const args = process.argv.slice(2);
const getArg = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`${name}=`));
  return hit ? hit.slice(name.length + 1) : fallback;
};
const configPath = getArg('--config', 'repos.json');
const statePath = getArg('--stateFile', 'data/raw/_token-health.json');
const reportPath = getArg('--report', 'token-health-report.md');
const warnDays = Number(getArg('--warnDays', '14'));

// secret name -> value. DEVNET_TOKEN covers CiscoDevNet-owned repos, TRAFFIC_PAT everything else.
const tokens = { TRAFFIC_PAT: process.env.GITHUB_TOKEN || '', DEVNET_TOKEN: process.env.DEVNET_TOKEN || '' };
const tokenNameForOwner = (owner) => (owner.toLowerCase() === 'ciscodevnet' ? 'DEVNET_TOKEN' : 'TRAFFIC_PAT');

const probe = (repo, token) => new Promise((resolve) => {
  const req = https.get(`https://api.github.com/repos/${repo}/traffic/views`, {
    headers: {
      'User-Agent': 'traffic-dashboard-token-health',
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
    },
  }, (res) => {
    let body = '';
    res.on('data', (c) => { body += c; });
    res.on('end', () => {
      let message = '';
      try { message = String(JSON.parse(body).message || ''); } catch (e) { /* non-JSON body */ }
      message = message.replace(/https?:\/\/\S+/g, '').trim().slice(0, 110);
      resolve({ status: res.statusCode, message, expires: res.headers['github-authentication-token-expiration'] || null });
    });
  });
  req.on('error', (err) => resolve({ status: 0, message: `network error: ${err.code || err.message}`, expires: null }));
});

const parseExpiry = (s) => { const t = Date.parse(String(s || '').replace(' UTC', 'Z').replace(' ', 'T')); return Number.isNaN(t) ? null : t; };

async function main() {
  const repos = (JSON.parse(fs.readFileSync(configPath, 'utf8')).repos || [])
    .filter((r) => r.repo && r.repo.includes('/') && !(Array.isArray(r.signals) && !r.signals.includes('traffic')));
  const prev = fs.existsSync(statePath) ? readJsonRecovering(statePath).parsed : { tokens: {} };
  const now = new Date().toISOString();
  const state = { checkedAt: now, tokens: {} };
  const alerts = [];
  const notes = [];

  for (const name of Object.keys(tokens)) {
    const mine = repos.filter((r) => tokenNameForOwner(r.repo.split('/')[0]) === name);
    if (!mine.length) continue;
    const before = (prev.tokens && prev.tokens[name]) || {};
    const cur = { okRepos: [], failRepos: {}, expiresAt: null, lastOkAt: before.lastOkAt || null, firstFailedAt: null };

    if (!tokens[name]) {
      alerts.push(`**${name}** secret is empty or not set (needed for ${mine.length} repos).`);
      cur.firstFailedAt = before.firstFailedAt || now;
      state.tokens[name] = cur;
      continue;
    }
    let sawBadCreds = false;
    for (const r of mine) {
      const res = await probe(r.repo, tokens[name]);
      if (res.status === 200) cur.okRepos.push(r.repo);
      else cur.failRepos[r.repo] = `${res.status} ${res.message}`.trim();
      if (res.status === 401) sawBadCreds = true;
      if (res.expires) cur.expiresAt = res.expires;
    }
    if (cur.okRepos.length) cur.lastOkAt = now;

    if (sawBadCreds) alerts.push(`**${name}** was rejected as invalid (HTTP 401: expired, revoked or wrong value).`);
    const lost = (before.okRepos || []).filter((r) => cur.failRepos[r]);
    if (lost.length) {
      alerts.push(`**${name}** lost access to ${lost.length} repo(s) that worked on the last check `
        + `(${before.checkedAt || prev.checkedAt || 'previous run'}): ${lost.slice(0, 8).join(', ')}${lost.length > 8 ? ', …' : ''}. `
        + `Example error: \`${cur.failRepos[lost[0]]}\``);
    }
    if (!cur.okRepos.length && !sawBadCreds) {
      const sample = Object.values(cur.failRepos)[0];
      alerts.push(`**${name}** cannot read traffic for any of its ${mine.length} repos. Example error: \`${sample}\``);
    }
    const exp = parseExpiry(cur.expiresAt);
    if (exp !== null) {
      const days = Math.floor((exp - Date.now()) / 86400000);
      if (days <= warnDays) alerts.push(`**${name}** ${days < 0 ? 'EXPIRED' : `expires in ${days} day(s)`} (${cur.expiresAt}).`);
    }
    const nFail = Object.keys(cur.failRepos).length;
    if (nFail && cur.okRepos.length) notes.push(`${name}: ${nFail} of ${mine.length} repos not readable (token owner likely lacks push access), ${cur.okRepos.length} OK.`);
    const broken = sawBadCreds || lost.length || !cur.okRepos.length;
    cur.firstFailedAt = broken ? (before.firstFailedAt || now) : null;
    state.tokens[name] = cur;
  }

  state.healthy = alerts.length === 0;
  state.alerts = alerts.map((a) => a.replace(/\*\*/g, ''));

  fs.mkdirSync(statePath.split('/').slice(0, -1).join('/') || '.', { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n');

  const lines = [`## Token health alarm (${now})`, ''];
  lines.push(alerts.length ? `${alerts.length} problem(s) detected:` : 'All tokens healthy.', '');
  alerts.forEach((a) => lines.push(`- ${a}`));
  if (notes.length) { lines.push('', 'Notes (not alarming):'); notes.forEach((n) => lines.push(`- ${n}`)); }
  for (const [n, t] of Object.entries(state.tokens)) {
    lines.push('', `- ${n}: ${t.okRepos.length} repos OK, last OK ${t.lastOkAt || 'never'}${t.firstFailedAt ? `, failing since ${t.firstFailedAt}` : ''}`);
  }
  fs.writeFileSync(reportPath, lines.join('\n') + '\n');
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
  console.log(lines.join('\n'));
  alerts.forEach((a) => console.log(`::error title=Token health::${a.replace(/\*\*/g, '')}`));
  process.exit(alerts.length ? 2 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
