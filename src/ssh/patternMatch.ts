/**
 * OpenSSH's patterns (ssh_config(5) PATTERNS), as known_hosts host fields, `Host`/`Match` lines
 * and `SendEnv` use them.
 */

const STAR = 0x2a;
const QUESTION_MARK = 0x3f;

/**
 * OpenSSH's `match_pattern`: `*` matches any run of bytes (including none), `?` exactly
 * one byte, everything else itself. Both sides are UTF-8 bytes, as in OpenSSH — on
 * UTF-16 code units `?` would cover a whole `é` here and half of it in `ssh`, and a
 * `??` revocation `ssh` honours would be missed. Only the *pattern's* `*` and `?` are
 * special: `text` is a name (a HostKeyAlias may hold any character), so the pattern's
 * `*` is tried before literal equality — otherwise a `*` in the name consumed it as a
 * literal.
 *
 * The standard iterative matcher with a single backtrack point (the last `*` and where
 * in `text` it resumed), O(text × pattern) at worst — not a RegExp and not recursive,
 * so a hostile known_hosts line can neither inject regex syntax nor stall the connect.
 */
function matchBytes(text: Buffer, pattern: Buffer): boolean {
    let t = 0;
    let p = 0;
    let star = -1;
    let resume = 0;
    while (t < text.length) {
        if (p < pattern.length && pattern[p] === STAR) {
            star = p++;
            resume = t;
        } else if (p < pattern.length && (pattern[p] === QUESTION_MARK || pattern[p] === text[t])) {
            t++;
            p++;
        } else if (star !== -1) {
            p = star + 1;
            t = ++resume;
        } else {
            return false;
        }
    }
    while (p < pattern.length && pattern[p] === STAR) {
        p++;
    }
    return p === pattern.length;
}

/** Does `text` match the single `pattern`? A leading `!` is not special here. */
export function matchPattern(text: string, pattern: string): boolean {
    return matchBytes(Buffer.from(text, 'utf8'), Buffer.from(pattern, 'utf8'));
}

/**
 * OpenSSH's pattern list: `text` must match at least one pattern, and a matching
 * `!pattern` vetoes the whole list wherever it sits. An empty pattern matches nothing.
 * Case-sensitive: a caller matching host names lower-cases both sides.
 */
export function matchPatternList(text: string, patterns: readonly string[]): boolean {
    const bytes = Buffer.from(text, 'utf8');
    let matched = false;
    for (const entry of patterns) {
        const negated = entry.startsWith('!');
        const pattern = negated ? entry.substring(1) : entry;
        if (!pattern || !matchBytes(bytes, Buffer.from(pattern, 'utf8'))) {
            continue;
        }
        if (negated) {
            return false;
        }
        matched = true;
    }
    return matched;
}

/**
 * Lower-case the ASCII letters only — what OpenSSH's `lowercase()` / `tolower` on bytes
 * do to a host name and a pattern. `String#toLowerCase` also folds non-ASCII letters,
 * which would match (and hash) names differently from `ssh`.
 */
export function asciiLowerCase(value: string): string {
    return value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}
