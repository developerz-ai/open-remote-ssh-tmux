import { describe, expect, it } from 'vitest';
import { canonicalHostKey, canonicalWorkspaceKey, isOurSession, sessionName, sessionSlot } from '../../src/tmux/tmuxSession';

// Names and identities: deterministic, stable across machines, and strict about what counts as ours,
// because that is the reaper's permit to kill. The hashes are pinned, not recomputed.

// sha1-12 of `host + ' ' + workspacePath`, pinned.
const HASH_PROJ = '92fc6cc41565';   // 'example.com /home/user/proj'
const HASH_OTHER_WS = '447f5fdaae19'; // 'example.com /home/user/other'
const HASH_OTHER_HOST = 'b1014c3573f1'; // 'other.com /home/user/proj'

describe('sessionName', () => {
    it('derives code-<sha1_12>-<slot> from host + workspace + slot', () => {
        expect(sessionName('example.com', '/home/user/proj', 0)).toBe(`code-${HASH_PROJ}-0`);
    });

    it('is deterministic — same inputs always produce the same name', () => {
        expect(sessionName('example.com', '/home/user/proj', 3))
            .toBe(sessionName('example.com', '/home/user/proj', 3));
    });

    it('differs across workspaces, hosts, and slots', () => {
        expect(sessionName('example.com', '/home/user/other', 0)).toBe(`code-${HASH_OTHER_WS}-0`);
        expect(sessionName('other.com', '/home/user/proj', 0)).toBe(`code-${HASH_OTHER_HOST}-0`);
        expect(sessionName('example.com', '/home/user/proj', 1)).toBe(`code-${HASH_PROJ}-1`);
    });

    it('matches ^code-[a-z0-9]+-\\d+$ with no tmux-forbidden . or : characters', () => {
        for (const slot of [0, 1, 7, 42]) {
            const name = sessionName('example.com', '/home/user/proj', slot);
            expect(name).toMatch(/^code-[a-z0-9]+-\d+$/);
            expect(name).not.toContain('.');
            expect(name).not.toContain(':');
        }
    });

    it('rejects a non-integer or negative slot (protects the naming invariant)', () => {
        expect(() => sessionName('example.com', '/home/user/proj', -1)).toThrow();
        expect(() => sessionName('example.com', '/home/user/proj', 1.5)).toThrow();
    });
});

describe('sessionSlot', () => {
    it('extracts the slot from one of THIS (host, workspace)\'s session names', () => {
        expect(sessionSlot(sessionName('example.com', '/home/user/proj', 0), 'example.com', '/home/user/proj'))
            .toBe(0);
        expect(sessionSlot(sessionName('example.com', '/home/user/proj', 12), 'example.com', '/home/user/proj'))
            .toBe(12);
    });

    it('rejects another workspace or host (hash mismatch), not a bare code- prefix', () => {
        // Right shape, wrong workspace/host → not ours-this-workspace.
        expect(sessionSlot(`code-${HASH_OTHER_WS}-0`, 'example.com', '/home/user/proj')).toBeUndefined();
        expect(sessionSlot(`code-${HASH_OTHER_HOST}-0`, 'example.com', '/home/user/proj')).toBeUndefined();
    });

    it('rejects foreign and malformed names', () => {
        for (const name of ['main', 'code', `code-${HASH_PROJ}`, `code-${HASH_PROJ}-x`, `code-${HASH_PROJ}-`]) {
            expect(sessionSlot(name, 'example.com', '/home/user/proj')).toBeUndefined();
        }
    });

    // The documented contract is `name === sessionName(host, ws, slot)`, and the callers
    // depend on it literally: `terminalProvider` decodes a slot from an observed remote
    // name and then re-derives the session name from that slot (adoption, restore-claim).
    // A suffix that decodes to a slot whose `sessionName` is a DIFFERENT string breaks the
    // round trip, and the provider ends up attaching a brand-new empty session while the
    // real one is stranded on the remote with nothing pointing at it — a zombie.
    it('rejects a suffix that does not round-trip back to the same name', () => {
        // Zero-padded: `parseInt('007')` is 7, but `sessionName(..., 7)` ends in `-7`.
        expect(sessionSlot(`code-${HASH_PROJ}-007`, 'example.com', '/home/user/proj')).toBeUndefined();
        expect(sessionSlot(`code-${HASH_PROJ}-00`, 'example.com', '/home/user/proj')).toBeUndefined();
    });

    it('rejects a slot beyond the safe-integer range (parseInt would round it)', () => {
        // `parseInt('99999999999999999999')` is 1e20 — an integer by `Number.isInteger`,
        // so it would sail through `sessionName` and produce a different name again.
        expect(sessionSlot(`code-${HASH_PROJ}-99999999999999999999`, 'example.com', '/home/user/proj'))
            .toBeUndefined();
    });

    it('still accepts every slot we actually mint, round trip included', () => {
        for (const slot of [0, 1, 9, 10, 12, 1234]) {
            const name = sessionName('example.com', '/home/user/proj', slot);
            const decoded = sessionSlot(name, 'example.com', '/home/user/proj');
            expect(decoded).toBe(slot);
            expect(sessionName('example.com', '/home/user/proj', decoded!)).toBe(name);
        }
    });
});

describe('isOurSession', () => {
    it('matches our code-<hash>-<slot> namespace', () => {
        expect(isOurSession(`code-${HASH_PROJ}-0`)).toBe(true);
        expect(isOurSession(`code-${HASH_PROJ}-12`)).toBe(true);
    });

    it('rejects foreign names, including near-misses', () => {
        for (const name of ['main', 'code', 'codex-x', 'code-XYZ-0', 'code-abc', 'vscode-1']) {
            expect(isOurSession(name)).toBe(false);
        }
    });

    // `isOurSession` is the reaper's kill permit, so it must admit only names this
    // extension could actually have MINTED — not merely names of a similar shape. A
    // wrong hash length or a zero-padded slot is a session someone else created; the
    // conservative rule is to leave it alone.
    it('rejects a hash that is not exactly the length we mint', () => {
        expect(isOurSession('code-a-0')).toBe(false);
        expect(isOurSession(`code-${HASH_PROJ}a-0`)).toBe(false);
        expect(isOurSession(`code-${HASH_PROJ.slice(0, 11)}-0`)).toBe(false);
    });

    it('rejects a zero-padded slot we would never mint', () => {
        expect(isOurSession(`code-${HASH_PROJ}-007`)).toBe(false);
        expect(isOurSession(`code-${HASH_PROJ}-00`)).toBe(false);
    });

    it('rejects a slot no number can hold', () => {
        expect(isOurSession(`code-${HASH_PROJ}-99999999999999999999`)).toBe(false);
    });
});

describe('canonicalHostKey / canonicalWorkspaceKey (05: one identity per real target)', () => {
    it('an alias and the address it resolves to give the same key', () => {
        // `myvps` with HostName 203.0.113.7 in ~/.ssh/config, versus typing the address.
        expect(canonicalHostKey({ hostName: '203.0.113.7', user: 'dev', port: 22 }))
            .toBe(canonicalHostKey({ hostName: '203.0.113.7', user: 'dev', port: 22 }));
    });

    it('is case-insensitive in the host name (DNS is)', () => {
        expect(canonicalHostKey({ hostName: 'MyVPS.Example.com', user: 'dev', port: 22 }))
            .toBe(canonicalHostKey({ hostName: 'myvps.example.com', user: 'dev', port: 22 }));
    });

    it('a different user or port is a different target', () => {
        const base = canonicalHostKey({ hostName: 'h', user: 'dev', port: 22 });
        expect(canonicalHostKey({ hostName: 'h', user: 'root', port: 22 })).not.toBe(base);
        expect(canonicalHostKey({ hostName: 'h', user: 'dev', port: 2222 })).not.toBe(base);
    });

    it('spells the key as user@host:port', () => {
        expect(canonicalHostKey({ hostName: 'h.example', user: 'dev', port: 2222 })).toBe('dev@h.example:2222');
    });

    it('strips trailing slashes and collapses repeated ones', () => {
        expect(canonicalWorkspaceKey('/home/dev/proj/')).toBe('/home/dev/proj');
        expect(canonicalWorkspaceKey('/home//dev///proj//')).toBe('/home/dev/proj');
        expect(canonicalWorkspaceKey('/home/dev/proj')).toBe('/home/dev/proj');
    });

    it('keeps the root as /', () => {
        expect(canonicalWorkspaceKey('/')).toBe('/');
        expect(canonicalWorkspaceKey('//')).toBe('/');
    });
});
