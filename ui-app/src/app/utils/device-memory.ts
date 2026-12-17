/**
 * What this device knows about the account that was signed in: the kennel shell's remembered permissions and its account mark
 * (`slopdogs.shell.v1.*`) and the kennel list's storage (`slopdogs.kennelList.*`: sort, last opened, remembered first page).
 * Signing out forgets both, with the same prefixes in every surface: here (AuthService.logout), the kennel list kennel
 * (`K.forgetDevice`, CFG.deviceStores) and the kennel shell (SHELL_GERAET_PRAEFIXE, on an account change). Removing the shell's
 * account mark also ends every open shell tab (its `storage` listener). Plain functions without Angular, checked by the server's
 * startup tests.
 */
export const DEVICE_MEMORY_PREFIXES: readonly string[] = ['slopdogs.shell.v1.', 'slopdogs.kennelList.'];

/** The part of `Storage` the routine needs — a fake in a test, `localStorage` in the app. */
export type ForgettableStorage = Pick<Storage, 'length' | 'key' | 'removeItem'>;

function browserStorage(): ForgettableStorage | null {
    try {
        return typeof localStorage === 'undefined' ? null : localStorage;
    } catch {
        return null;
    }
}

/** Removes every entry under DEVICE_MEMORY_PREFIXES. Best effort: storage unavailable (privacy mode, blocked) forgets nothing. */
export function forgetDeviceMemory(storage: ForgettableStorage | null = browserStorage()): void {
    if (!storage) return;
    try {
        const keys: string[] = [];
        for (let i = 0; i < storage.length; i++) {
            const key = storage.key(i);
            if (key !== null && DEVICE_MEMORY_PREFIXES.some((prefix) => key.startsWith(prefix))) keys.push(key);
        }
        for (const key of keys) storage.removeItem(key);
    } catch {
        // storage unavailable: nothing to forget here
    }
}
