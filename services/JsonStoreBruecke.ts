// jsonStore im Dog-Code (Welle 7): die VM-Global-Capability, die main.ts registriert — hier, damit sie testbar ist.
//
// SECURITY (2026-09-13): anonymous callers used to get the RAW, unprefixed store — so a public kennel run without a login
// could snapshot()/list() EVERY user's `user:<id>:*` keys and set() straight into them. Keys are tenant-scoped for everyone
// except the super-user (dev/admin): logged-in users get `user:<id>:`, anonymous callers one shared, isolated `anon:`.
//
// Plugin-Speicher (core 0.3.9): `user:<id>:plugin:<name>:` und `plugin:<name>:` gehoeren den Plugins (PluginSpeicher).
// Dog-Code erreicht sie nie — auch nicht der Super-User mit rohem Praefix: get/set/delete/has werfen, list/snapshot
// blenden sie aus. Ohne diese Sperre laege `jsonStore.get('plugin:telegram:…')` genau auf dem Speicher des Plugins.
import type { VmGlobalCapabilityContext } from '@martinschmieschek/slopdogs-core/runtime';
import type { JsonEntrySnapshot, JsonStorageService } from './JsonStorageService';
import { KeyRunState } from './keysCapability';
import { PluginSpeicher } from './plugins/PluginSpeicher';

export type JsonStoreAblage = Pick<JsonStorageService, 'get' | 'set' | 'delete' | 'has' | 'list' | 'snapshot'>;

export type JsonStoreBundle = {
    get(k: string): Promise<unknown>;
    set(k: string, v: unknown): Promise<void>;
    delete(k: string): Promise<boolean>;
    has(k: string): Promise<boolean>;
    list(): Promise<string[]>;
    snapshot(): Promise<JsonEntrySnapshot[]>;
};

export const JSON_STORE_DOC =
    'jsonStore.get(key) / .set(key, value) / .delete(key) / .has(key) / .list() / .snapshot() — ' +
    'persistente JSON-Ablage, direkt als Global im Dog-Code verfuegbar (kein Parent noetig, alle Methoden async). ' +
    'Keys sind pro eingeloggtem User isoliert. Nutze sie fuer Caches und Zustand, statt dir eine eigene Ablage zu bauen. ' +
    'Die Ablage ist Klartext: API-Schluessel gehoeren nicht hierher, sondern in den Key-Store (set_key, dann keys.fetch).';

export class JsonStoreBruecke {
    constructor(private readonly ablage: JsonStoreAblage) {}

    /** Das Praefix eines Aufrufers: '' nur fuer den Super-User, sonst `user:<id>:` oder `anon:`. */
    static praefixVon(ctx: VmGlobalCapabilityContext | undefined): string {
        const userId = ctx?.userId ?? null;
        if (ctx?.isSuperUser === true) return '';
        return typeof userId === 'string' && userId.length > 0 ? `user:${userId}:` : 'anon:';
    }

    bundleFor(ctx: VmGlobalCapabilityContext | undefined): JsonStoreBundle {
        const prefix = JsonStoreBruecke.praefixVon(ctx);
        // Ergebnis-Cache: jede Benutzung macht den Lauf persoenlich (Tor D4) — vermerkt am Laufzustand.
        const run = KeyRunState.of(ctx);
        const wrap = (k: string): string => {
            run?.notePersonalUse('jsonStore');
            const voll = prefix + k;
            if (PluginSpeicher.istPluginSchluessel(voll)) {
                throw new Error('jsonStore: keys under "plugin:" belong to a plugin and are not reachable from dog code');
            }
            return voll;
        };
        const sichtbar = (voll: string): boolean => voll.startsWith(prefix) && !PluginSpeicher.istPluginSchluessel(voll);
        return {
            get: async (k) => this.ablage.get(wrap(k)),
            set: async (k, v) => this.ablage.set(wrap(k), v),
            delete: async (k) => this.ablage.delete(wrap(k)),
            has: async (k) => this.ablage.has(wrap(k)),
            list: async () => {
                run?.notePersonalUse('jsonStore');
                const all = await this.ablage.list();
                return all.filter(sichtbar).map((k) => k.substring(prefix.length));
            },
            snapshot: async () => {
                run?.notePersonalUse('jsonStore');
                const all = await this.ablage.snapshot();
                return all.filter((e) => sichtbar(e.key)).map((e) => ({ ...e, key: e.key.substring(prefix.length) }));
            },
        };
    }
}
