import { isNullable } from '@zokugun/is-it-type';

// Fork: a port outside 1-65535 is not a destination. `:0` used to be dropped by `toString`
// (silently connecting on 22) and `:99999` only failed later as an opaque connect error.
// The empty hostname is what callers already treat as "not a valid destination".
function validPort(port: number | undefined): boolean {
    return port === undefined || (Number.isInteger(port) && port >= 1 && port <= 65535);
}

/**
 * Fork: `ssh://[user@]host[:port]`, which ssh_config(5) allows as a ProxyJump hop and ssh as a
 * destination, in the plain form. The user part of a URI is percent-encoded.
 */
function fromURI(dest: string): string {
    const uri = /^ssh:\/\/(?:(.*)@)?(.*?)\/?$/i.exec(dest);
    if (!uri) {
        return dest;
    }
    const [, user, host] = uri;
    if (user === undefined) {
        return host;
    }
    try {
        return `${decodeURIComponent(user)}@${host}`;
    } catch {
        return `${user}@${host}`; // a bare `%`: not encoded after all
    }
}

export default class SSHDestination {
    constructor(
        public readonly hostname: string,
        public readonly user?: string,
        public readonly port?: number
    ) {
    }

    static parse(dest: string): SSHDestination {
        dest = fromURI(dest);
        let user: string | undefined;
        const atPos = dest.lastIndexOf('@');
        if (atPos !== -1) {
            user = dest.substring(0, atPos);
        }

        const rest = dest.substring(atPos !== -1 ? atPos + 1 : 0);

        // Bracketed literal, e.g. `[::1]` or `[::1]:2222` — the only
        // unambiguous way to combine an IPv6 address (which itself contains
        // colons) with a trailing port.
        const bracketMatch = /^\[(.+)\](?::(\d+))?$/.exec(rest);
        if (bracketMatch) {
            const port = bracketMatch[2] !== undefined ? parseInt(bracketMatch[2], 10) : undefined;
            return validPort(port) ? new SSHDestination(bracketMatch[1], user, port) : INVALID_DESTINATION;
        }

        // Unbracketed: only split on ":" when there is exactly one of them
        // and the suffix is all digits. A bare IPv6 literal (`::1`,
        // `fe80::1`) has more than one colon and must be kept whole instead
        // of being mangled by a "last colon wins" split; a non-numeric
        // suffix (`host:abc`) isn't a port either, so keep the whole string
        // as the hostname rather than manufacturing a NaN port.
        const colonPos = rest.indexOf(':');
        const isSingleColon = colonPos !== -1 && rest.lastIndexOf(':') === colonPos;
        if (isSingleColon) {
            const suffix = rest.substring(colonPos + 1);
            if (/^\d+$/.test(suffix)) {
                const port = parseInt(suffix, 10);
                return validPort(port) ? new SSHDestination(rest.substring(0, colonPos), user, port) : INVALID_DESTINATION;
            }
        }

        return new SSHDestination(rest, user, undefined);
    }

    toString(): string {
        // Bracket an IPv6 hostname (contains ':') so re-parsing this string
        // (e.g. via the encoded-authority round trip) can't misread it as
        // `host:port` or mangle it on a bare "last colon" split.
        let hostname = this.hostname;
        if (hostname.includes(':')) {
            hostname = `[${hostname}]`;
        }

        let result = hostname;
        if (this.user) {
            result = `${this.user}@` + result;
        }
        if (this.port) {
            result = result + `:${this.port}`;
        }
        return result;
    }

    // vscode.uri implementation lowercases the authority, so when reopen or restore
    // a remote session from the recently openend list the connection fails
    static parseEncoded(dest: string): SSHDestination {
        try {
            const data: unknown = JSON.parse(Buffer.from(dest, 'hex').toString());
            // Hex-decoding an arbitrary string can "succeed" and still yield
            // JSON that isn't the { hostName, user, port } shape we expect
            // (e.g. the hex string '31' decodes to the JSON number `1`).
            // Validate the shape instead of trusting it, otherwise we'd
            // silently construct a destination with an undefined hostname.
            if (
                typeof data === 'object' &&
                data !== null &&
                typeof (data as { hostName?: unknown }).hostName === 'string'
            ) {
                // Fork: the same goes for the other two; an unusable port is refused as in parse().
                const { hostName, user, port } = data as { hostName: string; user?: unknown; port?: unknown };
                if ((typeof user === 'string' || isNullable(user)) && (typeof port === 'number' || isNullable(port))) {
                    return validPort(port ?? undefined) ? new SSHDestination(hostName, user ?? undefined, port ?? undefined) : INVALID_DESTINATION;
                }
            }
        } catch {
            // ignore
        }

        return SSHDestination.parse(dest.replace(/\\x([0-9a-f]{2})/g, (_, charCode) => String.fromCharCode(parseInt(charCode, 16))));
    }

    toEncodedString(): string {
        // Fork: and a `\` that starts what parseEncoded() would decode (`corp\xaden`), only that one:
        // any other name keeps the encoding its saved windows carry.
        return this.toString().replace(/[A-Z]|\\(?=x[0-9a-f]{2})/g, (ch) => `\\x${ch.charCodeAt(0).toString(16).toLowerCase()}`);
    }
}

const INVALID_DESTINATION = new SSHDestination('');
