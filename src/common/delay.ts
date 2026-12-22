/** `setTimeout` as a promise. A zero delay still yields a tick: whatever is due runs first. */
export function delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}
