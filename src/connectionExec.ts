import type { RawExec } from './tmux/remoteExec';

// Running a command on whatever SSH connection this window is on right now. A reconnect gives
// the window a new connection, so nothing may hold on to one: every caller goes through here.

/** Where the current connection comes from — the resolver, or a test's stand-in. */
export interface ConnectionSource {
    getSSHConnection(): { exec: RawExec } | undefined;
}

/**
 * A {@link RawExec} bound to the resolver's *current* SSH connection, resolved
 * at call time rather than captured at wire time. On a reconnect the resolver swaps
 * in a fresh `SSHConnection`; a captured connection would pin every terminal and the
 * reaper to the dead pre-reconnect channel — the "post-reconnect terminals fail"
 * headline bug. Rejects when no connection is live so the provider/reaper degrade via
 * their never-throw probe paths (a failed exec reads as "could not ask", never as "absent").
 * Raw (no deadline, no exit code): the tmux layer uses it through `tmuxExec`.
 */
export function lazyExec(resolver: ConnectionSource): RawExec {
    return async (command, params, options) => {
        const connection = resolver.getSSHConnection();
        if (!connection) {
            throw new Error('SSH connection is not available');
        }
        return connection.exec(command, params, options);
    };
}
