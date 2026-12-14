// Key-Store tools (P4c) — set_key, list_keys, delete_key. No tool reads a key back, and none ever will:
// agents may set keys, never read them; dogs use `keys.fetch` with `{{key:alias}}`, the value is
// substituted on the host and never enters the VM. REST mirrors these tools (api/routes/KeysRouteHandler.ts)
// through the same KeyStoreService — one rule set, two doors.

import { KeyStoreError, type KeyView, type UserKeyInput } from '../../services/KeyStoreService';
import { AnmeldungsKatalog } from '../../services/anmeldungen/AnmeldungsKatalog';
import { GoogleOAuthKlient } from '../../services/verbindungen/GoogleOAuth';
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
    const { katalog, google } = anmeldungen;
    const userId = ctx.user?.id ?? null;
    const auskunft = await katalog.auskunftFuer(userId, { keyStore: deps.keyStore, keyOwner: owner, google });
    const verbindenUrl = GoogleOAuthKlient.basisAus() + AnmeldungsKatalog.VERBINDEN_PFAD_GOOGLE;
    const ablaufAb = auskunft.google.verbindung?.laeuftVoraussichtlichAb ?? null;
    const ablaufHinweis = auskunft.google.verbindung?.ablaufHinweis ?? false;
    const googleStand = auskunft.anforderungen.find((a) => a.art === 'google');
    return {
        ok: true,
        keys: keys.map((k) => ({ ...k, verlangtVon: katalog.verlangtVonAlias(k.alias) })),
        offeneAnforderungen: auskunft.anforderungen.filter((a) => a.erfuellt === false),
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
                'Stores a secret (API key, token) under an alias for YOUR account — create or replace. Agents may set keys, never read them: ' +
                'no tool returns the value. Dogs use it through `keys.fetch(url, opts)` with the placeholder `{{key:<alias>}}` in the url, a header value or the body; ' +
                'the server substitutes it and only calls `allowedDomains` (exact host or `*.example.com`, https only, no private networks, no redirects). ' +
                'Runs use the keys of whoever runs the kennel. alias: lowercase a-z, 0-9, _ and -, max 32. secret: 8-4096 chars, one line. ' +
                'quotaPerDay caps calls per UTC day. kennelGrants (opt-in, requires quotaPerDay) lets runs of your listed kennels use the key for other runners — you pay, capped. The key store lives in the database — a reset deletes it; add the key again.',
            inputSchema: {
                type: 'object',
                required: ['alias', 'secret', 'allowedDomains'],
                additionalProperties: false,
                properties: {
                    alias: { type: 'string', description: 'lowercase name, referenced as {{key:<alias>}}' },
                    secret: { type: 'string', description: 'the value — shown never again' },
                    allowedDomains: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'hosts keys.fetch may call with this key, e.g. ["api.openai.com"] or ["*.example.com"]',
                    },
                    kennelGrants: {
                        type: 'array',
                        items: { type: 'string' },
                        description:
                            'optional: lineage ids of YOUR kennels whose runs may use this key for any runner (anonymous visitors included) — you pay; requires quotaPerDay',
                    },
                    quotaPerDay: {
                        type: 'integer',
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
                'Lists your keys, masked: alias, last4, allowedDomains, kennelGrants, quotaPerDay, createdAt, lastUsedAt, and verlangtVon ' +
                '(which loaded base dogs need that alias, with package). Also offeneAnforderungen (what loaded base dogs need that you have not set up) ' +
                'and verbindungen.google (status verbunden | verbindung_ungueltig | nicht_verbunden — verbindung_ungueltig means expired or revoked, reconnect; account mail, granted rights, missing rights, verbundenSeit, laeuftVoraussichtlichAb (estimate; null = no expiry known), ablaufHinweis = true within 24 h before that (then ablaufHinweisText with the reconnect link), verbindenUrl to connect in a browser). Never a value, never a token.',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            handler: async (_args, ctx, deps) => asKeyTool(ctx, deps, (owner) => listKeysMitAnforderungen(owner, ctx, deps)),
        },
        {
            name: 'delete_key',
            description:
                'Deletes one of your keys by alias. Dogs using {{key:<alias>}} fail with key_not_found afterwards. Unknown and foreign aliases answer the same: not_found.',
            inputSchema: {
                type: 'object',
                required: ['alias'],
                additionalProperties: false,
                properties: { alias: { type: 'string' } },
            },
            handler: async (args, ctx, deps) =>
                asKeyTool(ctx, deps, async (owner) => {
                    if (!(await deps.keyStore.delete(owner, String(args.alias ?? ''))))
                        throw new KeyStoreError(404, 'not_found', 'Key not found');
                    return { ok: true };
                }),
        },
    ];
}
