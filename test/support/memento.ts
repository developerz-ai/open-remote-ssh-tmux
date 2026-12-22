import type * as vscode from 'vscode';

/** An in-memory `vscode.Memento` (workspaceState / globalState). */
export function memento(): vscode.Memento {
    const store = new Map<string, unknown>();
    return {
        get: <T>(key: string, fallback?: T): T | undefined => (store.has(key) ? store.get(key) as T : fallback),
        update: async (key: string, value: unknown): Promise<void> => {
            if (value === undefined) {
                store.delete(key);
            } else {
                store.set(key, value);
            }
        },
        keys: (): readonly string[] => [...store.keys()],
    } as vscode.Memento;
}
