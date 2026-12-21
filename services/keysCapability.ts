// keys.fetch — die Host-Capability des Key-Stores (P4c 4c.4, nur Option B).
//
// Der Dog schreibt `{{key:<alias>}}` in URL, Header-Werte oder Body; ersetzt wird hier, auf dem
// Host, hinter der Worker-Membran. Der Worker sieht nur Argumente und Ergebnis — den Wert nie:
// die Antwort wird vor der Rueckgabe bereinigt, jeder benutzte Wert landet im Set des Laufs
// (KeyRunState) und wird vor Waves, Snapshot, Fehlertexten und Log-Zeilen ersetzt.
//
// Aufloesung nach RUNNER-Identitaet (wer den Lauf ausloest), nie nach dem Kennel-Owner; fail-closed
// ohne echte user.id (Super-User ohne user, Anonyme, fremde Dogs unterhalb READ -> keys_unavailable).
import dns from 'dns';
import http from 'http';
import https from 'https';
import stream from 'stream';
import zlib from 'zlib';
import { isIP } from 'net';
import {
    envFirst,
    isPrivateNetworkAddress,
    registerVmGlobalCapability,
    type VmGlobalCapabilityContext,
} from '@martinschmieschek/slopdogs-core/runtime';
import { KeyStoreService, hostAllowedBy, type UserKeyRow } from './KeyStoreService';

/** Was an die Stelle eines Werts tritt — in Antworten, Waves, Snapshot, Fehlern und Log. */
export const REDACTED_KEY = '[redacted:key]';
/** Unter dieser Laenge wird nicht gescrubbt (Falsch-Treffer); POST /api/keys nimmt solche Werte nicht an. */
const SCRUB_MIN = 8;
const PLACEHOLDER_RX = /\{\{key:([a-z0-9][a-z0-9_-]{0,31})\}\}/g;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
/** Mit `antwort: 'bytes'` (nur Base-Dogs, schluessel.fetch) darf ein Aufruf seine Grenze bis hierhin heben (`maxBytes`). */
export const MAX_RESPONSE_BYTES_ROH = 8 * 1024 * 1024;
const MAX_REQUEST_BODY = 5 * 1024 * 1024;
const REDACTED_KEY_BYTES = Buffer.from(REDACTED_KEY, 'utf8');
/** Mehr Treffer in einem Byte-Rumpf: fester Fehler statt teurer Ersetzung. */
export const SCRUB_BYTES_MAX_TREFFER = 1000;
/** Was der Server je Abruf als `accept-encoding` schickt — fest; einen Wert des Dogs (auch `te`) verwirft er. */
export const KEYS_ACCEPT_ENCODING = 'gzip, deflate, br';
/** Die `content-encoding`-Werte, die der Server entpacken (und damit bereinigen) kann; jede andere: `unsupported_encoding`. */
const ENTPACKBAR = new Set(['', 'identity', 'gzip', 'deflate', 'br']);
/** Absolute Frist je Abruf bis zum letzten Byte des Rumpfs — zusaetzlich zum Leerlauf-Timeout (ein Rinnsal haelt es nicht auf). */
export const KEYS_RUMPF_FRIST_MS = 30_000;
/** Antwort-Header, die der Dog nie sieht. */
const DROPPED_RESPONSE_HEADERS = new Set(['set-cookie', 'set-cookie2', 'authorization', 'proxy-authorization']);

/** Die Kurzdoku, mit der sich die Capability im Werkzeugkasten ankuendigt. */
export const KEYS_CAPABILITY_DOC =
    'keys.fetch(url, {method, headers, body}) — ersetzt `{{key:<alias>}}` in URL, Header-Werten und Body serverseitig ' +
    'durch deinen hinterlegten Schluessel (set_key) und ruft nur Domains, die der Key erlaubt (https, keine privaten Netze, ' +
    'keine Umleitungen); liefert {status, headers, body} ohne den Wert (body als Text, hoechstens 5 MB; keine ' +
    'Binaerantwort — die Option antwort wird abgewiesen). accept-encoding setzt der Server (gzip, deflate, br); eine andere ' +
    'content-encoding der Antwort: Fehler unsupported_encoding. Hoechstens 4 Abrufe je Lauf gleichzeitig (weitere warten). ' +
    'keys.list() — nur Aliase, last4 und Domains. ' +
    'Kein keys.get: den Klartext sieht der Dog-Code nie. Laeuft mit den Keys dessen, der den Kennel ausfuehrt.';

/**
 * Der Zustand eines Laufs: welche Werte benutzt wurden (fuer den Scrub) und welche Schluessel schon
 * aufgeloest sind (Memo). Er reist im Capability-Kontext durch den Core und serialisiert zu nichts.
 */
export class KeyRunState {
    private static readonly byResult = new WeakMap<object, KeyRunState>();
    private readonly variants = new Set<string>();
    private readonly memo = new Map<string, Promise<ResolvedKey | null>>();
    private ordered: string[] | null = null;
    private formen: Buffer[] | null = null;
    private readonly personal = new Set<string>();
    /** Hoechstens so viele keys.fetch/schluessel.fetch eines Laufs gleichzeitig; weitere warten. */
    static readonly MAX_PARALLEL = 4;
    private laufend = 0;
    private readonly wartend: Array<{ weiter: () => void }> = [];

    /** `laufEnde`: das Abbruchsignal des Laufendes — bricht jeden noch laufenden oder wartenden Abruf dieses Laufs ab. */
    constructor(readonly laufEnde?: AbortSignal) {}

    /** Der Laufzustand eines Capability-Kontexts, falls der Server einen angelegt hat. */
    static of(ctx: VmGlobalCapabilityContext | undefined | null): KeyRunState | null {
        const state = ctx?.runState;
        return state instanceof KeyRunState ? state : null;
    }

    /** Ein Ergebnis (Waves) mit seinem Lauf verknuepfen — fuer den Scrub nachgelagerter Ausgaben. */
    static attach(result: object, state: KeyRunState): void {
        KeyRunState.byResult.set(result, state);
    }

    /** Der Lauf zu einem Ergebnis, oder ein leerer (scrubbt nichts). */
    static forResult(result: unknown): KeyRunState {
        const state = result && typeof result === 'object' ? KeyRunState.byResult.get(result) : undefined;
        return state ?? EMPTY_RUN;
    }

    /**
     * Einen benutzten Wert merken — in den Formen, in denen ein Anbieter ihn spiegeln kann: roh, URL-kodiert (auch mit
     * kleinen Hex-Ziffern und `+` fuer Leerzeichen), JSON-escaped (auch mit `\/` und `\uXXXX` fuer jedes Sonderzeichen),
     * HTML-Entities und Base64 (Basic-Auth-Echo).
     */
    remember(secret: string): void {
        if (typeof secret !== 'string' || secret.length < SCRUB_MIN) return;
        const url = encodeURIComponent(secret);
        const json = JSON.stringify(secret).slice(1, -1);
        const varianten = [
            secret,
            url,
            url.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
            url.replace(/%20/g, '+'),
            json,
            json.replace(/\//g, '\\/'),
            [...secret].map((c) => (/^[A-Za-z0-9]$/.test(c) ? c : `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)).join(''),
            secret.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
            Buffer.from(secret, 'utf8').toString('base64'),
        ];
        for (const v of varianten) if (v.length >= SCRUB_MIN) this.variants.add(v);
        this.ordered = null;
        this.formen = null;
    }

    /** Teil 8: die Formen der Werte (fuer die Byte-Suche der Datei-Auslieferung) — nie ausgeben, nie loggen. */
    varianten(): readonly string[] {
        return [...this.variants];
    }

    get hasSecrets(): boolean {
        return this.variants.size > 0;
    }

    /**
     * Ein Dog dieses Laufs hat eine persoenliche Kapazitaet benutzt (jsonStore, keys) — das Ergebnis haengt dann am
     * Ausfuehrenden. Das Tor des Ergebnis-Caches legt einen solchen Lauf nur in einem persoenlichen Scope ab.
     */
    notePersonalUse(capability: string): void {
        this.personal.add(capability);
    }

    get personalUses(): string[] {
        return [...this.personal];
    }

    /** Jeden bekannten Wert in einem Text ersetzen. */
    scrubText(text: string): string {
        if (!this.hasSecrets || typeof text !== 'string') return text;
        let out = text;
        for (const v of this.byLength()) {
            if (out.includes(v)) out = out.split(v).join(REDACTED_KEY);
        }
        return out;
    }

    /**
     * Jeden bekannten Wert in Bytes ersetzen — in den Formen UTF-8, latin1 (Zeichen bis U+00FF), UTF-16LE und UTF-16BE —
     * fuer Antworten mit `antwort: 'bytes'` (Base-Dogs), deren Rumpf kein Text ist. Ein Durchlauf: erst alle Treffer sammeln
     * (ueberlappende verschmelzen zu einem), dann EIN Ausgabe-Buffer. Mehr als SCRUB_BYTES_MAX_TREFFER Treffer: fester
     * Fehler `too_many_key_matches` (ein Anbieter, der den Wert massenhaft spiegelt, kostet sonst Zeit und Speicher).
     * Ohne Treffer dieselben Bytes.
     */
    scrubBytes(bytes: Buffer): Buffer {
        if (!this.hasSecrets || bytes.length === 0) return bytes;
        const treffer: Array<[number, number]> = [];
        for (const muster of this.bytesFormen()) {
            for (let i = bytes.indexOf(muster); i >= 0; i = bytes.indexOf(muster, i + muster.length)) {
                if (treffer.length >= SCRUB_BYTES_MAX_TREFFER) throw new KeysFetchError('too_many_key_matches');
                treffer.push([i, i + muster.length]);
            }
        }
        if (treffer.length === 0) return bytes;
        treffer.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
        const bereiche: Array<[number, number]> = [];
        for (const [von, bis] of treffer) {
            const letzter = bereiche[bereiche.length - 1];
            if (letzter && von < letzter[1]) letzter[1] = Math.max(letzter[1], bis);
            else bereiche.push([von, bis]);
        }
        let entfernt = 0;
        for (const [von, bis] of bereiche) entfernt += bis - von;
        const out = Buffer.allocUnsafe(bytes.length - entfernt + bereiche.length * REDACTED_KEY_BYTES.length);
        let ab = 0;
        let pos = 0;
        for (const [von, bis] of bereiche) {
            pos += bytes.copy(out, pos, ab, von);
            pos += REDACTED_KEY_BYTES.copy(out, pos);
            ab = bis;
        }
        bytes.copy(out, pos, ab);
        return out;
    }

    /** Die Byte-Formen aller Varianten, laengste zuerst (einmal je Variantenstand). */
    private bytesFormen(): Buffer[] {
        if (this.formen) return this.formen;
        const gesehen = new Set<string>();
        const formen: Buffer[] = [];
        const nimm = (b: Buffer) => {
            const k = b.toString('latin1');
            if (b.length >= SCRUB_MIN && !gesehen.has(k)) {
                gesehen.add(k);
                formen.push(b);
            }
        };
        for (const v of this.byLength()) {
            nimm(Buffer.from(v, 'utf8'));
            if (!/[^\u0000-\u00ff]/.test(v)) nimm(Buffer.from(v, 'latin1'));
            const le = Buffer.from(v, 'utf16le');
            nimm(le);
            nimm(Buffer.from(le).swap16());
        }
        this.formen = formen.sort((a, b) => b.length - a.length);
        return this.formen;
    }

    /**
     * Ein Platz fuer einen Abruf dieses Laufs (keys.fetch und schluessel.fetch zusammen): hoechstens MAX_PARALLEL
     * gleichzeitig, weitere warten der Reihe nach. Am Laufende (oder mit `signal`) wirft ein wartender Abruf `aborted`.
     * Liefert die Freigabe (einmal wirksam).
     */
    async platz(signal?: AbortSignal): Promise<() => void> {
        if (signal?.aborted) throw new KeysFetchError('aborted');
        if (this.laufend >= KeyRunState.MAX_PARALLEL) {
            await new Promise<void>((weiter, ab) => {
                const wartender = { weiter: () => (signal?.removeEventListener('abort', abbruch), weiter()) };
                const abbruch = () => {
                    const i = this.wartend.indexOf(wartender);
                    if (i >= 0) this.wartend.splice(i, 1);
                    ab(new KeysFetchError('aborted'));
                };
                signal?.addEventListener('abort', abbruch, { once: true });
                this.wartend.push(wartender);
            });
        } else {
            this.laufend++;
        }
        let frei = false;
        return () => {
            if (frei) return;
            frei = true;
            const naechster = this.wartend.shift();
            // Der Platz geht direkt an den naechsten Wartenden ueber; ohne Wartende wird er frei.
            if (naechster) naechster.weiter();
            else this.laufend--;
        };
    }

    /** Wie viele Abrufe dieses Laufs gerade laufen (Tests). */
    get laufendeAbrufe(): number {
        return this.laufend;
    }

    /**
     * Einen Wert bereinigen — auf dem serialisierten String (JSON), damit auch Schluessel in Keys,
     * Zahlenfeldern oder HTML-Strings fallen. Ohne Treffer bleibt das Objekt dasselbe.
     */
    scrubValue<T>(value: T): T {
        if (!this.hasSecrets || value === undefined || value === null) return value;
        if (typeof value === 'string') return this.scrubText(value) as unknown as T;
        let json: string | undefined;
        try {
            json = JSON.stringify(value);
        } catch {
            return value;
        }
        if (json === undefined || !this.byLength().some((v) => json!.includes(v))) return value;
        return JSON.parse(this.scrubText(json)) as T;
    }

    /** Ein Fehler, dessen Text und Stack keinen Wert mehr tragen. */
    scrubError<E>(err: E): E {
        if (!this.hasSecrets || !err || typeof err !== 'object') return err;
        const e = err as unknown as { message?: unknown; stack?: unknown };
        if (typeof e.message === 'string') e.message = this.scrubText(e.message);
        if (typeof e.stack === 'string') e.stack = this.scrubText(e.stack);
        return err;
    }

    /** Einmal je (Runner, Alias) im Lauf aufloesen. */
    resolveOnce(key: string, loader: () => Promise<ResolvedKey | null>): Promise<ResolvedKey | null> {
        let pending = this.memo.get(key);
        if (!pending) {
            pending = loader();
            this.memo.set(key, pending);
        }
        return pending;
    }

    /** Der Zustand gehoert in keine Ausgabe. */
    toJSON(): string {
        return '[keys-run]';
    }

    private byLength(): string[] {
        if (!this.ordered) this.ordered = [...this.variants].sort((a, b) => b.length - a.length);
        return this.ordered;
    }
}

const EMPTY_RUN = new KeyRunState();

/** Ein aufgeloester Schluessel — Zeile plus Klartext, nur im Speicher des Laufs. */
export interface ResolvedKey {
    row: UserKeyRow;
    secret: string;
}

/** Eine ausgehende Anfrage, fertig ersetzt; `address` ist die geprufte, gepinnte Zieladresse. */
export interface KeysOutboundRequest {
    url: URL;
    address: string;
    method: string;
    headers: Record<string, string>;
    body?: string;
    timeoutMs: number;
    /** Abbruch durch den Aufrufer (Base-Dog-Schluessel, Teil 6); keys.fetch setzt keinen. */
    signal?: AbortSignal;
    /** Wie der Rumpf zurueckkommt: Text (UTF-8, Standard) oder `bytes` (unveraendert, in `bytes`; nur Base-Dogs). */
    antwort?: 'bytes';
    /** Groesster Rumpf in Bytes; Standard 5 MB. */
    maxBytes?: number;
    /** Absolute Frist bis zum Ende des Rumpfs; Standard KEYS_RUMPF_FRIST_MS. */
    rumpfFristMs?: number;
}

/** Was das Netz liefert: mit `antwort: 'bytes'` die Bytes in `bytes` (`body` leer). */
export type KeysNetzAntwort = KeysFetchResult & { bytes?: Buffer };

/** Die Argumente eines Aufrufs in fester Form (URL-Text mit Platzhaltern, Methode, String-Header, String-Body). */
export interface KeysParsedRequest {
    url: string;
    method: string;
    headers: Record<string, string>;
    body?: string;
    /** Nur fuer Base-Dogs (schluessel.fetch): `bytes`, dann auch `maxBytes`. */
    antwort?: 'bytes';
    maxBytes?: number;
}

/** Wie ein Abruf mit eingesetzten Schluesseln laufen soll (keys.fetch und Base-Dog-Schluessel teilen ihn). */
export interface KeysAbrufOptionen {
    /** Zusaetzlich zur Allowlist jedes Schluessels: auch diese Liste muss den Host erlauben (die Domains des Dogs). */
    auchErlaubtDurch?: readonly string[];
    /** Base-Dog-Schluessel: nur Port 443 und keine Zugangsdaten in der URL. */
    streng?: boolean;
    /**
     * Nach allen Ziel-Pruefungen, vor dem Einsetzen: Kontingente buchen. Liefert einen Fehlercode (Abbruch, nichts
     * gesendet) oder null.
     */
    kontingent: () => Promise<string | null>;
    timeoutMs: number;
    signal?: AbortSignal;
    /** Fehlertexte beginnen mit diesem Namen (`keys.fetch`, `schluessel.fetch`). */
    name: string;
}

/** Was keys.fetch zurueckgibt (Header gefiltert, Body als Text). */
export interface KeysFetchResult {
    status: number;
    headers: Record<string, string>;
    body: string;
}

/** Das Netz der Capability — austauschbar, damit der Selbstangriff ohne echtes Netz laeuft. */
export interface KeysNetwork {
    /** Alle Adressen eines Hostnamens (A und AAAA). */
    resolve(hostname: string): Promise<string[]>;
    /** Die Anfrage an genau `address` — keine zweite Aufloesung (DNS-Rebinding), keine Umleitung. */
    send(request: KeysOutboundRequest): Promise<KeysNetzAntwort>;
}

/** Das echte Netz: node:http(s) mit gepinnter Adresse; TLS prueft weiter gegen den Hostnamen. */
export const nodeKeysNetwork: KeysNetwork = {
    async resolve(hostname: string): Promise<string[]> {
        const records = await dns.promises.lookup(hostname, { all: true, verbatim: true });
        return records.map((r) => r.address);
    },

    send(request: KeysOutboundRequest): Promise<KeysNetzAntwort> {
        const { url, address } = request;
        const family = isIP(address);
        const lib = url.protocol === 'https:' ? https : http;
        return new Promise<KeysNetzAntwort>((resolve, reject) => {
            // Genau einmal entschieden: Erfolg, Fehler, Abbruch, Frist — kein Promise bleibt haengen, kein Ausgang zweimal.
            let entschieden = false;
            let req: http.ClientRequest | null = null;
            const frist = setTimeout(
                () => scheitere(new Error(`timeout after ${request.rumpfFristMs ?? KEYS_RUMPF_FRIST_MS} ms`)),
                request.rumpfFristMs ?? KEYS_RUMPF_FRIST_MS,
            );
            const scheitere = (err: Error) => {
                if (entschieden) return;
                entschieden = true;
                clearTimeout(frist);
                req?.destroy(err);
                reject(err);
            };
            const gelingt = (antwort: KeysNetzAntwort) => {
                if (entschieden) return;
                entschieden = true;
                clearTimeout(frist);
                resolve(antwort);
            };
            try {
                req = lib.request(
                    {
                        protocol: url.protocol,
                        hostname: url.hostname,
                        port: url.port || undefined,
                        path: `${url.pathname}${url.search}`,
                        method: request.method,
                        headers:
                            request.body !== undefined
                                ? { ...request.headers, 'content-length': String(Buffer.byteLength(request.body)) }
                                : request.headers,
                        lookup: (_host: string, options: any, cb: any) => {
                            if (options && options.all) cb(null, [{ address, family }]);
                            else cb(null, address, family);
                        },
                        ...(request.signal ? { signal: request.signal } : {}),
                    },
                    (res) => {
                        const encoding = String(res.headers['content-encoding'] || '')
                            .trim()
                            .toLowerCase();
                        // Nur was der Server entpacken kann, kommt an den Scrub; alles andere (zstd, x-gzip, Ketten) wird
                        // nicht gelesen — der Wert ginge sonst gepackt an ihm vorbei.
                        const transfer = String(res.headers['transfer-encoding'] || '')
                            .trim()
                            .toLowerCase();
                        if (!ENTPACKBAR.has(encoding) || (transfer !== '' && transfer !== 'chunked')) {
                            scheitere(new Error('unsupported_encoding'));
                            return;
                        }
                        const max = request.maxBytes ?? MAX_RESPONSE_BYTES;
                        // HEAD, 1xx, 204 und 304 haben keinen Rumpf, auch wenn content-length etwas nennt.
                        const status = res.statusCode ?? 0;
                        const ohneRumpf = request.method === 'HEAD' || status < 200 || status === 204 || status === 304;
                        const genannt = Number(res.headers['content-length']);
                        const laenge =
                            !ohneRumpf && (encoding === '' || encoding === 'identity') && Number.isSafeInteger(genannt) && genannt >= 0
                                ? genannt
                                : null;
                        if (laenge !== null && laenge > max) {
                            scheitere(new Error(`response larger than ${max} bytes`));
                            return;
                        }
                        const chunks: Buffer[] = [];
                        let size = 0;
                        // Bytes mit genannter Laenge: gleich in EINEN Buffer lesen (kein Chunk-Stapel plus Kopie am Ende).
                        let ziel: Buffer | null =
                            request.antwort === 'bytes' && laenge !== null && laenge > 0 ? Buffer.allocUnsafeSlow(laenge) : null;
                        const decoder =
                            encoding === 'gzip'
                                ? zlib.createGunzip()
                                : encoding === 'deflate'
                                  ? zlib.createInflate()
                                  : encoding === 'br'
                                    ? zlib.createBrotliDecompress()
                                    : null;
                        const quelle: NodeJS.ReadableStream = decoder ?? res;
                        quelle.on('data', (chunk: Buffer) => {
                            if (entschieden) return;
                            size += chunk.length;
                            if (size > max) {
                                scheitere(new Error(`response larger than ${max} bytes`));
                                return;
                            }
                            if (ziel && size <= ziel.length) {
                                chunk.copy(ziel, size - chunk.length);
                                return;
                            }
                            if (ziel) {
                                // Mehr als genannt: ab hier wie ohne Laenge.
                                chunks.push(ziel.subarray(0, size - chunk.length));
                                ziel = null;
                            }
                            chunks.push(chunk);
                        });
                        // pipeline bzw. finished melden auch Abbruch und vorzeitiges Ende (Socket zu, `aborted`, `close` ohne
                        // `end`) — mit res.pipe blieb ein abgebrochener gepackter Rumpf fuer immer offen.
                        const fertig = (err?: Error | null) => {
                            if (err) {
                                scheitere(err);
                                return;
                            }
                            if (entschieden) return;
                            const headers: Record<string, string> = {};
                            for (const [name, value] of Object.entries(res.headers)) {
                                if (value === undefined) continue;
                                headers[name] = Array.isArray(value) ? value.join(', ') : String(value);
                            }
                            const rumpf = ziel ? ziel.subarray(0, size) : chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size);
                            ziel = null;
                            chunks.length = 0;
                            gelingt(
                                request.antwort === 'bytes'
                                    ? { status, headers, body: '', bytes: rumpf }
                                    : { status, headers, body: rumpf.toString('utf8') },
                            );
                        };
                        if (decoder) stream.pipeline(res, decoder, fertig);
                        else stream.finished(res, fertig);
                    },
                );
            } catch (err) {
                scheitere(err instanceof Error ? err : new Error('network_error'));
                return;
            }
            req.setTimeout(request.timeoutMs, () => scheitere(new Error(`timeout after ${request.timeoutMs} ms`)));
            req.on('error', scheitere);
            if (request.body !== undefined) req.write(request.body);
            req.end();
        });
    },
};

/** Ein Fehler von keys.fetch — der Text wird zur Dog-Fehlermeldung und traegt nie einen Wert. */
export class KeysFetchError extends Error {}

/**
 * Die Capability `keys`: je Dog-Lauf ein Bundle {fetch, list}, gebunden an den Kontext des Dogs.
 * Registriert von main.ts; der Selbsttest registriert sie mit einem Fake-Netz und stellt sie zurueck.
 */
/** Welche Aliase gehoeren einem Plugin-Paket (core 0.3.9, PluginSchluesselSperre)? */
export interface KeysReservierung {
    istReserviert(alias: string): boolean;
}

export class KeysCapability {
    constructor(
        private readonly store: KeyStoreService,
        private readonly network: KeysNetwork = nodeKeysNetwork,
        /** Policy-Fix (0.3.9): Schluessel eines Plugin-Pakets bekommt Dog-Code nie. Ohne: nichts reserviert. */
        private readonly reservierung: KeysReservierung | null = null,
    ) {}

    /** Als VM-Global `keys` registrieren (ersetzt eine fruehere Registrierung). */
    register(): void {
        registerVmGlobalCapability('keys', (ctx) => this.bundleFor(ctx), KEYS_CAPABILITY_DOC);
    }

    bundleFor(ctx: VmGlobalCapabilityContext): {
        fetch: (url: unknown, opts?: unknown) => Promise<KeysFetchResult>;
        list: () => Promise<unknown[]>;
    } {
        const run = KeyRunState.of(ctx) ?? new KeyRunState();
        return {
            fetch: (url: unknown, opts?: unknown) => {
                run.notePersonalUse('keys');
                return this.fetch(ctx, run, url, opts);
            },
            list: () => {
                run.notePersonalUse('keys');
                return this.list(ctx);
            },
        };
    }

    /**
     * Wessen Schluessel? Der Runner — nie ein fremder Dog (unterhalb READ), nie eine gescopte
     * `<user>:dog:<lineage>`-Identitaet, der Super-User nur mit lokalem KEYSTORE_SUPERUSER_OWNER.
     */
    runnerOf(ctx: VmGlobalCapabilityContext | undefined): string | null {
        if (!ctx || ctx.foreignDog) return null;
        const userId = ctx.userId;
        if (typeof userId === 'string' && userId.length > 0) return userId.includes(':dog:') ? null : userId;
        if (ctx.isSuperUser) return this.store.identityOf({ user: null, isSuperUser: true });
        return null;
    }

    /**
     * keys.list(): Aliase, last4, Domains des Runners — nie ein Wert. Ohne die Aliase der Plugin-Pakete (Policy-Fix 0.3.9):
     * Dog-Code kann sie nicht nutzen (key_reserved) und soll nicht sehen, ob jemand einen Bot oder Gemini-Key hat.
     */
    async list(ctx: VmGlobalCapabilityContext): Promise<Array<{ alias: string; last4: string; allowedDomains: string[] }>> {
        const owner = this.runnerOf(ctx);
        if (!owner || !this.store.enabled) throw new KeysFetchError('keys_unavailable');
        return (await this.store.list(owner))
            .filter((k) => !this.reservierung?.istReserviert(k.alias))
            .map((k) => ({ alias: k.alias, last4: k.last4, allowedDomains: k.allowedDomains }));
    }

    /** keys.fetch(url, opts) — Ablauf 4c.4, Schritte 1-7. */
    async fetch(ctx: VmGlobalCapabilityContext, run: KeyRunState, rawUrl: unknown, rawOpts?: unknown): Promise<KeysFetchResult> {
        const request = KeysCapability.parseRequest(rawUrl, rawOpts);
        const aliases = KeysCapability.aliasesIn(request);
        if (aliases.length === 0)
            throw new KeysFetchError('keys.fetch needs at least one {{key:<alias>}} placeholder — use fetch for calls without a key');
        // Policy-Fix (0.3.9): ein Alias, den ein Plugin-Paket deklariert, gilt nur fuer dessen Base-Dogs und Routen — vor
        // jeder Aufloesung abgewiesen, auch ueber eine Kennel-Freigabe des Besitzers.
        const reserviert = aliases.find((a) => this.reservierung?.istReserviert(a));
        if (reserviert)
            throw new KeysFetchError(`key_reserved:${reserviert} — this key belongs to a base dog plugin and is not available to dog code`);
        const host = KeysCapability.hostOhnePlatzhalter(request.url, 'keys.fetch');
        if (!this.store.enabled) throw new KeysFetchError('keys_unavailable');

        // 1.+2. Runner-Identitaet, Aliase aufloesen (Memo je Lauf). Mehrere Schluessel je Alias: der aelteste, der den
        // Ziel-Host erlaubt (KeyStoreService.findRow).
        const resolvedKeys = new Map<string, ResolvedKey>();
        for (const alias of aliases) resolvedKeys.set(alias, await this.resolve(ctx, run, alias, host));

        // 3.-7. Ziel pruefen, Quota je Key (atomar in der Datenbank), ersetzen, senden, bereinigen.
        return KeysCapability.abrufMitSchluesseln(this.store, this.network, run, request, resolvedKeys, {
            name: 'keys.fetch',
            timeoutMs: KeysCapability.timeoutMs(),
            kontingent: async () => {
                for (const { row } of resolvedKeys.values()) {
                    if (!(await this.store.consumeQuota(row))) return 'quota_exceeded';
                }
                return null;
            },
        });
    }

    /**
     * Der gemeinsame Abruf mit eingesetzten Schluesseln (keys.fetch und Base-Dog-Schluessel, Teil 6): ersetzen
     * (URL-kodiert in der URL, roh in Header-Werten und Body), nur https, Host gegen die Allowlist JEDES Schluessels (und
     * `auchErlaubtDurch`), Aufloesung gegen private Netze und gepinnt (kein DNS-Rebinding), Kontingent, keine Umleitung
     * (der Status kommt zurueck, gefolgt wird nie), Antwort ohne Set-Cookie/Authorization und ohne jeden benutzten Wert.
     * Jeder Fehlertext ist bereinigt. Mit `antwort: 'bytes'` (nur Base-Dogs) die bereinigten Bytes in `bytes`.
     */
    static async abrufMitSchluesseln(
        store: KeyStoreService,
        network: KeysNetwork,
        run: KeyRunState,
        request: KeysParsedRequest,
        resolvedKeys: ReadonlyMap<string, ResolvedKey>,
        optionen: KeysAbrufOptionen,
    ): Promise<KeysNetzAntwort> {
        const name = optionen.name;
        const substitute = (text: string, encode: boolean) =>
            text.replace(PLACEHOLDER_RX, (_m, alias: string) => {
                const resolved = resolvedKeys.get(alias);
                if (!resolved) throw new KeysFetchError(`${name}: placeholder for an alias this call does not hold`);
                return encode ? encodeURIComponent(resolved.secret) : resolved.secret;
            });
        let url: URL;
        try {
            url = new URL(substitute(request.url, true));
        } catch (err) {
            if (err instanceof KeysFetchError) throw err;
            throw new KeysFetchError(`${name}: invalid url`);
        }
        if (url.protocol !== 'https:') throw new KeysFetchError(`${name}: https only`);
        if (optionen.streng && url.port && url.port !== '443') throw new KeysFetchError(`${name}: only the standard port 443`);
        if (optionen.streng && (url.username || url.password)) throw new KeysFetchError(`${name}: no credentials in the url`);

        // Zieldomain gegen die Allowlist JEDES Keys (und die Domains des Dogs); dann die Aufloesung gegen private Netze.
        const hostname = url.hostname.toLowerCase();
        for (const { row } of resolvedKeys.values()) {
            if (!hostAllowedBy(hostname, KeyStoreService.allowedDomainsOf(row))) throw new KeysFetchError('domain_not_allowed');
        }
        if (optionen.auchErlaubtDurch && !hostAllowedBy(hostname, optionen.auchErlaubtDurch))
            throw new KeysFetchError('domain_not_allowed');

        // Hoechstens KeyRunState.MAX_PARALLEL Abrufe je Lauf; das Laufende bricht wartende und laufende ab.
        const signal = KeysCapability.signalAus(optionen.signal, run.laufEnde);
        let frei: () => void;
        try {
            frei = await run.platz(signal);
        } catch {
            throw new KeysFetchError(`${name} failed: aborted`);
        }
        try {
            let addresses: string[];
            try {
                addresses = isIP(hostname) ? [hostname] : await network.resolve(hostname);
            } catch {
                throw new KeysFetchError(`${name}: host not found`);
            }
            if (addresses.length === 0 || addresses.some((a) => isPrivateNetworkAddress(a))) throw new KeysFetchError('domain_not_allowed');

            // Kontingente (Quota je Key, Besucher-Limit), atomar in der Datenbank.
            // Ein Fehler der Datenbank geht nie mit seinem Text hinaus (er nennt Host und Port des DB-Servers).
            let kontingent: string | null;
            try {
                kontingent = await optionen.kontingent();
            } catch {
                kontingent = 'kontingent_fehler';
            }
            if (kontingent) throw new KeysFetchError(kontingent);

            // Die Werte gehoeren ab jetzt zum Scrub des Laufs.
            for (const { secret } of resolvedKeys.values()) run.remember(secret);

            // Der Aufruf — Host, Timeout, keine Umleitungen. `accept-encoding` setzt nur der Server: nur was er entpacken
            // kann, kommt am Scrub vorbei.
            const headers: Record<string, string> = {};
            for (const [headerName, value] of Object.entries(request.headers)) {
                const klein = headerName.toLowerCase();
                if (klein === 'accept-encoding' || klein === 'te') continue;
                headers[headerName] = substitute(value, false);
            }
            headers['accept-encoding'] = KEYS_ACCEPT_ENCODING;
            let response: KeysNetzAntwort;
            try {
                response = await network.send({
                    url,
                    address: addresses[0],
                    method: request.method,
                    headers,
                    body: request.body === undefined ? undefined : substitute(request.body, false),
                    timeoutMs: optionen.timeoutMs,
                    ...(signal ? { signal } : {}),
                    ...(request.antwort ? { antwort: request.antwort, maxBytes: request.maxBytes } : {}),
                });
            } catch (err) {
                // Nur eine feste Kategorie — nie der Text des Netz-Stacks: der nennt Adresse und Port (Port-Scan-Orakel) und
                // koennte Teile der Anfrage tragen.
                throw new KeysFetchError(`${name} failed: ${KeysCapability.netzFehlerArt(err, signal)}`);
            }
            // Auch fuer ein Netz, das selbst nicht prueft: eine Kodierung, die der Server nicht entpackt hat, geht nie hinaus.
            for (const [headerName, value] of Object.entries(response.headers ?? {})) {
                const klein = headerName.toLowerCase();
                const wert = String(value).trim().toLowerCase();
                if (
                    (klein === 'content-encoding' && !ENTPACKBAR.has(wert)) ||
                    (klein === 'transfer-encoding' && wert !== '' && wert !== 'chunked')
                )
                    throw new KeysFetchError(`${name} failed: unsupported_encoding`);
            }
            const bytes = request.antwort === 'bytes' ? (response.bytes ?? Buffer.from(String(response.body ?? ''), 'utf8')) : null;
            const now = new Date();
            await Promise.all([...resolvedKeys.values()].map(({ row }) => store.touch(row.id, now)));

            const outHeaders: Record<string, string> = {};
            for (const [headerName, value] of Object.entries(response.headers ?? {})) {
                if (DROPPED_RESPONSE_HEADERS.has(headerName.toLowerCase())) continue;
                outHeaders[headerName.toLowerCase()] = run.scrubText(String(value));
            }
            if (!bytes) return { status: response.status, headers: outHeaders, body: run.scrubText(String(response.body ?? '')) };
            let sauber: Buffer;
            try {
                sauber = run.scrubBytes(bytes);
            } catch {
                throw new KeysFetchError(`${name} failed: too_many_key_matches`);
            }
            // Der Ersatz ist laenger als ein kurzer Wert: auch nach dem Scrub gilt die Grenze des Aufrufs.
            if (sauber.length > (request.maxBytes ?? MAX_RESPONSE_BYTES)) throw new KeysFetchError(`${name} failed: response_too_large`);
            return { status: response.status, headers: outHeaders, body: '', bytes: sauber };
        } finally {
            frei();
        }
    }

    /** Abbruch durch den Aufrufer und durch das Laufende — eins von beiden genuegt. */
    private static signalAus(a: AbortSignal | undefined, b: AbortSignal | undefined): AbortSignal | undefined {
        // Immer ein eigenes Signal je Abruf: Warte- und Netz-Listener haengen dann daran, nicht am geteilten Laufende-Signal
        // (AbortSignal.any meldet sich bei den Quellen ohne Event-Listener an — keine Listener-Warnung bei vielen Abrufen).
        const quellen = [a, b].filter((x): x is AbortSignal => !!x);
        return quellen.length > 0 ? AbortSignal.any(quellen) : undefined;
    }

    /**
     * Wessen Freigabe gilt (8.8)? Die des Kennel-Owners — fuer jeden Runner ausser dem Super-User
     * ohne Identitaet, und fuer einen fremden Dog nur, wenn der Owner seinen Code lesen darf.
     */
    grantOwnerOf(ctx: VmGlobalCapabilityContext | undefined): string | null {
        if (!ctx || !ctx.kennelOwnerId || !ctx.kennelLineageId) return null;
        if (ctx.isSuperUser && !ctx.userId) return null;
        if (ctx.foreignDog && !ctx.foreignDog.ownerMayRead) return null;
        return ctx.kennelOwnerId;
    }

    /**
     * Einen Alias aufloesen: zuerst der Runner (seine eigenen Keys), dann ein Key, den der Kennel-Owner
     * diesem Kennel freigegeben hat — sonst der passende Fehler.
     */
    private async resolve(ctx: VmGlobalCapabilityContext, run: KeyRunState, alias: string, host: string): Promise<ResolvedKey> {
        const runner = this.runnerOf(ctx);
        const grantOwner = this.grantOwnerOf(ctx);
        const decrypted = (row: UserKeyRow | null): ResolvedKey | null => (row ? { row, secret: this.store.decrypt(row) } : null);
        if (runner) {
            const own = await run.resolveOnce(`${runner}\u0000${alias}\u0000${host}`, async () =>
                decrypted(await this.store.findRow(runner, alias, host)),
            );
            if (own) return own;
        }
        if (grantOwner) {
            const kennel = ctx.kennelLineageId as string;
            const granted = await run.resolveOnce(`grant\u0000${grantOwner}\u0000${kennel}\u0000${alias}\u0000${host}`, async () =>
                decrypted(await this.store.findGrantedRow(grantOwner, alias, kennel, host)),
            );
            if (granted) return granted;
        }
        throw new KeysFetchError(runner ? `key_not_found:${alias}` : 'keys_unavailable');
    }

    /** Die Argumente des Dogs in eine feste Form: URL-Text, Methode, String-Header, String-Body. */
    static parseRequest(rawUrl: unknown, rawOpts: unknown, name = 'keys.fetch', bytesErlaubt = false): KeysParsedRequest {
        if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 8192)
            throw new KeysFetchError(`${name}: url must be a string`);
        const opts = (rawOpts && typeof rawOpts === 'object' ? rawOpts : {}) as Record<string, unknown>;
        const method = typeof opts.method === 'string' && /^[A-Za-z]{1,16}$/.test(opts.method) ? opts.method.toUpperCase() : 'GET';
        const headers: Record<string, string> = {};
        if (opts.headers && typeof opts.headers === 'object' && !Array.isArray(opts.headers)) {
            for (const [name, value] of Object.entries(opts.headers as Record<string, unknown>)) {
                if (value === undefined || value === null) continue;
                headers[name.toLowerCase()] = String(value);
            }
        }
        let body: string | undefined;
        if (typeof opts.body === 'string') body = opts.body;
        else if (opts.body !== undefined && opts.body !== null) {
            body = JSON.stringify(opts.body);
            if (!headers['content-type']) headers['content-type'] = 'application/json';
        }
        if (body !== undefined && body.length > MAX_REQUEST_BODY) throw new KeysFetchError(`${name}: body too large`);
        return {
            url: rawUrl,
            method,
            headers,
            ...(body !== undefined ? { body } : {}),
            ...KeysCapability.antwortAus(opts, name, bytesErlaubt),
        };
    }

    /**
     * `antwort` und `maxBytes` eines Aufrufs. Sandbox-`keys.fetch` antwortet nur mit Text: beide Optionen werden dort
     * abgewiesen (keine Binaerantwort fuer fremden Dog-Code). Base-Dogs (`bytesErlaubt`): `text` oder `bytes`, `maxBytes`
     * nur mit `bytes`, 1..8 MB, Standard 5 MB.
     */
    private static antwortAus(
        opts: Record<string, unknown>,
        name: string,
        bytesErlaubt: boolean,
    ): Pick<KeysParsedRequest, 'antwort' | 'maxBytes'> {
        if (!bytesErlaubt) {
            if (opts.antwort !== undefined || opts.maxBytes !== undefined)
                throw new KeysFetchError(`${name}: no binary responses — the options antwort and maxBytes are for base dogs only`);
            return {};
        }
        const antwort = opts.antwort ?? 'text';
        if (antwort !== 'text' && antwort !== 'bytes') throw new KeysFetchError(`${name}: antwort must be 'text' or 'bytes'`);
        const maxBytes = opts.maxBytes;
        if (antwort === 'text') {
            if (maxBytes !== undefined) throw new KeysFetchError(`${name}: maxBytes only with antwort 'bytes'`);
            return {};
        }
        if (maxBytes === undefined) return { antwort, maxBytes: MAX_RESPONSE_BYTES };
        if (typeof maxBytes !== 'number' || !Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_RESPONSE_BYTES_ROH)
            throw new KeysFetchError(`${name}: maxBytes must be an integer from 1 to ${MAX_RESPONSE_BYTES_ROH}`);
        return { antwort, maxBytes };
    }

    /**
     * Die Art eines Netzfehlers ohne Adresse, Port oder Text: timeout, aborted, response_too_large, unsupported_encoding,
     * tls_error, network_error.
     */
    static netzFehlerArt(err: unknown, signal?: AbortSignal): string {
        if (signal?.aborted) return 'aborted';
        const e = err as { name?: unknown; code?: unknown; message?: unknown } | null;
        const code = typeof e?.code === 'string' ? e.code : '';
        const message = typeof e?.message === 'string' ? e.message : '';
        if (e?.name === 'AbortError' || code === 'ETIMEDOUT' || /^timeout after \d+ ms$/.test(message)) return 'timeout';
        if (/^response larger than \d+ bytes$/.test(message)) return 'response_too_large';
        if (message === 'unsupported_encoding') return message;
        if (/^(ERR_TLS_|ERR_SSL_|CERT_|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED)/.test(code)) return 'tls_error';
        return 'network_error';
    }

    /** Wie oft ein Platzhalter (gleich welcher Alias) in URL, Kopfzeilen-Werten und Body steht. */
    static platzhalterAnzahl(request: KeysParsedRequest): number {
        let n = 0;
        for (const text of [request.url, ...Object.values(request.headers), request.body ?? ''])
            n += [...text.matchAll(PLACEHOLDER_RX)].length;
        return n;
    }

    static aliasesIn(request: KeysParsedRequest): string[] {
        const found = new Set<string>();
        for (const text of [request.url, ...Object.values(request.headers), request.body ?? '']) {
            for (const m of text.matchAll(PLACEHOLDER_RX)) found.add(m[1]);
        }
        return [...found];
    }

    /**
     * Ein Platzhalter im Host-Teil wuerde den Wert in DNS-Anfragen tragen — verboten. Liefert den Ziel-Host (ohne Wert),
     * nach dem die Aufloesung unter mehreren Schluesseln waehlt.
     */
    static hostOhnePlatzhalter(rawUrl: string, name: string): string {
        let probe: URL;
        try {
            probe = new URL(rawUrl.replace(PLACEHOLDER_RX, 'keyplaceholder'));
        } catch {
            throw new KeysFetchError(`${name}: invalid url`);
        }
        if (/keyplaceholder/.test(`${probe.username}${probe.password}${probe.host}`)) {
            throw new KeysFetchError(`${name}: {{key:…}} is not allowed in the host part of the url`);
        }
        return probe.hostname.toLowerCase();
    }

    static timeoutMs(): number {
        return Number(envFirst('SLOPDOGS_VM_TIMEOUT_MS', 'DATADOGS_VM_TIMEOUT_MS')) || 10_000;
    }
}

/**
 * Die Senke fuer `console` im Dog-Code (P4c, L7): jede Zeile wird mit dem Laufzustand ihres Dogs
 * bereinigt, bevor sie ausgegeben wird.
 */
export function scrubbingConsoleSink(
    level: 'log' | 'info' | 'warn' | 'error' | 'debug',
    line: string,
    ctx: VmGlobalCapabilityContext,
): void {
    const text = (KeyRunState.of(ctx) ?? EMPTY_RUN).scrubText(line);
    const out = console[level] ?? console.log;
    out.call(console, text);
}
