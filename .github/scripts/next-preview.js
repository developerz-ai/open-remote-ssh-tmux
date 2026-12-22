#!/usr/bin/env node
'use strict';

// Print the version the next preview release gets: the beta after the newest `v*` tag
// (v1.2.0 -> 1.2.1-beta.0 -> 1.2.1-beta.1), and so newer than every existing one.
//
// Newest by semver precedence, not by `git tag --sort=-v:refname`: git sorts v1.2.1-beta.0
// above v1.2.1, so once 1.2.1 was out the next preview would have been the older 1.2.1-beta.1.
//
// The one time it is an existing version: when the commit checked out was already tagged as a
// preview. A run that died after creating its tag is then finished by running it again
// (release.sh adds what the release lacks), and an old run never becomes the newest preview.

const { execFileSync } = require('child_process');
const semver = require('semver');

function newestFirst(tags) {
    return semver.rsort(tags.filter(tag => tag.startsWith('v') && semver.valid(tag) !== null));
}

/** `tags`: every tag of the repository; `tagsHere`: those on the commit checked out. */
function nextPreview(tags, tagsHere = []) {
    const [newest] = newestFirst(tags);
    if (newest === undefined) {
        throw new Error('no version tag (v1.2.3) to number a preview after');
    }

    const [here] = newestFirst(tagsHere);
    if (here !== undefined && semver.prerelease(here)?.[0] === 'beta') {
        return here.slice(1);
    }
    // After a prerelease that sorts above `beta` (v1.2.1-rc.0) the beta of that same version
    // would be older, and could exist already: go on from the patch after it.
    const next = semver.inc(newest, 'prerelease', 'beta');
    return semver.gt(next, newest) ? next : semver.inc(semver.inc(newest, 'patch'), 'prerelease', 'beta');
}

function gitTags(...filter) {
    return execFileSync('git', ['tag', '--list', 'v*', ...filter], { encoding: 'utf8' }).split('\n');
}

if (require.main === module) {
    console.log(nextPreview(gitTags(), gitTags('--points-at', 'HEAD')));
}

module.exports = { nextPreview };
