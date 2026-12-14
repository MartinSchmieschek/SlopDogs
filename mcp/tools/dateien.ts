// File tools (Teil 4) — dateien_ablegen, dateien_hochladen_adresse, dateien_liste, dateien_freigeben, dateien_loeschen.
// Every call runs as the signed-in MCP user with THEIR OWN Google connection (scope drive.file, folder "SlopDogs");
// there is no fallback to anyone else's connection. REST mirrors these tools (api/routes/DateienRouteHandler.ts)
// through the same DriveDateien service — one rule set, two doors. No tool ever returns a token.

import { DateiFehler, type DriveDateien } from '../../services/dateien/DriveDateien';
import { GoogleOAuthKlient } from '../../services/verbindungen/GoogleOAuth';
import type { AuthCtx } from '../auth/middleware';
import { type ToolDef, type ToolDeps, ok, fail } from './types';

const VERBINDEN_HINWEIS =
    'Open the connect link in a browser where you are signed in to SlopDogs, approve Google Drive access (drive.file), then retry. ' +
    'In Google’s test mode the connection expires after 7 days and must be reconnected.';

/** The signed-in user and the service, or a tool error; DateiFehler become `code: message` with the connect link. */
async function asDateiTool(ctx: AuthCtx, deps: ToolDeps, action: (dateien: DriveDateien, userId: string) => Promise<unknown>) {
    const dateien = deps.dateien;
    if (!dateien) return fail('dateien_unavailable: Files are not available on this server.');
    const userId = ctx.user?.id;
    if (!userId) return fail('no_identity: Files belong to a signed-in user — sign in (OAuth or personal access token).');
    try {
        return ok(await action(dateien, userId));
    } catch (err) {
        const fehler = DateiFehler.aus(err);
        if (fehler.verbindenPfad) {
            const url = GoogleOAuthKlient.basisAus() + fehler.verbindenPfad;
            return fail(`${fehler.code}: ${fehler.message} Connect: ${url} — ${VERBINDEN_HINWEIS}`);
        }
        return fail(`${fehler.code}: ${fehler.message}`);
    }
}

/** Base64 (also base64url, whitespace tolerated) → bytes; null when it is not base64. */
function decodeBase64(raw: unknown): Uint8Array | null {
    if (typeof raw !== 'string') return null;
    const clean = raw.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(clean)) return null;
    return new Uint8Array(Buffer.from(clean.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
}

const DATEI_ARG = { type: 'string', description: 'Drive file id from dateien_liste (field id) — not the public /f/ id' };

export function getDateienTools(): ToolDef[] {
    return [
        {
            name: 'dateien_liste',
            description:
                'Lists YOUR files in the folder "SlopDogs" of your own Google Drive (scope drive.file: SlopDogs only sees files it created), newest first: ' +
                'id (Drive id), name, mimeType, groesse (bytes), geaendert, and oeffentlich (the public https://…/f/<id> address if shared, else null). ' +
                'Paged: pass naechsteSeite as seite. Needs your own Google connection; without one (or expired) the error carries the connect link.',
            inputSchema: {
                type: 'object',
                additionalProperties: false,
                properties: { seite: { type: 'string', description: 'naechsteSeite of the previous answer' } },
            },
            handler: async (args, ctx, deps) =>
                asDateiTool(ctx, deps, async (d, u) => ({
                    ok: true,
                    ...(await d.liste(u, typeof args.seite === 'string' ? args.seite : null)),
                })),
        },
        {
            name: 'dateien_ablegen',
            description:
                'Stores a file in YOUR Google Drive folder "SlopDogs" from base64 content — up to 3 MB decoded (the JSON limit is 5 MB; for larger files use dateien_hochladen_adresse, max 25 MB). ' +
                'name (1-255 chars), mimeType (e.g. image/png; default application/octet-stream), optional ersetzeId (Drive id of one of your files: replaces its content, ' +
                'its public address stays) and freigeben:true (share at once; the answer then carries oeffentlich = https://…/f/<id>, usable as <img src> on kennel pages, also for anonymous visitors). ' +
                'Writes only with your own connection; kennel runs can never write files.',
            inputSchema: {
                type: 'object',
                required: ['name', 'inhaltBase64'],
                additionalProperties: false,
                properties: {
                    name: { type: 'string', description: 'file name shown in Drive and in downloads' },
                    mimeType: { type: 'string', description: 'content type, e.g. image/png, text/plain, audio/mpeg' },
                    inhaltBase64: { type: 'string', description: 'the file content, base64 (max 3 MB decoded)' },
                    ersetzeId: { type: 'string', description: 'optional: Drive id of your file whose content is replaced' },
                    freigeben: { type: 'boolean', description: 'optional: share publicly right away' },
                },
            },
            handler: async (args, ctx, deps) =>
                asDateiTool(ctx, deps, async (d, u) => {
                    const inhalt = decodeBase64(args.inhaltBase64);
                    if (!inhalt) throw new DateiFehler('ungueltig', 'inhaltBase64 is not base64.', 400);
                    const datei = await d.ablegen(
                        u,
                        {
                            name: String(args.name ?? ''),
                            mimeType: typeof args.mimeType === 'string' ? args.mimeType : '',
                            ...(typeof args.ersetzeId === 'string' && args.ersetzeId ? { ersetzeId: args.ersetzeId } : {}),
                            freigeben: args.freigeben === true,
                        },
                        inhalt,
                    );
                    return { ok: true, datei };
                }),
        },
        {
            name: 'dateien_hochladen_adresse',
            description:
                'Returns a one-time upload address for a larger file (up to 25 MB) into YOUR Drive folder "SlopDogs": PUT the raw bytes to uploadUrl with the file’s Content-Type ' +
                '(e.g. `curl -T bild.png -H "Content-Type: image/png" <uploadUrl>`). Valid 10 minutes, once, bound to you and to name (and ersetzeId if given); ' +
                'the token in the address is the permission, keep it private. freigeben:true shares the file after the upload. Over 25 MB the upload is refused (413) and nothing stays in Drive.',
            inputSchema: {
                type: 'object',
                required: ['name'],
                additionalProperties: false,
                properties: {
                    name: { type: 'string', description: 'file name' },
                    ersetzeId: { type: 'string', description: 'optional: Drive id of your file whose content is replaced' },
                    freigeben: { type: 'boolean', description: 'optional: share publicly after the upload' },
                },
            },
            handler: async (args, ctx, deps) =>
                asDateiTool(ctx, deps, async (d, u) => ({
                    ok: true,
                    ...(await d.hochladeAdresse(u, { name: args.name, ersetzeId: args.ersetzeId, freigeben: args.freigeben })),
                })),
        },
        {
            name: 'dateien_freigeben',
            description:
                'Shares (an:true) or unshares (an:false) one of YOUR files. Shared: anyone can load it at oeffentlich = https://…/f/<random id> without login ' +
                '(images, audio, video and text inline; PDF, HTML, SVG, scripts and unknown types only as download). Unshared: /f/ answers 404 at once (clients may cache up to 60 s). ' +
                'The public id is random, never the Drive id.',
            inputSchema: {
                type: 'object',
                required: ['datei', 'an'],
                additionalProperties: false,
                properties: { datei: DATEI_ARG, an: { type: 'boolean', description: 'true = share, false = unshare' } },
            },
            handler: async (args, ctx, deps) =>
                asDateiTool(ctx, deps, async (d, u) =>
                    args.an === true
                        ? { ok: true, ...(await d.freigeben(u, String(args.datei ?? ''))) }
                        : { ok: true, ...(await d.entziehen(u, String(args.datei ?? ''))) },
                ),
        },
        {
            name: 'dateien_loeschen',
            description:
                'Deletes one of YOUR files: moves it to the trash of your Google Drive (restorable there for 30 days) and removes its public address. ' +
                'Unknown ids and files of others answer the same: nicht_gefunden.',
            inputSchema: {
                type: 'object',
                required: ['datei'],
                additionalProperties: false,
                properties: { datei: DATEI_ARG },
            },
            handler: async (args, ctx, deps) =>
                asDateiTool(ctx, deps, async (d, u) => {
                    await d.loeschen(u, String(args.datei ?? ''));
                    return { ok: true };
                }),
        },
    ];
}
