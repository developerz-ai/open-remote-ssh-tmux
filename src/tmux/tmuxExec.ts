import { lazyExec, type ConnectionSource } from '../connectionExec';
import { createRemoteExec, type RemoteExec } from './remoteExec';
import type { TmuxCapability } from './tmuxBootstrap';

/** The window's connection with the tmux the probe found on it: the resolver. */
export interface TmuxRemote extends ConnectionSource {
    getTmuxCapability(): TmuxCapability | undefined;
}

/** Deadline for each tmux list/has/kill round-trip. Generous next to the ~400 ms a
 * round-trip takes in the field, short enough that a dead link degrades a new terminal to a
 * plain shell in seconds. (The capability probe has its own, `PROBE_DEADLINE_MS`, enforced
 * inside `probeTmux` because the resolver awaits it.) */
export const TMUX_EXEC_DEADLINE_MS = 8000;

/**
 * The tmux layer's {@link RemoteExec}: {@link lazyExec} (current connection per call) with an
 * exit-code marker and {@link TMUX_EXEC_DEADLINE_MS} per call, sent to the tmux server the
 * current connection's terminals are on. Everything that asks the remote goes through it, so
 * nothing can await a remote command without a deadline.
 */
export function tmuxExec(resolver: TmuxRemote): RemoteExec {
    return createRemoteExec(lazyExec(resolver), TMUX_EXEC_DEADLINE_MS, () => resolver.getTmuxCapability());
}
