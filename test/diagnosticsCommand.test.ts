import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import Log from '../src/common/logger';
import { copyDiagnostics, DIAGNOSTICS_COPIED_MESSAGE, SHOW_DIAGNOSTICS, type DiagnosticsWindow } from '../src/diagnosticsCommand';
import type { TmuxCapability } from '../src/tmux/tmuxBootstrap';
import { clipboardTexts, configOverrides, messageResponses, openedDocuments, shownMessages } from './mocks/vscode';
import { fakeLayer } from './tmux/layerHarness';

const HOST = 'prod-db.corp.example';

function harness(over: { capability?: TmuxCapability; platform?: string; exec?: () => Promise<{ stdout: string; stderr: string }> } = {}): DiagnosticsWindow & { logger: Log } {
    const connection = { exec: over.exec ?? (async () => ({ stdout: '\n__rc=0\n', stderr: '' })) };
    const layer = fakeLayer();
    layer.mappedSessions.mockReturnValue(['a', 'b']);
    layer.openSessions.mockReturnValue(new Set(['a']));
    return {
        context: { extension: { packageJSON: { version: '1.6.0' } } } as unknown as vscode.ExtensionContext,
        resolver: {
            getSSHConnection: () => (over.capability ? connection : undefined) as never,
            getTmuxCapability: () => over.capability,
            getRemotePlatform: () => over.platform,
        },
        terminals: { layer: over.capability?.available ? layer : undefined },
        logger: new Log('test'),
    };
}

beforeEach(() => {
    configOverrides.clear();
    clipboardTexts.length = 0;
    openedDocuments.length = 0;
    shownMessages.information.length = 0;
    messageResponses.information = undefined;
});

afterEach(() => {
    vi.restoreAllMocks();
    messageResponses.information = undefined;
});

describe('Copy Diagnostics', () => {
    it('copies the report and says what it leaves out', async () => {
        const window = harness({ capability: { available: true, version: '3.4', path: `/home/${HOST}/tmux` }, platform: 'linux' });
        window.logger.info(`Resolving ssh remote authority 'ssh-remote+${HOST}' (attempt #1)`);
        window.logger.error('Error resolving authority', Object.assign(new Error(HOST), { code: 'ECONNRESET' }));
        configOverrides.set('remote.SSH.openInWindow', HOST);
        configOverrides.set('terminal.integrated.defaultProfile.linux', 'Persistent Shell');

        await copyDiagnostics(window);

        const [text] = clipboardTexts;
        expect(text).toContain('Extension: 1.6.0');
        expect(text).toContain('Remote: linux, connected');
        expect(text).toMatch(/Terminals: 2 remembered, 1 open, 0 on the host; round trip \d+ ms/);
        expect(text).toContain('Default terminal profile: ours');
        expect(text).toContain('Resolving ssh remote authority \'…\' (attempt #1)');
        expect(text).toContain('Error resolving authority: ECONNRESET');
        expect(text).not.toContain(HOST);
        expect(shownMessages.information).toEqual([[DIAGNOSTICS_COPIED_MESSAGE, SHOW_DIAGNOSTICS]]);
        expect(openedDocuments).toEqual([]);
    });

    it('opens the same text on "Show"', async () => {
        messageResponses.information = SHOW_DIAGNOSTICS;

        await copyDiagnostics(harness());

        expect(openedDocuments).toEqual([{ content: clipboardTexts[0] }]);
    });

    it('works in a window that is not connected, asking nobody', async () => {
        configOverrides.set('terminal.integrated.defaultProfile.linux', 'zsh');

        await copyDiagnostics(harness());

        expect(clipboardTexts[0]).toContain('Remote: not connected');
        expect(clipboardTexts[0]).toContain('Default terminal profile: other');
    });

    it('works after a connect that failed: checked before, no connection now', async () => {
        const window = harness({ capability: { available: true, version: '3.4' }, platform: 'linux' });

        await copyDiagnostics({ ...window, resolver: { ...window.resolver, getSSHConnection: () => undefined } });

        expect(clipboardTexts[0]).toContain('Remote: not connected');
        expect(clipboardTexts[0]).toContain('the host did not answer');
    });

    it('works on a Windows remote and when the host does not answer', async () => {
        await copyDiagnostics(harness({ capability: { available: false, reason: 'windows' }, platform: 'windows' }));
        await copyDiagnostics(harness({ capability: { available: true }, platform: 'linux', exec: () => Promise.reject(new Error('SSH connection is closed')) }));

        expect(clipboardTexts[0]).toContain('Persistent terminals: off; not available (windows)');
        expect(clipboardTexts[0]).toContain('Default terminal profile: unset');
        expect(clipboardTexts[1]).toContain('Terminals: 2 remembered, 1 open; the host did not answer');
    });
});
