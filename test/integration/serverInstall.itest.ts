import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import Log from '../../src/common/logger';
import { installCodeServer, ServerInstallError, ServerInstallResult } from '../../src/serverSetup';
import type SSHConnection from '../../src/ssh/sshConnection';
import { describeRig, RigSession, RigTarget, SHELL_USERS } from './rig';

// server-setup.sh, run for real: rendered and sent by `installCodeServer`, through each login
// shell, against a stand-in server and a stand-in wget (the rig has no downloader and no
// network). The unit tests only see its text.

const COMMIT = 'c0ffee0c0ffee';

vi.mock('../../src/serverConfig', async (importOriginal) => ({
    ...await importOriginal<typeof import('../../src/serverConfig')>(),
    getVSCodeServerConfig: vi.fn(async () => ({
        version: '1.0.0',
        commit: 'c0ffee0c0ffee',
        quality: 'stable',
        release: '1',
        serverApplicationName: 'fake-server',
        serverDataFolderName: '.unused',
        serverValidation: 'strict',
    })),
}));

/** Starts like the real launcher: a script that stays the parent of the server. */
const FAKE_SERVER = `#!/usr/bin/env sh
ROOT="$(dirname "$(dirname "$(readlink -f "$0")")")"
[ -s "$ROOT/out/main.js" ] || { echo "Error: Cannot find module '$ROOT/out/main.js'"; exit 1; }
sleep 1
echo "Extension host agent listening on $$"
while :; do sleep 1; done
`;

/** A launcher that leaves the server in the background, as remote.SSH.serverBinaryName may name. */
const DAEMON_LAUNCHER = `#!/usr/bin/env sh
"$(dirname "$(readlink -f "$0")")/server" "$@" &
exit 0
`;
/** One that does so when the server listens. */
const LINGERING_LAUNCHER = DAEMON_LAUNCHER.replace('exit 0', 'sleep 3');

/** The lock is replaced, and the new one taken for 3 seconds, while the first window to try for
 * it already has the old file open. */
const SWAPPING_FLOCK = `#!/bin/sh
case "$(readlink /proc/self/fd/9)" in */swapped/*)
  if mkdir "$HOME/orst-server/swapped" 2>/dev/null; then
    lock="$HOME/orst install/swapped/.server_install.lock"
    rm "$lock"
    setsid sh -c 'exec 8<>"$0"; /usr/bin/flock 8; echo $$ > "$0"; sleep 3; echo released >> "$1"' "$lock" "$HOME/orst-server/swapped/log" >/dev/null 2>&1 </dev/null 9>&- &
    sleep 0.5
  fi ;;
esac
exec /usr/bin/flock "$@"
`;

// The last segment of the URL picks what it delivers. It takes its time, so that installers
// started together do overlap.
const FAKE_WGET = `#!/bin/sh
while [ $# -gt 0 ]; do case "$1" in -O) out=$2; shift ;; esac; url=$1; shift; done
sleep 1
echo "$out" >> "$HOME/orst-server/downloads"
case "$out" in */swapped/*) echo download >> "$HOME/orst-server/swapped/log" ;; esac
case "$url" in
  */good) cat "$HOME/orst-server/good.tgz" > "$out" ;;
  */slow) sleep 5; cat "$HOME/orst-server/good.tgz" > "$out" ;;
  */daemon | */lingering | */incomplete | */locked) cat "$HOME/orst-server/\${url##*/}.tgz" > "$out" ;;
  */truncated) head -c 5000 "$HOME/orst-server/good.tgz" > "$out" ;;
  */page) echo '<!DOCTYPE html><title>Log in</title>' > "$out" ;;
  *) echo "wget: server returned error: HTTP/1.1 404 Not Found" >&2; exit 1 ;;
esac
`;

function encoded(text: string): string {
    return Buffer.from(text).toString('base64');
}

// The archive holds the launcher first: cut short, it used to look installed.
const PREPARE = `
set -e
rm -rf "$HOME/orst-server" "$HOME/orst install"; mkdir -p "$HOME/orst-server/src/bin" "$HOME/orst-server/src/out" "$HOME/bin"
cd "$HOME/orst-server"
echo ${encoded(FAKE_WGET)} | base64 -d > "$HOME/bin/wget"; chmod +x "$HOME/bin/wget"
echo ${encoded(FAKE_SERVER)} | base64 -d > src/bin/fake-server; chmod +x src/bin/fake-server
echo '{ "commit": "${COMMIT}" }' > src/product.json
head -c 200000 /dev/urandom > src/node
echo main > src/out/main.js
tar -czf good.tgz ./src/bin/fake-server ./src/node ./src/product.json ./src/out/main.js
# "./src" is two components, and the installer strips one.
mkdir r && tar -xzf good.tgz -C r --strip-components 2 && tar -czf good.tgz -C r ./bin/fake-server ./node ./product.json ./out/main.js
tar -czf incomplete.tgz -C r ./bin/fake-server ./node ./product.json
chmod -x r/bin/fake-server; tar -czf locked.tgz -C r .; chmod +x r/bin/fake-server
mv r/bin/fake-server r/bin/server
echo ${encoded(DAEMON_LAUNCHER)} | base64 -d > r/bin/fake-server; chmod +x r/bin/fake-server
tar -czf daemon.tgz -C r .
echo ${encoded(LINGERING_LAUNCHER)} | base64 -d > r/bin/fake-server
tar -czf lingering.tgz -C r .
`;

const CLEAN = `
pkill -KILL -u "$(id -u)" -f 'server --start-server'
pkill -KILL -u "$(id -u)" -f 'sleep 98765'
rm -rf "$HOME/orst-server" "$HOME/orst install" "$HOME/bin" "$HOME/.bash_profile"
true
`;

/** What 1.5.1 left behind when it was killed at the wrong moment: a process that lives on with
 * the install lock, which no installer will ever release. */
function leakLock(where: string): string {
    return `mkdir -p "$HOME/orst install/${where}"
exec 9<>"$HOME/orst install/${where}/.server_install.lock"
flock -n 9
setsid sleep 98765 >/dev/null 2>&1 </dev/null &`;
}

describeRig('server install', (target: RigTarget) => {
    const sessions = new Map<string, RigSession>();

    beforeAll(async () => {
        await Promise.all(SHELL_USERS.map(async (user) => {
            const rig = await RigSession.open(target, user);
            sessions.set(user, rig);
            await rig.run(CLEAN);
            await rig.ok(PREPARE);
        }));
    });

    afterAll(async () => {
        await Promise.all([...sessions.values()].map(async (rig) => {
            await rig.run(CLEAN);
            await rig.close();
        }));
    });

    /** One window connecting: `where` is the install directory, `what` the archive it gets. */
    function connect(user: string, where: string, what = 'good'): Promise<ServerInstallResult> {
        const rig = sessions.get(user)!;
        const conn = { exec: (cmd: string) => rig.rawExec(cmd) } as unknown as SSHConnection;
        return installCodeServer(conn, `http://mirror.invalid/${what}`, 'match', [], [], 'linux', false, `~/orst install/${where}`, new Log('test'), process.cwd());
    }

    function serverCount(user: string, where: string): Promise<string> {
        return sessions.get(user)!.ok(`pgrep -c -u "$(id -u)" -f '^sh .*/orst [i]nstall/${where}/bin/${COMMIT}/bin/fake-server --start-server' || true`);
    }

    it.each(SHELL_USERS)('installs once and is found again on reconnect, with login shell of %s', async (user) => {
        const first = await connect(user, 'shell');
        const again = await connect(user, 'shell');

        expect(first.connectionToken).toMatch(/^[0-9a-f]{32}$/);
        expect(again).toMatchObject({ listeningOn: first.listeningOn, connectionToken: first.connectionToken });
        expect(await serverCount(user, 'shell')).toBe('1');
    });

    it('gives five windows that connect at once to a fresh host the same server', async () => {
        const windows = await Promise.all(Array.from({ length: 5 }, () => connect('u-bash', 'race')));

        expect(new Set(windows.map(w => `${w.listeningOn} ${w.connectionToken}`)).size).toBe(1);
        expect(await serverCount('u-bash', 'race')).toBe('1');
        expect(await sessions.get('u-bash')!.ok(`ls -A "$HOME/orst install/race/bin"`)).toBe(COMMIT);
    });

    it.each([
        ['truncated', /unexpected end of file/i],
        ['page', /it is a web page/],
        ['missing', /404 Not Found/],
        ['incomplete', /no out\/main\.js/],
        ['locked', /no executable bin\/fake-server/],
    ])('keeps nothing of a %s download, says why, and installs on the next connect', async (what, reason) => {
        const failure = await connect('u-bash', `bad-${what}`, what).catch((err: Error) => err);

        expect(failure).toBeInstanceOf(ServerInstallError);
        expect((failure as Error).message).toMatch(reason);
        expect(await sessions.get('u-bash')!.ok(`ls -A "$HOME/orst install/bad-${what}/bin"`)).toBe('');
        await expect(connect('u-bash', `bad-${what}`)).resolves.toMatchObject({ exitCode: 0 });
    });

    it('is not blocked by an installer that was killed while its server was starting', async () => {
        const rig = sessions.get('u-zsh')!;
        const killed = connect('u-zsh', 'killed').catch((err: Error) => err);
        await rig.waitUntil('the server to be started', async () => await serverCount('u-zsh', 'killed') === '1');
        await rig.run(`pkill -KILL -u "$(id -u)" -x bash`);
        await killed;

        await expect(connect('u-zsh', 'killed')).resolves.toMatchObject({ exitCode: 0 });
        expect(await serverCount('u-zsh', 'killed')).toBe('1');
    });

    it('takes a running server at once while somebody holds the install lock', async () => {
        const first = await connect('u-zsh', 'held');
        await sessions.get('u-zsh')!.ok(leakLock('held'));

        const started = Date.now();
        const again = await connect('u-zsh', 'held');

        expect(again).toMatchObject({ listeningOn: first.listeningOn, connectionToken: first.connectionToken });
        expect(Date.now() - started).toBeLessThan(5_000);
    });

    // Each on its own user, so they can run side by side: the first waits half a minute.
    it.concurrent('installs once, for all windows, in spite of a lock whose installer is gone', async () => {
        const rig = sessions.get('u-bash')!;
        await rig.ok(leakLock('leaked'));
        // They all find out at the same moment; this keeps them at replacing the lock for a while.
        await rig.ok(`echo ${encoded('#!/bin/sh\ncase "$*" in *server_install.lock*) sleep "0.$(( $$ % 10 ))" ;; esac\nexec /bin/rm "$@"\n')} | base64 -d > "$HOME/bin/rm"; chmod +x "$HOME/bin/rm"`);

        const windows = await Promise.all(Array.from({ length: 5 }, () => connect('u-bash', 'leaked')));

        expect(new Set(windows.map(w => `${w.listeningOn} ${w.connectionToken}`)).size).toBe(1);
        expect(await rig.ok('grep -c /leaked/ "$HOME/orst-server/downloads"')).toBe('1');
        expect(await serverCount('u-bash', 'leaked')).toBe('1');
    }, 90_000);

    it.concurrent.each(['daemon', 'lingering'])('waits for the address of a server that a launcher (%s) leaves in the background, and finds it again', async (what) => {
        const rig = sessions.get('u-zsh')!;
        const first = await connect('u-zsh', what, what);
        await rig.waitUntil('the launcher to exit', async () => await serverCount('u-zsh', what) === '0');
        const again = await connect('u-zsh', what, what);

        expect(again).toMatchObject({ listeningOn: first.listeningOn, connectionToken: first.connectionToken });
    });

    it.concurrent('does not take a lock on a file that has been replaced for the lock', async () => {
        await sessions.get('u-dash')!.ok(`echo ${encoded(SWAPPING_FLOCK)} | base64 -d > "$HOME/bin/flock"; chmod +x "$HOME/bin/flock"`);

        await expect(connect('u-dash', 'swapped')).resolves.toMatchObject({ exitCode: 0 });

        expect(await sessions.get('u-dash')!.ok('cat "$HOME/orst-server/swapped/log"')).toBe('released\ndownload');
    });

    it.concurrent('uses what another window has installed meanwhile, on a host where the lock cannot be opened', async () => {
        await sessions.get('u-zsh')!.ok('mkdir -p "$HOME/orst install/nolock" && cd "$HOME/orst install/nolock" && : > .server_install.lock && chmod 000 .server_install.lock');

        const [first, second] = await Promise.all([connect('u-zsh', 'nolock'), connect('u-zsh', 'nolock', 'slow')]);

        expect(second).toMatchObject({ listeningOn: first.listeningOn, connectionToken: first.connectionToken });
        expect(await sessions.get('u-zsh')!.ok(`ls -A "$HOME/orst install/nolock/bin"`)).toBe(COMMIT);
    });

    it.concurrent('installs again what an interrupted 1.5.1 left half-extracted, once it has failed to start', async () => {
        const rig = sessions.get('u-dash')!;
        await rig.ok(`mkdir -p "$HOME/orst install/half/bin/${COMMIT}" && cd "$HOME/orst install/half/bin/${COMMIT}" && tar -xzf "$HOME/orst-server/good.tgz" && : > out/main.js`);

        // Offline, it is still tried: the reason may be another one, and gone.
        for (const what of ['missing', 'missing']) {
            await expect(connect('u-dash', 'half', what)).rejects.toThrow(ServerInstallError);
            expect(await rig.ok(`ls "$HOME/orst install/half/bin/${COMMIT}"`)).toContain('product.json');
        }
        const attempts = [await connect('u-dash', 'half').catch(() => undefined), await connect('u-dash', 'half').catch(() => undefined)];
        expect(attempts[1]).toMatchObject({ exitCode: 0 });
    });

    it.concurrent('starts a reachable server when the data directory was deleted under a running one', async () => {
        const first = await connect('u-dash', 'deleted');
        await sessions.get('u-dash')!.ok(`rm -rf "$HOME/orst install/deleted"`);

        const second = await connect('u-dash', 'deleted');
        expect(second.listeningOn).not.toBe(first.listeningOn);

        // The first one still runs, with the same arguments, but the address in the log is not its own.
        await sessions.get('u-dash')!.ok(`kill -KILL "$(cat "$HOME/orst install/deleted/.${COMMIT}.pid")"`);
        const third = await connect('u-dash', 'deleted');
        expect([first.listeningOn, second.listeningOn]).not.toContain(third.listeningOn);
    });

    it.concurrent('replaces an installed server of another commit, and never leaves the host without one', async () => {
        const rig = sessions.get('u-tcsh')!;
        const dir = `"$HOME/orst install/commit/bin"`;
        const installedCommit = () => rig.ok(`cat ${dir}/${COMMIT}/product.json`);
        await connect('u-tcsh', 'commit');
        await rig.ok(`echo '{ "commit": "badbadbad" }' > ${dir}/${COMMIT}/product.json`);

        // The new one cannot be moved into place.
        await rig.ok(`echo ${encoded('#!/bin/sh\ncase "$*" in *.installing.*) echo "mv: no" >&2; exit 1 ;; esac\nexec /bin/mv "$@"\n')} | base64 -d > "$HOME/bin/mv"; chmod +x "$HOME/bin/mv"`);
        await expect(connect('u-tcsh', 'commit')).rejects.toThrow(/moving the server/);
        expect(await installedCommit()).toContain('badbadbad');
        await rig.ok('rm "$HOME/bin/mv"');

        // Interrupted between the two moves, and then no network.
        await rig.ok(`cd ${dir} && mv ${COMMIT} .${COMMIT}.old`);
        await expect(connect('u-tcsh', 'commit', 'missing')).rejects.toThrow(/404/);
        expect(await installedCommit()).toContain('badbadbad');

        await connect('u-tcsh', 'commit');
        expect(await installedCommit()).toContain(COMMIT);
        expect(await rig.ok(`ls -A ${dir}`)).toBe(COMMIT);
    });

    it.concurrent('is not affected by what the login profile does to the shell, nor by a missing od', async () => {
        const rig = sessions.get('u-fish')!;
        await rig.ok(`printf '#!/bin/sh\\nexit 127\\n' > "$HOME/bin/od"; chmod +x "$HOME/bin/od"`);
        const profiles = {
            options: 'set -eu; set -o noclobber; echo -n "no newline"',
            failglob: 'shopt -s failglob; IFS=:; trap "echo profile trap" EXIT',
            // The usual way to get zsh where chsh is not allowed.
            zsh: 'exec zsh -l',
        };
        for (const [name, profile] of Object.entries(profiles)) {
            await rig.ok(`echo ${encoded(`PATH="$HOME/bin:$PATH"\n${profile}\n`)} | base64 -d > "$HOME/.bash_profile"`);

            const first = await connect('u-fish', name);
            expect(first.connectionToken, name).toMatch(/^[0-9a-f]{32}$/);
            expect((await connect('u-fish', name)).connectionToken, name).toBe(first.connectionToken);
        }
    });
});
