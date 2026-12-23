#!/usr/bin/env node
'use strict';

// Fail-closed, idempotent patcher for the installed `pacote` dependency.
// Wired into postinstall, bundle and bundle:dev (see package.json), so a clean
// install patches pacote before `@zokugun/artifact` (`npm run update:artifacts`)
// ever uses it. The audit override pins tar on 8.x (the only line free of the
// reported advisories); pacote 22.0.2 still declares `tar ^7.4.3` and calls
// tar 7's stream API, which tar 8 removed. Without this patch, `pacote.extract`
// fails with "this.dest.on is not a function" (see test/artifactTooling.test.ts).
//
// Two byte-exact anchors in lib/fetcher.js are rewritten:
//  1. #extract: tar 7 made `tar.x(opts)` a writable stream you piped the
//     tarball into; tar 8 makes `tar.x({ ...opts, input })` a promise. The
//     replacement collects the Node Readable into bytes via `concat()`, hands
//     them to tar 8 as `input`, and keeps pacote's resolved/integrity/from
//     result object. `dest` is created by #mkdir before #extract is called, so
//     tar 8's "cwd must exist" rule is already satisfied.
//  2. #tarxOptions.filter: tar 7 called `filter(name, entry)`; tar 8 calls
//     `filter(path, entry)`. Pacote reads `entry.path`/`entry.type`/`entry.mode`,
//     so the callback must use its second argument in tar 8. Leaving the old
//     first-argument signature would read `name` (a string) as an entry and
//     throw. The condition and the .gitignore -> .npmignore logic are unchanged.
// `onwarn(code, msg, data)` is unchanged between tar 7 and tar 8, as are the
// noChmod/noMtime/strip/umask/preserveOwner options pacote passes.
//
// Safety properties (same contract as scripts/patch-ssh2.js):
// - Exact anchors: every replacement must match the known pacote 22.0.2 bytes
//   exactly once; otherwise exit 1 and write NOTHING. Never guess.
// - Version pin: the installed pacote package.json version must equal both the
//   root manifest's `overrides.pacote` pin and TARGET_PACOTE_VERSION. A bump
//   cannot land without refreshing the anchors here in the same change.
// - Idempotent: the patched file carries the sentinel below; on a re-run the
//   script only verifies the patch is complete and exits 0.
// - Atomic: both replacements happen in memory; the file is written once via
//   tmp + rename, so a failed anchor can never leave a half-patched file.
//
// Refreshing for a pacote bump (all in ONE commit; no skip or force flag):
//   1. Install the new pacote WITHOUT running this script as postinstall —
//      `npm install pacote@x.y.z --ignore-scripts` — since the pin guard will
//      exit 1 on a plain install until steps 2-4 are done.
//   2. Diff node_modules/pacote/lib/fetcher.js (#extract and #tarxOptions)
//      against the anchors below. If upstream has adopted tar 8, delete this
//      patch and its test and drop it from the npm scripts instead.
//   3. Update the two anchors and TARGET_PACOTE_VERSION here.
//   4. Update package.json's `overrides.pacote` pin and package-lock.json.
//   5. Re-run a plain `npm install`, then `npx vitest run
//      test/patch-pacote.test.ts test/artifactTooling.test.ts`.
//   A mismatch or a missing anchor always exits 1 with nothing written.

const fs = require('fs');
const path = require('path');

// The pacote version the anchors below match byte-for-byte.
const TARGET_PACOTE_VERSION = '22.0.2';
const ANCHOR_COUNT = 2;

const ROOT = path.resolve(__dirname, '..');
const PACOTE_DIR = path.join(ROOT, 'node_modules', 'pacote');
const FETCHER_RELATIVE_PATH = path.join('lib', 'fetcher.js');
const SENTINEL = '// open-remote-ssh-tmux: pacote tar 8 extraction patch';

/** The pristine pacote 22.0.2 #extract body (tar 7 stream API). */
const EXTRACT_ANCHOR = [
    '  #extract (dest, tarball) {',
    '    const extractor = tar.x(this.#tarxOptions({ cwd: dest }))',
    '    const p = new Promise((resolve, reject) => {',
    "      extractor.on('end', () => {",
    '        resolve({',
    '          resolved: this.resolved,',
    '          integrity: this.integrity && String(this.integrity),',
    '          from: this.from,',
    '        })',
    '      })',
    '',
    "      extractor.on('error', er => {",
    "        log.warn('tar', er.message)",
    "        log.silly('tar', er)",
    '        reject(er)',
    '      })',
    '',
    "      tarball.on('error', er => reject(er))",
    '    })',
    '',
    '    tarball.pipe(extractor)',
    '    return p',
    '  }',
].join('\n');

/** The patched #extract: tar 8 takes bytes via `input` and returns a promise. */
const EXTRACT_REPLACEMENT = [
    '  #extract (dest, tarball) {',
    '    // open-remote-ssh-tmux: tar 8 reads bytes from `input`, not a pipe;',
    '    // dest already exists (#mkdir runs before this).',
    '    return tarball.concat().then(data => tar.x({',
    '      ...this.#tarxOptions({ cwd: dest }),',
    '      input: data,',
    '    })).then(() => ({',
    '      resolved: this.resolved,',
    '      integrity: this.integrity && String(this.integrity),',
    '      from: this.from,',
    '    }), er => {',
    "      log.warn('tar', er.message)",
    "      log.silly('tar', er)",
    '      throw er',
    '    })',
    '  }',
].join('\n');

/** The pristine pacote 22.0.2 filter callback (tar 7 passes `name` first). */
const FILTER_ANCHOR = [
    '      filter: (name, entry) => {',
].join('\n');

/** The patched filter callback (tar 8 passes `path` first, entry second). */
const FILTER_REPLACEMENT = [
    '      filter: (path, entry) => {',
].join('\n');

function die(message) {
    console.error(`patch-pacote: ${message}`);
    process.exit(1);
}

function countOccurrences(haystack, needle) {
    let count = 0;
    for (
        let i = haystack.indexOf(needle);
        i !== -1;
        i = haystack.indexOf(needle, i + needle.length)
    ) {
        count += 1;
    }
    return count;
}

function replaceOnce(source, from, to, index, label) {
    const occurrences = countOccurrences(source, from);
    if (occurrences !== 1) {
        throw new Error(`anchor ${index}/${ANCHOR_COUNT} (${label}) matches `
            + `${occurrences} times in ${FETCHER_RELATIVE_PATH} (expected `
            + `exactly 1) — installed pacote does not have the pacote `
            + `${TARGET_PACOTE_VERSION} bytes this script was written for, `
            + 'refusing to patch (see "Refreshing for a pacote bump" in '
            + 'scripts/patch-pacote.js)');
    }
    return source.replace(from, to);
}

/**
 * Apply the tar 8 compatibility patch to a pacote fetcher.js source string.
 * Pure: never touches the filesystem (the caller owns the atomic write).
 * Idempotent: a source already carrying SENTINEL is returned unchanged.
 *
 * @param {string} source pristine (or already patched) fetcher.js bytes
 * @returns {{ patched: string, alreadyPatched: boolean }}
 */
function patchFetcherSource(source) {
    if (source.includes(SENTINEL)) {
        // Already patched: verify it is complete, never re-apply.
        const extractOk = source.includes(EXTRACT_REPLACEMENT)
            && !source.includes(EXTRACT_ANCHOR);
        const filterOk = source.includes(FILTER_REPLACEMENT)
            && !source.includes('filter: (name, entry) => {');
        if (!extractOk || !filterOk) {
            throw new Error('sentinel present but the patch is incomplete — '
                + 'delete node_modules/pacote and reinstall');
        }
        return { patched: source, alreadyPatched: true };
    }

    let patched = replaceOnce(source, EXTRACT_ANCHOR,
        `${SENTINEL}\n${EXTRACT_REPLACEMENT}`, 1, '#extract tar 8 input API');
    patched = replaceOnce(patched, FILTER_ANCHOR, FILTER_REPLACEMENT,
        2, 'filter callback signature');
    return { patched, alreadyPatched: false };
}

/** Read the root manifest's `overrides.pacote` pin. */
function manifestPin() {
    const manifest = JSON.parse(
        fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')
    );
    const pin = manifest.overrides && manifest.overrides.pacote;
    if (typeof pin !== 'string' || pin.length === 0) {
        throw new Error('root package.json has no overrides.pacote pin');
    }
    return pin;
}

/** Read the installed pacote version. */
function installedVersion() {
    return JSON.parse(
        fs.readFileSync(path.join(PACOTE_DIR, 'package.json'), 'utf8')
    ).version;
}

/** Apply the patch to the real installed tree. Called only as the CLI entry. */
function patchInstalledTree() {
    let pin;
    let installed;
    try {
        pin = manifestPin();
    } catch (err) {
        die(`cannot read root package.json (${err.code || err.message})`);
    }
    if (pin !== TARGET_PACOTE_VERSION) {
        die(`package.json pins pacote ${pin} but this script's anchors target `
            + `pacote ${TARGET_PACOTE_VERSION} — refresh the anchors and `
            + 'TARGET_PACOTE_VERSION in the same change as the bump (see '
            + '"Refreshing for a pacote bump" in scripts/patch-pacote.js)');
    }
    try {
        installed = installedVersion();
    } catch (err) {
        die(`cannot read node_modules/pacote/package.json `
            + `(${err.code || err.message}) — is pacote installed?`);
    }
    if (installed !== pin) {
        die(`node_modules/pacote version ${installed} does not equal the `
            + `manifest pin ${pin} — reinstall node_modules`);
    }

    const fetcherPath = path.join(PACOTE_DIR, FETCHER_RELATIVE_PATH);
    let source;
    try {
        source = fs.readFileSync(fetcherPath, 'utf8');
    } catch (err) {
        die(`cannot read node_modules/pacote/${FETCHER_RELATIVE_PATH} `
            + `(${err.code || err.message})`);
    }

    let result;
    try {
        result = patchFetcherSource(source);
    } catch (err) {
        die(err.message);
    }
    if (result.alreadyPatched) {
        console.log('patch-pacote: already patched, #extract uses the tar 8 '
            + 'promise/input API and filter uses (path, entry)');
        return;
    }

    const tmpPath = `${fetcherPath}.patching`;
    fs.writeFileSync(tmpPath, result.patched);
    fs.renameSync(tmpPath, fetcherPath);
    console.log('patch-pacote: patched node_modules/pacote/lib/fetcher.js '
        + '(tar 8 promise/input extraction, filter(path, entry))');
}

if (require.main === module) {
    patchInstalledTree();
}

module.exports = {
    patchFetcherSource,
    manifestPin,
    installedVersion,
    EXTRACT_ANCHOR,
    EXTRACT_REPLACEMENT,
    FILTER_ANCHOR,
    FILTER_REPLACEMENT,
    SENTINEL,
    TARGET_PACOTE_VERSION,
};
