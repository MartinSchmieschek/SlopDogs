// Die API-Doku eines Kennels, der eine Datei liefert (Teil 7, 6b): die Spec aus castGrimoire beschreibt sonst eine JSON-
// Antwort mit dem Lead-Ergebnis als Beispiel. Fuer Datei-Kennels ersetzt DateiSpec Antworten und Kopfzeilen durch das, was
// /k/<id> wirklich sendet (DateiAuslieferung): Binaer-Inhalt je ausgeliefertem Typ, Content-Disposition, ETag,
// Accept-Ranges, Content-Range, die Statuscodes und die Request-Kopfzeilen Range, If-None-Match und If-Range.
//
// Zwei Quellen:
//   - `deklaration`: der Lead-Base-Dog sagt es an seiner Klasse (`static ausgabe`) — ohne Lauf, mit Typen, Bereichen und
//     den Query-Eingaben (pattern/example). Kein Probelauf: der braeuchte eine gueltige Datei-ID und kostete einen Abruf.
//   - `probelauf`: ein Sandbox-Lead lieferte beim Doku-Lauf eine Datei (Bytes, also mit Bereichen).
import type { DateiAusgabeDeklaration, DateiEingabe, DateiErgebnis } from '@martinschmieschek/slopdogs-core';
import { DateiTypRegel } from '../dateien/DateiTypRegel';

export interface DateiSpecAngaben {
    /** Typen, die der Dog liefern kann (leer = beliebig) — ausgeliefert wird nach der Positivliste. */
    typen: readonly string[];
    /** Liefert die Ausgabe Bereiche (206/416)? */
    bereiche: boolean;
    /** Query-Eingaben des Lead-Dogs. */
    eingaben: readonly DateiEingabe[];
    herkunft: 'deklaration' | 'probelauf';
}

/** Ein Knoten eines OpenAPI-Dokuments, wie castGrimoire es baut. */
type SpecObjekt = { [schluessel: string]: unknown };

/** Der Knoten, wenn `v` ein Objekt ist; sonst undefined. */
function knoten(v: unknown): SpecObjekt | undefined {
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as SpecObjekt) : undefined;
}

/** Der Kind-Knoten `name` — angelegt, wenn er fehlt. */
function knotenIn(eltern: SpecObjekt, name: string): SpecObjekt {
    const da = knoten(eltern[name]);
    if (da) return da;
    const neu: SpecObjekt = {};
    eltern[name] = neu;
    return neu;
}

function alsText(v: unknown): string {
    return typeof v === 'string' ? v : '';
}

export class DateiSpec {
    static readonly FEHLER_SCHEMA = 'DateiFehler';
    private static readonly METHODEN = ['get', 'post'] as const;

    static ausDeklaration(d: DateiAusgabeDeklaration): DateiSpecAngaben {
        return { typen: d.typen, bereiche: d.bereiche, eingaben: d.eingaben, herkunft: 'deklaration' };
    }

    /** Aus dem Datei-Ergebnis eines Doku-Laufs: sein Typ; Bereiche, wenn Bytes oder eine Quelle dahinter stehen. */
    static ausErgebnis(datei: DateiErgebnis): DateiSpecAngaben {
        return { typen: [datei.mimeType], bereiche: datei.strom === null, eingaben: [], herkunft: 'probelauf' };
    }

    /**
     * Welche Content-Types /k/ fuer diese Typen senden kann — nach DateiTypRegel: inline nur Raster-Bilder, Audio, Video
     * und Text (als text/plain), PDF als Download mit eigenem Typ, alles andere `application/octet-stream`. Ein Platzhalter
     * `image/*` bleibt (ohne SVG, das als Download geht), leer heisst beliebig.
     */
    static auslieferTypen(typen: readonly string[]): string[] {
        const out = new Set<string>();
        const quelle = typen.length > 0 ? typen : ['image/*', 'audio/*', 'video/*', 'text/*', 'application/*'];
        for (const typ of quelle) {
            const [haupt, unter] = typ.split('/');
            if (unter !== '*') {
                out.add(DateiTypRegel.koepfe(typ, 'datei').contentType.split(';')[0].trim());
                continue;
            }
            if (haupt === 'audio' || haupt === 'video') out.add(typ);
            else if (haupt === 'image') out.add('image/*').add('application/octet-stream');
            else if (haupt === 'text') out.add('text/plain').add('application/octet-stream');
            else if (haupt === 'application') out.add('text/plain').add('application/pdf').add('application/octet-stream');
            else out.add('application/octet-stream');
        }
        return [...out];
    }

    /** Passt die Spec an die Datei-Ausgabe an (alle Operationen unter dem oeffentlichen Pfad). */
    static beschreibe(dokument: object, publicPath: string, angaben: DateiSpecAngaben): void {
        const spec = dokument as SpecObjekt;
        const pfad = knoten(knoten(spec.paths)?.[publicPath]);
        if (!pfad) return;
        const responses = DateiSpec.antworten(angaben);
        for (const methode of DateiSpec.METHODEN) {
            const op = knoten(pfad[methode]);
            if (!op) continue;
            op.parameters = DateiSpec.parameter(op.parameters, angaben);
            op.responses = responses;
            op.description = `${alsText(op.description)}\n\n${DateiSpec.operationsText(angaben)}`.trim();
        }
        // HEAD laeuft nur bei deklarierter Ausgabe wie GET (KennelRunHandler.handlePublicHead).
        const get = knoten(pfad.get);
        if (angaben.herkunft === 'deklaration' && get) {
            pfad.head = {
                summary: `${alsText(get.summary)} (HEAD)`.trim(),
                description: 'Same as GET without a body: type, size, ETag and Accept-Ranges of the file. Counts as a run.',
                operationId: `head_${(alsText(get.operationId) || 'kennel').replace(/^get_/, '')}`,
                parameters: get.parameters,
                responses: DateiSpec.ohneInhalt(responses),
            };
        }
        const schemas = knotenIn(knotenIn(spec, 'components'), 'schemas');
        schemas[DateiSpec.FEHLER_SCHEMA] = {
            type: 'object',
            required: ['error', 'code'],
            properties: {
                error: { type: 'string', example: 'file_failed' },
                code: { type: 'string', example: 'nicht_gefunden', description: 'Machine-readable reason (a-z, _).' },
                message: { type: 'string' },
            },
        };
        // Die JSON-Antwort des Leads ist hier nicht die Antwort: das Schema faellt weg, wenn nichts mehr darauf zeigt.
        if (schemas.Response && !JSON.stringify(spec.paths).includes('#/components/schemas/Response')) delete schemas.Response;
        const info = knotenIn(spec, 'info');
        info.description = `${alsText(info.description)}\n\n${DateiSpec.infoText(angaben)}`.trim();
    }

    private static operationsText(angaben: DateiSpecAngaben): string {
        return (
            'This kennel delivers a file, not JSON. Every call is a kennel run (no result cache). ' +
            (angaben.bereiche ? 'Range requests are supported (206).' : 'The file is streamed whole (Accept-Ranges: none).')
        );
    }

    private static infoText(angaben: DateiSpecAngaben): string {
        const woher =
            angaben.herkunft === 'deklaration'
                ? 'declared by the lead base dog (no sample run)'
                : 'detected from the file the lead returned in the sample run';
        return (
            `**File output** (${woher}): the response is the file itself. Raster images, audio, video and text (as ` +
            '`text/plain`) are shown inline; everything else, including HTML and SVG, is a download as ' +
            '`application/octet-stream`. Always with `Content-Security-Policy: sandbox` and `X-Content-Type-Options: nosniff`. ' +
            'Usable in `<img src>`, `<video src>` and `fetch` (CORS `*`, no credentials).'
        );
    }

    private static parameter(vorhanden: unknown, angaben: DateiSpecAngaben): SpecObjekt[] {
        const alte = Array.isArray(vorhanden) ? vorhanden.map(knoten).filter((p): p is SpecObjekt => !!p) : [];
        const namen = new Set(angaben.eingaben.map((e) => e.name));
        const out: SpecObjekt[] = alte.filter((p) => !(p.in === 'query' && namen.has(alsText(p.name))));
        for (const e of angaben.eingaben) {
            const alt = alte.find((p) => p.in === 'query' && p.name === e.name);
            const schema: SpecObjekt = { type: 'string' };
            if (e.muster) schema.pattern = e.muster;
            const vorgabe = knoten(alt?.schema)?.default;
            if (vorgabe !== undefined) schema.default = vorgabe;
            out.push({
                name: e.name,
                in: 'query',
                required: false,
                description: e.beschreibung,
                schema,
                ...(e.beispiel !== undefined ? { example: e.beispiel } : {}),
            });
        }
        const kopf = (name: string, description: string): SpecObjekt => ({
            name,
            in: 'header',
            required: false,
            description,
            schema: { type: 'string' },
        });
        if (angaben.bereiche) out.push(kopf('Range', 'A single byte range, e.g. `bytes=0-1023` (206). Multiple ranges are not supported.'));
        out.push(kopf('If-None-Match', 'ETag of a cached copy: 304 if it is still current.'));
        if (angaben.bereiche)
            out.push(kopf('If-Range', 'ETag: the Range applies only if the file still has this ETag, otherwise 200 with the whole file.'));
        return out;
    }

    private static antworten(angaben: DateiSpecAngaben): SpecObjekt {
        const binaer = { schema: { type: 'string', format: 'binary' } };
        const content = Object.fromEntries(DateiSpec.auslieferTypen(angaben.typen).map((t) => [t, binaer]));
        const kopfText = (description: string, extra: SpecObjekt = {}): SpecObjekt => ({
            description,
            schema: { type: 'string', ...extra },
        });
        const etag = kopfText('Entity tag (hashed) for If-None-Match and If-Range; missing if the source has none.');
        const koepfe: SpecObjekt = {
            'Content-Disposition': kopfText('`inline` (images, audio, video, text) or `attachment` (everything else) with the file name.'),
            'Content-Length': { description: 'Size in bytes; missing for streamed files.', schema: { type: 'integer' } },
            ETag: etag,
            'Accept-Ranges': kopfText('`bytes` if ranges are supported, else `none`.', {
                enum: angaben.bereiche ? ['bytes', 'none'] : ['none'],
            }),
            'Cache-Control': kopfText('`public, max-age=60, no-transform`; `private, no-store` for personal runs and non-public kennels.'),
        };
        const fehler = (description: string): SpecObjekt => ({
            description,
            content: { 'application/json': { schema: { $ref: `#/components/schemas/${DateiSpec.FEHLER_SCHEMA}` } } },
        });
        const contentRange = kopfText('`bytes <start>-<end>/<size>` (206) or `bytes */<size>` (416).');
        return {
            '200': {
                description:
                    'The file. Inline only for raster images, audio, video and text (as text/plain); everything else is a download ' +
                    'as application/octet-stream.',
                headers: koepfe,
                content,
            },
            ...(angaben.bereiche
                ? { '206': { description: 'Part of the file (Range).', headers: { ...koepfe, 'Content-Range': contentRange }, content } }
                : {}),
            '304': { description: 'Not modified: If-None-Match matched the ETag.', headers: { ETag: etag } },
            '400': fehler('Invalid input (e.g. a missing or malformed file reference).'),
            '404': fehler('Kennel or file not found.'),
            '413': fehler(
                'The file is larger than the limit (25 MB or the lower limit set by its owner; 8 MiB for files from sandbox dogs).',
            ),
            ...(angaben.bereiche ? { '416': { description: 'Range not satisfiable.', headers: { 'Content-Range': contentRange } } } : {}),
            '429': fehler(
                'Too many downloads from your client at once (`zu_viele_downloads`, retry after Retry-After), or the daily ' +
                    "download limit set by the file's owner is reached (`tageslimit_besitzer`, try again tomorrow, Europe/Berlin).",
            ),
            '502': fehler('The file could not be delivered (the lead or its source failed).'),
            '503': fehler('The file is not reachable right now, or the server is busy: retry after Retry-After.'),
        };
    }

    /** Fuer HEAD: dieselben Antworten ohne Rumpf. */
    private static ohneInhalt(responses: SpecObjekt): SpecObjekt {
        const out: SpecObjekt = {};
        for (const [status, antwort] of Object.entries(responses)) {
            const ohne: SpecObjekt = { ...knoten(antwort) };
            delete ohne.content;
            out[status] = ohne;
        }
        return out;
    }
}
