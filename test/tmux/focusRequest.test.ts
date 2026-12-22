import { describe, expect, it } from 'vitest';
import { FOCUS_REQUEST_MAX_AGE_MS, FOCUS_REQUEST_STATE_KEY, FocusRequests } from '../../src/tmux/focusRequest';
import { sessionName } from '../../src/tmux/tmuxSession';
import { memento } from '../support/memento';

const API = { hostKey: 'me@box:22', workspaceKey: '/srv/api' };
const WEB = { hostKey: 'me@box:22', workspaceKey: '/srv/web' };
const session = sessionName(API.hostKey, API.workspaceKey, 2);

function windows() {
    const state = memento();
    const clock = { now: 1_000_000 };
    return { state, clock, requests: new FocusRequests(state, () => clock.now) };
}

describe('FocusRequests: a terminal picked in one window, shown in another', () => {
    it('is taken by the window that opens its folder, once', async () => {
        const { requests } = windows();
        await requests.save(session);

        expect(await requests.take([API])).toBe(session);
        expect(await requests.take([API])).toBeUndefined();
    });

    it('does not replace the one for another folder', async () => {
        const { requests } = windows();
        const web = sessionName(WEB.hostKey, WEB.workspaceKey, 0);
        await requests.save(session);
        await requests.save(web);

        expect(await requests.take([API])).toBe(session);
        expect(await requests.take([WEB])).toBe(web);
    });

    it('is the last one of several for the same folder, and the others go with it', async () => {
        const { requests, clock, state } = windows();
        const later = sessionName(API.hostKey, API.workspaceKey, 5);
        await requests.save(later);
        await requests.save(session);
        clock.now += 1;
        await requests.save(later);

        expect(await requests.take([API])).toBe(later);
        expect(state.keys()).not.toContain(FOCUS_REQUEST_STATE_KEY);
    });

    it('is left alone by a window on another folder', async () => {
        const { requests } = windows();
        await requests.save(session);

        expect(await requests.take([WEB])).toBeUndefined();
        expect(await requests.take([API])).toBe(session);
    });

    it('is found under an older identity of the folder too', async () => {
        const { requests } = windows();
        const legacy = { hostKey: 'box', workspaceKey: '/srv/api' };
        await requests.save(sessionName(legacy.hostKey, legacy.workspaceKey, 0));

        expect(await requests.take([API, legacy])).toBeDefined();
    });

    it('expires, and is then gone for every window', async () => {
        const { requests, clock, state } = windows();
        await requests.save(session);
        clock.now += FOCUS_REQUEST_MAX_AGE_MS + 1;

        expect(await requests.take([WEB])).toBeUndefined();
        expect(state.keys()).not.toContain(FOCUS_REQUEST_STATE_KEY);
        expect(FOCUS_REQUEST_MAX_AGE_MS).toBe(60_000);
    });

    it.each([null, 'text', [session], { [session]: 'soon' }, { [session]: 2_000_000 }])('drops a stored value it cannot use: %j', async (stored) => {
        const { requests, state } = windows();
        await state.update(FOCUS_REQUEST_STATE_KEY, stored);

        expect(await requests.take([API])).toBeUndefined();
        expect(state.keys()).not.toContain(FOCUS_REQUEST_STATE_KEY);
    });
});
