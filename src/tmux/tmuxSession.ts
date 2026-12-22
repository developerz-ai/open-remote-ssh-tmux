// The session model: the one door to everything that names, builds or reads a tmux session of
// ours, and the heart of the "no zombies" guarantee. The parts live next door, one concern each;
// callers import from here. All of it is pure (no `vscode`, no `ssh2`) and unit-tested.
//
// These modules, `socketRecovery.ts`, `runningTerminals.ts` and the probe in `tmuxBootstrap.ts`
// are the only places where tmux command lines are built. Every user-influenced string in one
// goes through `escapeShellArg`: unescaped, a hostile folder name would be code on the remote.
// See docs/idea/tmux-approach.md.

export { escapeShellArg } from '../common/shellQuote';
export {
    canonicalHostKey,
    canonicalWorkspaceKey,
    isOurSession,
    ownedSessionPattern,
    SESSION_PREFIX,
    sessionName,
    sessionSlot,
    type SshTarget,
} from './sessionName';
export { decodeFolderTag, type CloseMarker } from './sessionOptions';
export { TMUX_BIN } from './tmuxSyntax';
export {
    buildAttachOrCreateArgv,
    buildClaimSessionCommand,
    clampHistoryLimit,
    isDuplicateSession,
    parseClaimedSession,
    tmuxFeatures,
    type AttachOrCreateOptions,
    type TmuxFeatures,
} from './attachCommand';
export {
    buildListClientPidsCommand,
    buildListClientsCommand,
    buildListSessions,
    parseListClientPids,
    parseListClients,
    parseListSessions,
    parseListSessionsBoot,
    parseListSessionsClock,
    readListSessionsResult,
    type TmuxClient,
    type TmuxClientPid,
    type TmuxSession,
} from './sessionList';
export {
    buildClearClosedCommand,
    buildCloseWatchCommand,
    buildHasSession,
    buildHasSessionsCommand,
    buildKillSessions,
    buildRenameSession,
    buildSetOwnerCommand,
    parseHasSessions,
    parseKillSessions,
    type HasSessionAnswer,
    type KillOptions,
    type KillVerdict,
} from './sessionCommands';
export { classifyTmuxFailure, type TmuxTargetVerdict } from './tmuxAnswers';
export {
    DEFAULT_ORPHAN_MAX_AGE_DAYS,
    reapVerdict,
    shouldReap,
    type ReapOptions,
    type ReapVerdict,
} from './reapVerdict';
