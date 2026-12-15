// Teil 5 — die Kennel-Ordner-Verbindung (core 0.3.8 `kennelVerbindung`): eine Lese-Verbindung in den Ordner
// `SlopDogs/<kennel>` im Drive des KENNEL-BESITZERS, fuer ihn selbst und die Haende seines Kennels (DogRunPolicy
// .kennelOrdnerErlaubt). Der Dog liefert nur die Absicht (Liste, Metadaten, Inhalt); jede Anfrage an Drive baut der Server:
//
//   - nur GET/HEAD ohne Rumpf, nur https://www.googleapis.com/drive/v3/files bzw. …/files/<id>; alles andere 403
//     `kennel_ordner_abgelehnt`. Jeder Parameter steht auf einer Positivliste, ein unbekannter wird abgelehnt.
//   - Die Ordner sucht der Server selbst (Wurzel `slopdogs=ordner`, darin `slopdogs=kennel`, `kennel=<id>`), legt nie an
//     und merkt sie je Verbindungsobjekt (ein Lauf).
//   - Liste: q, fields und spaces des Dogs werden verworfen und vom Server gesetzt — nie owners, permissions oder
//     sharingUser (sonst kaeme die Identitaet des Besitzers an seine Editoren). Die Antwort wird gefiltert: nur Dateien,
//     deren Eltern einen Kennel-Ordner enthalten, ohne Ordner und Verknuepfungen, ohne `parents`.
//   - Metadaten und Inhalt nur fuer Mitglieder: Eltern ∩ Kennel-Ordner (nie der Marker `kennel=`, der bleibt beim
//     Verschieben), nicht im Papierkorb, kein Ordner. Sonst 404 — nicht zu unterscheiden von „gibt es nicht“.
//   - Inhalt hoechstens so gross wie der Besitzer es einstellt (DateiGrenzen.maxDateiBytes, sonst 413). Liest jemand
//     anderes als der Besitzer, zaehlt der Abruf gegen dessen Besucher-Grenzen (vor dem Rumpf reserviert, Bytes beim
//     Durchstroemen gezaehlt, nichts gepuffert); ueber der Grenze 429 `tageslimit_besitzer`.
//   - Bearer, Token-Scrub, Umleitungssperre und Laufende traegt die innere Verbindung des Besitzers (GoogleVerbindung,
//     nur lesen). Was dem Besitzer ueber seine Verbindung gesagt wuerde (abgelaufen, nicht verbunden), erfaehrt ein
//     Editor nie: fuer ihn ist der Ordner dann nur „gerade nicht lesbar“.
import type { IVerbindung, VerbindungsAnfrage } from '@martinschmieschek/slopdogs-core';
import { DATEI_MAX_BYTES } from '@martinschmieschek/slopdogs-core';
import { KEIN_ZAEHLER, zaehltAlsAbruf, type AbrufZaehler, type DateiGrenzen } from '../dateien/DateiGrenzen';
import { VerbindungsFehler } from './GoogleOAuth';

/** Was die Verbindung von den Datei-Grenzen braucht. */
export type KennelOrdnerGrenzen = Pick<DateiGrenzen, 'reserviere' | 'maxDateiBytes'>;

/** Was eine Kennel-Ordner-Verbindung fuer ihren Lauf weiss — fest beim Anlegen, nie vom Dog aenderbar. */
export interface KennelOrdnerAuftrag {
    /** Die Verbindung des Kennel-Besitzers (nur lesen, nur in diesem Lauf): Bearer, Token-Scrub, keine Umleitung. */
    besitzerVerbindung: IVerbindung;
    besitzerId: string;
    /** Wer liest (der Ausfuehrende). Ist es nicht der Besitzer, zaehlt jeder Inhalt gegen dessen Besucher-Grenzen. */
    leserId: string;
    /** Die Lineage des Kennels — derselbe Ordner `SlopDogs/<kennelId>`, in den die Ablage schreibt. */
    kennelId: string;
    grenzen: KennelOrdnerGrenzen | null;
    /** false nach dem Laufende: dann beginnt keine neue Anfrage (ein laufender Rumpf darf weiterlaufen). */
    offen: () => boolean;
}

/** Eine Datei, wie Drive sie liefert (nur die Felder, die hier geprueft werden). */
interface DriveEintrag {
    id?: unknown;
    mimeType?: unknown;
    trashed?: unknown;
    parents?: unknown;
    appProperties?: unknown;
    size?: unknown;
    /** Alles Weitere, was Drive mitschickt — `sicht` nimmt davon nur die FELDER. */
    [feld: string]: unknown;
}

/** Ergebnis der Mitgliedschaftspruefung: die Metadaten einer Datei im Ordner, oder die Antwort an den Dog. */
type Pruefung = { mitglied: DriveEintrag & Record<string, unknown> } | { antwort: Response };

export class KennelOrdnerVerbindung implements IVerbindung {
    readonly art = 'google' as const;

    static readonly HOST = 'www.googleapis.com';
    static readonly API = `https://${KennelOrdnerVerbindung.HOST}/drive/v3/files`;
    /** Die Felder je Datei, wie DriveClient sie liest — nie owners, permissions, sharingUser (Identitaet des Besitzers). */
    static readonly FELDER = [
        'id',
        'name',
        'mimeType',
        'size',
        'modifiedTime',
        'createdTime',
        'md5Checksum',
        'version',
        'trashed',
        'appProperties',
    ] as const;
    static readonly ORDNER_MIME = 'application/vnd.google-apps.folder';
    static readonly VERKNUEPFUNG_MIME = 'application/vnd.google-apps.shortcut';
    static readonly ID_RX = /^[A-Za-z0-9_-]{10,200}$/;
    /** Kennel-IDs, wie der Server sie vergibt (DriveClient.KENNEL_ID_RX). */
    static readonly KENNEL_ID_RX = /^[A-Za-z0-9._-]{1,64}$/;
    static readonly RANGE_RX = /^bytes=(\d{1,15}-\d{0,15}|-\d{1,15})$/;
    static readonly SEITE_RX = /^[\x21-\x7e]{1,2048}$/;
    static readonly SORTIERUNGEN: ReadonlySet<string> = new Set(['modifiedTime desc', 'createdTime', 'name']);
    static readonly LISTE_PARAMETER: ReadonlySet<string> = new Set(['q', 'fields', 'spaces', 'pageSize', 'pageToken', 'orderBy']);
    /** Hoechstens so viele Kennel-Ordner gelten (Drive kann bei gleichzeitigem Anlegen zwei haben). */
    static readonly MAX_ORDNER = 10;
    /** Groesste JSON-Antwort von Drive (Liste, Metadaten), die gelesen wird — sie liegt beim Filtern ganz im Speicher. */
    static readonly JSON_MAX_BYTES = 2 * 1024 * 1024;
    /** Antwort-Kopfzeilen des Inhalts, die an den Dog gehen. */
    private static readonly INHALT_KOEPFE = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified'];

    // Echte private Felder: weder JSON, noch Object.keys, noch ein `as any` fuehrt zur Verbindung des Besitzers.
    readonly #auftrag: KennelOrdnerAuftrag;
    #ordner: Promise<ReadonlySet<string>> | null = null;

    constructor(auftrag: KennelOrdnerAuftrag) {
        this.#auftrag = auftrag;
    }

    async fetch(url: string, init: VerbindungsAnfrage = {}): Promise<Response> {
        if (!this.#auftrag.offen()) throw new VerbindungsFehler('lauf_beendet', 'Die Verbindung gilt nur in ihrem Lauf.', 409);
        const methode = String(init.method ?? 'GET').toUpperCase();
        if ((methode !== 'GET' && methode !== 'HEAD') || (init.body !== undefined && init.body !== null))
            throw KennelOrdnerVerbindung.abgelehnt();
        const kopf = methode === 'HEAD';
        const signal = init.signal ?? undefined;
        const ziel = KennelOrdnerVerbindung.ziel(url);
        if (ziel.art === 'liste') return this.liste(ziel.parameter, signal, kopf);
        if (!ziel.parameter.has('alt')) {
            KennelOrdnerVerbindung.nurParameter(ziel.parameter, ['fields']);
            return this.metadaten(ziel.id, signal, kopf);
        }
        KennelOrdnerVerbindung.nurParameter(ziel.parameter, ['alt']);
        if (ziel.parameter.get('alt') !== 'media') throw KennelOrdnerVerbindung.abgelehnt();
        const range = new Headers(init.headers).get('range');
        if (range !== null && !KennelOrdnerVerbindung.RANGE_RX.test(range)) {
            throw new VerbindungsFehler('bereich_ungueltig', 'Nur ein einzelner Bereich (bytes=a-b).', 416);
        }
        return this.inhalt(ziel.id, range, signal, kopf);
    }

    toJSON(): string {
        return '[verbindung:google:kennel]';
    }

    // ------------------------------------------------------------------ Liste, Metadaten, Inhalt

    /** Die Dateien der Kennel-Ordner: q, fields, spaces setzt der Server; die Antwort wird auf Mitglieder gefiltert. */
    private async liste(parameter: URLSearchParams, signal: AbortSignal | undefined, kopf: boolean): Promise<Response> {
        const wunsch = KennelOrdnerVerbindung.listenWunsch(parameter);
        const ordner = await this.ordnerOderNichtLesbar(signal);
        if (ordner.size === 0) return KennelOrdnerVerbindung.json({ files: [] }, 200, kopf);
        const eltern = [...ordner].map((id) => `'${KennelOrdnerVerbindung.queryText(id)}' in parents`).join(' or ');
        const abfrage = new URLSearchParams({
            q:
                `(${eltern}) and trashed=false and mimeType != '${KennelOrdnerVerbindung.ORDNER_MIME}'` +
                ` and mimeType != '${KennelOrdnerVerbindung.VERKNUEPFUNG_MIME}'`,
            spaces: 'drive',
            orderBy: wunsch.orderBy,
            pageSize: String(wunsch.pageSize),
            fields: `nextPageToken,files(${KennelOrdnerVerbindung.FELDER.join(',')},parents)`,
        });
        if (wunsch.pageToken) abfrage.set('pageToken', wunsch.pageToken);
        const res = await this.drive(`${KennelOrdnerVerbindung.API}?${abfrage}`, { signal });
        if (!res.ok) return this.fehlerAntwort(res);
        const roh = (await KennelOrdnerVerbindung.leseJson(res)) as { files?: unknown; nextPageToken?: unknown } | null;
        const dateien = roh && Array.isArray(roh.files) ? (roh.files as DriveEintrag[]) : [];
        const token = roh?.nextPageToken;
        const naechste = typeof token === 'string' && KennelOrdnerVerbindung.SEITE_RX.test(token) ? token : null;
        return KennelOrdnerVerbindung.json(
            {
                files: dateien.filter((f) => KennelOrdnerVerbindung.istMitglied(f, ordner)).map((f) => KennelOrdnerVerbindung.sicht(f)),
                ...(naechste ? { nextPageToken: naechste } : {}),
            },
            200,
            kopf,
        );
    }

    /** Die Metadaten einer Datei im Ordner (fields setzt der Server), ohne `parents`; sonst 404. */
    private async metadaten(id: string, signal: AbortSignal | undefined, kopf: boolean): Promise<Response> {
        const pruefung = await this.pruefeMitglied(id, signal);
        if ('antwort' in pruefung) return pruefung.antwort;
        return KennelOrdnerVerbindung.json(KennelOrdnerVerbindung.sicht(pruefung.mitglied), 200, kopf);
    }

    /**
     * Der Inhalt einer Datei im Ordner, als Strom mit Gegendruck. Groesser als die Grenze des Besitzers: 413. Liest jemand
     * anderes als der Besitzer, wird der Abruf vor dem Rumpf reserviert (sonst 429) und beim Durchstroemen gezaehlt.
     */
    private async inhalt(id: string, range: string | null, signal: AbortSignal | undefined, kopf: boolean): Promise<Response> {
        const pruefung = await this.pruefeMitglied(id, signal);
        if ('antwort' in pruefung) return pruefung.antwort;
        const max = await this.maxBytes();
        const groesse = KennelOrdnerVerbindung.zahl(pruefung.mitglied.size);
        if (groesse !== null && groesse > max) return KennelOrdnerVerbindung.driveFehler(413);
        const res = await this.drive(`${KennelOrdnerVerbindung.API}/${id}?alt=media`, {
            method: kopf ? 'HEAD' : 'GET',
            // Unkomprimiert (wie DriveClient.ladeOeffentlich): sonst fehlt die Content-Length, und gezaehlt werden muesste ohne
            // bekannte Laenge (Nira, Teil 8).
            headers: { 'accept-encoding': 'identity', ...(range ? { range } : {}) },
            signal,
        });
        if (res.status !== 200 && res.status !== 206) return this.fehlerAntwort(res);
        const laenge = KennelOrdnerVerbindung.zahl(res.headers.get('content-length'));
        if (laenge !== null && laenge > max) {
            await KennelOrdnerVerbindung.verwirf(res);
            return KennelOrdnerVerbindung.driveFehler(413);
        }
        const koepfe = KennelOrdnerVerbindung.inhaltKoepfe(res.headers);
        if (kopf || !res.body) {
            await KennelOrdnerVerbindung.verwirf(res);
            return new Response(null, { status: res.status, headers: koepfe });
        }
        const zaehler = await this.reserviere(laenge, KennelOrdnerVerbindung.beginntBeiNull(res)).catch(async (err: unknown) => {
            await KennelOrdnerVerbindung.verwirf(res);
            throw err;
        });
        if (!zaehler) {
            await KennelOrdnerVerbindung.verwirf(res);
            throw new VerbindungsFehler(
                'tageslimit_besitzer',
                'Das Tageslimit fuer Abrufe aus diesem Drive ist erreicht — morgen (Europe/Berlin) geht es wieder.',
                429,
            );
        }
        return new Response(KennelOrdnerVerbindung.zaehlenderStrom(res.body, zaehler, max), { status: res.status, headers: koepfe });
    }

    // ------------------------------------------------------------------ Ordner und Mitgliedschaft

    /** Die Kennel-Ordner dieses Laufs: einmal gesucht (mit der Verbindung des Besitzers), nie angelegt. */
    /**
     * Die Kennel-Ordner — fuer einen anderen Leser als den Besitzer ist „kein Ordner gefunden“ dasselbe wie eine
     * unbrauchbare Verbindung (503 `kennel_ordner_nicht_lesbar`, Nira): sonst unterschiede ein Editor „verbunden, aber
     * kein Ordner“ (leere Liste) von „Verbindung kaputt“ (503). Der Besitzer sieht die leere Liste bzw. 404.
     */
    private async ordnerOderNichtLesbar(signal: AbortSignal | undefined): Promise<ReadonlySet<string>> {
        const ordner = await this.ordner(signal);
        if (ordner.size === 0 && !this.liestBesitzer) throw this.nichtLesbar(503);
        return ordner;
    }

    private ordner(signal: AbortSignal | undefined): Promise<ReadonlySet<string>> {
        this.#ordner ??= this.sucheOrdner(signal).catch((err: unknown) => {
            this.#ordner = null;
            throw err;
        });
        return this.#ordner;
    }

    /**
     * Wurzel-Ordner (`slopdogs=ordner`), darin die Ordner dieses Kennels (`slopdogs=kennel`, `kennel=<id>`) — nur eigene
     * (`'me' in owners`). Jeder Treffer wird hier noch einmal geprueft (Typ, Marker, Eltern, Papierkorb, `ownedByMe`) — die
     * Abfrage allein ist kein Beweis.
     */
    private async sucheOrdner(signal: AbortSignal | undefined): Promise<ReadonlySet<string>> {
        const kennel = this.#auftrag.kennelId;
        const ordner = new Set<string>();
        if (!KennelOrdnerVerbindung.KENNEL_ID_RX.test(kennel)) return ordner;
        const ordnerTyp = `mimeType='${KennelOrdnerVerbindung.ORDNER_MIME}'`;
        const wurzeln = (
            await this.suche(
                `${ordnerTyp} and 'me' in owners and appProperties has { key='slopdogs' and value='ordner' } and trashed=false`,
                signal,
            )
        )
            .filter((f) => KennelOrdnerVerbindung.istOrdnerMit(f, { slopdogs: 'ordner' }))
            .map((f) => f.id as string);
        for (const wurzel of wurzeln) {
            const treffer = await this.suche(
                `${ordnerTyp} and '${KennelOrdnerVerbindung.queryText(wurzel)}' in parents and 'me' in owners` +
                    ` and appProperties has { key='slopdogs' and value='kennel' }` +
                    ` and appProperties has { key='kennel' and value='${KennelOrdnerVerbindung.queryText(kennel)}' } and trashed=false`,
                signal,
            );
            for (const f of treffer) {
                if (!KennelOrdnerVerbindung.istOrdnerMit(f, { slopdogs: 'kennel', kennel })) continue;
                if (!Array.isArray(f.parents) || !f.parents.includes(wurzel)) continue;
                ordner.add(f.id as string);
                if (ordner.size >= KennelOrdnerVerbindung.MAX_ORDNER) return ordner;
            }
        }
        return ordner;
    }

    private async suche(q: string, signal: AbortSignal | undefined): Promise<DriveEintrag[]> {
        const abfrage = new URLSearchParams({
            q,
            spaces: 'drive',
            orderBy: 'createdTime',
            pageSize: String(KennelOrdnerVerbindung.MAX_ORDNER),
            fields: 'files(id,mimeType,trashed,appProperties,parents,ownedByMe)',
        });
        const res = await this.drive(`${KennelOrdnerVerbindung.API}?${abfrage}`, { signal });
        if (!res.ok) {
            await KennelOrdnerVerbindung.verwirf(res);
            throw this.nichtLesbar(res.status);
        }
        const roh = (await KennelOrdnerVerbindung.leseJson(res)) as { files?: unknown } | null;
        return roh && Array.isArray(roh.files) ? (roh.files as DriveEintrag[]) : [];
    }

    /** Liegt die Datei in einem Kennel-Ordner? Eine eigene Metadaten-Abfrage (fields setzt der Server), sonst 404. */
    private async pruefeMitglied(id: string, signal: AbortSignal | undefined): Promise<Pruefung> {
        const ordner = await this.ordnerOderNichtLesbar(signal);
        if (ordner.size === 0) return { antwort: KennelOrdnerVerbindung.driveFehler(404) };
        const felder = encodeURIComponent(`${KennelOrdnerVerbindung.FELDER.join(',')},parents`);
        const res = await this.drive(`${KennelOrdnerVerbindung.API}/${id}?fields=${felder}`, { signal });
        if (res.status === 404) {
            await KennelOrdnerVerbindung.verwirf(res);
            return { antwort: KennelOrdnerVerbindung.driveFehler(404) };
        }
        if (!res.ok) return { antwort: await this.fehlerAntwort(res) };
        const roh = (await KennelOrdnerVerbindung.leseJson(res)) as (DriveEintrag & Record<string, unknown>) | null;
        if (!roh || roh.id !== id || !KennelOrdnerVerbindung.istMitglied(roh, ordner)) {
            return { antwort: KennelOrdnerVerbindung.driveFehler(404) };
        }
        return { mitglied: roh };
    }

    /** Eltern ∩ Kennel-Ordner, nicht im Papierkorb, kein Ordner, keine Verknuepfung, gueltige ID. */
    private static istMitglied(f: DriveEintrag, ordner: ReadonlySet<string>): boolean {
        if (!f || typeof f !== 'object' || typeof f.id !== 'string' || !KennelOrdnerVerbindung.ID_RX.test(f.id)) return false;
        if (f.trashed === true || typeof f.mimeType !== 'string') return false;
        if (f.mimeType === KennelOrdnerVerbindung.ORDNER_MIME || f.mimeType === KennelOrdnerVerbindung.VERKNUEPFUNG_MIME) return false;
        return Array.isArray(f.parents) && f.parents.some((p) => typeof p === 'string' && ordner.has(p));
    }

    private static istOrdnerMit(f: DriveEintrag, marker: Record<string, string>): boolean {
        if (!f || typeof f.id !== 'string' || !KennelOrdnerVerbindung.ID_RX.test(f.id)) return false;
        if (f.mimeType !== KennelOrdnerVerbindung.ORDNER_MIME || f.trashed === true) return false;
        // Nur Ordner, die dem Besitzer selbst gehoeren (Nira): ein geteilter fremder Ordner mit denselben Markern zaehlt nie.
        if ((f as { ownedByMe?: unknown }).ownedByMe !== true) return false;
        const props = f.appProperties as Record<string, unknown> | null | undefined;
        return !!props && Object.entries(marker).every(([k, v]) => props[k] === v);
    }

    /** Was der Dog von einer Datei sieht: nur die FELDER (kein `parents`, nichts, was Drive sonst mitschickt). */
    private static sicht(f: DriveEintrag & Record<string, unknown>): Record<string, unknown> {
        const sicht: Record<string, unknown> = {};
        for (const feld of KennelOrdnerVerbindung.FELDER) if (feld in f) sicht[feld] = f[feld];
        return sicht;
    }

    // ------------------------------------------------------------------ Zaehlen

    private async maxBytes(): Promise<number> {
        const grenzen = this.#auftrag.grenzen;
        if (!grenzen) return DATEI_MAX_BYTES;
        try {
            return Math.min(DATEI_MAX_BYTES, await grenzen.maxDateiBytes(this.#auftrag.besitzerId));
        } catch {
            throw new VerbindungsFehler('kennel_ordner_nicht_lesbar', 'Der Kennel-Ordner ist gerade nicht lesbar.', 503);
        }
    }

    /** Der Besitzer selbst zaehlt nie; ohne Grenzen nichts. null = Tageslimit des Besitzers erreicht. */
    private async reserviere(laenge: number | null, beginntBeiNull: boolean): Promise<AbrufZaehler | null> {
        const { grenzen, besitzerId, leserId } = this.#auftrag;
        if (!grenzen || leserId === besitzerId) return KEIN_ZAEHLER;
        let r: Awaited<ReturnType<KennelOrdnerGrenzen['reserviere']>>;
        try {
            r = await grenzen.reserviere(besitzerId, leserId, laenge, beginntBeiNull);
        } catch {
            throw new VerbindungsFehler('kennel_ordner_nicht_lesbar', 'Der Kennel-Ordner ist gerade nicht lesbar.', 503);
        }
        return r.ok ? r.zaehler : null;
    }

    /**
     * Zaehlt als Abruf: die ganze Datei (200), ein Bereich ab 0, ein Bereich ueber mindestens die Haelfte oder einer ohne
     * lesbare Gesamtgroesse (zaehltAlsAbruf). So umgeht `Range: bytes=1-` das Abruf-Limit nicht.
     */
    private static beginntBeiNull(res: Response): boolean {
        if (res.status === 200) return true;
        const m = /^bytes (\d{1,15})-(\d{1,15})\/(\d{1,15}|\*)$/.exec((res.headers.get('content-range') ?? '').trim());
        if (!m) return true;
        const start = Number(m[1]);
        return zaehltAlsAbruf(start, Number(m[2]) - start + 1, m[3] === '*' ? null : Number(m[3]));
    }

    /**
     * Der Rumpf, gezaehlt und begrenzt, ohne Puffer: jedes Stueck wird erst gelesen, wenn der Dog das naechste will
     * (highWaterMark 0, Gegendruck bis zu Google). Der Zaehler schliesst genau einmal — am Ende, beim Abbruch durch den
     * Dog (cancel) oder bei einem Fehler.
     */
    private static zaehlenderStrom(quelle: ReadableStream<Uint8Array>, zaehler: AbrufZaehler, max: number): ReadableStream<Uint8Array> {
        const leser = quelle.getReader();
        let gesehen = 0;
        let geschlossen = false;
        const schliesse = (): void => {
            if (geschlossen) return;
            geschlossen = true;
            void zaehler.schliesse();
        };
        return new ReadableStream<Uint8Array>(
            {
                async pull(ctrl) {
                    try {
                        const { done, value } = await leser.read();
                        if (done) {
                            schliesse();
                            ctrl.close();
                            return;
                        }
                        gesehen += value.byteLength;
                        zaehler.zaehle(value.byteLength);
                        if (gesehen > max) {
                            schliesse();
                            await leser.cancel().catch(() => undefined);
                            ctrl.error(new VerbindungsFehler('zu_gross', 'Die Datei ist groesser als erlaubt.', 413));
                            return;
                        }
                        ctrl.enqueue(value);
                    } catch (err) {
                        schliesse();
                        ctrl.error(err);
                    }
                },
                async cancel(grund) {
                    schliesse();
                    await leser.cancel(grund).catch(() => undefined);
                },
            },
            { highWaterMark: 0 },
        );
    }

    // ------------------------------------------------------------------ Drive

    /**
     * Ein Aufruf mit der Verbindung des Besitzers. Liest ein anderer, erfaehrt er nichts ueber deren Zustand: ein Fehler
     * der Verbindung (abgelaufen, getrennt, Umleitung …) wird fuer ihn zu „gerade nicht lesbar“.
     */
    private async drive(url: string, init: { method?: string; headers?: Record<string, string>; signal?: AbortSignal }): Promise<Response> {
        try {
            return await this.#auftrag.besitzerVerbindung.fetch(url, {
                method: init.method ?? 'GET',
                headers: init.headers ?? {},
                signal: init.signal,
            });
        } catch (err) {
            if (this.liestBesitzer || (err as { name?: unknown })?.name === 'AbortError') throw err;
            throw this.nichtLesbar(503);
        }
    }

    private get liestBesitzer(): boolean {
        return this.#auftrag.leserId === this.#auftrag.besitzerId;
    }

    private nichtLesbar(status: number): VerbindungsFehler {
        return new VerbindungsFehler(
            'kennel_ordner_nicht_lesbar',
            'Der Kennel-Ordner ist gerade nicht lesbar.',
            status >= 500 ? status : 503,
        );
    }

    /**
     * Eine Fehlerantwort von Drive, neu gebaut: Status und (nur fuer den Besitzer) der Grund-Code — nie der Text. Fuer
     * andere werden 401/403 (Zustand der Verbindung des Besitzers) zu 503.
     */
    private async fehlerAntwort(res: Response): Promise<Response> {
        let grund: string | null = null;
        if (this.liestBesitzer) {
            try {
                const r = ((await KennelOrdnerVerbindung.leseJson(res)) as { error?: { errors?: Array<{ reason?: unknown }> } } | null)
                    ?.error?.errors?.[0]?.reason;
                grund = typeof r === 'string' && /^[A-Za-z]{1,64}$/.test(r) ? r : null;
            } catch {
                grund = null;
            }
        } else {
            await KennelOrdnerVerbindung.verwirf(res);
        }
        const status = !this.liestBesitzer && (res.status === 401 || res.status === 403) ? 503 : res.status;
        return KennelOrdnerVerbindung.driveFehler(status >= 400 && status <= 599 ? status : 502, grund);
    }

    // ------------------------------------------------------------------ Adresse und Parameter

    private static ziel(
        url: string,
    ): { art: 'liste'; parameter: URLSearchParams } | { art: 'datei'; id: string; parameter: URLSearchParams } {
        let u: URL;
        try {
            u = new URL(url);
        } catch {
            throw KennelOrdnerVerbindung.abgelehnt();
        }
        if (u.protocol !== 'https:' || u.username || u.password || u.hash || (u.port && u.port !== '443'))
            throw KennelOrdnerVerbindung.abgelehnt();
        if (u.hostname.toLowerCase() !== KennelOrdnerVerbindung.HOST) throw KennelOrdnerVerbindung.abgelehnt();
        for (const name of new Set(u.searchParams.keys())) {
            if (u.searchParams.getAll(name).length > 1) throw KennelOrdnerVerbindung.abgelehnt();
        }
        if (u.pathname === '/drive/v3/files') return { art: 'liste', parameter: u.searchParams };
        const m = /^\/drive\/v3\/files\/([^/]+)$/.exec(u.pathname);
        if (!m || !KennelOrdnerVerbindung.ID_RX.test(m[1])) throw KennelOrdnerVerbindung.abgelehnt();
        return { art: 'datei', id: m[1], parameter: u.searchParams };
    }

    /** Was der Dog an einer Liste waehlen darf: Seitengroesse, Seite, Sortierung. q, fields, spaces gelten nicht. */
    private static listenWunsch(p: URLSearchParams): { pageSize: number; pageToken: string | null; orderBy: string } {
        for (const name of p.keys()) if (!KennelOrdnerVerbindung.LISTE_PARAMETER.has(name)) throw KennelOrdnerVerbindung.abgelehnt();
        const groesse = p.get('pageSize');
        const pageSize = groesse === null ? 100 : /^\d{1,4}$/.test(groesse) ? Number(groesse) : NaN;
        if (!(pageSize >= 1 && pageSize <= 1000)) throw KennelOrdnerVerbindung.abgelehnt();
        const pageToken = p.get('pageToken');
        if (pageToken !== null && !KennelOrdnerVerbindung.SEITE_RX.test(pageToken)) throw KennelOrdnerVerbindung.abgelehnt();
        const orderBy = p.get('orderBy') ?? 'modifiedTime desc';
        if (!KennelOrdnerVerbindung.SORTIERUNGEN.has(orderBy)) throw KennelOrdnerVerbindung.abgelehnt();
        return { pageSize, pageToken, orderBy };
    }

    private static nurParameter(p: URLSearchParams, erlaubt: readonly string[]): void {
        for (const name of p.keys()) if (!erlaubt.includes(name)) throw KennelOrdnerVerbindung.abgelehnt();
    }

    /** Text in einem Drive-Query (`'…'`): Backslash und Hochkomma maskiert (wie DriveClient.queryText). */
    private static queryText(wert: string): string {
        return wert.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    }

    private static abgelehnt(): VerbindungsFehler {
        return new VerbindungsFehler(
            'kennel_ordner_abgelehnt',
            'Die Kennel-Ordner-Verbindung liest nur Liste, Metadaten und Inhalt der Dateien im Kennel-Ordner (GET/HEAD).',
            403,
        );
    }

    // ------------------------------------------------------------------ Antworten

    /**
     * Eine JSON-Antwort von Drive, hoechstens JSON_MAX_BYTES (sonst 502). Sie liegt zum Filtern ganz im Speicher — darum
     * die Grenze; der Inhalt von Dateien geht nie hier durch.
     */
    private static async leseJson(res: Response): Promise<unknown> {
        const max = KennelOrdnerVerbindung.JSON_MAX_BYTES;
        const laenge = KennelOrdnerVerbindung.zahl(res.headers.get('content-length'));
        const zuGross = () => new VerbindungsFehler('antwort_zu_gross', 'Drive lieferte eine zu grosse Antwort.', 502);
        if (laenge !== null && laenge > max) {
            await KennelOrdnerVerbindung.verwirf(res);
            throw zuGross();
        }
        if (!res.body) return null;
        const leser = res.body.getReader();
        const teile: Uint8Array[] = [];
        let gelesen = 0;
        for (;;) {
            const { done, value } = await leser.read();
            if (done) break;
            gelesen += value.byteLength;
            if (gelesen > max) {
                await leser.cancel().catch(() => undefined);
                throw zuGross();
            }
            teile.push(value);
        }
        const text = Buffer.concat(teile).toString('utf8');
        if (!text) return null;
        try {
            return JSON.parse(text) as unknown;
        } catch {
            throw new VerbindungsFehler('antwort_ungueltig', 'Drive lieferte keine lesbare Antwort.', 502);
        }
    }

    private static json(wert: unknown, status: number, kopf: boolean): Response {
        return new Response(kopf ? null : JSON.stringify(wert), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
    }

    /** Eine Fehlerantwort in der Form von Drive (DriveClient liest Status und Grund-Code), ohne Text. */
    private static driveFehler(status: number, grund: string | null = null): Response {
        const fehler = { code: status, ...(grund ? { errors: [{ reason: grund }] } : {}) };
        return new Response(JSON.stringify({ error: fehler }), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
    }

    private static inhaltKoepfe(quelle: Headers): Headers {
        const koepfe = new Headers();
        for (const name of KennelOrdnerVerbindung.INHALT_KOEPFE) {
            const wert = quelle.get(name);
            if (wert !== null) koepfe.set(name, wert);
        }
        return koepfe;
    }

    private static zahl(raw: unknown): number | null {
        const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d{1,15}$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
        return Number.isSafeInteger(n) && n >= 0 ? n : null;
    }

    private static async verwirf(res: Response): Promise<void> {
        await res.body?.cancel().catch(() => undefined);
    }
}
