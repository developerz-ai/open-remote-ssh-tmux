import type { TmuxCapability } from './tmuxBootstrap';

// Whether this remote gets persistent terminals: the setting × what the probe found. Pure.

/** What {@link decideTmuxWiring} resolves the (enabled × availability) matrix to:
 * `'wire'` (register the tmux layer), `'skip'` (do nothing; base SSH unaffected),
 * `'require-error'` (user required tmux via `'on'` but it is unavailable → notify), or
 * `'retry'` (the probe could not be asked → plain shells this resolve, try again next). */
export type TmuxWiringDecision = 'wire' | 'skip' | 'require-error' | 'retry';

/**
 * The pure enablement rule for the tmux terminal layer, from `remote.SSH.tmux.enabled`
 * and whether the remote can provide tmux:
 *  - `'off'` → always `'skip'` (feature disabled);
 *  - available → `'wire'`;
 *  - unavailable + `'on'` → `'require-error'` (the "fail if unavailable" contract);
 *  - unavailable otherwise (`'auto'` / unknown) → `'skip'` (silent graceful degrade);
 *  - probe `unreachable` (channel error / missed deadline) → `'retry'` under any non-off
 *    setting. That says nothing about whether tmux is installed, so even `'on'` must not
 *    tell the user to install it — the next resolve probes again.
 * Pure + exported so the matrix is unit-tested without the VS Code terminal surface.
 */
export function decideTmuxWiring(
    enabled: string,
    capability: Pick<TmuxCapability, 'available' | 'reason'> | undefined,
): TmuxWiringDecision {
    if (enabled === 'off') {
        return 'skip';
    }
    if (capability?.available) {
        return 'wire';
    }
    if (capability?.reason === 'unreachable') {
        return 'retry';
    }
    return enabled === 'on' ? 'require-error' : 'skip';
}
