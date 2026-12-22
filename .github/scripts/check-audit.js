#!/usr/bin/env node
'use strict';

// The dependency-audit gate: `npm audit`, minus the advisories .github/audit-exceptions.json
// accepts for a limited time.
//
//   node .github/scripts/check-audit.js [--exceptions <file>]
//
// An audit that stays red for a known reason (an advisory in a dev-only tool whose fix is not
// out yet) hides the next real finding. So an advisory may be accepted, one GHSA id in one
// package at a time, with a reason and an expiry date, and:
//  - an advisory that is not listed fails, and so does a listed one past its `expires`;
//  - an advisory reachable from production dependencies always fails, listed or not: those
//    ship in the .vsix;
//  - an exception that matches nothing any more is reported as stale (it should be deleted),
//    without failing;
//  - anything other than a complete npm report fails: a registry that could not be reached
//    has found nothing, which is not the same as nothing being there.

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const DEFAULT_EXCEPTIONS = path.resolve(__dirname, '..', 'audit-exceptions.json');
const AUDIT_TIMEOUT_MS = 120_000;
const GHSA_ID = /^GHSA(-[0-9a-z]{4}){3}$/;

function parseJson(text, what) {
    try {
        return JSON.parse(text);
    } catch (err) {
        throw new Error(`${what} is not JSON (${err.message})`, { cause: err });
    }
}

/** The advisories in one `npm audit --json` report; throws unless the report is complete. */
function parseReport(stdout, status) {
    if (status === null) {
        throw new Error('npm audit was killed before it finished');
    }
    const report = parseJson(stdout, `npm audit output (exit ${status})`);
    if (report?.error !== undefined) {
        throw new Error(`npm audit could not run: ${report.message || report.error.summary || JSON.stringify(report.error)}`);
    }

    const { auditReportVersion, vulnerabilities, metadata } = report ?? {};
    const affected = Object.entries(vulnerabilities ?? {});
    const isComplete = auditReportVersion === 2
        && typeof vulnerabilities === 'object'
        && metadata?.vulnerabilities?.total === affected.length
        // Every affected package is explained by an advisory or by another package in the list.
        && affected.every(([, { via }]) => Array.isArray(via) && via.length > 0
            && via.every(cause => typeof cause === 'string' ? Object.hasOwn(vulnerabilities, cause) : typeof cause?.url === 'string'));
    if (!isComplete) {
        throw new Error('npm audit output has an unexpected shape: not a complete version 2 report');
    }

    const findings = new Map();
    for (const [, { via }] of affected) {
        for (const cause of via.filter(entry => typeof entry !== 'string')) {
            const id = GHSA_ID.exec(cause.url.split('/').pop())?.[0] ?? `npm:${cause.source}`;
            findings.set(`${id} ${cause.name}`, { id, package: cause.name, severity: cause.severity, title: cause.title });
        }
    }
    // npm exits 0 for a clean report and 1 for one with findings; anything else went wrong.
    if (status !== 0 && !(status === 1 && findings.size > 0)) {
        throw new Error(`npm audit exited ${status} with ${findings.size} finding(s) in its report`);
    }
    return [...findings.values()];
}

/** The accepted advisories; throws on an entry that is incomplete, so a typo cannot accept anything. */
function parseExceptions(json) {
    const entries = parseJson(json, 'the exceptions file');
    if (!Array.isArray(entries)) {
        throw new Error('the exceptions file must hold a list');
    }

    const seen = new Set();
    for (const [index, entry] of entries.entries()) {
        const invalid = message => new Error(`exception ${index + 1} (${entry?.ghsa}): ${message}`);
        if (typeof entry?.ghsa !== 'string' || !GHSA_ID.test(entry.ghsa)) {
            throw invalid('`ghsa` must be a GHSA-xxxx-xxxx-xxxx id');
        }
        for (const field of ['package', 'reason']) {
            if (typeof entry[field] !== 'string' || entry[field].trim() === '') {
                throw invalid(`\`${field}\` is required`);
            }
        }
        if (!isCalendarDate(entry.expires)) {
            throw invalid('`expires` must be a real date, YYYY-MM-DD');
        }
        const key = `${entry.ghsa} ${entry.package}`;
        if (seen.has(key)) {
            throw invalid(`${entry.package} is listed twice`);
        }
        seen.add(key);
    }
    return entries;
}

function isCalendarDate(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        return false;
    }
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

/**
 * Judge the findings. `today` is a UTC YYYY-MM-DD date, compared as text; an exception holds
 * through its `expires` day.
 */
function evaluate({ all, production, exceptions, today }) {
    const failures = [];
    const warnings = [];
    const accepted = [];
    const key = finding => `${finding.id} ${finding.package}`;
    const describeFinding = finding => `${finding.id} ${finding.package} (${finding.severity}): ${finding.title}`;
    const shipped = new Set(production.map(key));

    for (const finding of production) {
        failures.push(`${describeFinding(finding)} [reachable from production dependencies: never excepted]`);
    }
    for (const finding of all.filter(entry => !shipped.has(key(entry)))) {
        const exception = exceptions.find(entry => entry.ghsa === finding.id && entry.package === finding.package);
        if (exception === undefined) {
            failures.push(describeFinding(finding));
        }
        else if (today > exception.expires) {
            failures.push(`${describeFinding(finding)} [its exception expired on ${exception.expires}]`);
        }
        else {
            accepted.push(`${describeFinding(finding)} [until ${exception.expires}: ${exception.reason}]`);
        }
    }

    const found = new Set([...all, ...production].map(key));
    for (const exception of exceptions.filter(entry => !found.has(`${entry.ghsa} ${entry.package}`))) {
        warnings.push(`stale exception: ${exception.ghsa} ${exception.package} is no longer reported, delete it`);
    }
    return { failures, warnings, accepted };
}

function npmAudit(...args) {
    // npm is npm.cmd on Windows, which only a shell can start; the arguments are constants.
    const result = spawnSync('npm', ['audit', '--json', ...args], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        shell: process.platform === 'win32',
        stdio: ['ignore', 'pipe', 'inherit'],
        timeout: AUDIT_TIMEOUT_MS,
    });
    if (result.error) {
        throw new Error(`npm audit could not run: ${result.error.message}`, { cause: result.error });
    }
    return parseReport(result.stdout, result.status);
}

// Advisory titles are other people's text: printed on one line, so none can start a line of
// its own (GitHub Actions runs a line that begins with `::` as a command).
function singleLine(text) {
    // eslint-disable-next-line no-control-regex
    return text.replace(/[\u0000-\u001f\u007f]+/g, ' ');
}

/** Print to stdout; on GitHub Actions also annotate, on stderr so a captured report stays clean. */
function print(label, level, message) {
    const line = singleLine(message);
    console.log(`${label} ${line}`);
    if (level !== undefined && process.env.GITHUB_ACTIONS === 'true') {
        console.error(`::${level} title=npm audit::${line.replace(/%/g, '%25')}`);
    }
}

function main() {
    const [flag, file] = process.argv.slice(2);
    if (flag !== undefined && (flag !== '--exceptions' || file === undefined)) {
        throw new Error('usage: check-audit.js [--exceptions <file>]');
    }

    const exceptions = parseExceptions(fs.readFileSync(file ?? DEFAULT_EXCEPTIONS, 'utf8'));
    const { failures, warnings, accepted } = evaluate({
        // Asked for by name: under NODE_ENV=production npm leaves the dev dependencies out.
        all: npmAudit('--include=dev'),
        // An inherited `include=dev` setting would win over the omission alone.
        production: npmAudit('--omit=dev', '--include=prod'),
        exceptions,
        today: new Date().toISOString().slice(0, 10),
    });

    accepted.forEach(message => print('accepted', undefined, message));
    warnings.forEach(message => print('WARN', 'warning', message));
    failures.forEach(message => print('FAIL', 'error', message));
    console.log(`${failures.length} failing, ${accepted.length} accepted, ${warnings.length} stale`);
    process.exitCode = failures.length > 0 ? 1 : 0;
}

if (require.main === module) {
    try {
        main();
    } catch (err) {
        print('FAIL', 'error', err.message);
        process.exitCode = 1;
    }
}

module.exports = { evaluate, parseExceptions, parseReport };
