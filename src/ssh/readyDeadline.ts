/**
 * How long a connect may take to be ready, not counting the time a prompt is open. ssh2's own
 * `readyTimeout` cannot be paused, and it covers authentication: a password, a one-time code
 * or a host-key fingerprint left waiting for longer than it dropped the link under the user.
 */
export class ReadyDeadline {
    private timer: ReturnType<typeof setTimeout> | undefined;
    private openPrompts = 0;
    private over = false;

    /** Starts at once; `ms` of 0 or less never expires, as in ssh2. */
    constructor(private readonly ms: number, private readonly onExpired: () => void) {
        this.start();
    }

    /** Run `prompt` with the clock stopped; it starts afresh when the last open prompt closes. */
    async pausedFor<T>(prompt: () => PromiseLike<T>): Promise<T> {
        this.openPrompts++;
        clearTimeout(this.timer);
        try {
            return await prompt();
        } finally {
            this.openPrompts--;
            if (this.openPrompts === 0) {
                this.start();
            }
        }
    }

    /** Ready, failed or given up: never expires from here on, even if a prompt closes later. */
    clear(): void {
        this.over = true;
        clearTimeout(this.timer);
    }

    private start(): void {
        if (!this.over && this.ms > 0) {
            this.timer = setTimeout(this.onExpired, this.ms);
        }
    }
}
