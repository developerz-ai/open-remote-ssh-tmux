import type SSHConnection from './ssh/sshConnection';

/**
 * Fork: every question one connect asks the user (host key, passphrase, password, one-time
 * code) goes through here, so its connection knows it is waiting for a person and not for
 * the network (`SSHConnection.whilePrompting` stops the ready deadline meanwhile). `asked`
 * keeps a first connect from being retried once the user was involved: dialling again would
 * ask the same questions a second time.
 */
export class ConnectPrompts {
    asked = false;
    /** The user dismissed a question that the login cannot do without. */
    cancelled = false;
    /** Set when the connect starts; the auth handler and host verifier exist before it does. */
    connection: SSHConnection | undefined;

    ask<T>(prompt: () => PromiseLike<T>): PromiseLike<T> {
        this.asked = true;
        return this.connection ? this.connection.whilePrompting(prompt) : prompt();
    }

    /**
     * End the login: the user does not want to answer. Hanging up is the only way to do that
     * without an answer — an empty one is a failed login to the server, which may count
     * towards a lockout, and is followed by the next question.
     */
    cancel(): void {
        this.cancelled = true;
        void this.connection?.close();
    }
}

/** Fork: the user dismissed the password or code prompt. Retryable: they may mean "not now". */
export class LoginCancelledError extends Error {
    constructor() {
        super('The login was cancelled');
        this.name = 'LoginCancelledError';
    }
}
