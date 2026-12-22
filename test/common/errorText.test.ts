import { describe, expect, it } from 'vitest';
import { errorText } from '../../src/common/errorText';

describe('errorText: a message from whatever was thrown', () => {
    it.each([
        ['an Error', new TypeError('no such view'), 'no such view'],
        ['a string', 'plain', 'plain'],
        ['nothing', undefined, 'undefined'],
        ['a number', 7, '7'],
        ['an Error whose message is not a string', Object.assign(new Error(), { message: 7 }), '7'],
    ])('reads %s', (_label, thrown, expected) => {
        expect(errorText(thrown)).toBe(expected);
    });

    // It runs inside catch blocks: a throw here would replace the failure being reported.
    it.each([
        ['an object with no toString', Object.create(null) as unknown],
        ['a toString that throws', { toString: (): string => { throw new Error('no'); } }],
        ['a message that cannot be read as text', Object.assign(new Error(), { message: Object.create(null) as unknown })],
        ['a message that throws', Object.defineProperty(new Error('x'), 'message', { get: () => { throw new Error('no'); } })],
    ])('never throws: %s', (_label, thrown) => {
        expect(errorText(thrown)).toBe('unknown error');
    });
});
