import { isClientId } from './clientIdentity';
import { toNonNegativeInt } from './tmuxAnswers';

// What we write onto our sessions, as tmux user options, and how those values read back: who
// attached last, which window's connection dropped, which folder, which program. Session-scoped,
// and never unset: `set-option -u` on a user option crashes the tmux 2.6 server.

/** Session user option naming the client id (`clientIdentity.ts`) of the window that last
 * attached — the ownership evidence `slotState.ts` decides hand-offs on. Session-scoped
 * only, and never unset: `set-option -gu` on a user option crashes the tmux 2.6 server, and
 * a session's own options die with it. Readable at 2.6 … 3.8 (verified on the rig). */
export const OWNER_OPTION = '@orst_owner';
/** Session user option a window's close watch sets when that window's connection drops:
 * `<client id>:<remote epoch>` (see {@link buildCloseWatchCommand}). It is never unset, for
 * the same reason as the owner tag; it is withdrawn by overwriting it with
 * {@link CLOSED_CLEARED}, which no reader takes for a marker. */
export const CLOSED_OPTION = '@orst_closed';
export const CLOSED_CLEARED = 'none';
/** Session user option holding the folder the terminal was opened for (see {@link folderTag}).
 * The session name only carries it as a hash, so this is a hint to be checked against that
 * hash (`runningTerminals.ts`), never an identity of its own. */
export const FOLDER_OPTION = '@orst_folder';
/** Session user option the close watch sets next to {@link CLOSED_OPTION}: the name of the
 * program that was in the foreground when the window went away. */
export const RUNNING_OPTION = '@orst_running';

/** Longest folder path recorded, in bytes. tmux refuses a command line over about 16 KB, and a
 * refused attach is no terminal at all, so a path that long is left to be recovered otherwise. */
const MAX_RECORDED_FOLDER_BYTES = 1024;

/** `folder` as the value of {@link FOLDER_OPTION}, `undefined` when it is too long to record.
 * base64url: nothing in it means anything to tmux or a shell, and it is one token in a list. */
export function folderTag(folder: string): string | undefined {
    const bytes = Buffer.from(folder, 'utf8');
    return bytes.length > MAX_RECORDED_FOLDER_BYTES ? undefined : bytes.toString('base64url');
}

/** The folder in a {@link folderTag}; whatever comes out is unverified. */
export function decodeFolderTag(tag: string): string {
    return Buffer.from(tag, 'base64url').toString('utf8');
}

/** `owner`, or a thrown error when it is not a client id. A programming error, not input:
 * the id is minted by `clientIdentity.ts`, and the check keeps a `;` or `#` out of tmux. */
export function checkedOwner(owner: string): string {
    if (!isClientId(owner)) {
        throw new Error(`not a client id: ${JSON.stringify(owner)}`);
    }
    return owner;
}

/** A window whose connection dropped while it owned the session, and when (remote epoch
 * seconds). It is only evidence about the client it names. */
export interface CloseMarker {
    readonly client: string;
    readonly at: number;
}

/** A close marker's value, or `undefined` for anything that is not one (unset, withdrawn). */
export function parseClosedMarker(value: string): CloseMarker | undefined {
    const colon = value.lastIndexOf(':');
    const client = value.slice(0, colon);
    const at = toNonNegativeInt(value.slice(colon + 1));
    return colon > 0 && isClientId(client) && at !== undefined ? { client, at } : undefined;
}
