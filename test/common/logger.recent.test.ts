import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../mocks/vscode';
import Log, { type LogEntry, type LogLevel } from '../../src/common/logger';

// Copy Diagnostics needs the last things that happened, and by the time a user runs it the
// connect has already failed at the default log level: the Trace lines that explain it were
// never written. So `Log` keeps a short in-memory ring that the level does not gate.
describe('Log.recent', () => {
    const mutableEnv = env as { logLevel?: number };

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000);
    });

    afterEach(() => {
        vi.useRealTimers();
        delete mutableEnv.logLevel;
    });

    const messages = (log: Log) => log.recent().map(({ message }) => message);
    const lines = (log: Log) => (log as unknown as { output: { lines: string[] } }).output.lines;

    it('keeps every level, oldest first, with the time of each', () => {
        const log = new Log('test');
        log.trace('one');
        vi.setSystemTime(2_000);
        log.info('two');
        vi.setSystemTime(3_000);
        log.error('three');

        expect(log.recent()).toEqual<LogEntry[]>([
            { at: 1_000, level: 'Trace', message: 'one' },
            { at: 2_000, level: 'Info', message: 'two' },
            { at: 3_000, level: 'Error', message: 'three' },
        ]);
    });

    it('records a line logged through logLevel() once', () => {
        const level: LogLevel = 'Info';
        const log = new Log('test');
        log.logLevel(level, 'direct');

        expect(messages(log)).toEqual(['direct']);
    });

    it('records a Trace line that the log level keeps out of the channel', () => {
        mutableEnv.logLevel = 3; // Info
        const log = new Log('test');
        log.trace('hidden');

        expect(lines(log)).toEqual([]);
        expect(messages(log)).toEqual(['hidden']);
    });

    // Trace data can be a whole install transcript; a suppressed line must cost nothing.
    it('does not format the data of a suppressed Trace line', () => {
        mutableEnv.logLevel = 3;
        const formatted = vi.fn(() => 'formatted');
        const log = new Log('test');
        log.trace('hidden', { toString: formatted, [inspect.custom]: formatted, get message() { return formatted(); } });

        expect(formatted).not.toHaveBeenCalled();
    });

    it('keeps the last 200 lines', () => {
        const log = new Log('test');
        for (let i = 0; i < 205; i++) {
            log.info(`line ${i}`);
        }

        expect(log.recent()).toHaveLength(200);
        expect(messages(log)[0]).toBe('line 5');
        expect(messages(log).at(-1)).toBe('line 204');
    });

    it('cuts a message to 500 characters', () => {
        const log = new Log('test');
        log.info('x'.repeat(500));
        log.info('y'.repeat(5000));

        expect(messages(log)).toEqual(['x'.repeat(500), 'y'.repeat(500)]);
    });

    it('hands out a copy', () => {
        const log = new Log('test');
        log.info('kept');
        (log.recent() as LogEntry[]).length = 0;

        expect(messages(log)).toEqual(['kept']);
    });

    describe('data', () => {
        it('is never kept', () => {
            const log = new Log('test');
            log.info('install output', 'connectionToken==secret==');
            log.trace('object', { token: 'secret' });

            expect(JSON.stringify(log.recent())).not.toContain('secret');
            expect(log.recent()).toEqual([
                { at: 1_000, level: 'Info', message: 'install output' },
                { at: 1_000, level: 'Trace', message: 'object' },
            ]);
        });

        it('leaves only the name and string code of an Error, never its message or stack', () => {
            const log = new Log('test');
            log.error('failed', Object.assign(new TypeError('secret'), { code: 'ENOENT', path: 'secret' }));

            expect(log.recent()).toEqual([{ at: 1_000, level: 'Error', message: 'failed', error: { name: 'TypeError', code: 'ENOENT' } }]);
            expect(inspect(log.recent(), { showHidden: true })).not.toContain('secret');
        });

        it('keeps no name that is not a string: an object there could carry anything', () => {
            const log = new Log('test');
            log.error('failed', Object.assign(new Error('x'), { name: { path: 'secret' } }));

            expect(log.recent()[0].error).toEqual({ name: 'Error' });
        });

        it('leaves out a code that is not a string (ssh2 uses numbers)', () => {
            const log = new Log('test');
            log.error('failed', Object.assign(new Error('x'), { code: 2 }));

            expect(log.recent()[0].error).toEqual({ name: 'Error' });
        });
    });

    it('never throws, whatever it is given', () => {
        const log = new Log('test');
        mutableEnv.logLevel = 3;
        const hostile = Object.defineProperty(new Error('x'), 'name', { get: () => { throw new Error('boom'); } });

        expect(() => log.trace('hostile', hostile)).not.toThrow();
        expect(() => log.trace(undefined as unknown as string)).not.toThrow();
        log.trace('after');
        expect(messages(log).at(-1)).toBe('after');
    });

    // VS Code throws on a write to a disposed channel, and a socket or a proxy still winding
    // down at window close logs from an event handler, where that throw is uncaught.
    it('still records, and does not throw, after dispose()', () => {
        const log = new Log('test');
        log.dispose();

        expect(() => log.info('late')).not.toThrow();
        expect(messages(log)).toEqual(['late']);
        expect(lines(log)).toEqual([]);
    });
});
