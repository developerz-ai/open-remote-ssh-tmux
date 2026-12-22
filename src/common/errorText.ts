/** Best-effort message from an unknown thrown value, for log lines and short notices. Never
 * throws: it runs inside catch blocks, and `String` fails on an object without a usable
 * `toString`. */
export function errorText(err: unknown): string {
    try {
        return String(err instanceof Error ? err.message : err);
    } catch {
        return 'unknown error';
    }
}
