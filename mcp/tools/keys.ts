// Key-Store tools (P4c) — set_key, list_keys, delete_key. No tool reads a key back, and none ever will:
// agents may set keys, never read them; dogs use `keys.fetch` with `{{key:alias}}`, the value is
// substituted on the host and never enters the VM. REST mirrors these tools (api/routes/KeysRouteHandler.ts)
// through the same KeyStoreService — one rule set, two doors.

import { KeyStoreError, type KeyView, type UserKeyInput } from '../../services/KeyStoreService';
import { AnmeldungsKatalog } from '../../services/anmeldungen/AnmeldungsKatalog';
import { GoogleOAuthKlient, VerbindungsFehler } from '../../services/verbindungen/GoogleOAuth';
import { DateiGrenzen, DateiGrenzenFehler } from '../../services/dateien/DateiGrenzen';
import { SCHREIB_LIMIT, SCHREIB_STUFEN, SchreibEinstellung } from '../../services/schreiben/SchreibEinstellung';
import type { AuthCtx } from '../auth/middleware';
import { type ToolDef, type ToolDeps, ok, fail } from './types';

/** The owner behind a call, or the tool error (no_identity / keystore_disabled). */
async function asKeyTool(ctx: AuthCtx, deps: ToolDeps, action: (owner: string) => Promise<unknown>) {
    try {
        const owner = deps.keyStore.requireOwner(ctx);
        return ok(await action(owner));
    } catch (err) {
        if (err instanceof KeyStoreError) return fail(`${err.code}: ${err.message}`);
        throw err;
    }
}

/**
 * list_keys (Anmeldung als Baustein): je Key, welche geladenen Base-Dogs den Alias verlangen; dazu die offenen
 * Anforderungen und die Google-Verbindung mit Status und Verbinden-Link. Nie ein Wert, nie ein Token.
 */
async function listKeysMitAnforderungen(owner: string, ctx: AuthCtx, deps: ToolDeps): Promise<Record<string, unknown>> {
    const keys: KeyView[] = await deps.keyStore.list(owner);
    const anmeldungen = deps.anmeldungen;
    if (!anmeldungen) return { ok: true, keys };
    // Teil 8: die Datei-Grenzen gelten auch ohne Google-Verbindung — eigener Block.
    const dateiGrenzen = ctx.user?.id && anmeldungen.grenzen ? await anmeldungen.grenzen.stand(ctx.user.id) : null;
    const { katalog, google } = anmeldungen;
    const userId = ctx.user?.id ?? null;
    const auskunft = await katalog.auskunftFuer(userId, { keyStore: deps.keyStore, keyOwner: owner, google });
    const verbindenUrl = GoogleOAuthKlient.basisAus() + AnmeldungsKatalog.VERBINDEN_PFAD_GOOGLE;
    const ablaufAb = auskunft.google.verbindung?.laeuftVoraussichtlichAb ?? null;
    const ablaufHinweis = auskunft.google.verbindung?.ablaufHinweis ?? false;
    const googleStand = auskunft.anforderungen.find((a) => a.art === 'google');
    // Teil 7.9: Schreib-Stufe, Limit und heute durch Besucher verbraucht — nur mit Verbindung.
    const schreibStand = userId && auskunft.google.verbindung?.verbunden ? await google.schreibStand(userId) : null;
    // Teil 6: je Alias die Schluessel (mehrere moeglich) mit Nutzung, Limit und heutigem Besucher-Verbrauch, dazu wer
    // ihn verlangt — auch Aliase, die ein Base-Dog verlangt, fuer die es noch keinen Schluessel gibt.
    const aliase = [
        ...new Set([...keys.map((k) => k.alias), ...katalog.anforderungen.flatMap((a) => (a.art === 'apiKey' ? [a.alias] : []))]),
    ].sort();
    const schluesselJeAlias = aliase.map((alias) => ({
        alias,
        verlangtVon: katalog.verlangtVonAlias(alias),
        schluessel: keys.filter((k) => k.alias === alias),
    }));
    return {
        ok: true,
        keys: keys.map((k) => ({ ...k, verlangtVon: katalog.verlangtVonAlias(k.alias) })),
        schluesselJeAlias,
        offeneAnforderungen: auskunft.anforderungen.filter((a) => a.erfuellt === false),
        ...(dateiGrenzen ? { dateiGrenzen } : {}),
        verbindungen: {
            google: {
                verfuegbar: auskunft.google.verfuegbar,
                verlangt: !!googleStand,
                verbunden: auskunft.google.verbindung?.verbunden ?? false,
                // nicht_verbunden | verbindung_ungueltig (abgelaufen/widerrufen — neu verbinden) | verbunden
                status: !auskunft.google.verbindung?.verbunden
                    ? 'nicht_verbunden'
                    : auskunft.google.verbindung.ungueltig
                      ? 'verbindung_ungueltig'
                      : 'verbunden',
                ungueltigSeit: auskunft.google.verbindung?.ungueltigSeit ?? null,
                kontoMail: auskunft.google.verbindung?.kontoMail ?? null,
                rechte: auskunft.google.verbindung?.rechte ?? [],
                fehlendeRechte: googleStand?.fehlendeRechte ?? [],
                lastUsedAt: auskunft.google.verbindung?.lastUsedAt ?? null,
                verbundenSeit: auskunft.google.verbindung?.verbundenSeit ?? null,
                laeuftVoraussichtlichAb: ablaufAb,
                ablaufHinweis,
                ...(schreibStand ? SchreibEinstellung.sicht(schreibStand) : {}),
                ...(ablaufHinweis && ablaufAb
                    ? {
                          ablaufHinweisText: `Your Google connection probably expires at ${ablaufAb} (Google test mode: 7 days after connecting). Reconnect before then: ${verbindenUrl}`,
                      }
                    : {}),
                verbindenUrl,
                hinweis: auskunft.google.verbindung?.ungueltig
                    ? 'verbindung_ungueltig: Google no longer accepts this connection (expired — in Google’s test mode after 7 days — or revoked). ' +
                      'Dogs and file tools that need it fail until you reconnect: open verbindenUrl in a browser where you are signed in to SlopDogs.'
                    : 'Open verbindenUrl in a browser where you are signed in to SlopDogs (session) to connect or reconnect. Disconnect: DELETE /api/verbindungen/google or the account page.',
            },
        },
    };
}

export function getKeyTools(): ToolDef[] {
    return [
        {
            name: 'set_key',
            description:
                'Stores a secret (API key, token) under an alias for YOUR account. Agents may set keys, never read them: ' +
                'no tool returns the value. Sandbox dogs use it through `keys.fetch(url, opts)` with the placeholder `{{key:<alias>}}` in the url, a header value or the body; ' +
                'base dogs that declare the alias (list_keys: verlangtVon, e.g. ebird, windy, ors, nasa, coingecko, youtube) use it on their own. ' +
                'The server substitutes it and only calls `allowedDomains` (exact host or `*.example.com`, https only, no private networks, no redirects). ' +
                'Runs use the keys of whoever runs the kennel. alias: lowercase a-z, 0-9, _ and -, max 32. secret: 8-4096 chars, one line. ' +
                'Several keys per alias: without id and neu it creates the first key or replaces the only one (two or more: error mehrere_schluessel); `neu: true` adds another; ' +
                '`id` (from list_keys) changes exactly that key — then every field is optional and only what you pass changes. ' +
                "nutzung: 'nur_ich' (default, only your own runs) or 'besucher' (also visitors — signed in or anonymous — of kennels YOU own, only through base dogs; a visitor's own key always wins). " +
                'tageslimitBesucher caps visitor calls per day (midnight Europe/Berlin): default 500 when nutzung is besucher; 0 = explicitly unlimited; null = back to the default. ' +
                'Visitors only get the key in kennels whose owner confirmed it (creating or saving the kennel yourself, or update_kennel {besucherSchluessel: true}); a transfer clears that, and old versions (?version=) never get it. ' +
                'quotaPerDay caps all calls per UTC day. kennelGrants (opt-in, requires quotaPerDay) lets sandbox runs of your listed kennels use the key for other runners — you pay, capped. The key store lives in the database — a reset deletes it; add the key again.',
            inputSchema: {
                type: 'object',
                required: ['alias'],
                additionalProperties: false,
                properties: {
                    id: { type: 'string', description: 'change exactly this key (id from list_keys); fields you leave out stay' },
                    neu: { type: 'boolean', description: 'true: add another key under the alias instead of replacing' },
                    nutzung: {
                        type: 'string',
                        enum: ['nur_ich', 'besucher'],
                        description: "'nur_ich' (default) or 'besucher' — also visitors of kennels you own, through base dogs only",
                    },
                    tageslimitBesucher: {
                        type: ['integer', 'null'],
                        minimum: 0,
                        maximum: 1000000,
                        description:
                            'max calls per day by visitors (midnight Europe/Berlin). Default 500 for nutzung besucher; 0 = explicitly unlimited; null = the default',
                    },
                    alias: { type: 'string', description: 'lowercase name, referenced as {{key:<alias>}}' },
                    secret: { type: 'string', description: 'the value — shown never again; required unless id is given' },
                    allowedDomains: {
                        type: 'array',
                        items: { type: 'string' },
                        description:
                            'hosts this key may be sent to, e.g. ["api.openai.com"] or ["*.example.com"]; required unless id is given',
                    },
                    kennelGrants: {
                        type: ['array', 'null'],
                        items: { type: 'string' },
                        description:
                            'optional: lineage ids of YOUR kennels whose runs may use this key for any runner (anonymous visitors included) — you pay; requires quotaPerDay',
                    },
                    quotaPerDay: {
                        type: ['integer', 'null'],
                        minimum: 1,
                        description: 'cap of keys.fetch calls per UTC day — required with kennelGrants',
                    },
                },
            },
            handler: async (args, ctx, deps) =>
                asKeyTool(ctx, deps, async (owner) => ({ ok: true, key: await deps.keyStore.set(owner, args as UserKeyInput) })),
        },
        {
            name: 'list_keys',
            description:
                'Lists your keys, masked: id, alias, last4, allowedDomains, nutzung, tageslimitBesucher (0 = explicitly unlimited), besucherLimit (the same in words), besucherHeute (visitor calls today, Europe/Berlin), kennelGrants, quotaPerDay, createdAt, lastUsedAt, and verlangtVon ' +
                '(which loaded base dogs need that alias, with package). schluesselJeAlias groups them per alias (oldest first — the order a run picks them), including aliases a base dog needs that have no key yet. Also offeneAnforderungen (what loaded base dogs need that you have not set up) ' +
                'and verbindungen.google (status verbunden | verbindung_ungueltig | nicht_verbunden — verbindung_ungueltig means expired or revoked, reconnect; account mail, granted rights, missing rights, verbundenSeit, laeuftVoraussichtlichAb (estimate; null = no expiry known), ablaufHinweis = true within 24 h before that (then ablaufHinweisText with the reconnect link), verbindenUrl to connect in a browser; ' +
                'when connected also schreibStufe (aus | nur_ich | auch_andere — may kennel runs write into your Drive, see set_verbindung_schreiben), schreibLimitDateien, schreibLimitMb, schreibHeuteDateien and schreibHeuteMb (written by visitors today, Europe/Berlin) and schreibFolge (what the level means)). ' +
                'dateiGrenzen (also without a connection): maxDateiMb, besucherAbrufeTag, besucherMbTag and heute (downloads by others counted today, see set_verbindung_einstellungen). Never a value, never a token.',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            handler: async (_args, ctx, deps) => asKeyTool(ctx, deps, (owner) => listKeysMitAnforderungen(owner, ctx, deps)),
        },
        {
            name: 'set_verbindung_schreiben',
            description:
                "Sets whether kennel runs may write files into your Google Drive (only into SlopDogs/<kennel>; create or overwrite their own files there, never delete or share). schreibStufe: 'aus' (default, runs only read), " +
                "'nur_ich' (your own runs, only in kennels whose non-base dogs are all yours — a foreign kennel never writes into your Drive), " +
                "'auch_andere' (also anyone — signed in or anonymous — running a kennel YOU own that you allowed with update_kennel {besucherSchreiben: true} and whose non-base dogs are all yours (only dogs you own); they write with your connection into your Drive and fill its storage, up to the daily limit). " +
                `schreibLimitDateien (${SCHREIB_LIMIT.dateien.min}-${SCHREIB_LIMIT.dateien.max}, default ${SCHREIB_LIMIT.dateien.standard}) and schreibLimitMb (${SCHREIB_LIMIT.mb.min}-${SCHREIB_LIMIT.mb.max}, default ${SCHREIB_LIMIT.mb.standard}) cap visitor writes per day (midnight Europe/Berlin); then writing fails with limit_erreicht until midnight. ` +
                'Max 25 MB per file (lower it with set_verbindung_einstellungen). Your own connection only; needs a Google connection (list_keys). Reconnecting keeps the level; disconnecting resets it to aus. ' +
                'These limits are the visitor UPLOADS per day (level auch_andere); visitor downloads and the file size limit: set_verbindung_einstellungen.',
            inputSchema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    schreibStufe: { type: 'string', enum: [...SCHREIB_STUFEN] },
                    schreibLimitDateien: { type: 'integer', minimum: SCHREIB_LIMIT.dateien.min, maximum: SCHREIB_LIMIT.dateien.max },
                    schreibLimitMb: { type: 'integer', minimum: SCHREIB_LIMIT.mb.min, maximum: SCHREIB_LIMIT.mb.max },
                },
            },
            handler: async (args, ctx, deps) => {
                const userId = ctx.user?.id;
                if (!userId) return fail('login_required: set_verbindung_schreiben changes your own Google connection — sign in first.');
                const google = deps.anmeldungen?.google;
                if (!google) return fail('verbindungen_aus: Google connections are off on this server.');
                try {
                    const stand = await google.setzeSchreiben(userId, SchreibEinstellung.parse(args));
                    if (!stand) return fail('nicht_verbunden: No Google connection — connect first (list_keys: verbindenUrl).');
                    return ok({ ok: true, ...SchreibEinstellung.sicht(stand) });
                } catch (err) {
                    if (err instanceof VerbindungsFehler) return fail(`${err.code}: ${err.message}`);
                    throw err;
                }
            },
        },
        {
            name: 'set_verbindung_einstellungen',
            description:
                'Sets your file limits (account page: Keys & connections, “File limits”). Your own account only; works without a Google connection. All fields optional — what you leave out stays. ' +
                `maxDateiMb (1-${DateiGrenzen.MAX_DATEI_MB}, default ${DateiGrenzen.MAX_DATEI_MB}): the largest file of your Drive — applies to every upload (MCP file tools, upload address, kennel folder) and to serving your files. ` +
                `besucherAbrufeTag (0-${DateiGrenzen.MAX_ABRUFE_TAG}) and besucherMbTag (0-${DateiGrenzen.MAX_MB_TAG}): how many downloads and how many MB per day others may take from your files — ` +
                'counted for downloads of your shared files through /k/datei?datei= or ?link= by anyone but you and for reads of your kennel folder by editors; per day Europe/Berlin; 0 = unlimited (default). ' +
                'These limits hold for all visitors together: one visitor can use up the daily budget, then everyone gets 429 until midnight — editors reading your kennel folder too. ' +
                'A download is a request that starts at byte 0 or carries at least half the file — several small ranges count as none, so only besucherMbTag is a hard cap on volume. ' +
                'Over the limit the answer is 429 tageslimit_besitzer until midnight. Visitor UPLOADS per day are a separate setting: set_verbindung_schreiben (level auch_andere). ' +
                'Returns the new values, today’s count (heute) and what they mean.',
            inputSchema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    maxDateiMb: { type: 'integer', minimum: 1, maximum: DateiGrenzen.MAX_DATEI_MB, description: 'largest file in MB' },
                    besucherAbrufeTag: {
                        type: 'integer',
                        minimum: 0,
                        maximum: DateiGrenzen.MAX_ABRUFE_TAG,
                        description: 'downloads by others per day; 0 = unlimited',
                    },
                    besucherMbTag: {
                        type: 'integer',
                        minimum: 0,
                        maximum: DateiGrenzen.MAX_MB_TAG,
                        description: 'MB downloaded by others per day; 0 = unlimited',
                    },
                },
            },
            handler: async (args, ctx, deps) => {
                const userId = ctx.user?.id;
                if (!userId) return fail('login_required: set_verbindung_einstellungen changes your own file limits — sign in first.');
                const grenzen = deps.anmeldungen?.grenzen;
                if (!grenzen) return fail('grenzen_aus: File limits are not available on this server.');
                try {
                    await grenzen.setze(userId, args);
                    const stand = await grenzen.stand(userId);
                    return ok({
                        ok: true,
                        ...stand,
                        folge:
                            `Files up to ${stand.maxDateiMb} MB. Others may download ` +
                            `${stand.besucherAbrufeTag > 0 ? `${stand.besucherAbrufeTag} times` : 'unlimited times'} and ` +
                            `${stand.besucherMbTag > 0 ? `${stand.besucherMbTag} MB` : 'unlimited MB'} per day (Europe/Berlin); beyond that 429 tageslimit_besitzer. ` +
                            'Your own downloads never count.',
                    });
                } catch (err) {
                    if (err instanceof DateiGrenzenFehler) return fail(`${err.code}: ${err.message}`);
                    throw err;
                }
            },
        },
        {
            name: 'delete_key',
            description:
                'Deletes one of your keys: by alias when it is the only one, otherwise pass its id (from list_keys) — several keys under the alias without id answer mehrere_schluessel. ' +
                'Dogs using {{key:<alias>}} fail with key_not_found afterwards if no key is left. Unknown and foreign keys answer the same: not_found.',
            inputSchema: {
                type: 'object',
                required: ['alias'],
                additionalProperties: false,
                properties: { alias: { type: 'string' }, id: { type: 'string', description: 'which of several keys under the alias' } },
            },
            handler: async (args, ctx, deps) =>
                asKeyTool(ctx, deps, async (owner) => {
                    const id = typeof args.id === 'string' ? args.id : undefined;
                    if (!(await deps.keyStore.delete(owner, String(args.alias ?? ''), id)))
                        throw new KeyStoreError(404, 'not_found', 'Key not found');
                    return { ok: true };
                }),
        },
    ];
}
