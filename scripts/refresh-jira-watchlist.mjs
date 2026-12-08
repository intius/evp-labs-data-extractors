import fs from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const directory = new URL('../docs/jira-test-management/', import.meta.url);
const site = 'https://intius.github.io/evp-labs-data-extractors/jira-test-management/';
const task = 'https://apify.com/evpp/atlassian-marketplace/examples/jira-test-management-app-scan';
const actor = 'https://apify.com/evpp/atlassian-marketplace';
const kit = 'https://github.com/intius/evp-atlassian-marketplace-scraper';
const request = `${kit}/issues/new?template=watchlist.yml`;
const input = { searchQuery: 'test management', hosting: 'cloud', cost: 'any', includeDetails: true, maxItems: 25 };
const actorId = 'evpp~atlassian-marketplace';
const terminal = new Set(['SUCCEEDED', 'FAILED', 'TIMED-OUT', 'ABORTED']);
const dateFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit' });

function dateOf(value) {
    return value.slice(0, 10);
}

function weekOf(value) {
    const { year, month, day } = Object.fromEntries(dateFormat.formatToParts(new Date(value)).map(part => [part.type, part.value]));
    const date = new Date(`${year}-${month}-${day}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
    return dateOf(date.toISOString());
}

async function api(path, { method = 'GET', body, wait = 12_000 } = {}) {
    const token = process.env.APIFY_TOKEN;
    if (!token) throw new Error('Set APIFY_TOKEN before collecting a snapshot.');
    for (let attempt = 0; attempt < 3; attempt++) {
        const response = await fetch(`https://api.apify.com/v2/${path}`, {
            method,
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
                'x-apify-integration-platform': 'evp-jira-watchlist',
                'x-apify-integration-origin': 'apify-integration-development-skill',
            },
            body: body ? JSON.stringify(body) : undefined,
            redirect: 'error',
            signal: AbortSignal.timeout(wait),
        });
        const payload = await response.json().catch(() => null);
        if (response.ok) return payload?.data ?? payload;
        if (method === 'GET' && (response.status === 429 || response.status >= 500) && attempt < 2) {
            await delay(750 * 2 ** attempt);
            continue;
        }
        throw new Error(`Apify returned ${response.status}: ${payload?.error?.message ?? response.statusText}`);
    }
}

function snapshot(capturedAt, sourceRows) {
    if (!Number.isFinite(Date.parse(capturedAt))) throw new Error('Snapshot date is invalid.');
    if (!Array.isArray(sourceRows) || !sourceRows.length || sourceRows.length > input.maxItems) {
        throw new Error(`Expected between 1 and ${input.maxItems} app rows.`);
    }
    const rows = new Map();
    for (const row of sourceRows) {
        if (!row.addonKey || !row.name) throw new Error('Snapshot has a row without an app name or key.');
        const url = new URL(row.url);
        if (url.protocol !== 'https:' || url.hostname !== 'marketplace.atlassian.com') {
            throw new Error(`Invalid Marketplace listing link for ${row.addonKey}.`);
        }
        rows.set(row.addonKey, {
            key: row.addonKey,
            name: row.name,
            vendor: row.vendorName ?? '',
            url: url.href,
            installs: Number.isInteger(row.installs) && row.installs >= 0 ? row.installs : null,
            reviews: Number.isInteger(row.reviewCount) && row.reviewCount >= 0 ? row.reviewCount : null,
            version: row.version ?? '',
            released: row.versionReleaseDate ?? '',
        });
    }
    return { capturedAt, apps: [...rows.values()] };
}

async function collect(existingRunId) {
    let run = existingRunId
        ? await api(`actor-runs/${existingRunId}`)
        : await api(`actors/${actorId}/runs?maxTotalChargeUsd=0.10&timeout=120&memory=256`, { method: 'POST', body: input });
    const deadline = Date.now() + 150_000;
    while (!terminal.has(run.status) && Date.now() < deadline) {
        run = await api(`actor-runs/${run.id}?waitForFinish=15`, { wait: 21_000 });
    }
    if (run.status !== 'SUCCEEDED') throw new Error(`Actor run ${run.id} ended or is still running with status ${run.status}.`);
    if (existingRunId) {
        const source = await api(`actors/${actorId}`);
        if (run.actId !== source.id) throw new Error('The supplied run belongs to a different Actor.');
        const usedInput = await api(`key-value-stores/${run.defaultKeyValueStoreId}/records/INPUT`);
        if (Object.entries(input).some(([key, value]) => usedInput?.[key] !== value)) {
            throw new Error('The supplied run did not use the watchlist inputs.');
        }
    }
    const rows = await api(`datasets/${run.defaultDatasetId}/items?limit=${input.maxItems + 1}`);
    const next = snapshot(run.finishedAt, rows);
    console.log(`Collected ${next.apps.length} public Marketplace listings with Apify run ${run.id}.`);
    return next;
}

function delta(current, previous) {
    return current === null || previous == null ? null : current - previous;
}

function compare(current, previous) {
    const past = new Map(previous?.apps.map(app => [app.key, app]) ?? []);
    return current.apps.map(app => {
        const before = past.get(app.key);
        const versionChanged = Boolean(app.version && before?.version && app.version !== before.version);
        return {
            ...app,
            installsDelta: delta(app.installs, before?.installs),
            reviewsDelta: delta(app.reviews, before?.reviews),
            versionChanged,
            previousVersion: versionChanged ? before.version : '',
        };
    });
}

function csv(snapshots, startIndex = 0) {
    const lines = [['Snapshot (UTC)', 'Compared with (UTC)', 'App key', 'App', 'Vendor', 'Marketplace listing', 'Installs', 'Install change', 'Reviews', 'Review change', 'Version', 'Previous version if changed', 'Latest release date']];
    for (let index = startIndex; index < snapshots.length; index++) {
        const current = snapshots[index];
        const previous = snapshots[index - 1];
        for (const app of compare(current, previous)) {
            lines.push([current.capturedAt, previous?.capturedAt, app.key, app.name, app.vendor, app.url, app.installs, app.installsDelta, app.reviews, app.reviewsDelta, app.version, app.previousVersion, app.released]);
        }
    }
    return lines.map(row => row.map(cell => {
        const value = typeof cell === 'string' && /^[\s\uFEFF]*[=+@-]/.test(cell) ? `'${cell}` : String(cell ?? '');
        return `"${value.replaceAll('"', '""')}"`;
    }).join(',')).join('\r\n') + '\r\n';
}

const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const formatNumber = value => value == null ? '—' : value.toLocaleString('en-US');
const formatDelta = value => value == null ? '—' : `${value > 0 ? '+' : ''}${formatNumber(value)}`;

function html(current, previous) {
    const rows = compare(current, previous);
    const versions = rows.filter(app => app.versionChanged).length;
    const ranked = [...rows].sort((a, b) => Number(b.versionChanged) - Number(a.versionChanged) || (b.installsDelta ?? -Infinity) - (a.installsDelta ?? -Infinity) || a.name.localeCompare(b.name));
    const date = dateOf(current.capturedAt);
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Jira Test Management Apps | Weekly Competitor Watchlist</title>
<meta name="description" content="Track public install counts, reviews and releases for Jira test management apps with a weekly snapshot from EVP Labs.">
<meta property="og:title" content="Jira Test Management App Watchlist"><meta property="og:description" content="See which Marketplace apps released updates and how public installs and reviews changed."><meta property="og:url" content="${site}">
<link rel="canonical" href="${site}">
<style>
:root{font-family:system-ui,sans-serif;color:#122038;background:#f1f5fa;font-size:16px}*{box-sizing:border-box}body{margin:0}header{border-bottom:1px solid #d3dce8;background:#fff}header div,main,footer{max-width:72rem;margin:auto;padding:1rem 1.25rem}header a{font-weight:750;text-decoration:none}main{padding-top:2rem;padding-bottom:2rem}h1{font-size:clamp(2.15rem,5.5vw,3.6rem);line-height:1.04;max-width:16ch;margin:.35em 0}h2{margin:.25em 0}.date{color:#385475;font-weight:650}.intro{max-width:48rem;font-size:1.12rem;line-height:1.55}.actions{display:flex;gap:.6rem;flex-wrap:wrap;margin:1.25rem 0}a{color:#154b97}a:focus-visible{outline:3px solid #c54a17;outline-offset:3px}.button{display:inline-block;background:#fff;border:1px solid #9bb0ca;padding:.65rem .95rem;border-radius:.35rem;text-decoration:none;font-weight:650}.primary{background:#17498d;color:#fff;border-color:#17498d}.panel{border:1px solid #d3dce8;background:#fff;border-radius:.65rem;margin:1.2rem 0;padding:1rem}.scroll{overflow:auto}.scroll:focus-visible{outline:3px solid #17498d}table{border-collapse:collapse;width:100%;text-align:left;min-width:53rem;font-variant-numeric:tabular-nums}th,td{padding:.6rem;border-bottom:1px solid #dce4ee}th{background:#edf3fc}td:nth-child(n+3):nth-child(-n+6){text-align:right;white-space:nowrap}.changed{color:#17498d;font-weight:650}.policy,footer{color:#385475}code{word-break:break-all}footer{border-top:1px solid #d3dce8;font-size:.9rem}
</style></head><body><header><div><a href="../">EVP Labs</a></div></header><main>
<p class="date">Marketplace snapshot · <time datetime="${date}">${date}</time></p>
<h1>Jira test management app watchlist</h1>
<p class="intro">Follow public install counts, review counts and version changes for Jira Cloud test management apps. Use the watchlist to prepare a competitor review without checking every listing by hand.</p>
<div class="actions"><a class="button primary" href="${request}">Request a watchlist</a><a class="button" href="${task}">Run this search on Apify</a><a class="button" href="watchlist.csv">Download latest CSV</a></div>
<section class="panel" aria-labelledby="app-list"><h2 id="app-list">Marketplace listings</h2>
<p>${rows.length} apps${previous ? ` · Compared with ${escape(dateOf(previous.capturedAt))} · ${versions} matched app${versions === 1 ? '' : 's'} changed version` : ''}.</p>
<div class="scroll" tabindex="0"><table aria-labelledby="app-list"><thead><tr><th scope="col">App</th><th scope="col">Vendor</th><th scope="col">Installs</th><th scope="col">Change</th><th scope="col">Reviews</th><th scope="col">Change</th><th scope="col">Version</th><th scope="col">Release date</th></tr></thead><tbody>
${ranked.map(app => `<tr><th scope="row"><a href="${escape(app.url)}">${escape(app.name)}</a></th><td>${escape(app.vendor)}</td><td>${formatNumber(app.installs)}</td><td>${formatDelta(app.installsDelta)}</td><td>${formatNumber(app.reviews)}</td><td>${formatDelta(app.reviewsDelta)}</td><td${app.versionChanged ? ' class="changed"' : ''}>${app.versionChanged ? `${escape(app.previousVersion)} → ` : ''}${escape(app.version) || '—'}</td><td>${escape(app.released) || '—'}</td></tr>`).join('\n')}
</tbody></table></div><p class="policy">Up to 25 results for the Marketplace search “test management,” filtered to Cloud. Changes compare public values for matching app keys. A dash means the comparison or value was unavailable. Use listing links to check an individual app.</p></section>
<section class="panel"><h2>Open in Google Sheets</h2><p>Paste this formula into cell A1 of a new sheet to load the dated snapshots.</p><p><code>=IMPORTDATA("${site}history.csv")</code></p><p><a href="history.csv">Download snapshot history</a></p></section>
<section class="panel"><h2>Get a report for your category</h2><p>Send up to five public Marketplace app links. The first custom snapshot is free for pilot participants. A managed weekly report is available for $49/month if you choose to continue.</p><p><a class="button primary" href="${request}">Request a free first snapshot</a></p></section>
</main><footer>Collected from public Marketplace listings with <a href="${actor}">EVP Labs’ Atlassian Marketplace Scraper</a>. <a href="${kit}">Developer kit</a></footer></body></html>
`;
}

async function write(name, content) {
    const file = new URL(name, directory);
    const temp = new URL(`${name}.tmp`, directory);
    await fs.writeFile(temp, content);
    await fs.rename(temp, file);
}

const options = Object.fromEntries(process.argv.slice(2).map(arg => arg.split(/=(.*)/s, 2)));
await fs.mkdir(directory, { recursive: true });
const existing = await fs.readFile(new URL('snapshots.json', directory), 'utf8').then(JSON.parse, error => {
    if (error.code === 'ENOENT') return [];
    throw error;
});
if (!existing.length && options['--baseline']) {
    const baseline = JSON.parse(await fs.readFile(options['--baseline'], 'utf8'));
    existing.push(snapshot(baseline.run?.finishedAt ?? baseline.generatedAt, baseline.items));
}
if (!Object.hasOwn(options, '--render-only')) {
    const latest = existing.at(-1);
    if (!latest || options['--reuse-run'] || weekOf(latest.capturedAt) !== weekOf(new Date().toISOString())) {
        const next = await collect(options['--reuse-run']);
        if (latest && next.capturedAt < latest.capturedAt) throw new Error('The supplied snapshot is older than the published snapshot.');
        if (latest?.capturedAt !== next.capturedAt) existing.push(next);
    }
}
if (!existing.length) throw new Error('No snapshots to publish.');
const current = existing.at(-1);
const previous = existing.at(-2);
await write('snapshots.json', `${JSON.stringify(existing, null, 2)}\n`);
await write('index.html', html(current, previous));
await write('watchlist.csv', csv(existing, existing.length - 1));
await write('history.csv', csv(existing));
console.log(`Rendered ${current.apps.length} listings for ${dateOf(current.capturedAt)} from ${existing.length} dated snapshot(s).`);
