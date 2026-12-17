/**
 * Teil 7 — Kennels liefern Dateien aus (core 0.3.7, DateiErgebnis): GET/HEAD /k/<id> sendet die Datei des Leads statt JSON.
 *
 * Geprueft ueber echtes HTTP (eigener Mini-Server mit SecurityHeaders und CorsHeaders wie im Dienst):
 *   - Typ nach Positivliste (HTML/SVG nie inline), nosniff, CSP `sandbox` bleibt auf /k/, CORS/CORP, Cache-Control;
 *   - Bytes 200/206/304/416 und If-Range; Strom ohne Bereiche; Quelle mit Bereich, ETag nur aus ihrer Antwort und gehasht;
 *   - `__dateiFehler` des Leads → dessen Status; Obergrenzen (Base 25 MB, Sandbox 8 MiB → 413);
 *   - jeder Abruf ein Lauf (kein Ergebnis-Cache, auch mit resultCacheTtl), persoenlich/privat → no-store;
 *   - Schluesselwerte in Bytes, Namen und Stroemen → nie ausgeliefert;
 *   - Regression: JSON/HTML/Markdown-Kennels und ihre Swagger-Spec unveraendert; Swagger mit Datei vollstaendig;
 *   - rohe Query (Gross/Klein) fuer Base-Dogs, QueryRetriever weiter klein; Andockstelle laufErweiterungen;
 *   - Haertung nach dem Review: Datei-Laeufe mit eigener Sperre je Quelle (H1), System-Kennel-IDs gesperrt und ein fremd
 *     belegter nicht ausgeliefert (M2), Grenzen der Auslieferung je Quelle/Bytes/Leerlauf/Gesamtfrist (M3), Plugin-Antwort
 *     scheitert → 500 statt haengen (N6), Dateien eines abgebrochenen Laufs werden verworfen (N7);
 *   - zweites Review: Datei-Lauf nur aus Datei-Lead plus Query/Body, eigener Topf getrennt von `public`, 2 je Quelle; ein
 *     `?link=`-Lauf haelt keinen Platz, waehrend die Quelle haengt; `kopfAusQuelle` (Typ/Name aus der Antwort, HTML nie
 *     inline, HEAD/304 ohne Rumpf) (B2); Cache-Control je Fall (B3); Dateinamen ueber bereinigeDateiname (B5); `?version=`
 *     nur aus der eigenen Lineage (B6); fehlender Base-Dog → 404 dog_unavailable (Punkt 7);
 *   - Teil 8 (direkt ueber DateiAuslieferung.liefere, der Handler reicht die Optionen noch nicht durch): `abruf` nur bei
 *     GET 200/206, Zaehler genau einmal zu, `maxBytes` des Besitzers, Geheimnis-Pruefung in Fenstern fester Groesse.
 *
 * Kein Netz, keine Config-Aenderung: die Test-Base-Dogs liegen nur in einer Kopie der Base-Dog-Map.
 */
import http from 'http';
import type { AddressInfo } from 'net';
import { createHash, randomBytes } from 'crypto';
import express from 'express';
import {
    DATEI_MAX_BYTES,
    DateiAusgabeFehler,
    DateiErgebnis,
    Dog,
    type Anmeldung,
    type DateiQuelle,
    type IBaseDogLaufKontext,
    type IDogPlugin,
    type ILaufKontextEmpfaenger,
    type IPluginHost,
} from '@martinschmieschek/slopdogs-core';
import type { IKennelConfig } from '@martinschmieschek/slopdogs-core/runtime';
import { castGrimoire } from '@martinschmieschek/slopdogs-core/swaggrid';
import type { IStore } from '../../store/IStore';
import type { KennelController } from '../../api/KennelController';
import { KennelRunHandler, type AblageLaufKontext, type IKennelRunDeps } from '../../api/routes/KennelRunHandler';
import { KennelSwaggerHandler } from '../../api/routes/KennelSwaggerHandler';
import { PluginRouteHandler } from '../../api/routes/PluginRouteHandler';
import { SameOriginGuard } from '../../mcp/auth/sameOriginGuard';
import { RunAdmission, RunGates, SourceRunGate } from '../../server-app/runAdmission';
import { PluginRegistry } from '../../services/plugins/PluginRegistry';
import { getKennelTools } from '../../mcp/tools/kennels';
import type { ToolDeps } from '../../mcp/tools/types';
import { accessOf, type AclEntity } from '../../mcp/auth/visibility';
import { SecurityHeaders } from '../../server-app/SecurityHeaders';
import { CorsHeaders } from '../../server-app/CorsHeaders';
import { KennelCallCounter } from '../../services/KennelCallCounter';
import { KennelFingerprints } from '../../services/kennelCache/KennelFingerprint';
import { KennelResultCache } from '../../services/kennelCache/KennelResultCache';
import { KeyRunState } from '../../services/keysCapability';
import { LeadOutcome } from '../../services/LeadOutcome';
import type { BaseDogSchluessel } from '../../services/schluessel/BaseDogSchluessel';
import { toSwaggridCast } from '../../services/swaggridAdapter';
import { redactWavesForCtx } from '../../services/wavesRedaction';
import { KennelHttpCache } from '../../services/kennelCache/KennelHttpCache';
import { DateiAuslieferung, type DateiAuslieferungAuftrag } from '../../services/dateiAusgabe/DateiAuslieferung';
import type { AbrufAnmelden } from '../../services/dateien/DateiGrenzen';
import { DateiTypRegel } from '../../services/dateien/DateiTypRegel';
import type { IKennelStatsStore } from '../../store/IKennelStatsStore';
import { MemoryKennelResultStore } from './kennelResultCacheTests';
import { MiniHttp } from './miniHttp';
import { TestKennels } from './testKennels';
import type { TestResultSink } from './packageCandidates';

export interface DateiAusgabeTestDeps {
    nodesStore: IStore;
    kennelsController: KennelController;
    baseDogsMap: IKennelRunDeps['baseDogsMap'];
    toolDepsFor: (handler: KennelRunHandler) => ToolDeps;
}

/** 1000 Bytes, die keine Datei-Signatur sind und sich wiederholen (fuer Bereiche). */
const BILD = Uint8Array.from({ length: 1000 }, (_, i) => i % 251);
/** Eine Drive-artige ID: darf in keiner Kopfzeile stehen. */
const DRIVE_ID = '1AbCdEfGhIjKlMnOpQrStUvWxYz';
const QUELLE_DATEN = Uint8Array.from({ length: 100 }, (_, i) => i);

/** Liest Eingaben roh (Gross/Klein wie gesendet) aus dem Lauf-Kontext. */
abstract class DaDog extends Dog<unknown> implements ILaufKontextEmpfaenger {
    protected kontext: IBaseDogLaufKontext | null = null;
    get required() {
        return [];
    }
    get optional() {
        return [];
    }
    setLaufKontext(kontext: IBaseDogLaufKontext): void {
        this.kontext = kontext;
    }
    protected roh(name: string): string | null {
        return this.kontext?.rohParameter?.(name) ?? null;
    }
    /** `?warte=<ms>` (hoechstens 2 s): der Lauf dauert so lange — fuer Gleichzeitigkeit in der Zulassung (H1). */
    protected async warte(): Promise<void> {
        const ms = Math.min(2_000, Number(this.roh('warte') ?? 0) || 0);
        if (ms > 0) await new Promise((r) => setTimeout(r, ms));
    }
}

/** Bytes; Typ, Name und ETag aus der Query. `modus=riesig`: ueber DATEI_MAX_BYTES (core wirft zu_gross 413). */
class DaBytesDog extends DaDog {
    static readonly ausgabe = {
        art: 'datei',
        typen: ['image/png', 'text/*'],
        bereiche: true,
        eingaben: [{ name: 'datei', beschreibung: 'Die Datei-ID', muster: '^[A-Za-z0-9_-]{22}$', beispiel: 'AbCdEfGhIjKlMnOpQrStUv' }],
    };
    get name(): string {
        return 'DaBytesDog';
    }
    protected yieldCollectorFactory = async (): Promise<unknown> => {
        await this.warte();
        if (this.roh('modus') === 'gross') {
            // 16 MiB: mehr, als Socket-Puffer schlucken — ein Leser, der nicht liest, haelt die Auslieferung offen (M3).
            return {
                art: 'datei',
                name: 'gross.bin',
                mimeType: 'application/octet-stream',
                inhalt: new Uint8Array(16 * 1024 * 1024).fill(7),
            };
        }
        if (this.roh('modus') === 'riesig') {
            return { art: 'datei', name: 'riesig.bin', mimeType: 'application/octet-stream', inhalt: new Uint8Array(DATEI_MAX_BYTES + 1) };
        }
        const etag = this.roh('etag');
        return {
            art: 'datei',
            name: this.roh('name') ?? 'bild.png',
            mimeType: this.roh('typ') ?? 'image/png',
            ...(etag ? { etag: `"${etag}"` } : {}),
            inhalt: BILD,
        };
    };
}

/** Ein Strom aus drei Teilen; merkt sich, wenn er abgebrochen wurde. */
class DaStromDog extends DaDog {
    static abgebrochen = 0;
    get name(): string {
        return 'DaStromDog';
    }
    protected yieldCollectorFactory = async (): Promise<unknown> => {
        const teile = ['eins-', 'zwei-', 'drei'];
        const strom = new ReadableStream<Uint8Array>({
            pull(c) {
                const t = teile.shift();
                if (t === undefined) c.close();
                else c.enqueue(new TextEncoder().encode(t));
            },
            cancel() {
                DaStromDog.abgebrochen++;
            },
        });
        return { art: 'datei', name: 'strom.txt', mimeType: 'text/plain', etag: '"strom-v1"', inhalt: strom };
    };
}

/** Eine Quelle (100 Bytes) mit Bereichen; Verhalten je `modus`. Merkt sich jeden Abruf und jedes Verwerfen. */
class DaQuelleDog extends DaDog {
    static readonly ausgabe = {
        art: 'datei',
        typen: ['image/png', 'image/svg+xml', 'video/*'],
        bereiche: true,
        eingaben: [
            { name: 'datei', beschreibung: 'Public id of the file', muster: '^[A-Za-z0-9_-]{22}$', beispiel: 'AbCdEfGhIjKlMnOpQrStUv' },
            { name: 'link', beschreibung: 'A Google Drive link', beispiel: 'https://drive.google.com/file/d/x/view' },
        ],
    };
    static abrufe: Array<string | null> = [];
    static verworfen = 0;
    get name(): string {
        return 'DaQuelleDog';
    }
    protected yieldCollectorFactory = async (): Promise<unknown> => {
        const modus = this.roh('modus') ?? 'normal';
        const etag = modus === 'ohneetag' ? null : modus === 'md5' ? '"0123456789abcdef0123456789abcdef"' : `"v7-${DRIVE_ID}"`;
        const quelle: DateiQuelle = {
            lade: async (range) => {
                DaQuelleDog.abrufe.push(range);
                const kopf: Record<string, string> = etag ? { etag } : {};
                if (modus === 'wirft404') throw new DateiAusgabeFehler('nicht_gefunden', 'Datei weg', 404);
                if (modus === 'wirft') throw new Error(`intern ${DRIVE_ID}`);
                if (modus === 'gross')
                    return new Response(QUELLE_DATEN, { status: 200, headers: { ...kopf, 'content-length': String(DATEI_MAX_BYTES + 1) } });
                if (modus === 'kaputt' && range) return new Response(QUELLE_DATEN.slice(0, 10), { status: 206, headers: kopf });
                const m = range && modus !== 'ignoriert' ? /^bytes=(\d*)-(\d*)$/.exec(range) : null;
                if (m) {
                    const start = m[1] === '' ? 100 - Number(m[2]) : Number(m[1]);
                    const ende = m[1] === '' || m[2] === '' ? 99 : Math.min(99, Number(m[2]));
                    return new Response(QUELLE_DATEN.slice(start, ende + 1), {
                        status: 206,
                        headers: { ...kopf, 'content-range': `bytes ${start}-${ende}/100`, 'content-length': String(ende - start + 1) },
                    });
                }
                return new Response(QUELLE_DATEN, { status: 200, headers: { ...kopf, 'content-length': '100' } });
            },
            verwerfe: () => {
                DaQuelleDog.verworfen++;
            },
        };
        return { art: 'datei', name: 'daten.png', mimeType: 'image/png', groesse: modus === 'normal' ? 100 : null, inhalt: quelle };
    };
}

/** Scheitert mit einem DateiAusgabeFehler (echt, nachgebaut, mit unerlaubtem Status). */
class DaFehlerDog extends DaDog {
    get name(): string {
        return 'DaFehlerDog';
    }
    protected yieldCollectorFactory = async (): Promise<unknown> => {
        const modus = this.roh('modus');
        if (modus === 'nachgebaut')
            throw Object.assign(new Error('gleich wieder'), { name: 'DateiAusgabeFehler', code: 'nicht_oeffentlich', status: 503 });
        if (modus === 'falsch') throw Object.assign(new Error('teekanne'), { name: 'DateiAusgabeFehler', code: 'tee', status: 418 });
        throw new DateiAusgabeFehler('nicht_gefunden', 'Unbekannte Datei', 404);
    };
}

/** Meldet rohe Query-Werte als JSON. */
class DaRohDog extends DaDog {
    get name(): string {
        return 'DaRohDog';
    }
    protected yieldCollectorFactory = async (): Promise<unknown> => {
        await this.warte();
        return this.rohWerte();
    };
    private rohWerte = (): unknown => ({
        wert: this.roh('wert'),
        wertGross: this.roh('Wert'),
        liste: this.roh('liste'),
        vorgabe: this.roh('vorgabe'),
    });
}

/** Fragt Freigabe und Ablage (Andockstelle) — eine Ablage macht den Lauf persoenlich. */
class DaAblageDog extends DaDog {
    static readonly anmeldung: readonly Anmeldung[] = [{ art: 'google', rechte: ['drive.file'], wozu: 'Test-Ablage' }];
    static gelegt = 0;
    get name(): string {
        return 'DaAblageDog';
    }
    protected yieldCollectorFactory = async (): Promise<unknown> => {
        const freigabe = (await this.kontext?.freigabe?.('Pub1AbC')) ?? null;
        const ablage = (await this.kontext?.ablage?.()) ?? null;
        if (ablage) {
            await ablage.lege({ name: 'x.txt', mimeType: 'text/plain', inhalt: 'x' });
            DaAblageDog.gelegt++;
        }
        return {
            art: 'datei',
            name: freigabe ? freigabe.name : 'ohne.txt',
            mimeType: 'text/plain',
            inhalt: ablage ? 'mit ablage' : 'ohne ablage',
        };
    };
}

/** Benutzt einen Schluessel (der Lauf merkt sich seinen Wert) und liefert ihn je `modus` in der Datei. */
class DaGeheimDog extends DaDog {
    static readonly anmeldung: readonly Anmeldung[] = [{ art: 'apiKey', alias: 'dageheim', domains: ['geheim.test'], wozu: 'Test' }];
    static wert = '';
    get name(): string {
        return 'DaGeheimDog';
    }
    protected yieldCollectorFactory = async (): Promise<unknown> => {
        const s = await this.kontext?.schluessel?.('dageheim');
        if (!s) throw new Error('kein schluessel');
        const g = DaGeheimDog.wert;
        const modus = this.roh('modus');
        const enc = new TextEncoder();
        if (modus === 'strom') {
            const teile = ['A'.repeat(1000) + g.slice(0, 6), g.slice(6) + 'B'.repeat(1000)];
            const strom = new ReadableStream<Uint8Array>({
                pull(c) {
                    const t = teile.shift();
                    if (t === undefined) c.close();
                    else c.enqueue(enc.encode(t));
                },
            });
            return { art: 'datei', name: 'geheim.txt', mimeType: 'text/plain', inhalt: strom };
        }
        if (modus === 'stromsauber') {
            const teile = ['sauber-', 'und-', 'gut'];
            const strom = new ReadableStream<Uint8Array>({
                pull(c) {
                    const t = teile.shift();
                    if (t === undefined) c.close();
                    else c.enqueue(enc.encode(t));
                },
            });
            return { art: 'datei', name: 'sauber.txt', mimeType: 'text/plain', inhalt: strom };
        }
        if (modus === 'name') return { art: 'datei', name: `x-${g}.txt`, mimeType: 'text/plain', inhalt: 'harmlos' };
        if (modus === 'sauber') return { art: 'datei', name: 'sauber.txt', mimeType: 'text/plain', inhalt: 'harmlos' };
        if (modus === 'base64')
            return { art: 'datei', name: 'b.txt', mimeType: 'text/plain', inhalt: `vorher ${Buffer.from(g).toString('base64')} nachher` };
        return { art: 'datei', name: 'geheim.bin', mimeType: 'application/octet-stream', inhalt: enc.encode(`vorher ${g} nachher`) };
    };
}

/** Ein Strom, der nach dem ersten Stueck haengt, bis `loese()` — eine Auslieferung, die laeuft (M3). */
class DaHaengeDog extends DaDog {
    private static freigabe: (() => void) | null = null;
    private static haengt: Promise<void> = Promise.resolve();
    /** Ab jetzt haengt jeder neue Strom, bis loese(). */
    static halte(): void {
        DaHaengeDog.haengt = new Promise<void>((r) => (DaHaengeDog.freigabe = r));
    }
    static loese(): void {
        DaHaengeDog.freigabe?.();
        DaHaengeDog.freigabe = null;
    }
    get name(): string {
        return 'DaHaengeDog';
    }
    protected yieldCollectorFactory = async (): Promise<unknown> => {
        const haengt = DaHaengeDog.haengt;
        let erst = true;
        const strom = new ReadableStream<Uint8Array>({
            pull: async (c) => {
                if (erst) {
                    erst = false;
                    c.enqueue(new TextEncoder().encode('anfang-'));
                    return;
                }
                await haengt;
                try {
                    c.close();
                } catch {
                    // schon abgebrochen
                }
            },
        });
        return { art: 'datei', name: 'haengt.txt', mimeType: 'text/plain', inhalt: strom };
    };
}

/** Wird bereit, sobald ein Dog erschoepft ist — und wirft dann: der Lauf scheitert nach der Datei des Leads (N7). */
class DaWerferDog extends DaDog {
    get name(): string {
        return 'DaWerferDog';
    }
    override isReady(season: Parameters<Dog<unknown>['isReady']>[0]): boolean {
        if ((season?.exhausted?.length ?? 0) > 0) throw new Error('Lauf bricht ab (Test)');
        return false;
    }
    protected yieldCollectorFactory = async (): Promise<unknown> => 'nie';
}

/**
 * Wie der Link-Weg von dogs-drive 0.3.0 (B2): der Lauf laedt nichts, die Quelle ruft erst beim Ausliefern das Fake-Google
 * (`?link=<pfad>`), Typ und Name kommen mit dessen Antwort (`kopfAusQuelle`).
 */
class DaLinkDog extends DaDog {
    static readonly ausgabe = {
        art: 'datei',
        typen: [],
        bereiche: true,
        eingaben: [{ name: 'link', beschreibung: 'Pfad beim Fake-Google' }],
    };
    /** Basis-Adresse des Fake-Google (setzt der Test). */
    static basis = '';
    get name(): string {
        return 'DaLinkDog';
    }
    protected yieldCollectorFactory = async (): Promise<unknown> => {
        const ziel = `${DaLinkDog.basis}/${encodeURIComponent(this.roh('link') ?? 'png')}`;
        const quelle: DateiQuelle = {
            lade: (range, signal) => fetch(ziel, { headers: range ? { range } : {}, signal }),
        };
        return { art: 'datei', name: 'datei', mimeType: 'application/octet-stream', kopfAusQuelle: true, inhalt: quelle };
    };
}

/** Ein Name mit einem Emoji als 255. Codepoint — dahinter mehr (wird gekuerzt). */
const NAME_EMOJI_255 = `${'a'.repeat(254)}\u{1F600}zzz`;
/** Die UTF-8-Bytes von U+202E (RIGHT-TO-LEFT OVERRIDE), wie eine Kopfzeile sie roh (latin1) traegt. */
const RLO_ROH = 'â\u0080®';

/**
 * Ein Fake-Google ueber echtes HTTP: liefert je Pfad eine Antwort, wie sie der oeffentliche Drive-Weg geben kann. `haengt`
 * schickt nie einen Kopf, `lang` und `gross` schicken den Kopf und ein erstes Stueck und dann nichts mehr — bis `loese()`.
 * Zaehlt, welche Abrufe vor ihrem Ende abgebrochen wurden (HEAD/304 lesen den Rumpf nicht).
 */
class FakeGoogle {
    readonly angefragt: string[] = [];
    abgebrochen = 0;
    private readonly wartende: http.ServerResponse[] = [];

    private constructor(
        private readonly server: http.Server,
        readonly basis: string,
    ) {}

    static async start(): Promise<FakeGoogle> {
        let fake: FakeGoogle | null = null;
        const server = http.createServer((req, res) => fake?.antworte(req, res));
        await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
        fake = new FakeGoogle(server, `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
        return fake;
    }

    wieOft(pfad: string): number {
        return this.angefragt.filter((p) => p === pfad).length;
    }

    private antworte(req: http.IncomingMessage, res: http.ServerResponse): void {
        const pfad = decodeURIComponent(String(req.url ?? '/').slice(1));
        this.angefragt.push(pfad);
        res.on('close', () => {
            if (!res.writableFinished) this.abgebrochen++;
        });
        const daten = Buffer.from(QUELLE_DATEN);
        switch (pfad) {
            case 'haengt':
                this.wartende.push(res);
                return;
            case 'png': {
                const kopf = {
                    'content-type': 'image/png',
                    'content-disposition': 'attachment; filename="foto.png"',
                    etag: '"g-png-1"',
                    'accept-ranges': 'bytes',
                };
                const m = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ''));
                if (m) {
                    const [a, b] = [Number(m[1]), Math.min(99, Number(m[2]))];
                    res.writeHead(206, { ...kopf, 'content-range': `bytes ${a}-${b}/100`, 'content-length': String(b - a + 1) });
                    res.end(daten.subarray(a, b + 1));
                    return;
                }
                res.writeHead(200, { ...kopf, 'content-length': '100' });
                res.end(daten);
                return;
            }
            case 'html':
                res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-disposition': 'inline; filename="seite.html"' });
                res.end('<html><script>alert(1)</script></html>');
                return;
            case 'svg':
                res.writeHead(200, { 'content-type': 'image/svg+xml' });
                res.end('<svg onload="alert(1)"/>');
                return;
            case 'rlo':
                res.writeHead(200, {
                    'content-type': 'text/plain',
                    'content-disposition': `attachment; filename="abc${RLO_ROH}gpj.exe"; filename*=UTF-8''abc%E2%80%AEgpj.exe`,
                });
                res.end('rlo');
                return;
            case 'rlo-ascii':
                res.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': `attachment; filename="abc${RLO_ROH}gpj.exe"` });
                res.end('rlo');
                return;
            case 'emoji':
                res.writeHead(200, {
                    'content-type': 'image/png',
                    'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(NAME_EMOJI_255)}`,
                });
                res.end(daten);
                return;
            case 'ohne':
                res.writeHead(200, { 'content-length': '3' });
                res.end('abc');
                return;
            case 'gross':
                res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(DATEI_MAX_BYTES + 1) });
                res.write(Buffer.alloc(1024));
                this.wartende.push(res);
                return;
            case 'lang':
                res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': '1000000', etag: '"g-lang-1"' });
                res.write(Buffer.alloc(1000));
                this.wartende.push(res);
                return;
            default:
                res.writeHead(404);
                res.end();
        }
    }

    /** Alle haengenden Antworten beenden (abbrechen). */
    loese(): void {
        for (const res of this.wartende.splice(0)) res.destroy();
    }

    close(): Promise<void> {
        this.loese();
        return new Promise((ok) => this.server.close(() => ok()));
    }
}

interface Antwort {
    status: number;
    headers: http.IncomingHttpHeaders;
    body: Buffer;
    /** Die Verbindung brach ab (kein vollstaendiger Rumpf). */
    abgebrochen: boolean;
}

/** Ein Mini-Server mit den Kopfzeilen-Middlewares des Dienstes; liest Rumpfe binaer. */
class Netz {
    private constructor(
        private readonly server: http.Server,
        private readonly port: number,
    ) {}

    static async start(app: express.Application): Promise<Netz> {
        const server = await new Promise<http.Server>((resolve, reject) => {
            const s = app.listen(0, '127.0.0.1', () => resolve(s));
            s.once('error', reject);
        });
        return new Netz(server, (server.address() as AddressInfo).port);
    }

    anfrage(method: string, path: string, headers: Record<string, string> = {}): Promise<Antwort> {
        return new Promise((resolve) => {
            const req = http.request({ host: '127.0.0.1', port: this.port, method, path, headers, agent: false }, (res) => {
                const teile: Buffer[] = [];
                res.on('data', (c: Buffer) => teile.push(c));
                res.on('end', () =>
                    resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(teile), abgebrochen: !res.complete }),
                );
                res.on('error', () =>
                    resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(teile), abgebrochen: true }),
                );
            });
            req.on('error', () => resolve({ status: 0, headers: {}, body: Buffer.alloc(0), abgebrochen: true }));
            req.end();
        });
    }

    /** POST mit rohem Rumpf (fuer Plugin-Routen, die ihn nicht lesen). */
    sende(path: string, rumpf: Buffer, headers: Record<string, string> = {}): Promise<Antwort> {
        return new Promise((resolve) => {
            const req = http.request(
                {
                    host: '127.0.0.1',
                    port: this.port,
                    method: 'POST',
                    path,
                    headers: { 'content-type': 'application/octet-stream', 'content-length': String(rumpf.byteLength), ...headers },
                    agent: false,
                },
                (res) => {
                    const teile: Buffer[] = [];
                    res.on('data', (c: Buffer) => teile.push(c));
                    res.on('end', () =>
                        resolve({
                            status: res.statusCode ?? 0,
                            headers: res.headers,
                            body: Buffer.concat(teile),
                            abgebrochen: !res.complete,
                        }),
                    );
                    res.on('error', () =>
                        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(teile), abgebrochen: true }),
                    );
                },
            );
            req.on('error', () => resolve({ status: 0, headers: {}, body: Buffer.alloc(0), abgebrochen: true }));
            req.end(rumpf);
        });
    }

    /**
     * Eine Anfrage, deren Antwort nach den Kopfzeilen nicht gelesen wird (pausiert) — ein langsamer Leser. `geschlossen`
     * loest, sobald die Verbindung zu ist (der Server hat abgebrochen oder `zu()`).
     */
    haltend(path: string, headers: Record<string, string> = {}): Promise<{ status: number; zu: () => void; geschlossen: Promise<void> }> {
        return new Promise((resolve, reject) => {
            const req = http.request({ host: '127.0.0.1', port: this.port, method: 'GET', path, headers, agent: false }, (res) => {
                res.pause();
                const geschlossen = new Promise<void>((r) => {
                    res.socket.once('close', () => r());
                    if (res.socket.destroyed) r();
                });
                resolve({ status: res.statusCode ?? 0, zu: () => req.destroy(), geschlossen });
            });
            req.on('error', (err) => reject(err));
            req.end();
        });
    }

    close(): Promise<void> {
        return new Promise((resolve) => this.server.close(() => resolve()));
    }
}

/** Ein Spion fuer `abruf` (Teil 8): merkt sich jede Anmeldung, die gezaehlten Bytes und jedes Schliessen (roh, ungeschuetzt). */
class AbrufSpion {
    readonly anmeldungen: Array<{ erwartet: number | null; beiNull: boolean }> = [];
    gezaehlt = 0;
    geschlossen = 0;

    constructor(private readonly voll = false) {}

    readonly abruf: AbrufAnmelden = async (erwartet, beiNull) => {
        this.anmeldungen.push({ erwartet, beiNull });
        if (this.voll) return null;
        return {
            zaehle: (n: number) => {
                this.gezaehlt += n;
            },
            schliesse: async () => {
                this.geschlossen++;
            },
        };
    };
}

/** Was der Direkt-Server (Teil 8) je Anfrage ausliefert: eine frische Datei und die neuen Optionen des Auftrags. */
interface DirektFall {
    datei: () => DateiErgebnis;
    optionen?: Partial<Pick<DateiAuslieferungAuftrag, 'abruf' | 'maxBytes' | 'geheimnisse' | 'geheim'>>;
}

/** Ein Strom aus festen Teilen (Base-Dog-Art); zaehlt, wie oft er abgebrochen wurde. */
function teileStrom(teile: Uint8Array[], abbruch: { n: number } = { n: 0 }): ReadableStream<Uint8Array> {
    const rest = [...teile];
    return new ReadableStream<Uint8Array>({
        pull(c) {
            const t = rest.shift();
            if (t === undefined) c.close();
            else c.enqueue(t);
        },
        cancel() {
            abbruch.n++;
        },
    });
}

export class DateiAusgabeTests {
    static readonly PREFIX = 'startup-da-';
    static readonly OWNER = 'DA-OWNER';
    static readonly K_BYTES = 'startup-da-bytes';
    static readonly K_STROM = 'startup-da-strom';
    static readonly K_QUELLE = 'startup-da-quelle';
    static readonly K_FEHLER = 'startup-da-fehler';
    static readonly K_ROH = 'startup-da-roh';
    static readonly K_QR = 'startup-da-queryretriever';
    static readonly K_ABLAGE = 'startup-da-ablage';
    static readonly K_GEHEIM = 'startup-da-geheim';
    static readonly K_PRIVAT = 'startup-da-privat';
    static readonly K_S_BYTES = 'startup-da-s-bytes';
    static readonly K_S_HTML = 'startup-da-s-html';
    static readonly K_S_SVG = 'startup-da-s-svg';
    static readonly K_S_GROSS = 'startup-da-s-gross';
    static readonly K_S_TTL = 'startup-da-s-ttl';
    static readonly K_R_JSON = 'startup-da-r-json';
    static readonly K_R_HTML = 'startup-da-r-html';
    static readonly K_R_MD = 'startup-da-r-md';
    static readonly K_HAENGT = 'startup-da-haengt';
    static readonly K_ABBRUCH = 'startup-da-abbruch';
    static readonly K_MIT_SANDBOX = 'startup-da-mit-sandbox';
    /** IDs, die der Test als System-Kennel-IDs sperrt (M2): einer mit Besitzer, einer ohne (System). */
    static readonly K_SYS_FREMD = 'startup-da-sys-fremd';
    static readonly K_SYS_FREI = 'startup-da-sys-frei';
    /** B2: Datei-Lead mit QueryRetriever und BodyRetriever (Datei-Lauf) bzw. mit einem weiteren Base-Dog (normaler Lauf). */
    static readonly K_BEGLEIT = 'startup-da-begleit';
    static readonly K_PLUS = 'startup-da-plus';
    /** B2: Link-Weg mit `kopfAusQuelle` gegen das Fake-Google. */
    static readonly K_LINK = 'startup-da-link';
    /** B3: Sandbox-Datei mit jsonStore. */
    static readonly K_S_JSON = 'startup-da-s-json';
    /** Punkt 7: Lead-Base-Dog fehlt; bzw. ein fehlender Base-Dog neben einem Lead, der nie bereit wird. */
    static readonly K_FEHLT = 'startup-da-fehlt';
    static readonly K_FEHLT_NEBEN = 'startup-da-fehlt-neben';
    private static readonly ALLE = [
        DateiAusgabeTests.K_BYTES,
        DateiAusgabeTests.K_STROM,
        DateiAusgabeTests.K_QUELLE,
        DateiAusgabeTests.K_FEHLER,
        DateiAusgabeTests.K_ROH,
        DateiAusgabeTests.K_QR,
        DateiAusgabeTests.K_ABLAGE,
        DateiAusgabeTests.K_GEHEIM,
        DateiAusgabeTests.K_PRIVAT,
        DateiAusgabeTests.K_S_BYTES,
        DateiAusgabeTests.K_S_HTML,
        DateiAusgabeTests.K_S_SVG,
        DateiAusgabeTests.K_S_GROSS,
        DateiAusgabeTests.K_S_TTL,
        DateiAusgabeTests.K_R_JSON,
        DateiAusgabeTests.K_R_HTML,
        DateiAusgabeTests.K_R_MD,
        DateiAusgabeTests.K_HAENGT,
        DateiAusgabeTests.K_ABBRUCH,
        DateiAusgabeTests.K_MIT_SANDBOX,
        DateiAusgabeTests.K_SYS_FREMD,
        DateiAusgabeTests.K_SYS_FREI,
        DateiAusgabeTests.K_BEGLEIT,
        DateiAusgabeTests.K_PLUS,
        DateiAusgabeTests.K_LINK,
        DateiAusgabeTests.K_S_JSON,
        DateiAusgabeTests.K_FEHLT,
        DateiAusgabeTests.K_FEHLT_NEBEN,
    ];
    private static readonly NO_STATS = {
        incrementKennelCalls: async () => {},
        readKennelCallAggregates: async () => [],
        deleteKennelStats: async () => {},
    } as unknown as IKennelStatsStore;

    private readonly baseDogs: IKennelRunDeps['baseDogsMap'];
    private readonly store = new MemoryKennelResultStore();
    private readonly ablageKontexte: AblageLaufKontext[] = [];
    private readonly freigabeNutzer: Array<string | null> = [];
    private handler!: KennelRunHandler;
    private cache!: KennelResultCache;
    private netz!: Netz;
    private google!: FakeGoogle;
    private laeufe = 0;

    constructor(
        private readonly addResult: TestResultSink,
        private readonly deps: DateiAusgabeTestDeps,
    ) {
        this.baseDogs = new Map(deps.baseDogsMap);
        for (const cls of [
            DaBytesDog,
            DaStromDog,
            DaQuelleDog,
            DaFehlerDog,
            DaRohDog,
            DaAblageDog,
            DaGeheimDog,
            DaHaengeDog,
            DaWerferDog,
            DaLinkDog,
        ]) {
            this.baseDogs.set(cls.name, cls as unknown as IKennelRunDeps['baseDogsMap'] extends Map<string, infer K> ? K : never);
        }
        DaGeheimDog.wert = `dageheim-${randomBytes(12).toString('hex')}`;
    }

    async run(): Promise<void> {
        const kennels = new TestKennels(this.deps.nodesStore, this.deps.kennelsController);
        try {
            await kennels.removeLeftovers(DateiAusgabeTests.ALLE);
            await this.anlegen(kennels);
            this.handler = this.baueHandler();
            this.netz = await Netz.start(this.baueApp());
            this.google = await FakeGoogle.start();
            DaLinkDog.basis = this.google.basis;
        } catch (error) {
            this.addResult('Datei-Ausgabe: Kennels und Mini-Server angelegt', false, String(error));
            await kennels.cleanup();
            return;
        }
        try {
            await this.check('Datei-Ausgabe: Typ nach Positivliste (HTML/SVG nie inline), nosniff, CSP sandbox bleibt, CORS/CORP', () =>
                this.typFall(),
            );
            await this.check('Datei-Ausgabe: Bytes 200/206/304/416, If-Range, ETag = Hash der Bytes bzw. gehashter Dog-ETag', () =>
                this.bytesFall(),
            );
            await this.check('Datei-Ausgabe: Strom 200 ohne Bereiche, Abbruch bei 304 und auf /execute', () => this.stromFall());
            await this.check('Datei-Ausgabe: Quelle mit Range/206, If-Range, ETag nur aus der Quelle und gehasht, Fehlerstatus', () =>
                this.quelleFall(),
            );
            await this.check('Datei-Ausgabe: HEAD laeuft nur bei deklarierter Ausgabe (zaehlt), Sandbox-HEAD ohne Lauf', () =>
                this.headFall(),
            );
            await this.check('Datei-Ausgabe: __dateiFehler des Leads gibt dessen Status (404/503), unerlaubter Status 502', () =>
                this.fehlerFall(),
            );
            await this.check('Datei-Ausgabe: Obergrenzen Base 25 MB und Sandbox 8 MiB → 413', () => this.grenzenFall());
            await this.check('Datei-Ausgabe: jeder Abruf ein Lauf, kein Ergebnis-Cache (auch mit resultCacheTtl), Herabstufung', () =>
                this.cacheFall(),
            );
            await this.check(
                'Datei-Ausgabe: persoenlicher Lauf und privater Kennel → private, no-store; Andockstelle laufErweiterungen',
                () => this.persoenlichFall(),
            );
            await this.check('Datei-Ausgabe: Schluesselwert in Bytes, Base64, Namen oder Strom → nie ausgeliefert', () =>
                this.geheimFall(),
            );
            await this.check('Datei-Ausgabe: Regression JSON/HTML/Markdown-Kennels unveraendert (Kopfzeilen, Rumpf)', () =>
                this.regressionFall(),
            );
            await this.check(
                'Datei-Ausgabe: Swagger ohne Datei byte-gleich, mit Datei vollstaendig (Deklaration ohne Lauf, Sandbox-Lauf)',
                () => this.swaggerFall(),
            );
            await this.check('Datei-Ausgabe: rohe Query mit Gross/Klein fuer Base-Dogs, QueryRetriever weiter klein', () => this.rohFall());
            await this.check('Datei-Ausgabe: MCP execute_kennel nur Sicht + Adresse, scrubValue mit DateiErgebnis wirft nicht', () =>
                this.mcpFall(),
            );
            await this.check(
                'Datei-Ausgabe H1: 6 gleichzeitige Bild-Abrufe einer Quelle gehen durch, jeder zaehlt; normaler Kennel bleibt bei 2',
                () => this.zulassungFall(),
            );
            await this.check('Datei-Ausgabe M3: Auslieferungen je Quelle begrenzt (429), andere Quelle frei', () => this.jeQuelleFall());
            await this.check('Datei-Ausgabe M3: Bytes in Auslieferung im Prozess begrenzt (503), danach wieder frei', () =>
                this.byteGrenzeFall(),
            );
            await this.check('Datei-Ausgabe M3: Leerlauf bricht Bytes ab, Gesamtfrist bricht einen Strom ab', () => this.leerlaufFall());
            await this.check('Datei-Ausgabe N7: Lauf scheitert nach der Datei des Leads → Quelle verworfen', () => this.abbruchFall());
            await this.check('Datei-Ausgabe M2: System-Kennel-ID gesperrt (ohne Gross/Klein), fremd belegt → /k/ 503, System → 200', () =>
                this.systemIdFall(),
            );
            await this.check('Datei-Ausgabe N6: Plugin-Antwort mit kaputter Kopfzeile oder BigInt → 500 statt haengen', () =>
                this.pluginFehlerFall(),
            );
            await this.check(
                'Datei-Ausgabe B2: Datei-Lauf nur Lead + Query/Body; eigener Topf getrennt von public (beide Richtungen)',
                () => this.dateiTopfFall(),
            );
            await this.check('Datei-Ausgabe B2: hoechstens 2 Datei-Laeufe je Quelle gleichzeitig, normale Sperre unberuehrt', () =>
                this.dateiJeQuelleFall(),
            );
            await this.check('Datei-Ausgabe B2: ?link=-Lauf haelt keinen Platz, waehrend die Quelle (Google) haengt', () =>
                this.linkHaengtFall(),
            );
            await this.check(
                'Datei-Ausgabe B2: kopfAusQuelle — Typ/Name aus der Antwort, HTML/SVG nie inline, 25 MB, HEAD/304 ohne Rumpf',
                () => this.kopfAusQuelleFall(),
            );
            await this.check('Datei-Ausgabe B3: Cache-Control public nur anonym und unpersoenlich, sonst private, no-store', () =>
                this.cacheControlFall(),
            );
            await this.check('Datei-Ausgabe B5: Dateinamen ueber bereinigeDateiname (Emoji an 255, U+202E, einsame Surrogate)', () =>
                this.dateinameFall(),
            );
            await this.check('Datei-Ausgabe B6: ?version= nur aus der Lineage der Pfad-ID, sonst 404 (/k/, HEAD, execute, Spec)', () =>
                this.versionFall(),
            );
            await this.check('Datei-Ausgabe Punkt 7: fehlender Base-Dog → 404 dog_unavailable statt 500, ohne Lauf', () =>
                this.dogFehltFall(),
            );
            await this.check(
                'Datei-Ausgabe Teil 8: abruf genau bei GET 200/206 (Laenge, ab Byte 0 oder halbe Datei), nie bei HEAD/304/416; voll → 429 tageslimit_besitzer',
                () => this.abrufFall(),
            );
            await this.check(
                'Datei-Ausgabe Teil 8: Zaehler bekommt genau die geschriebenen Bytes und schliesst einmal, auch bei Abbruch im Strom',
                () => this.zaehlerFall(),
            );
            await this.check('Datei-Ausgabe Teil 8: maxBytes des Besitzers — bekannte Laenge 413, unbekannte Laenge Abbruch', () =>
                this.maxBytesFall(),
            );
            await this.check(
                'Datei-Ausgabe Teil 8: Geheimnis ueber Stueck- und Blockgrenzen gefunden, nur Fenster fester Groesse, Strom unverfaelscht',
                () => this.geheimFensterFall(),
            );
        } finally {
            DateiAuslieferung.setzeGrenzen();
            DaHaengeDog.loese();
            this.deps.kennelsController.reserviereSystemIds([]);
            await this.netz.close().catch(() => undefined);
            await this.google?.close().catch(() => undefined);
            for (const id of DateiAusgabeTests.ALLE) await this.store.deleteLineage(id).catch(() => 0);
            await kennels.cleanup();
        }
    }

    private async check(name: string, fall: () => Promise<void>): Promise<void> {
        try {
            await fall();
            this.addResult(name, true);
        } catch (error) {
            this.addResult(name, false, String(error));
        }
    }

    private static erwarte(bedingung: boolean, text: string): void {
        if (!bedingung) throw new Error(text);
    }

    // --- Aufbau ---

    private async anlegen(kennels: TestKennels): Promise<void> {
        const T = DateiAusgabeTests;
        const base = (id: string, dog: string, extra: Record<string, unknown> = {}) =>
            kennels.kennel({ id, dogIds: [`base:${dog}`], visibility: 'public', ownerId: T.OWNER, ...extra });
        await base(T.K_BYTES, 'DaBytesDog');
        await base(T.K_STROM, 'DaStromDog');
        await base(T.K_QUELLE, 'DaQuelleDog');
        await base(T.K_FEHLER, 'DaFehlerDog');
        await base(T.K_ROH, 'DaRohDog', { defaultQuery: { vorgabe: 'MiXeD' } });
        await base(T.K_QR, 'QueryRetriever');
        await base(T.K_ABLAGE, 'DaAblageDog');
        await base(T.K_GEHEIM, 'DaGeheimDog');
        await base(T.K_PRIVAT, 'DaBytesDog', { visibility: 'private' });
        await base(T.K_HAENGT, 'DaHaengeDog');
        await kennels.kennel({
            id: T.K_ABBRUCH,
            dogIds: ['base:DaQuelleDog', 'base:DaWerferDog'],
            visibility: 'public',
            ownerId: T.OWNER,
        });
        await base(T.K_SYS_FREMD, 'DaBytesDog');
        await kennels.kennel({ id: T.K_SYS_FREI, dogIds: ['base:DaBytesDog'], visibility: 'public', ownerId: null });
        const sandbox = async (id: string, code: string, extra: Record<string, unknown> = {}) => {
            const dog = await kennels.codeDog(`Da ${id}`, code);
            await kennels.kennel({ id, dogIds: [dog.lineageId], visibility: 'public', ownerId: T.OWNER, ...extra });
        };
        await sandbox(
            T.K_S_BYTES,
            "return { art: 'datei', name: 'sand.png', mimeType: 'image/png', inhalt: new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4]) };",
        );
        await sandbox(
            T.K_S_HTML,
            "return { art: 'datei', name: 'seite.html', mimeType: 'text/html', inhalt: '<script>alert(1)</script>' };",
        );
        await sandbox(
            T.K_S_SVG,
            "return { art: 'datei', name: 'bild.svg', mimeType: 'image/svg+xml', inhalt: '<svg onload=\"alert(1)\"/>' };",
        );
        await sandbox(
            T.K_S_GROSS,
            "return { art: 'datei', name: 'gross.bin', mimeType: 'application/octet-stream', inhalt: new Uint8Array(8 * 1024 * 1024 + 1) };",
        );
        await sandbox(T.K_S_TTL, "return { art: 'datei', name: 'ttl.png', mimeType: 'image/png', inhalt: new Uint8Array([1, 2, 3]) };", {
            resultCacheTtl: 600,
        });
        await sandbox(T.K_R_JSON, 'return { a: 1, b: "zwei" };');
        await sandbox(T.K_R_HTML, 'return "<!DOCTYPE html><html><body><p>hallo</p></body></html>";');
        await sandbox(T.K_R_MD, 'return "# Titel\\n\\nEin **Absatz**.";');
        // B2: Datei-Lead mit den Infrastruktur-Dogs (Datei-Lauf) und mit einem weiteren Base-Dog (normaler Lauf).
        await kennels.kennel({
            id: T.K_BEGLEIT,
            dogIds: ['base:DaBytesDog', 'base:QueryRetriever', 'base:BodyRetriever'],
            visibility: 'public',
            ownerId: T.OWNER,
        });
        await kennels.kennel({ id: T.K_PLUS, dogIds: ['base:DaBytesDog', 'base:DaRohDog'], visibility: 'public', ownerId: T.OWNER });
        await base(T.K_LINK, 'DaLinkDog');
        // Punkt 7: ein Base-Dog, den diese Config nicht hat — als Lead, und neben einem Lead, der nie bereit wird.
        await base(T.K_FEHLT, 'DaGibtEsNicht', { visibility: 'run-only' });
        await kennels.kennel({
            id: T.K_FEHLT_NEBEN,
            dogIds: ['base:DaWerferDog', 'base:DaGibtEsNicht'],
            visibility: 'public',
            ownerId: T.OWNER,
        });
        await sandbox(
            T.K_S_JSON,
            "const n = (await jsonStore.get('da-zaehler')) || 0; await jsonStore.set('da-zaehler', n + 1); " +
                "return { art: 'datei', name: 'zaehler.txt', mimeType: 'text/plain', inhalt: String(n + 1) };",
        );
        // Datei-Lead mit einem eigenen Dog daneben: kein Datei-Lauf fuer die Zulassung (H1), normale Sperre je Quelle.
        const neben = await kennels.codeDog('Da neben', 'return 1;');
        await kennels.kennel({
            id: T.K_MIT_SANDBOX,
            dogIds: ['base:DaBytesDog', neben.lineageId],
            visibility: 'public',
            ownerId: T.OWNER,
        });
    }

    private baueHandler(runGates?: RunGates): KennelRunHandler {
        const handler = new KennelRunHandler({
            kennelsController: this.deps.kennelsController,
            nodesStore: this.deps.nodesStore,
            baseDogsMap: this.baseDogs,
            callCounter: new KennelCallCounter(DateiAusgabeTests.NO_STATS, { flushIntervalMs: 0 }),
            ...(runGates ? { runGates } : {}),
        });
        this.cache = new KennelResultCache(this.store, new KennelFingerprints(handler.cacheClasses, () => 'test-server', 0));
        handler.useResultCache(this.cache);
        // Ein Schluessel-Dienst ohne Netz: der Lauf merkt sich den Wert (wie BaseDogSchluessel), der Dog bekommt ein Objekt.
        const schluessel = {
            ausfuehrenderVon: () => null,
            anbieterFuer: (lauf: { run: KeyRunState }) => ({
                schluessel: async () => {
                    lauf.run.remember(DaGeheimDog.wert);
                    return {
                        art: 'apiKey',
                        alias: 'dageheim',
                        herkunft: 'eigener',
                        fingerabdruck: '0',
                        fetch: async () => new Response(''),
                    };
                },
                schliesse: () => undefined,
            }),
        } as unknown as BaseDogSchluessel;
        handler.useSchluessel(schluessel);
        handler.useLaufErweiterungen({
            freigaben: (ctx) => {
                this.freigabeNutzer.push(ctx.nutzerId);
                return {
                    freigabe: async (a) =>
                        a.publicId === 'Pub1AbC'
                            ? {
                                  publicId: a.publicId,
                                  besitzerId: 'x',
                                  driveFileId: DRIVE_ID,
                                  name: 'aus-freigabe.txt',
                                  mimeType: 'text/plain',
                                  groesse: 3,
                                  oeffentlich: true,
                              }
                            : null,
                };
            },
            ablage: (ctx) => {
                this.ablageKontexte.push(ctx);
                return {
                    ablage: async () => ({
                        stufe: 'nur_ich' as const,
                        lege: async (d: { name: string; inhalt: Uint8Array | string }) => ({
                            name: d.name,
                            groesse: 1,
                            ueberschrieben: false,
                        }),
                    }),
                };
            },
        });
        const run = handler.runKennel.bind(handler);
        handler.runKennel = (async (...args: Parameters<KennelRunHandler['runKennel']>) => {
            this.laeufe++;
            return run(...args);
        }) as KennelRunHandler['runKennel'];
        return handler;
    }

    private baueApp(handler: KennelRunHandler = this.handler): express.Application {
        const app = express();
        app.use(express.json());
        app.use(new SecurityHeaders().middleware());
        app.use(new CorsHeaders(() => undefined).middleware());
        app.use(MiniHttp.identity());
        new KennelSwaggerHandler(handler, this.deps.nodesStore).registerRoutes(app);
        handler.registerRoutes(app);
        return app;
    }

    /** Ein eigener Mini-Server mit Zulassung (RunGates) fuer die Faelle von H1. */
    private async mitGates(gates: RunGates, fall: (netz: Netz) => Promise<void>): Promise<void> {
        const netz = await Netz.start(this.baueApp(this.baueHandler(gates)));
        try {
            await fall(netz);
        } finally {
            await netz.close().catch(() => undefined);
        }
    }

    private holen(path: string, headers: Record<string, string> = {}, method = 'GET'): Promise<Antwort> {
        return this.netz.anfrage(method, path, headers);
    }

    /** Die Kopfzeilen jeder Datei-Antwort: nosniff, CORP, CORS fuer jede Seite, CSP mit `sandbox`, nie die Kennel-Erlaubnisse. */
    private static dateiKoepfe(a: Antwort, label: string): void {
        const h = a.headers;
        const csp = String(h['content-security-policy'] ?? '');
        DateiAusgabeTests.erwarte(h['x-content-type-options'] === 'nosniff', `${label}: nosniff fehlt`);
        DateiAusgabeTests.erwarte(/(^|;\s*)sandbox(\s*;|$)/.test(csp), `${label}: CSP ohne nackte sandbox: ${csp}`);
        DateiAusgabeTests.erwarte(!csp.includes('allow-'), `${label}: CSP mit Kennel-Erlaubnissen: ${csp}`);
        DateiAusgabeTests.erwarte(
            csp.includes("frame-ancestors 'self'") && h['x-frame-options'] === 'SAMEORIGIN',
            `${label}: Framing ${csp}`,
        );
        DateiAusgabeTests.erwarte(
            h['cross-origin-resource-policy'] === 'cross-origin',
            `${label}: CORP ${String(h['cross-origin-resource-policy'])}`,
        );
        DateiAusgabeTests.erwarte(h['access-control-allow-origin'] === '*', `${label}: ACAO ${String(h['access-control-allow-origin'])}`);
        DateiAusgabeTests.erwarte(h['access-control-allow-credentials'] === undefined, `${label}: Credentials freigegeben`);
        const expose = String(h['access-control-expose-headers'] ?? '');
        for (const k of ['Content-Length', 'Content-Range', 'Accept-Ranges', 'ETag', 'Content-Disposition']) {
            DateiAusgabeTests.erwarte(expose.includes(k), `${label}: Expose ohne ${k}: ${expose}`);
        }
        const roh = JSON.stringify(h);
        DateiAusgabeTests.erwarte(!roh.includes(DRIVE_ID) && !roh.includes(DRIVE_ID.slice(0, 10)), `${label}: Drive-ID in Kopfzeilen`);
    }

    // --- Faelle ---

    private async typFall(): Promise<void> {
        const T = DateiAusgabeTests;
        const png = await this.holen(`/k/${T.K_BYTES}`);
        T.erwarte(png.status === 200, `png ${png.status} ${png.body.toString().slice(0, 200)}`);
        T.dateiKoepfe(png, 'png');
        T.erwarte(png.headers['content-type'] === 'image/png', `png Typ ${String(png.headers['content-type'])}`);
        T.erwarte(String(png.headers['content-disposition']).startsWith('inline; filename="bild.png"'), 'png nicht inline');
        T.erwarte(
            png.headers['cache-control'] === 'public, max-age=60, no-transform',
            `png Cache-Control ${String(png.headers['cache-control'])}`,
        );
        T.erwarte(Buffer.compare(png.body, Buffer.from(BILD)) === 0, 'png Rumpf falsch');
        T.erwarte(
            String(png.headers['content-security-policy']) === "sandbox; frame-ancestors 'self'",
            `png CSP ${String(png.headers['content-security-policy'])}`,
        );

        // Gegenproben: HTML und SVG vom Dog — nie inline, nie ihr Typ.
        for (const [typ, name] of [
            ['text/html', 'seite.html'],
            ['image/svg+xml', 'bild.svg'],
            ['application/javascript', 'x.js'],
        ]) {
            const a = await this.holen(`/k/${T.K_BYTES}?typ=${encodeURIComponent(typ)}&name=${encodeURIComponent(name)}`);
            T.erwarte(a.status === 200, `${typ}: ${a.status}`);
            T.dateiKoepfe(a, typ);
            T.erwarte(a.headers['content-type'] === 'application/octet-stream', `${typ}: Typ ${String(a.headers['content-type'])}`);
            T.erwarte(String(a.headers['content-disposition']).startsWith('attachment;'), `${typ}: nicht attachment`);
            T.erwarte(String(a.headers['content-security-policy']).includes("default-src 'none'"), `${typ}: CSP ohne default-src 'none'`);
        }
        const csv = await this.holen(`/k/${T.K_BYTES}?typ=text/csv&name=d.csv`);
        T.erwarte(csv.headers['content-type'] === 'text/plain; charset=utf-8', `csv Typ ${String(csv.headers['content-type'])}`);
        T.erwarte(String(csv.headers['content-disposition']).startsWith('inline;'), 'csv nicht inline');

        // Sandbox-Dogs: dieselbe Regel.
        const sHtml = await this.holen(`/k/${T.K_S_HTML}`);
        T.erwarte(
            sHtml.status === 200 && sHtml.headers['content-type'] === 'application/octet-stream',
            `Sandbox-HTML ${sHtml.status} ${String(sHtml.headers['content-type'])}`,
        );
        T.erwarte(String(sHtml.headers['content-disposition']).startsWith('attachment;'), 'Sandbox-HTML nicht attachment');
        T.dateiKoepfe(sHtml, 'Sandbox-HTML');
        const sSvg = await this.holen(`/k/${T.K_S_SVG}`);
        T.erwarte(sSvg.headers['content-type'] === 'application/octet-stream', `Sandbox-SVG Typ ${String(sSvg.headers['content-type'])}`);
        T.erwarte(String(sSvg.headers['content-disposition']).startsWith('attachment;'), 'Sandbox-SVG nicht attachment');
        const sPng = await this.holen(`/k/${T.K_S_BYTES}`);
        T.erwarte(sPng.status === 200 && sPng.headers['content-type'] === 'image/png', `Sandbox-PNG ${sPng.status}`);
        T.erwarte(Buffer.compare(sPng.body, Buffer.from([137, 80, 78, 71, 1, 2, 3, 4])) === 0, 'Sandbox-PNG Rumpf');
        T.dateiKoepfe(sPng, 'Sandbox-PNG');

        // Preflight fuer Bereiche und bedingte Abrufe aus fremden Seiten.
        const pre = await this.holen(
            `/k/${T.K_BYTES}`,
            { origin: 'https://fremd.example', 'access-control-request-method': 'GET' },
            'OPTIONS',
        );
        const erlaubt = String(pre.headers['access-control-allow-headers'] ?? '');
        T.erwarte(
            pre.status === 204 && ['Range', 'If-None-Match', 'If-Range'].every((k) => erlaubt.includes(k)),
            `Preflight ${pre.status} ${erlaubt}`,
        );
    }

    private async bytesFall(): Promise<void> {
        const T = DateiAusgabeTests;
        const pfad = `/k/${T.K_BYTES}`;
        const ganz = await this.holen(pfad);
        const etag = String(ganz.headers.etag);
        const erwartet = `"b${createHash('sha256').update(BILD).digest('hex').slice(0, 32)}"`;
        T.erwarte(etag === erwartet, `ETag ${etag} statt ${erwartet}`);
        T.erwarte(ganz.headers['accept-ranges'] === 'bytes' && ganz.headers['content-length'] === '1000', 'Accept-Ranges/Content-Length');

        const teil = await this.holen(pfad, { range: 'bytes=10-19' });
        T.erwarte(
            teil.status === 206 && teil.headers['content-range'] === 'bytes 10-19/1000',
            `206: ${teil.status} ${String(teil.headers['content-range'])}`,
        );
        T.erwarte(Buffer.compare(teil.body, Buffer.from(BILD.slice(10, 20))) === 0 && teil.headers['content-length'] === '10', '206 Rumpf');
        const ende = await this.holen(pfad, { range: 'bytes=-5' });
        T.erwarte(
            ende.status === 206 && ende.headers['content-range'] === 'bytes 995-999/1000',
            `Suffix ${String(ende.headers['content-range'])}`,
        );

        const zuWeit = await this.holen(pfad, { range: 'bytes=5000-' });
        T.erwarte(
            zuWeit.status === 416 && zuWeit.headers['content-range'] === 'bytes */1000',
            `416: ${zuWeit.status} ${String(zuWeit.headers['content-range'])}`,
        );
        // Gegenprobe: mehrteilige oder fremde Bereiche liefern die ganze Datei.
        const mehr = await this.holen(pfad, { range: 'bytes=0-1,5-6' });
        T.erwarte(mehr.status === 200 && mehr.body.byteLength === 1000, `Mehrfachbereich ${mehr.status}`);

        const nichtGeaendert = await this.holen(pfad, { 'if-none-match': etag });
        T.erwarte(nichtGeaendert.status === 304 && nichtGeaendert.body.byteLength === 0, `304: ${nichtGeaendert.status}`);
        const schwach = await this.holen(pfad, { 'if-none-match': `"anders", W/${etag}` });
        T.erwarte(schwach.status === 304, `304 schwach/Liste: ${schwach.status}`);
        const anders = await this.holen(pfad, { 'if-none-match': '"anders"' });
        T.erwarte(anders.status === 200, `If-None-Match anders: ${anders.status}`);

        const ifRangeGleich = await this.holen(pfad, { range: 'bytes=0-9', 'if-range': etag });
        T.erwarte(ifRangeGleich.status === 206, `If-Range gleich: ${ifRangeGleich.status}`);
        const ifRangeAnders = await this.holen(pfad, { range: 'bytes=0-9', 'if-range': '"veraltet"' });
        T.erwarte(ifRangeAnders.status === 200 && ifRangeAnders.body.byteLength === 1000, `If-Range anders: ${ifRangeAnders.status}`);
        const ifRangeDatum = await this.holen(pfad, { range: 'bytes=0-9', 'if-range': 'Mon, 14 Dec 2026 10:00:00 GMT' });
        T.erwarte(ifRangeDatum.status === 200, `If-Range Datum: ${ifRangeDatum.status}`);

        // Dog-ETag: gehasht nach aussen, nie roh.
        const dogEtag = await this.holen(`${pfad}?etag=v3-${DRIVE_ID}`);
        const aussen = String(dogEtag.headers.etag);
        T.erwarte(/^"h[0-9a-f]{32}"$/.test(aussen) && aussen === DateiAuslieferung.etagAussen(`"v3-${DRIVE_ID}"`), `Dog-ETag ${aussen}`);
        T.dateiKoepfe(dogEtag, 'Dog-ETag');

        const head = await this.holen(pfad, {}, 'HEAD');
        T.erwarte(head.status === 200 && head.body.byteLength === 0 && head.headers['content-length'] === '1000', `HEAD ${head.status}`);
    }

    private async stromFall(): Promise<void> {
        const T = DateiAusgabeTests;
        const pfad = `/k/${T.K_STROM}`;
        const ganz = await this.holen(pfad, { range: 'bytes=0-3' });
        T.erwarte(ganz.status === 200 && ganz.body.toString() === 'eins-zwei-drei', `Strom ${ganz.status} ${ganz.body.toString()}`);
        T.erwarte(ganz.headers['accept-ranges'] === 'none' && ganz.headers['content-range'] === undefined, 'Strom mit Bereich');
        T.erwarte(ganz.headers['content-type'] === 'text/plain; charset=utf-8', `Strom Typ ${String(ganz.headers['content-type'])}`);
        T.dateiKoepfe(ganz, 'Strom');
        const etag = String(ganz.headers.etag);
        T.erwarte(etag === DateiAuslieferung.etagAussen('"strom-v1"'), `Strom-ETag ${etag}`);

        const vorher = DaStromDog.abgebrochen;
        const nicht = await this.holen(pfad, { 'if-none-match': etag });
        await new Promise((r) => setTimeout(r, 20));
        T.erwarte(
            nicht.status === 304 && DaStromDog.abgebrochen === vorher + 1,
            `304 Strom: ${nicht.status}, abgebrochen ${DaStromDog.abgebrochen - vorher}`,
        );

        // /execute liefert keine Datei aus: JSON-Sicht, der Strom ist verworfen.
        const vorExec = DaStromDog.abgebrochen;
        const exec = await this.holen(`/api/kennels/${T.K_STROM}/execute`, { accept: 'application/json' });
        await new Promise((r) => setTimeout(r, 20));
        const sicht = JSON.parse(exec.body.toString());
        T.erwarte(
            exec.status === 200 && sicht.art === 'datei' && sicht.name === 'strom.txt' && !('inhalt' in sicht),
            `execute ${exec.body.toString()}`,
        );
        T.erwarte(DaStromDog.abgebrochen === vorExec + 1, 'Strom auf /execute nicht verworfen');
        T.erwarte(DateiAuslieferung.laufendeStroeme === 0, `Stroeme offen: ${DateiAuslieferung.laufendeStroeme}`);
    }

    private async quelleFall(): Promise<void> {
        const T = DateiAusgabeTests;
        const pfad = `/k/${T.K_QUELLE}`;
        DaQuelleDog.abrufe = [];
        const vorVerworfen = DaQuelleDog.verworfen;
        const ganz = await this.holen(pfad);
        T.erwarte(ganz.status === 200 && Buffer.compare(ganz.body, Buffer.from(QUELLE_DATEN)) === 0, `Quelle ganz ${ganz.status}`);
        T.erwarte(ganz.headers['content-length'] === '100' && ganz.headers['accept-ranges'] === 'bytes', 'Quelle Laenge/Accept-Ranges');
        const etag = String(ganz.headers.etag);
        T.erwarte(etag === DateiAuslieferung.etagAussen(`"v7-${DRIVE_ID}"`) && !etag.includes('v7'), `Quelle-ETag roh: ${etag}`);
        T.dateiKoepfe(ganz, 'Quelle');
        T.erwarte(DaQuelleDog.verworfen === vorVerworfen + 1, 'Quelle nach Auslieferung nicht verworfen');

        DaQuelleDog.abrufe = [];
        const teil = await this.holen(pfad, { range: 'bytes=10-19' });
        T.erwarte(
            teil.status === 206 && teil.headers['content-range'] === 'bytes 10-19/100',
            `Quelle 206 ${teil.status} ${String(teil.headers['content-range'])}`,
        );
        T.erwarte(Buffer.compare(teil.body, Buffer.from(QUELLE_DATEN.slice(10, 20))) === 0, 'Quelle 206 Rumpf');
        T.erwarte(DaQuelleDog.abrufe.join('|') === 'bytes=10-19', `Quelle bekam ${DaQuelleDog.abrufe.join('|')}`);

        DaQuelleDog.abrufe = [];
        const zuWeit = await this.holen(pfad, { range: 'bytes=500-' });
        T.erwarte(
            zuWeit.status === 416 && DaQuelleDog.abrufe.length === 0,
            `Quelle 416 ${zuWeit.status} Abrufe ${DaQuelleDog.abrufe.length}`,
        );

        const nicht = await this.holen(pfad, { 'if-none-match': etag });
        T.erwarte(nicht.status === 304, `Quelle 304 ${nicht.status}`);

        const ifGleich = await this.holen(pfad, { range: 'bytes=0-9', 'if-range': etag });
        T.erwarte(ifGleich.status === 206, `Quelle If-Range gleich ${ifGleich.status}`);
        DaQuelleDog.abrufe = [];
        const ifAnders = await this.holen(pfad, { range: 'bytes=0-9', 'if-range': '"anders"' });
        T.erwarte(ifAnders.status === 200 && ifAnders.body.byteLength === 100, `Quelle If-Range anders ${ifAnders.status}`);
        T.erwarte(JSON.stringify(DaQuelleDog.abrufe) === '["bytes=0-9",null]', `If-Range Abrufe ${JSON.stringify(DaQuelleDog.abrufe)}`);

        const ignoriert = await this.holen(`${pfad}?modus=ignoriert`, { range: 'bytes=0-9' });
        T.erwarte(
            ignoriert.status === 200 && ignoriert.body.byteLength === 100 && ignoriert.headers['content-range'] === undefined,
            `ignoriert ${ignoriert.status}`,
        );
        const kaputt = await this.holen(`${pfad}?modus=kaputt`, { range: 'bytes=0-9' });
        T.erwarte(kaputt.status === 502, `206 ohne Content-Range: ${kaputt.status}`);
        const gross = await this.holen(`${pfad}?modus=gross`);
        T.erwarte(
            gross.status === 413 && JSON.parse(gross.body.toString()).code === 'zu_gross',
            `gross ${gross.status} ${gross.body.toString()}`,
        );
        const weg = await this.holen(`${pfad}?modus=wirft404`);
        const wegJson = JSON.parse(weg.body.toString());
        T.erwarte(
            weg.status === 404 && wegJson.error === 'file_failed' && wegJson.code === 'nicht_gefunden',
            `wirft404 ${weg.status} ${weg.body.toString()}`,
        );
        T.erwarte(weg.headers['content-disposition'] === undefined && weg.headers.etag === undefined, 'Fehler mit Datei-Kopfzeilen');
        const intern = await this.holen(`${pfad}?modus=wirft`);
        T.erwarte(intern.status === 502 && !intern.body.toString().includes(DRIVE_ID), `wirft ${intern.status} ${intern.body.toString()}`);
        const ohne = await this.holen(`${pfad}?modus=ohneetag`, { range: 'bytes=0-9', 'if-range': '"irgendwas"' });
        T.erwarte(ohne.status === 200 && ohne.headers.etag === undefined, `ohne ETag ${ohne.status} ${String(ohne.headers.etag)}`);
        const md5 = await this.holen(`${pfad}?modus=md5`);
        T.erwarte(md5.headers.etag === '"0123456789abcdef0123456789abcdef"', `MD5-ETag ${String(md5.headers.etag)}`);
        T.erwarte(DateiAuslieferung.laufendeStroeme === 0, `Stroeme offen: ${DateiAuslieferung.laufendeStroeme}`);
    }

    private async headFall(): Promise<void> {
        const T = DateiAusgabeTests;
        const vorher = this.laeufe;
        const head = await this.holen(`/k/${T.K_QUELLE}`, {}, 'HEAD');
        T.erwarte(head.status === 200 && head.body.byteLength === 0, `HEAD Quelle ${head.status}`);
        T.erwarte(
            head.headers['content-length'] === '100' && head.headers['content-type'] === 'image/png' && !!head.headers.etag,
            'HEAD Kopfzeilen',
        );
        T.erwarte(this.laeufe === vorher + 1, `HEAD mit Deklaration: ${this.laeufe - vorher} Laeufe`);
        // Gegenproben: ein Sandbox-Datei-Kennel und ein JSON-Kennel laufen fuer HEAD nicht.
        const sandbox = await this.holen(`/k/${T.K_S_BYTES}`, {}, 'HEAD');
        const json = await this.holen(`/k/${T.K_R_JSON}`, {}, 'HEAD');
        T.erwarte(
            sandbox.status === 200 && json.status === 200 && this.laeufe === vorher + 1,
            `HEAD ohne Deklaration lief (${this.laeufe - vorher})`,
        );
        T.erwarte(sandbox.headers['cache-control'] === 'no-store', 'HEAD ohne Deklaration nicht wie bisher');
        const unbekannt = await this.holen('/k/startup-da-gibt-es-nicht', {}, 'HEAD');
        T.erwarte(unbekannt.status === 404, `HEAD unbekannt ${unbekannt.status}`);
    }

    private async fehlerFall(): Promise<void> {
        const T = DateiAusgabeTests;
        const weg = await this.holen(`/k/${T.K_FEHLER}`, { accept: 'application/json' });
        const json = JSON.parse(weg.body.toString());
        T.erwarte(
            weg.status === 404 && json.error === 'file_failed' && json.code === 'nicht_gefunden',
            `404: ${weg.status} ${weg.body.toString()}`,
        );
        const nachgebaut = await this.holen(`/k/${T.K_FEHLER}?modus=nachgebaut`, { accept: 'application/json' });
        T.erwarte(nachgebaut.status === 503 && nachgebaut.headers['retry-after'] === '5', `503: ${nachgebaut.status}`);
        T.erwarte(JSON.parse(nachgebaut.body.toString()).code === 'nicht_oeffentlich', 'nachgebaut: Code');
        const falsch = await this.holen(`/k/${T.K_FEHLER}?modus=falsch`, { accept: 'application/json' });
        T.erwarte(
            falsch.status === 502 && JSON.parse(falsch.body.toString()).error === 'lead_failed',
            `unerlaubter Status: ${falsch.status}`,
        );
    }

    private async grenzenFall(): Promise<void> {
        const T = DateiAusgabeTests;
        const base = await this.holen(`/k/${T.K_BYTES}?modus=riesig`, { accept: 'application/json' });
        T.erwarte(
            base.status === 413 && JSON.parse(base.body.toString()).code === 'zu_gross',
            `Base 25 MB: ${base.status} ${base.body.toString().slice(0, 200)}`,
        );
        const sandbox = await this.holen(`/k/${T.K_S_GROSS}`, { accept: 'application/json' });
        T.erwarte(
            sandbox.status === 413 && JSON.parse(sandbox.body.toString()).code === 'zu_gross',
            `Sandbox 8 MiB: ${sandbox.status} ${sandbox.body.toString().slice(0, 200)}`,
        );
    }

    private async cacheFall(): Promise<void> {
        const T = DateiAusgabeTests;
        const vorher = this.laeufe;
        const erst = await this.holen(`/k/${T.K_S_TTL}`);
        const zweit = await this.holen(`/k/${T.K_S_TTL}`);
        T.erwarte(erst.status === 200 && zweit.status === 200, `TTL-Kennel ${erst.status}/${zweit.status}`);
        T.erwarte(this.laeufe === vorher + 2, `mit resultCacheTtl: ${this.laeufe - vorher} Laeufe statt 2`);
        T.erwarte(zweit.headers['x-slopdogs-cache'] !== 'hit' && zweit.headers.age === undefined, 'Datei aus dem Ergebnis-Cache');
        T.erwarte((await this.store.countLineage(T.K_S_TTL)) === 0, 'Datei im Ergebnis-Cache abgelegt');
        const config = await this.handler.loadKennelConfig(T.K_S_TTL);
        const fp = await this.cache.fingerprints.of(config!);
        const grund = this.cache.downgradeOf(T.K_S_TTL, fp.hash)?.reason ?? '';
        T.erwarte(grund.startsWith('datei'), `Herabstufung: ${grund}`);
        // Gegenprobe: dieselbe Base-Datei dreimal → drei Laeufe.
        const v2 = this.laeufe;
        for (let i = 0; i < 3; i++) await this.holen(`/k/${T.K_BYTES}`);
        T.erwarte(this.laeufe === v2 + 3, `Base-Datei: ${this.laeufe - v2} Laeufe statt 3`);
    }

    private async persoenlichFall(): Promise<void> {
        const T = DateiAusgabeTests;
        this.ablageKontexte.length = 0;
        this.freigabeNutzer.length = 0;
        const anonym = await this.holen(`/k/${T.K_ABLAGE}`);
        T.erwarte(
            anonym.status === 200 && anonym.headers['cache-control'] === 'private, no-store',
            `Ablage anonym: ${String(anonym.headers['cache-control'])}`,
        );
        T.erwarte(anonym.body.toString() === 'mit ablage', 'Ablage nicht bekommen');
        T.erwarte(String(anonym.headers['content-disposition']).includes('aus-freigabe.txt'), 'Freigabe nicht bekommen');
        const ctxAnonym = this.ablageKontexte.at(-1);
        T.erwarte(
            !!ctxAnonym &&
                ctxAnonym.kennelId === T.K_ABLAGE &&
                ctxAnonym.nutzerId === null &&
                ctxAnonym.besitzerId === T.OWNER &&
                ctxAnonym.besucherSchreibenBestaetigt === false &&
                ctxAnonym.eigeneDogs === false &&
                ctxAnonym.besitzerDogs === true &&
                ctxAnonym.kopfVersion === true &&
                ctxAnonym.laufEnde.aborted,
            `Ablage-Kontext anonym: ${JSON.stringify(ctxAnonym)}`,
        );
        T.erwarte(this.freigabeNutzer.at(-1) === null, 'Freigabe-Kontext anonym');
        await this.holen(`/k/${T.K_ABLAGE}`, { [MiniHttp.USER]: T.OWNER });
        const ctxBesitzer = this.ablageKontexte.at(-1)!;
        T.erwarte(
            ctxBesitzer.nutzerId === T.OWNER && ctxBesitzer.eigeneDogs === true,
            `Ablage-Kontext Besitzer: ${JSON.stringify(ctxBesitzer)}`,
        );
        T.erwarte(this.freigabeNutzer.at(-1) === T.OWNER, 'Freigabe-Kontext Besitzer');
        // Bestaetigung am Kennel (Feld kommt mit dem Schema der Schreib-Stufen) — direkt am Lauf.
        const config = (await this.handler.loadKennelConfig(T.K_ABLAGE))!;
        await this.handler.runKennel({ ...config, besucherSchreibenVon: T.OWNER } as IKennelConfig, {}, undefined, undefined, undefined, {
            source: 'api-run',
        });
        T.erwarte(this.ablageKontexte.at(-1)!.besucherSchreibenBestaetigt === true, 'besucherSchreibenVon = Besitzer nicht erkannt');
        await this.handler.runKennel({ ...config, besucherSchreibenVon: 'jemand' } as IKennelConfig, {}, undefined, undefined, undefined, {
            source: 'api-run',
        });
        T.erwarte(this.ablageKontexte.at(-1)!.besucherSchreibenBestaetigt === false, 'fremdes besucherSchreibenVon bestaetigt');

        // Privater Kennel: auch ohne persoenliche Nutzung kein geteilter Cache.
        const privat = await this.holen(`/k/${T.K_PRIVAT}`, { [MiniHttp.USER]: T.OWNER });
        T.erwarte(
            privat.status === 200 && privat.headers['cache-control'] === 'private, no-store',
            `privat: ${privat.status} ${String(privat.headers['cache-control'])}`,
        );
        // Gegenprobe: oeffentlicher Kennel ohne persoenliche Nutzung, anonym → public (angemeldet: B3, cacheControlFall).
        const offen = await this.holen(`/k/${T.K_BYTES}`);
        T.erwarte(
            offen.headers['cache-control'] === 'public, max-age=60, no-transform',
            `oeffentlich: ${String(offen.headers['cache-control'])}`,
        );
    }

    private async geheimFall(): Promise<void> {
        const T = DateiAusgabeTests;
        const g = DaGeheimDog.wert;
        const pfad = `/k/${T.K_GEHEIM}`;
        const sauber = await this.holen(`${pfad}?modus=sauber`);
        T.erwarte(sauber.status === 200 && sauber.body.toString() === 'harmlos', `sauber ${sauber.status}`);
        for (const modus of ['bytes', 'base64', 'name']) {
            const a = await this.holen(`${pfad}?modus=${modus}`);
            T.erwarte(
                a.status === 502 && JSON.parse(a.body.toString()).code === 'datei_geheimnis',
                `${modus}: ${a.status} ${a.body.toString().slice(0, 120)}`,
            );
            T.erwarte(!a.body.toString().includes(g) && !JSON.stringify(a.headers).includes(g), `${modus}: Wert in der Antwort`);
        }
        const strom = await this.holen(`${pfad}?modus=strom`);
        T.erwarte(strom.abgebrochen || strom.status !== 200, `Strom mit Wert ausgeliefert (${strom.status})`);
        T.erwarte(!strom.body.toString().includes(g.slice(0, 6)), 'Strom: Anfang des Werts gesendet');
        const stromSauber = await this.holen(`${pfad}?modus=stromsauber`);
        T.erwarte(
            stromSauber.status === 200 && stromSauber.body.toString() === 'sauber-und-gut' && !stromSauber.abgebrochen,
            `Strom sauber: ${stromSauber.status}`,
        );
        T.erwarte(DateiAuslieferung.laufendeStroeme === 0, `Stroeme offen: ${DateiAuslieferung.laufendeStroeme}`);
    }

    private async regressionFall(): Promise<void> {
        const T = DateiAusgabeTests;
        const faelle: Array<[string, string, string]> = [
            [T.K_R_JSON, 'application/json; charset=utf-8', '{"a":1,"b":"zwei"}'],
            [T.K_R_HTML, 'text/html; charset=utf-8', '<!DOCTYPE html><html><body><p>hallo</p></body></html>'],
            [T.K_R_MD, 'text/markdown; charset=utf-8', '# Titel\n\nEin **Absatz**.'],
        ];
        for (const [id, typ, rumpf] of faelle) {
            const a = await this.holen(`/k/${id}`);
            const h = a.headers;
            T.erwarte(
                a.status === 200 && h['content-type'] === typ && a.body.toString() === rumpf,
                `${id}: ${a.status} ${String(h['content-type'])} ${a.body.toString()}`,
            );
            T.erwarte(
                h['content-security-policy'] === SecurityHeaders.kennelSandbox(),
                `${id}: CSP ${String(h['content-security-policy'])}`,
            );
            T.erwarte(
                h['access-control-expose-headers'] === CorsHeaders.EXPOSED && h['access-control-allow-origin'] === '*',
                `${id}: CORS`,
            );
            for (const k of ['content-disposition', 'accept-ranges', 'cross-origin-resource-policy', 'x-frame-options']) {
                T.erwarte(h[k] === undefined, `${id}: neue Kopfzeile ${k}=${String(h[k])}`);
            }
            // Cache-Control kommt aus der Regel der Kennel-Ausgaben (KennelHttpCache; TTL 0: nur revalidieren), nie aus der Datei-Auslieferung.
            T.erwarte(h['cache-control'] === KennelHttpCache.REVALIDATE, `${id}: Cache-Control ${String(h['cache-control'])}`);
        }
    }

    private async swaggerFall(): Promise<void> {
        const T = DateiAusgabeTests;
        // Ohne Datei: dieselbe Spec wie vor Teil 7 (castGrimoire ueber den Lauf), byte-gleich.
        const config = (await this.handler.loadKennelConfig(T.K_R_JSON))!;
        const ctx = { user: null, isSuperUser: false };
        const access = accessOf(config as AclEntity, ctx);
        const roh = await this.handler.runKennel(config, {}, config.defaultBody, this.handler.toCapabilityCtx(ctx), undefined, {
            source: 'swagger',
        });
        const waves = access === 'read' ? await redactWavesForCtx(roh, ctx, this.deps.nodesStore) : roh;
        const erwartet = JSON.stringify(
            castGrimoire(toSwaggridCast(config, waves, { includeDefaults: access === 'read', leadOnly: access !== 'read' })),
        );
        const json = await this.holen(`/k/${T.K_R_JSON}/openapi.json`);
        T.erwarte(
            json.status === 200 && json.body.toString() === erwartet,
            `Spec ohne Datei weicht ab:\n${json.body.toString().slice(0, 400)}\n---\n${erwartet.slice(0, 400)}`,
        );
        T.erwarte(
            !json.body.toString().includes('binary') && !json.body.toString().includes('DateiFehler'),
            'Spec ohne Datei mit Datei-Teilen',
        );

        // Deklaration: ohne Lauf, vollstaendig.
        const vorher = this.laeufe;
        const dekl = await this.holen(`/k/${T.K_QUELLE}/openapi.json`);
        T.erwarte(dekl.status === 200 && this.laeufe === vorher, `Deklaration: ${dekl.status}, ${this.laeufe - vorher} Laeufe`);
        const spec = JSON.parse(dekl.body.toString());
        const pfad = spec.paths[`/k/${T.K_QUELLE}`];
        T.erwarte(!!pfad?.get && !!pfad?.head, `Pfade: ${Object.keys(pfad ?? {}).join(',')}`);
        const r = pfad.get.responses;
        for (const status of ['200', '206', '304', '400', '404', '413', '416', '429', '502', '503'])
            T.erwarte(!!r[status], `Antwort ${status} fehlt`);
        const typen = Object.keys(r['200'].content);
        T.erwarte(
            typen.includes('image/png') &&
                typen.includes('application/octet-stream') &&
                typen.includes('video/*') &&
                !typen.includes('image/svg+xml'),
            `200-Typen ${typen.join(',')}`,
        );
        T.erwarte(r['200'].content['image/png'].schema.format === 'binary', '200 nicht binary');
        for (const k of ['Content-Disposition', 'ETag', 'Accept-Ranges', 'Content-Length'])
            T.erwarte(!!r['200'].headers[k], `200 ohne Kopfzeile ${k}`);
        T.erwarte(!!r['206'].headers['Content-Range'], '206 ohne Content-Range');
        const params = pfad.get.parameters as Array<{ name: string; in: string; schema?: { pattern?: string }; example?: string }>;
        for (const k of ['Range', 'If-None-Match', 'If-Range'])
            T.erwarte(
                params.some((p) => p.in === 'header' && p.name === k),
                `Parameter ${k} fehlt`,
            );
        const datei = params.find((p) => p.in === 'query' && p.name === 'datei');
        T.erwarte(
            datei?.schema?.pattern === '^[A-Za-z0-9_-]{22}$' && datei?.example === 'AbCdEfGhIjKlMnOpQrStUv',
            `Eingabe datei: ${JSON.stringify(datei)}`,
        );
        T.erwarte(
            params.some((p) => p.in === 'query' && p.name === 'link'),
            'Eingabe link fehlt',
        );
        T.erwarte(!!spec.components?.schemas?.DateiFehler && !spec.components?.schemas?.Response, 'Schemas DateiFehler/Response');
        T.erwarte(String(spec.info?.description ?? '').includes('File output'), 'Info ohne Hinweis auf Datei-Ausgabe');

        // Sandbox: am Ergebnis des Doku-Laufs erkannt.
        const sand = JSON.parse((await this.holen(`/k/${T.K_S_BYTES}/openapi.json`)).body.toString());
        const sr = sand.paths[`/k/${T.K_S_BYTES}`].get.responses;
        T.erwarte(
            Object.keys(sr['200'].content).join(',') === 'image/png' && !!sr['206'] && !!sr['416'],
            `Sandbox-Spec ${JSON.stringify(sr['200'])}`,
        );
        T.erwarte(!sand.paths[`/k/${T.K_S_BYTES}`].head, 'Sandbox-Spec mit HEAD (laeuft dort nicht)');
        const html = JSON.parse((await this.holen(`/k/${T.K_S_HTML}/openapi.json`)).body.toString());
        T.erwarte(
            Object.keys(html.paths[`/k/${T.K_S_HTML}`].get.responses['200'].content).join(',') === 'application/octet-stream',
            'Sandbox-HTML-Spec Typ',
        );
    }

    private async rohFall(): Promise<void> {
        const T = DateiAusgabeTests;
        const roh = await this.holen(`/k/${T.K_ROH}?Wert=AbC&liste=Eins&liste=Zwei`, { accept: 'application/json' });
        const r = JSON.parse(roh.body.toString());
        T.erwarte(r.wert === 'AbC' && r.wertGross === null && r.liste === 'Eins' && r.vorgabe === 'MiXeD', `roh: ${roh.body.toString()}`);
        const qr = await this.holen(`/k/${T.K_QR}?Wert=AbC`, { accept: 'application/json' });
        T.erwarte(JSON.parse(qr.body.toString()).wert === 'abc', `QueryRetriever: ${qr.body.toString()}`);
        T.erwarte(this.handler.mergeQueryParams({ A: 'X' }, { b: 'Y' }).b === 'y', 'mergeQueryParams nicht mehr klein');
        const statisch = KennelRunHandler.rohQueryVon({ Vorgabe: 'Gross' }, { vorgabe: 'Neu', obj: { a: 1 }, n: ['x', 'y'] });
        T.erwarte(statisch.vorgabe === 'Neu' && !('obj' in statisch) && statisch.n === 'x', `rohQueryVon: ${JSON.stringify(statisch)}`);
    }

    private async mcpFall(): Promise<void> {
        const T = DateiAusgabeTests;
        const tool = getKennelTools().find((t) => t.name === 'execute_kennel')!;
        const ctx = { user: null, isSuperUser: false };
        const res = await tool.handler({ id: T.K_S_BYTES, query: { Wert: 'AbC' } }, ctx, this.deps.toolDepsFor(this.handler));
        const text = String(res.content[0]?.text ?? '');
        const sicht = JSON.parse(text);
        T.erwarte(
            !res.isError &&
                sicht.art === 'datei' &&
                sicht.name === 'sand.png' &&
                sicht.mimeType === 'image/png' &&
                sicht.groesse === 8 &&
                sicht.adresse === `/k/${T.K_S_BYTES}?Wert=AbC`,
            `execute_kennel: ${text}`,
        );
        T.erwarte(
            !('inhalt' in sicht) && !('bytes' in sicht) && !('etag' in sicht) && !('herkunft' in sicht),
            `execute_kennel mit Interna: ${text}`,
        );

        // scrubValue mit einem DateiErgebnis: wirft nicht, gibt nie Bytes aus.
        const lauf = new KeyRunState();
        lauf.remember(DaGeheimDog.wert);
        const datei = DateiErgebnis.aus(
            { art: 'datei', name: `n-${DaGeheimDog.wert}.txt`, mimeType: 'text/plain', inhalt: 'x'.repeat(50) },
            'base',
        );
        const sauber = DateiErgebnis.aus({ art: 'datei', name: 'n.txt', mimeType: 'text/plain', inhalt: 'geheim-inhalt' }, 'base');
        const waves = [[]] as unknown as object;
        KeyRunState.attach(waves, lauf);
        const a = KeyRunState.forResult(waves).scrubValue(datei) as unknown;
        const b = KeyRunState.forResult(waves).scrubValue(sauber) as unknown;
        T.erwarte(
            !JSON.stringify(a).includes(DaGeheimDog.wert) && JSON.stringify(a).includes('[redacted'),
            `scrub Sicht: ${JSON.stringify(a)}`,
        );
        T.erwarte(b === sauber && !JSON.stringify(b).includes('geheim-inhalt'), 'scrub ohne Treffer: andere Instanz oder Inhalt im JSON');

        // Die Waves eines Laufs tragen nur die Sicht (Snapshots, run_kennel).
        const config = (await this.handler.loadKennelConfig(T.K_BYTES))!;
        const w = await this.handler.runKennel(config, {}, undefined, undefined, undefined, { source: 'api-run' });
        const ausgang = LeadOutcome.of(w, config.dogIds?.[0]);
        T.erwarte(ausgang.datei instanceof DateiErgebnis, 'LeadOutcome ohne datei');
        const text2 = JSON.stringify(w);
        T.erwarte(text2.includes('"art":"datei"') && text2.length < 20_000, `Waves mit Bytes? ${text2.length} Zeichen`);
    }

    // --- Haertung nach dem Review (H1, M2, M3, N6, N7) ---

    /** Toepfe wie im Dienst (Default-Werte), je Fall frisch; `publicRuns`/`dateiRuns` fuer enge Faelle austauschbar. */
    private static gates(
        dateiSources = SourceRunGate.fuerDateien(),
        toepfe: { publicRuns?: RunAdmission; dateiRuns?: RunAdmission; sources?: SourceRunGate } = {},
    ): RunGates {
        return new RunGates(
            new RunAdmission({ name: 'heavy', maxConcurrent: 8, queueTimeoutMs: 10_000, queueMax: 50 }),
            toepfe.publicRuns ?? new RunAdmission({ name: 'public', maxConcurrent: 4, queueTimeoutMs: 10_000, queueMax: 50 }),
            toepfe.sources ?? new SourceRunGate({ maxInflight: 2, perMinute: 20, burst: 6 }),
            new SourceRunGate({ maxInflight: 600, perMinute: 600, burst: 100 }),
            dateiSources,
            toepfe.dateiRuns ?? RunGates.dateiTopf(),
        );
    }

    /** Ein Topf mit einem Platz und ohne Schlange: der zweite gleichzeitige Lauf bekommt sofort 503 queue_full. */
    private static engerTopf(name: string): RunAdmission {
        return new RunAdmission({ name, maxConcurrent: 1, queueTimeoutMs: 1_000, queueMax: 0 });
    }

    private async zulassungFall(): Promise<void> {
        const T = DateiAusgabeTests;
        // Zehn Bilder einer Seite nacheinander (Stoss 60): alle 200, und nur die Datei-Sperre kennt die Quelle (B2).
        const gates = T.gates();
        await this.mitGates(gates, async (netz) => {
            const status: number[] = [];
            for (let i = 0; i < 10; i++) status.push((await netz.anfrage('GET', `/k/${T.K_BYTES}?n=${i}`)).status);
            T.erwarte(
                status.every((s) => s === 200),
                `Bilder: ${status.join(',')}`,
            );
            // HEAD auf einen Datei-Lead ist auch ein Datei-Lauf.
            for (let i = 0; i < 3; i++) {
                const k = await netz.anfrage('HEAD', `/k/${T.K_BYTES}`);
                T.erwarte(k.status === 200, `HEAD ${i}: ${k.status}`);
            }
            T.erwarte(
                gates.sources.stats().trackedSources === 0 && gates.dateiSources.stats().trackedSources === 1,
                `Datei-Laeufe in der normalen Sperre: ${JSON.stringify(gates.sources.stats())}`,
            );
        });
        // Gegenprobe 1: ein normaler Kennel (Base-Lead ohne Datei-Ausgabe) behaelt 2 gleichzeitig je Quelle.
        await this.mitGates(T.gates(), async (netz) => {
            const laeufe = await Promise.all(Array.from({ length: 6 }, () => netz.anfrage('GET', `/k/${T.K_ROH}?warte=300`)));
            const zu = laeufe.filter((l) => l.status === 429);
            T.erwarte(
                zu.length >= 3 && zu.every((l) => JSON.parse(l.body.toString()).reason === 'source_concurrency'),
                `normaler Kennel: ${laeufe.map((l) => l.status).join(',')}`,
            );
        });
        // Gegenprobe 2: Datei-Lead mit eigenem Dog daneben ist kein Datei-Lauf (Sandbox kostet) — normale Sperre.
        await this.mitGates(T.gates(), async (netz) => {
            const laeufe = await Promise.all(Array.from({ length: 6 }, () => netz.anfrage('GET', `/k/${T.K_MIT_SANDBOX}?warte=300`)));
            T.erwarte(
                laeufe.some((l) => l.status === 429),
                `Datei-Lead mit Sandbox-Dog: ${laeufe.map((l) => l.status).join(',')}`,
            );
        });
        // Jeder Abruf zaehlt: ein kleiner Datei-Topf (Stoss 3, 1/min) laesst genau drei durch, der vierte bekommt 429.
        await this.mitGates(T.gates(new SourceRunGate({ maxInflight: 8, perMinute: 1, burst: 3 })), async (netz) => {
            const status: number[] = [];
            for (let i = 0; i < 4; i++) status.push((await netz.anfrage('GET', `/k/${T.K_BYTES}`)).status);
            T.erwarte(status.join(',') === '200,200,200,429', `Kontingent: ${status.join(',')}`);
        });
    }

    private async jeQuelleFall(): Promise<void> {
        const T = DateiAusgabeTests;
        DateiAuslieferung.setzeGrenzen({ jeQuelle: 2 });
        DaHaengeDog.halte();
        const offen: Array<{ zu: () => void }> = [];
        try {
            for (let i = 0; i < 2; i++) {
                const h = await this.netz.haltend(`/k/${T.K_HAENGT}`);
                offen.push(h);
                T.erwarte(h.status === 200, `Download ${i + 1}: ${h.status}`);
            }
            const dritte = await this.holen(`/k/${T.K_HAENGT}`);
            T.erwarte(
                dritte.status === 429 &&
                    JSON.parse(dritte.body.toString()).code === 'zu_viele_downloads' &&
                    dritte.headers['retry-after'] === '5',
                `dritter Download derselben Quelle: ${dritte.status} ${dritte.body.toString().slice(0, 200)}`,
            );
            // Auch Bytes zaehlen.
            const bytes = await this.holen(`/k/${T.K_BYTES}`);
            T.erwarte(bytes.status === 429, `Bytes derselben Quelle: ${bytes.status}`);
            // Gegenprobe: eine andere Quelle (angemeldet) ist frei.
            const andere = await this.holen(`/k/${T.K_BYTES}`, { [MiniHttp.USER]: 'DA-ANDERE-QUELLE' });
            T.erwarte(andere.status === 200 && andere.body.length === BILD.length, `andere Quelle: ${andere.status}`);
        } finally {
            DaHaengeDog.loese();
            for (const h of offen) h.zu();
            DateiAuslieferung.setzeGrenzen({ jeQuelle: 2 });
        }
        // Nach dem Ende sind die Plaetze wieder frei (dieselbe Grenze 2).
        await T.bis(async () => (await this.holen(`/k/${T.K_BYTES}`)).status === 200);
        DateiAuslieferung.setzeGrenzen();
    }

    private async byteGrenzeFall(): Promise<void> {
        const T = DateiAusgabeTests;
        DateiAuslieferung.setzeGrenzen({ bytesImProzess: 20 * 1024 * 1024 });
        let erste: { zu: () => void; geschlossen: Promise<void> } | null = null;
        try {
            const h = await this.netz.haltend(`/k/${T.K_BYTES}?modus=gross`);
            erste = h;
            T.erwarte(h.status === 200, `erster grosser Download: ${h.status}`);
            await new Promise((r) => setTimeout(r, 100));
            T.erwarte(
                DateiAuslieferung.bytesInArbeit >= 16 * 1024 * 1024,
                `erster Download nicht mehr in Arbeit (${DateiAuslieferung.bytesInArbeit}) — Test waere leer`,
            );
            // Andere Quelle (die Grenze je Quelle soll hier nicht greifen): 16 + 16 MiB > 20 MiB → 503.
            const zweite = await this.holen(`/k/${T.K_BYTES}?modus=gross`, { [MiniHttp.USER]: 'DA-BYTES-B' });
            T.erwarte(
                zweite.status === 503 && JSON.parse(zweite.body.toString()).code === 'ausgelastet' && zweite.headers['retry-after'] === '5',
                `zweiter grosser Download: ${zweite.status} ${zweite.body.toString().slice(0, 200)}`,
            );
            // Kleine Bytes passen noch hinein.
            const klein = await this.holen(`/k/${T.K_BYTES}`, { [MiniHttp.USER]: 'DA-BYTES-B' });
            T.erwarte(klein.status === 200, `kleine Bytes: ${klein.status}`);
            h.zu();
            await T.bis(async () => DateiAuslieferung.bytesInArbeit === 0);
            const wieder = await this.holen(`/k/${T.K_BYTES}?modus=gross`, { [MiniHttp.USER]: 'DA-BYTES-B' });
            T.erwarte(
                wieder.status === 200 && wieder.body.length === 16 * 1024 * 1024,
                `nach dem Abbruch: ${wieder.status} ${wieder.body.length}`,
            );
        } finally {
            erste?.zu();
            DateiAuslieferung.setzeGrenzen();
        }
    }

    private async leerlaufFall(): Promise<void> {
        const T = DateiAusgabeTests;
        // Beobachtet wird die Serverseite: ein pausierter Leser merkt das Schliessen evtl. erst, wenn er wieder liest.
        try {
            // Bytes: der Leser liest nicht — nach 300 ms ohne Fortschritt bricht der Server ab und gibt die Bytes frei.
            DateiAuslieferung.setzeGrenzen({ leerlaufMs: 300 });
            const h = await this.netz.haltend(`/k/${T.K_BYTES}?modus=gross`);
            try {
                T.erwarte(h.status === 200, `grosser Download: ${h.status}`);
                T.erwarte(DateiAuslieferung.bytesInArbeit >= 16 * 1024 * 1024, 'Download schon vorbei — Test waere leer');
                // Der Leser bleibt offen und still: frei werden die Bytes nur durch den Abbruch des Servers.
                await T.bis(async () => DateiAuslieferung.bytesInArbeit === 0);
            } finally {
                h.zu();
            }
            // Strom mit Gesamtfrist: haengt die Quelle, endet die Auslieferung nach gesamtMs (Leerlauf bleibt lang).
            DateiAuslieferung.setzeGrenzen({ gesamtMs: 300 });
            DaHaengeDog.halte();
            const vorher = DateiAuslieferung.laufendeStroeme;
            const s = await this.netz.haltend(`/k/${T.K_HAENGT}`);
            try {
                T.erwarte(s.status === 200 && DateiAuslieferung.laufendeStroeme === vorher + 1, 'Strom laeuft nicht — Test waere leer');
                await T.bis(async () => DateiAuslieferung.laufendeStroeme === vorher);
            } finally {
                s.zu();
            }
        } finally {
            DaHaengeDog.loese();
            DateiAuslieferung.setzeGrenzen();
        }
    }

    private async abbruchFall(): Promise<void> {
        const T = DateiAusgabeTests;
        const config = (await this.handler.loadKennelConfig(T.K_ABBRUCH))!;
        const vorher = DaQuelleDog.verworfen;
        let geworfen = false;
        try {
            await this.handler.runKennel(config, {}, undefined, undefined, undefined, { source: 'public' }, { dateiAusliefern: true });
        } catch {
            geworfen = true;
        }
        T.erwarte(geworfen, 'der Lauf ist nicht gescheitert — Test waere leer');
        T.erwarte(DaQuelleDog.verworfen === vorher + 1, `Quelle verworfen: ${DaQuelleDog.verworfen - vorher}x statt 1x`);
        // Ueber HTTP: 500, die Quelle ist auch dort verworfen.
        const fehler = await this.holen(`/k/${T.K_ABBRUCH}`);
        T.erwarte(
            fehler.status === 500 && DaQuelleDog.verworfen === vorher + 2,
            `HTTP: ${fehler.status}, ${DaQuelleDog.verworfen - vorher}x`,
        );
    }

    private async systemIdFall(): Promise<void> {
        const T = DateiAusgabeTests;
        const ctrl = this.deps.kennelsController;
        // Vor der Sperre angelegt (Altbestand): er laeuft.
        T.erwarte((await this.holen(`/k/${T.K_SYS_FREMD}`)).status === 200, 'fremder Kennel vor der Sperre');
        ctrl.reserviereSystemIds([T.K_SYS_FREMD, T.K_SYS_FREI]);
        try {
            // Anlegen: gesperrt, auch in anderer Schreibweise; MCP create_kennel ebenso.
            const gross = await ctrl.create({ id: T.K_SYS_FREI.toUpperCase(), dogIds: [], ownerId: T.OWNER });
            T.erwarte(!gross.ok && gross.code === 'id_reserved', `create in Grossbuchstaben: ${JSON.stringify(gross)}`);
            const tool = getKennelTools().find((t) => t.name === 'create_kennel')!;
            const mcp = await tool.handler(
                { id: 'Startup-DA-Sys-Frei', name: 'Squat', dogIds: [] },
                { user: { id: T.OWNER, email: 'da@test.invalid', name: null }, isSuperUser: false },
                this.deps.toolDepsFor(this.handler),
            );
            T.erwarte(!!mcp.isError && String(mcp.content[0]?.text).includes('System-Kennel'), `MCP: ${String(mcp.content[0]?.text)}`);
            // Fremd belegt (Besitzer): /k/ liefert nicht aus — GET, POST und HEAD.
            const get = await this.holen(`/k/${T.K_SYS_FREMD}`);
            T.erwarte(
                get.status === 503 && JSON.parse(get.body.toString()).error === 'system_kennel_blocked',
                `fremd GET: ${get.status} ${get.body.toString().slice(0, 200)}`,
            );
            T.erwarte((await this.holen(`/k/${T.K_SYS_FREMD}`, {}, 'POST')).status === 503, 'fremd POST');
            T.erwarte((await this.holen(`/k/${T.K_SYS_FREMD}`, {}, 'HEAD')).status === 503, 'fremd HEAD');
            // Gegenprobe: ohne Besitzer (System) laeuft er.
            const frei = await this.holen(`/k/${T.K_SYS_FREI}`);
            T.erwarte(frei.status === 200 && frei.body.length === BILD.length, `System-Kennel: ${frei.status}`);
        } finally {
            ctrl.reserviereSystemIds([]);
        }
        // Ohne Plugin (keine Sperre): Anlegen geht, der fremde Kennel laeuft wieder.
        const ohneId = `${T.K_SYS_FREI}-ohne`;
        const ohne = await ctrl.create({ id: ohneId, dogIds: [], ownerId: T.OWNER });
        await ctrl.delete(ohneId).catch(() => undefined);
        T.erwarte(ohne.ok, `ohne Sperre: ${JSON.stringify(ohne)}`);
        T.erwarte((await this.holen(`/k/${T.K_SYS_FREMD}`)).status === 200, 'fremder Kennel ohne Sperre');
    }

    private async pluginFehlerFall(): Promise<void> {
        const T = DateiAusgabeTests;
        const behandelt: string[] = [];
        const plugin: IDogPlugin = {
            version: 1,
            name: 'kaputt',
            erzeuge: () => ({
                routen: [
                    {
                        methode: 'GET',
                        pfad: '/kopf',
                        anmeldung: 'frei',
                        behandle: async () => ({ status: 200, json: { ok: true }, kopf: { 'X-Kaputt': 'a\u007fb' } }),
                    },
                    { methode: 'GET', pfad: '/bigint', anmeldung: 'frei', behandle: async () => ({ status: 200, json: { n: BigInt(1) } }) },
                    {
                        methode: 'POST',
                        pfad: '/roh',
                        anmeldung: 'frei',
                        roh: true,
                        // Liest den Rumpf nicht: die Antwort geht erst nach dem Nachlauf hinaus — der Wurf kommt aus einem Ereignis.
                        behandle: async () => {
                            behandelt.push('roh');
                            return { status: 200, json: { n: BigInt(2) } };
                        },
                    },
                    { methode: 'GET', pfad: '/gut', anmeldung: 'frei', behandle: async () => ({ status: 200, json: { gut: true } }) },
                ],
            }),
        };
        const Klasse = Object.assign(class {}, { plugin });
        const registry = PluginRegistry.ausBaseDogs([Klasse], () => ({ name: '@test/slopdogs-dogs-kaputt' }), {} as IPluginHost, {
            warn: () => undefined,
        });
        T.erwarte(registry.namen.join(',') === 'kaputt', `Plugin nicht registriert: ${registry.namen.join(',')}`);
        const routen = new PluginRouteHandler(registry, new SameOriginGuard(() => undefined));
        const app = express();
        app.use(routen.ohneRoh(express.json()));
        routen.registerRoutes(app);
        const netz = await Netz.start(app);
        try {
            const frist = <X>(p: Promise<X>, was: string): Promise<X> =>
                Promise.race([p, new Promise<X>((_, rej) => setTimeout(() => rej(new Error(`${was}: haengt`)), 5_000))]);
            const kopf = await frist(netz.anfrage('GET', '/api/kaputt/kopf'), 'Kopfzeile');
            T.erwarte(
                kopf.status === 500 && JSON.parse(kopf.body.toString()).error === 'plugin_fehler' && kopf.headers['x-kaputt'] === undefined,
                `Kopfzeile: ${kopf.status} ${kopf.body.toString()}`,
            );
            const big = await frist(netz.anfrage('GET', '/api/kaputt/bigint'), 'BigInt');
            T.erwarte(big.status === 500 && JSON.parse(big.body.toString()).error === 'plugin_fehler', `BigInt: ${big.status}`);
            const roh = await frist(netz.sende('/api/kaputt/roh', Buffer.alloc(4096, 1)), 'Roh mit Nachlauf');
            T.erwarte(behandelt.includes('roh') && (roh.status === 500 || roh.abgebrochen), `Roh: ${roh.status} ${roh.abgebrochen}`);
            // Gegenprobe: eine heile Route antwortet normal — der Prozess lebt.
            const gut = await frist(netz.anfrage('GET', '/api/kaputt/gut'), 'Gegenprobe');
            T.erwarte(gut.status === 200 && JSON.parse(gut.body.toString()).gut === true, `Gegenprobe: ${gut.status}`);
        } finally {
            await netz.close().catch(() => undefined);
        }
    }

    // --- Zweites Review (B2, B3, B5, B6, Punkt 7) ---

    private async dateiTopfFall(): Promise<void> {
        const T = DateiAusgabeTests;
        const ist = async (id: string): Promise<boolean> => this.handler.istDateiLauf((await this.handler.loadKennelConfig(id))!);
        T.erwarte(await ist(T.K_BYTES), 'nur Datei-Lead: kein Datei-Lauf');
        T.erwarte(await ist(T.K_BEGLEIT), 'Datei-Lead + QueryRetriever + BodyRetriever: kein Datei-Lauf');
        T.erwarte(await ist(T.K_LINK), 'Link-Lead: kein Datei-Lauf');
        T.erwarte(!(await ist(T.K_PLUS)), 'Datei-Lead + weiterer Base-Dog: Datei-Lauf');
        T.erwarte(!(await ist(T.K_MIT_SANDBOX)), 'Datei-Lead + Sandbox-Dog: Datei-Lauf');
        T.erwarte(!(await ist(T.K_ROH)) && !(await ist(T.K_S_BYTES)), 'ohne deklarierte Ausgabe: Datei-Lauf');
        const weit = () => new SourceRunGate({ maxInflight: 10, perMinute: 600, burst: 100 });
        const toepfe = () => ({ publicRuns: T.engerTopf('public'), dateiRuns: T.engerTopf('datei'), sources: weit() });
        const grund = (a: Antwort): string => {
            try {
                return String(JSON.parse(a.body.toString()).reason ?? '');
            } catch {
                return '';
            }
        };
        // `public` erschoepft (ein Platz, keine Schlange, ein langer Lauf): Dateien gehen weiter, normale Laeufe nicht.
        const g1 = T.gates(weit(), toepfe());
        await this.mitGates(g1, async (netz) => {
            const lang = netz.anfrage('GET', `/k/${T.K_ROH}?warte=1500`);
            await T.bis(async () => g1.publicRuns.stats().active === 1);
            const normal = await netz.anfrage('GET', `/k/${T.K_ROH}`, { [MiniHttp.USER]: 'DA-TOPF-B' });
            T.erwarte(normal.status === 503 && grund(normal) === 'queue_full', `public voll, normaler Lauf: ${normal.status}`);
            const plus = await netz.anfrage('GET', `/k/${T.K_PLUS}`, { [MiniHttp.USER]: 'DA-TOPF-B' });
            T.erwarte(plus.status === 503 && grund(plus) === 'queue_full', `public voll, Datei-Lead + Base-Dog: ${plus.status}`);
            const datei = await netz.anfrage('GET', `/k/${T.K_BYTES}`);
            T.erwarte(datei.status === 200 && datei.body.length === BILD.length, `public voll, Datei: ${datei.status}`);
            const begleit = await netz.anfrage('GET', `/k/${T.K_BEGLEIT}`);
            T.erwarte(
                begleit.status === 200 && Buffer.compare(begleit.body, Buffer.from(BILD)) === 0,
                `public voll, Lead+Q/B: ${begleit.status}`,
            );
            T.erwarte((await lang).status === 200, 'langer normaler Lauf');
        });
        // Umgekehrt: der Datei-Topf ist erschoepft — normale Laeufe gehen, weitere Dateien nicht.
        const g2 = T.gates(weit(), toepfe());
        await this.mitGates(g2, async (netz) => {
            const lang = netz.anfrage('GET', `/k/${T.K_BYTES}?warte=1500`);
            await T.bis(async () => g2.dateiRuns.stats().active === 1);
            const datei = await netz.anfrage('GET', `/k/${T.K_BEGLEIT}`, { [MiniHttp.USER]: 'DA-TOPF-B' });
            T.erwarte(datei.status === 503 && grund(datei) === 'queue_full', `Datei-Topf voll, Datei: ${datei.status}`);
            const normal = await netz.anfrage('GET', `/k/${T.K_ROH}`);
            T.erwarte(normal.status === 200, `Datei-Topf voll, normaler Lauf: ${normal.status}`);
            const plus = await netz.anfrage('GET', `/k/${T.K_PLUS}`);
            T.erwarte(plus.status === 200, `Datei-Topf voll, Datei-Lead + Base-Dog (normaler Topf): ${plus.status}`);
            T.erwarte((await lang).status === 200, 'langer Datei-Lauf');
        });
    }

    private async dateiJeQuelleFall(): Promise<void> {
        const T = DateiAusgabeTests;
        T.erwarte(
            SourceRunGate.DATEI_MAX_INFLIGHT === 2 &&
                SourceRunGate.DATEI_BURST === 60 &&
                SourceRunGate.DATEI_PER_MINUTE === 120 &&
                SourceRunGate.DATEI_WARTEN_MAX === 16 &&
                SourceRunGate.DATEI_WARTEN_MS === 15_000,
            'Werte',
        );
        const gates = T.gates();
        await this.mitGates(gates, async (netz) => {
            // Eine Galerie: acht Datei-Laeufe einer Quelle zugleich (je 200 ms) und ein normaler daneben. Alle kommen an —
            // was ueber 2 gleichzeitig hinausgeht, wartet in der Schlange der Quelle statt 429.
            const [normal, ...dateien] = await Promise.all([
                netz.anfrage('GET', `/k/${T.K_ROH}?warte=200`),
                ...Array.from({ length: 8 }, (_, i) => netz.anfrage('GET', `/k/${T.K_BYTES}?warte=200&n=${i}`)),
            ]);
            T.erwarte(
                dateien.every((a) => a.status === 200),
                `acht Datei-Laeufe: ${dateien.map((a) => a.status).join(',')}`,
            );
            T.erwarte(normal.status === 200, `normaler Lauf derselben Quelle daneben: ${normal.status}`);
            // Eine andere Quelle ist frei.
            const andere = await netz.anfrage('GET', `/k/${T.K_BYTES}`, { [MiniHttp.USER]: 'DA-QUELLE-B' });
            T.erwarte(andere.status === 200, `andere Quelle: ${andere.status}`);
        });
        // Ueberlauf: 1 gleichzeitig + 1 wartend je Quelle — von vier zugleich kommen zwei an, zwei bekommen 429.
        const eng = new SourceRunGate({ maxInflight: 1, perMinute: 600, burst: 100, wartenMax: 1, wartenMs: 10_000 });
        await this.mitGates(T.gates(eng), async (netz) => {
            const dateien = await Promise.all(Array.from({ length: 4 }, (_, i) => netz.anfrage('GET', `/k/${T.K_BYTES}?warte=300&n=${i}`)));
            const ok = dateien.filter((a) => a.status === 200).length;
            const zu = dateien.filter((a) => a.status === 429 && JSON.parse(a.body.toString()).reason === 'source_concurrency').length;
            T.erwarte(ok === 2 && zu === 2, `Ueberlauf der Schlange: ${dateien.map((a) => a.status).join(',')}`);
        });
    }

    private async linkHaengtFall(): Promise<void> {
        const T = DateiAusgabeTests;
        // Ein Platz im Datei-Topf, keine Schlange, 2 je Quelle: drei haengende Links derselben Quelle kommen nur an, wenn
        // jeder seinen Platz und seine Gleichzeitigkeit vor `quelle.lade` zurueckgibt.
        const gates = T.gates(SourceRunGate.fuerDateien(), { dateiRuns: T.engerTopf('datei') });
        await this.mitGates(gates, async (netz) => {
            const vorher = this.google.wieOft('haengt');
            let fertig = 0;
            const offen: Array<Promise<Antwort>> = [];
            for (let i = 0; i < 3; i++) {
                offen.push(
                    netz.anfrage('GET', `/k/${T.K_LINK}?link=haengt&n=${i}`).then((a) => {
                        fertig++;
                        return a;
                    }),
                );
                await T.bis(async () => this.google.wieOft('haengt') === vorher + i + 1 || fertig > 0);
            }
            T.erwarte(fertig === 0, `ein haengender Link wurde abgewiesen: ${JSON.stringify((await Promise.race(offen)).status)}`);
            T.erwarte(gates.dateiRuns.stats().active === 0, `Datei-Topf belegt, waehrend Google haengt: ${gates.dateiRuns.stats().active}`);
            const bild = await netz.anfrage('GET', `/k/${T.K_BYTES}`);
            T.erwarte(bild.status === 200, `Datei-Lauf derselben Quelle, waehrend drei Links haengen: ${bild.status}`);
            this.google.loese();
            const enden = await Promise.all(offen);
            T.erwarte(
                enden.every((a) => a.status === 502 || a.abgebrochen),
                `haengende Links nach dem Abbruch: ${enden.map((a) => a.status).join(',')}`,
            );
        });
    }

    private async kopfAusQuelleFall(): Promise<void> {
        const T = DateiAusgabeTests;
        const pfad = (link: string) => `/k/${T.K_LINK}?link=${link}`;
        const png = await this.holen(pfad('png'));
        T.erwarte(png.status === 200 && Buffer.compare(png.body, Buffer.from(QUELLE_DATEN)) === 0, `png ${png.status}`);
        T.dateiKoepfe(png, 'Link png');
        T.erwarte(png.headers['content-type'] === 'image/png', `png Typ ${String(png.headers['content-type'])}`);
        T.erwarte(
            String(png.headers['content-disposition']).startsWith('inline; filename="foto.png"'),
            `png Name ${String(png.headers['content-disposition'])}`,
        );
        T.erwarte(
            png.headers['content-length'] === '100' && png.headers.etag === DateiAuslieferung.etagAussen('"g-png-1"'),
            'png Laenge/ETag',
        );
        const teil = await this.holen(pfad('png'), { range: 'bytes=0-9' });
        T.erwarte(
            teil.status === 206 && teil.headers['content-range'] === 'bytes 0-9/100' && teil.headers['content-type'] === 'image/png',
            `png 206 ${teil.status} ${String(teil.headers['content-range'])}`,
        );
        // HTML und SVG aus der Antwort: nie inline, nie ihr Typ.
        for (const [link, name] of [
            ['html', 'seite.html'],
            ['svg', 'datei'],
        ]) {
            const a = await this.holen(pfad(link));
            T.erwarte(a.status === 200, `${link}: ${a.status}`);
            T.dateiKoepfe(a, link);
            T.erwarte(a.headers['content-type'] === 'application/octet-stream', `${link} Typ ${String(a.headers['content-type'])}`);
            T.erwarte(
                String(a.headers['content-disposition']).startsWith(`attachment; filename="${name}"`),
                `${link} Disposition ${String(a.headers['content-disposition'])}`,
            );
            T.erwarte(String(a.headers['content-security-policy']).includes("default-src 'none'"), `${link} CSP`);
        }
        // Ohne Typ und Name: die Vorgabe des Dogs.
        const ohne = await this.holen(pfad('ohne'));
        T.erwarte(
            ohne.status === 200 &&
                ohne.headers['content-type'] === 'application/octet-stream' &&
                String(ohne.headers['content-disposition']).startsWith('attachment; filename="datei"'),
            `ohne Kopf: ${ohne.status} ${String(ohne.headers['content-type'])} ${String(ohne.headers['content-disposition'])}`,
        );
        // Ueber 25 MB laut Content-Length: 413, der Abruf wird abgebrochen.
        const abbruchVorGross = this.google.abgebrochen;
        const gross = await this.holen(pfad('gross'), { accept: 'application/json' });
        T.erwarte(gross.status === 413 && JSON.parse(gross.body.toString()).code === 'zu_gross', `gross ${gross.status}`);
        await T.bis(async () => this.google.abgebrochen > abbruchVorGross);
        // HEAD liest den Rumpf nicht: Kopfzeilen aus der Antwort, Abruf abgebrochen (die Quelle sendet nie zu Ende).
        const abbruchVorHead = this.google.abgebrochen;
        const head = await this.holen(pfad('lang'), {}, 'HEAD');
        T.erwarte(
            head.status === 200 &&
                head.body.length === 0 &&
                head.headers['content-type'] === 'video/mp4' &&
                head.headers['content-length'] === '1000000',
            `HEAD ${head.status} ${String(head.headers['content-type'])} ${String(head.headers['content-length'])}`,
        );
        await T.bis(async () => this.google.abgebrochen > abbruchVorHead);
        // 304 ebenso.
        const abbruchVor304 = this.google.abgebrochen;
        const nicht = await this.holen(pfad('lang'), { 'if-none-match': String(head.headers.etag) });
        T.erwarte(nicht.status === 304 && nicht.headers['content-type'] === 'video/mp4', `304 ${nicht.status}`);
        await T.bis(async () => this.google.abgebrochen > abbruchVor304);
        T.erwarte(DateiAuslieferung.laufendeStroeme === 0, `Stroeme offen: ${DateiAuslieferung.laufendeStroeme}`);
    }

    private async cacheControlFall(): Promise<void> {
        const T = DateiAusgabeTests;
        const OEFFENTLICH = DateiAuslieferung.CACHE_CONTROL_OEFFENTLICH;
        const PRIVAT = DateiAuslieferung.CACHE_CONTROL_PRIVAT;
        const faelle: Array<[string, string, Record<string, string>, string]> = [
            ['anonym, Base-Bytes', `/k/${T.K_BYTES}`, {}, OEFFENTLICH],
            ['anonym, Link', `/k/${T.K_LINK}?link=png`, {}, OEFFENTLICH],
            ['anonym, Sandbox-Bytes', `/k/${T.K_S_BYTES}`, {}, OEFFENTLICH],
            ['angemeldet, Base-Bytes', `/k/${T.K_BYTES}`, { [MiniHttp.USER]: 'DA-CC-NUTZER' }, PRIVAT],
            ['angemeldet (Besitzer), Base-Bytes', `/k/${T.K_BYTES}`, { [MiniHttp.USER]: T.OWNER }, PRIVAT],
            ['angemeldet, Link', `/k/${T.K_LINK}?link=png`, { [MiniHttp.USER]: 'DA-CC-NUTZER' }, PRIVAT],
            ['Super-User', `/k/${T.K_BYTES}`, { [MiniHttp.SUPER]: '1' }, PRIVAT],
            ['anonym, persoenlich (Ablage)', `/k/${T.K_ABLAGE}`, {}, PRIVAT],
            ['anonym, Sandbox mit jsonStore', `/k/${T.K_S_JSON}`, {}, PRIVAT],
        ];
        for (const [label, pfad, kopf, erwartet] of faelle) {
            const a = await this.holen(pfad, kopf);
            T.erwarte(
                a.status === 200 && a.headers['cache-control'] === erwartet,
                `${label}: ${a.status} ${String(a.headers['cache-control'])} ${a.status !== 200 ? a.body.toString().slice(0, 200) : ''}`,
            );
        }
        // Statisch: dieselbe Regel ohne HTTP.
        const config = (await this.handler.loadKennelConfig(T.K_BYTES))!;
        const privat = (await this.handler.loadKennelConfig(T.K_PRIVAT))!;
        T.erwarte(KennelRunHandler.dateiOeffentlich(undefined, false, config), 'ohne Kontext (anonym) nicht oeffentlich');
        T.erwarte(!KennelRunHandler.dateiOeffentlich({ user: null, isSuperUser: false }, true, config), 'persoenlich oeffentlich');
        T.erwarte(!KennelRunHandler.dateiOeffentlich({ user: null, isSuperUser: false }, false, privat), 'privater Kennel oeffentlich');
    }

    private async dateinameFall(): Promise<void> {
        const T = DateiAusgabeTests;
        const teile = (disp: string): { ascii: string; utf8: string } => {
            const m = /filename="([^"]*)"; filename\*=UTF-8''(\S+)$/.exec(disp);
            if (!m) throw new Error(`Disposition ohne beide Teile: ${disp}`);
            return { ascii: m[1], utf8: decodeURIComponent(m[2]) };
        };
        const emojiErwartet = `${'a'.repeat(254)}\u{1F600}`;
        // Unmittelbar: Emoji an Position 255 (frueher: halbes Surrogat → encodeURIComponent wirft).
        const e = teile(DateiTypRegel.disposition('inline', NAME_EMOJI_255));
        T.erwarte(
            e.utf8 === emojiErwartet && e.ascii === `${'a'.repeat(254)}_`,
            `Emoji an 255: ${e.ascii.slice(250)} | ${e.utf8.slice(250)}`,
        );
        const s = DateiTypRegel.disposition('inline', 'x\uD800y.txt');
        T.erwarte(s.includes("filename*=UTF-8''x%EF%BF%BDy.txt"), `einsames Surrogat: ${s}`);
        const rlo = DateiTypRegel.disposition('attachment', 'abc\u202Egpj.exe');
        T.erwarte(rlo === `attachment; filename="abcgpj.exe"; filename*=UTF-8''abcgpj.exe`, `U+202E: ${rlo}`);
        const zw = teile(DateiTypRegel.disposition('inline', '\u200Bnull\u0007breite\u200D.txt'));
        T.erwarte(zw.utf8 === 'nullbreite.txt' && zw.ascii === 'nullbreite.txt', `Cf/Cc: ${JSON.stringify(zw)}`);
        T.erwarte(teile(DateiTypRegel.disposition('inline', '')).utf8 === 'datei', 'leerer Name');
        // Ueber HTTP: Dog-Name mit U+202E und mit Emoji an 255.
        const ohneRlo = (disp: string) => !disp.includes('%E2%80%AE') && !disp.includes('\u202E') && !/[\u0080-\u009f]/.test(disp);
        const dog = await this.holen(`/k/${T.K_BYTES}?name=${encodeURIComponent('abc\u202Egpj.png')}`);
        const dogDisp = String(dog.headers['content-disposition']);
        T.erwarte(
            dog.status === 200 && ohneRlo(dogDisp) && teile(dogDisp).utf8 === 'abcgpj.png',
            `Dog-Name U+202E: ${dog.status} ${dogDisp}`,
        );
        const dogEmoji = await this.holen(`/k/${T.K_BYTES}?name=${encodeURIComponent(NAME_EMOJI_255)}`);
        T.erwarte(
            dogEmoji.status === 200 && teile(String(dogEmoji.headers['content-disposition'])).utf8 === emojiErwartet,
            `Dog-Name Emoji an 255: ${dogEmoji.status}`,
        );
        // Aus der Content-Disposition der Quelle: U+202E in filename* und roh im ASCII-Teil; Emoji an 255 in filename*.
        const stern = await this.holen(`/k/${T.K_LINK}?link=rlo`);
        const sternDisp = String(stern.headers['content-disposition']);
        T.erwarte(
            stern.status === 200 && ohneRlo(sternDisp) && teile(sternDisp).utf8 === 'abcgpj.exe' && teile(sternDisp).ascii === 'abcgpj.exe',
            `Quelle filename* mit U+202E: ${stern.status} ${sternDisp}`,
        );
        const ascii = await this.holen(`/k/${T.K_LINK}?link=rlo-ascii`);
        const asciiDisp = String(ascii.headers['content-disposition']);
        T.erwarte(
            ascii.status === 200 && ohneRlo(asciiDisp) && /gpj\.exe/.test(asciiDisp),
            `Quelle filename= roh: ${ascii.status} ${asciiDisp}`,
        );
        const linkEmoji = await this.holen(`/k/${T.K_LINK}?link=emoji`);
        T.erwarte(
            linkEmoji.status === 200 && teile(String(linkEmoji.headers['content-disposition'])).utf8 === emojiErwartet,
            `Quelle Emoji an 255: ${linkEmoji.status} ${String(linkEmoji.headers['content-disposition']).slice(0, 80)}`,
        );
    }

    private async versionFall(): Promise<void> {
        const T = DateiAusgabeTests;
        const bytes = (await this.handler.loadKennelConfig(T.K_BYTES))!;
        const json = (await this.handler.loadKennelConfig(T.K_R_JSON))!;
        T.erwarte(bytes.id !== T.K_BYTES && json.id !== T.K_R_JSON, 'Versions-ID gleich Lineage — Test waere leer');
        const status = async (method: string, pfad: string): Promise<number> =>
            (await this.holen(pfad, { accept: 'application/json' }, method)).status;
        // Fremde Version unter der eigenen Adresse: 404 auf jedem Weg, der ?version= liest.
        for (const [method, pfad] of [
            ['GET', `/k/${T.K_BYTES}?version=${json.id}`],
            ['POST', `/k/${T.K_BYTES}?version=${json.id}`],
            ['HEAD', `/k/${T.K_R_JSON}?version=${bytes.id}`],
            ['GET', `/k/${T.K_R_JSON}/openapi.json?version=${bytes.id}`],
            ['GET', `/api/kennels/${T.K_R_JSON}/execute?version=${bytes.id}`],
            ['GET', `/api/kennels/${T.K_R_JSON}/run?version=${bytes.id}`],
            ['GET', `/k/${bytes.id}?version=${json.id}`],
            ['GET', `/k/${T.K_BYTES}?version=${bytes.id}&version=${bytes.id}`],
        ]) {
            const s = await status(method, pfad);
            T.erwarte(s === 404, `${method} ${pfad.replace(/[0-9a-f-]{36}/g, '<v>')}: ${s} statt 404`);
        }
        // Eigene Version: 200 — per Lineage und per Versions-ID im Pfad.
        const eigen = await this.holen(`/k/${T.K_BYTES}?version=${bytes.id}`);
        T.erwarte(eigen.status === 200 && Buffer.compare(eigen.body, Buffer.from(BILD)) === 0, `eigene Version: ${eigen.status}`);
        T.erwarte((await status('GET', `/k/${bytes.id}?version=${bytes.id}`)) === 200, 'Versions-ID im Pfad mit eigener Version');
        T.erwarte((await status('GET', `/k/${T.K_R_JSON}/openapi.json?version=${json.id}`)) === 200, 'Spec mit eigener Version');
        T.erwarte((await this.handler.loadKennelConfig(T.K_BYTES, json.id)) === null, 'loadKennelConfig mit fremder Version');
    }

    private async dogFehltFall(): Promise<void> {
        const T = DateiAusgabeTests;
        const vorher = this.laeufe;
        const anonym = await this.holen(`/k/${T.K_FEHLT}`, { accept: 'application/json' });
        const a = JSON.parse(anonym.body.toString());
        // Den Dog nennt die Antwort nur Lesern (W13): der Kennel ist `run-only`, Anonyme duerfen laufen, nicht lesen.
        const config = (await this.handler.loadKennelConfig(T.K_FEHLT))!;
        T.erwarte(accessOf(config as AclEntity, { user: null, isSuperUser: false }) === 'run', 'Anonyme lesen — Test waere leer');
        T.erwarte(
            anonym.status === 404 && a.error === 'dog_unavailable' && !('dog' in a),
            `anonym: ${anonym.status} ${anonym.body.toString()}`,
        );
        const leser = await this.holen(`/k/${T.K_FEHLT}`, { [MiniHttp.USER]: T.OWNER, accept: 'application/json' });
        T.erwarte(
            leser.status === 404 && JSON.parse(leser.body.toString()).dog === 'base:DaGibtEsNicht',
            `Leser: ${leser.status} ${leser.body.toString()}`,
        );
        T.erwarte((await this.holen(`/k/${T.K_FEHLT}`, {}, 'HEAD')).status === 404, 'HEAD');
        T.erwarte((await this.holen(`/k/${T.K_FEHLT}`, {}, 'POST')).status === 404, 'POST');
        T.erwarte((await this.holen(`/api/kennels/${T.K_FEHLT}/execute`)).status === 404, 'execute');
        T.erwarte(this.laeufe === vorher, `ohne Lead-Base-Dog gelaufen (${this.laeufe - vorher})`);
        // Ein fehlender Base-Dog neben einem Lead, der so nie bereit wird ("Nothing to harvest"): 404 statt 500.
        const neben = await this.holen(`/k/${T.K_FEHLT_NEBEN}`, { accept: 'application/json' });
        T.erwarte(
            neben.status === 404 && JSON.parse(neben.body.toString()).error === 'dog_unavailable',
            `fehlender Base-Dog daneben: ${neben.status} ${neben.body.toString()}`,
        );
    }

    // --- Teil 8: Tagesgrenzen und Dateigroesse des Besitzers, Geheimnis-Pruefung ohne Ganz-Kopie ---

    /**
     * Ein Mini-Server, der DateiAuslieferung.liefere direkt ruft (GET und HEAD auf /d): der Handler reicht `abruf`,
     * `maxBytes` und `geheimnisse` noch nicht durch. Jede Anfrage eine eigene Quelle (die Grenze je Quelle greift nicht).
     */
    private async direkt(fall: (netz: Netz, setze: (f: DirektFall) => void) => Promise<void>): Promise<void> {
        let aktuell: DirektFall | null = null;
        let n = 0;
        const app = express();
        app.use(new SecurityHeaders().middleware());
        app.get('/d', (req, res) => {
            const f = aktuell;
            if (!f) {
                res.status(500).end();
                return;
            }
            void DateiAuslieferung.liefere({
                req,
                res,
                head: req.method === 'HEAD',
                datei: f.datei(),
                oeffentlich: false,
                geheim: null,
                quelle: `da-direkt-${n++}`,
                ...f.optionen,
            });
        });
        const netz = await Netz.start(app);
        try {
            await fall(netz, (f) => {
                aktuell = f;
            });
        } finally {
            await netz.close().catch(() => undefined);
        }
    }

    private static bild(): DateiErgebnis {
        return DateiErgebnis.aus({ art: 'datei', name: 'bild.png', mimeType: 'image/png', inhalt: BILD }, 'base');
    }

    /** Eine Quelle ueber QUELLE_DATEN (100 Bytes) mit Bereichen wie DaQuelleDog; zaehlt ihre Abrufe. */
    private static quelle(abrufe: { n: number }, groesse: number | null = 100): DateiErgebnis {
        const quelle: DateiQuelle = {
            lade: async (range) => {
                abrufe.n++;
                const m = range ? /^bytes=(\d+)-(\d+)$/.exec(range) : null;
                if (m) {
                    const [a, b] = [Number(m[1]), Math.min(99, Number(m[2]))];
                    return new Response(QUELLE_DATEN.slice(a, b + 1), {
                        status: 206,
                        headers: { etag: '"q-1"', 'content-range': `bytes ${a}-${b}/100`, 'content-length': String(b - a + 1) },
                    });
                }
                return new Response(QUELLE_DATEN, { status: 200, headers: { etag: '"q-1"', 'content-length': '100' } });
            },
        };
        return DateiErgebnis.aus({ art: 'datei', name: 'q.png', mimeType: 'image/png', groesse, inhalt: quelle }, 'base');
    }

    /** Kurz warten: ein zweites Schliessen (Ende der Antwort nach liefere) haette dann stattgefunden. */
    private static async ruhe(): Promise<void> {
        await new Promise((r) => setTimeout(r, 100));
    }

    private async abrufFall(): Promise<void> {
        const T = DateiAusgabeTests;
        await this.direkt(async (netz, setze) => {
            const fall = async (
                label: string,
                datei: () => DateiErgebnis,
                kopf: Record<string, string>,
                erwartet: { status: number; anmeldung: { erwartet: number | null; beiNull: boolean } | null; bytes: number },
                method = 'GET',
            ): Promise<void> => {
                const spion = new AbrufSpion();
                setze({ datei, optionen: { abruf: spion.abruf } });
                const a = await netz.anfrage(method, '/d', kopf);
                T.erwarte(a.status === erwartet.status, `${label}: ${a.status} ${a.body.toString().slice(0, 200)}`);
                if (erwartet.anmeldung) await T.bis(async () => spion.geschlossen > 0);
                await T.ruhe();
                const soll = erwartet.anmeldung ? [erwartet.anmeldung] : [];
                T.erwarte(
                    JSON.stringify(spion.anmeldungen) === JSON.stringify(soll),
                    `${label}: Anmeldungen ${JSON.stringify(spion.anmeldungen)} statt ${JSON.stringify(soll)}`,
                );
                T.erwarte(spion.gezaehlt === erwartet.bytes, `${label}: ${spion.gezaehlt} Bytes gezaehlt statt ${erwartet.bytes}`);
                T.erwarte(
                    spion.geschlossen === (erwartet.anmeldung ? 1 : 0),
                    `${label}: ${spion.geschlossen}x geschlossen statt ${erwartet.anmeldung ? 1 : 0}x`,
                );
            };
            // Bytes: 200 ganz, 206 mitten (Laenge des Bereichs, nicht ab 0), 206 ab Byte 0.
            await fall('Bytes 200', T.bild, {}, { status: 200, anmeldung: { erwartet: 1000, beiNull: true }, bytes: 1000 });
            await fall(
                'Bytes 206',
                T.bild,
                { range: 'bytes=100-199' },
                { status: 206, anmeldung: { erwartet: 100, beiNull: false }, bytes: 100 },
            );
            // Teil 8 / Xata M1: ein grosser Bereich (`bytes=1-`) zaehlt als Abruf, sonst umgeht er das Abruf-Limit.
            await fall(
                'Bytes 206 ab 1',
                T.bild,
                { range: 'bytes=1-' },
                { status: 206, anmeldung: { erwartet: 999, beiNull: true }, bytes: 999 },
            );
            await fall(
                'Bytes 206 ab 0',
                T.bild,
                { range: 'bytes=0-9' },
                { status: 206, anmeldung: { erwartet: 10, beiNull: true }, bytes: 10 },
            );
            // Ohne Rumpf: keine Anmeldung.
            await fall('Bytes HEAD', T.bild, {}, { status: 200, anmeldung: null, bytes: 0 }, 'HEAD');
            const etag = (await netz.anfrage('HEAD', '/d')).headers.etag as string;
            T.erwarte(!!etag, 'Bytes ohne ETag — 304-Fall waere leer');
            await fall('Bytes 304', T.bild, { 'if-none-match': etag }, { status: 304, anmeldung: null, bytes: 0 });
            await fall('Bytes 416', T.bild, { range: 'bytes=5000-' }, { status: 416, anmeldung: null, bytes: 0 });
            // Strom: Laenge unbekannt, beginnt bei 0; HEAD ohne Anmeldung.
            const strom = () =>
                DateiErgebnis.aus(
                    {
                        art: 'datei',
                        name: 's.txt',
                        mimeType: 'text/plain',
                        inhalt: teileStrom([Buffer.from('eins-'), Buffer.from('zwei')]),
                    },
                    'base',
                );
            await fall('Strom 200', strom, {}, { status: 200, anmeldung: { erwartet: null, beiNull: true }, bytes: 9 });
            await fall('Strom HEAD', strom, {}, { status: 200, anmeldung: null, bytes: 0 }, 'HEAD');
            // Quelle: Laenge aus der Antwort, Bereich mitten und ab 0; HEAD und 416 ohne Anmeldung.
            const abrufe = { n: 0 };
            const quelle = () => T.quelle(abrufe);
            await fall('Quelle 200', quelle, {}, { status: 200, anmeldung: { erwartet: 100, beiNull: true }, bytes: 100 });
            await fall(
                'Quelle 206',
                quelle,
                { range: 'bytes=10-19' },
                { status: 206, anmeldung: { erwartet: 10, beiNull: false }, bytes: 10 },
            );
            await fall(
                'Quelle 206 ab 1',
                quelle,
                { range: 'bytes=1-99' },
                { status: 206, anmeldung: { erwartet: 99, beiNull: true }, bytes: 99 },
            );
            await fall(
                'Quelle 206 ab 0',
                quelle,
                { range: 'bytes=0-49' },
                { status: 206, anmeldung: { erwartet: 50, beiNull: true }, bytes: 50 },
            );
            await fall('Quelle HEAD', quelle, {}, { status: 200, anmeldung: null, bytes: 0 }, 'HEAD');
            await fall('Quelle 416', quelle, { range: 'bytes=500-' }, { status: 416, anmeldung: null, bytes: 0 });

            // Tagesgrenze voll: 429 tageslimit_besitzer — JSON statt Datei, kein Datei-Kopf, Retry-After bis Mitternacht.
            for (const [label, datei] of [
                ['Bytes', T.bild],
                ['Strom', strom],
                ['Quelle', quelle],
            ] as const) {
                const voll = new AbrufSpion(true);
                setze({ datei, optionen: { abruf: voll.abruf } });
                const a = await netz.anfrage('GET', '/d', label === 'Strom' ? {} : { range: 'bytes=0-9' });
                const j = (() => {
                    try {
                        return JSON.parse(a.body.toString());
                    } catch {
                        return null;
                    }
                })();
                const nach = Number(a.headers['retry-after']);
                T.erwarte(
                    a.status === 429 &&
                        j?.code === 'tageslimit_besitzer' &&
                        /owner/.test(String(j?.message)) &&
                        String(a.headers['content-type']).startsWith('application/json') &&
                        a.headers['content-range'] === undefined &&
                        a.headers['content-disposition'] === undefined &&
                        Number.isInteger(nach) &&
                        nach >= 1 &&
                        nach <= 86_400 &&
                        voll.anmeldungen.length === 1,
                    `${label} voll: ${a.status} ${a.body.toString().slice(0, 200)} Retry-After ${String(a.headers['retry-after'])}`,
                );
            }
        });
        // Retry-After: Sekunden bis Mitternacht in Berlin (23:59:30 MEZ → 30).
        const s = DateiAuslieferung.sekundenBisTageswechsel(new Date('2026-12-15T22:59:30Z'));
        T.erwarte(s === 30, `sekundenBisTageswechsel ${s} statt 30`);
    }

    private async zaehlerFall(): Promise<void> {
        const T = DateiAusgabeTests;
        await this.direkt(async (netz, setze) => {
            // Ein Strom, der nach dem ersten Stueck haengt: der Leser bricht ab → Zaehler mit genau dem Stueck, einmal zu,
            // der Strom des Dogs abgebrochen (reader.cancel).
            const abbruch = { n: 0 };
            const spion = new AbrufSpion();
            setze({
                datei: () =>
                    DateiErgebnis.aus(
                        {
                            art: 'datei',
                            name: 'h.txt',
                            mimeType: 'text/plain',
                            inhalt: new ReadableStream<Uint8Array>({
                                start(c) {
                                    c.enqueue(new TextEncoder().encode('anfang-'));
                                },
                                pull: () => new Promise<void>(() => undefined),
                                cancel() {
                                    abbruch.n++;
                                },
                            }),
                        },
                        'base',
                    ),
                optionen: { abruf: spion.abruf },
            });
            const h = await netz.haltend('/d');
            try {
                T.erwarte(h.status === 200, `haengender Strom: ${h.status}`);
                await T.bis(async () => spion.gezaehlt === 7);
                T.erwarte(spion.geschlossen === 0, 'Zaehler zu, bevor der Strom endet');
            } finally {
                h.zu();
            }
            await T.bis(async () => spion.geschlossen > 0 && abbruch.n > 0);
            await T.ruhe();
            T.erwarte(
                spion.gezaehlt === 7 && spion.geschlossen === 1 && abbruch.n === 1,
                `Abbruch: ${spion.gezaehlt} Bytes, ${spion.geschlossen}x zu, Strom ${abbruch.n}x abgebrochen`,
            );
            await T.bis(async () => DateiAuslieferung.laufendeStroeme === 0);

            // Ein grosser Strom in ungleichen Teilen (auch ein Riesen-Teil): jedes Byte gezaehlt, einmal zu.
            const teile = [1, 10, 70_000, 5, 200_000, 3].map((n) => randomBytes(n));
            const gesamt = teile.reduce((s, t) => s + t.byteLength, 0);
            const voll = new AbrufSpion();
            setze({
                datei: () =>
                    DateiErgebnis.aus(
                        { art: 'datei', name: 'g.bin', mimeType: 'application/octet-stream', inhalt: teileStrom(teile) },
                        'base',
                    ),
                optionen: { abruf: voll.abruf },
            });
            const g = await netz.anfrage('GET', '/d');
            await T.bis(async () => voll.geschlossen > 0);
            await T.ruhe();
            T.erwarte(
                g.status === 200 && g.body.equals(Buffer.concat(teile)) && voll.gezaehlt === gesamt && voll.geschlossen === 1,
                `grosser Strom: ${g.status}, ${g.body.length}/${gesamt} Bytes, ${voll.gezaehlt} gezaehlt, ${voll.geschlossen}x zu`,
            );

            // Bytes, deren Leser mitten drin geht: weniger als alles gezaehlt, einmal zu. 16 MiB wie im M3-Fall: mehr, als
            // Socket-Puffer schlucken.
            const gross = new Uint8Array(16 * 1024 * 1024).fill(3);
            const halb = new AbrufSpion();
            setze({
                datei: () =>
                    DateiErgebnis.aus({ art: 'datei', name: 'b.bin', mimeType: 'application/octet-stream', inhalt: gross }, 'base'),
                optionen: { abruf: halb.abruf },
            });
            const b = await netz.haltend('/d');
            try {
                T.erwarte(b.status === 200, `grosse Bytes: ${b.status}`);
                await T.bis(async () => halb.gezaehlt > 0);
            } finally {
                b.zu();
            }
            await T.bis(async () => halb.geschlossen > 0);
            await T.ruhe();
            T.erwarte(
                halb.geschlossen === 1 && halb.gezaehlt > 0 && halb.gezaehlt < gross.byteLength,
                `Bytes abgebrochen: ${halb.gezaehlt} gezaehlt, ${halb.geschlossen}x zu`,
            );
            await T.bis(async () => DateiAuslieferung.bytesInArbeit === 0);
        });
    }

    private async maxBytesFall(): Promise<void> {
        const T = DateiAusgabeTests;
        await this.direkt(async (netz, setze) => {
            const code = (a: Antwort): string => {
                try {
                    return String(JSON.parse(a.body.toString()).code);
                } catch {
                    return '';
                }
            };
            // Bytes mit bekannter Laenge: ueber der Grenze 413 (auch HEAD), ohne Anmeldung; genau auf der Grenze 200.
            const spion = new AbrufSpion();
            setze({ datei: T.bild, optionen: { abruf: spion.abruf, maxBytes: 999 } });
            const zuGross = await netz.anfrage('GET', '/d');
            T.erwarte(zuGross.status === 413 && code(zuGross) === 'zu_gross', `Bytes ueber maxBytes: ${zuGross.status} ${code(zuGross)}`);
            T.erwarte((await netz.anfrage('HEAD', '/d')).status === 413, 'Bytes ueber maxBytes, HEAD');
            T.erwarte(spion.anmeldungen.length === 0, `Anmeldung trotz 413: ${spion.anmeldungen.length}`);
            setze({ datei: T.bild, optionen: { maxBytes: 1000 } });
            const passt = await netz.anfrage('GET', '/d');
            T.erwarte(passt.status === 200 && passt.body.length === 1000, `Bytes genau maxBytes: ${passt.status}`);
            // Hoeher als DATEI_MAX_BYTES gilt nicht: die Grenze des Dienstes bleibt (die Datei hier ist klein, also 200).
            setze({ datei: T.bild, optionen: { maxBytes: DATEI_MAX_BYTES * 4 } });
            T.erwarte((await netz.anfrage('GET', '/d')).status === 200, 'maxBytes ueber DATEI_MAX_BYTES');

            // Quelle mit bekannter Groesse (Dog) oder Content-Length: 413; die Quelle wird bei bekannter Groesse nicht gefragt.
            const abrufe = { n: 0 };
            setze({ datei: () => T.quelle(abrufe), optionen: { maxBytes: 50 } });
            const q = await netz.anfrage('GET', '/d');
            T.erwarte(
                q.status === 413 && code(q) === 'zu_gross' && abrufe.n === 0,
                `Quelle (groesse 100) ueber 50: ${q.status}, ${abrufe.n} Abrufe`,
            );
            setze({ datei: () => T.quelle(abrufe, null), optionen: { maxBytes: 50 } });
            const qLaenge = await netz.anfrage('GET', '/d');
            T.erwarte(qLaenge.status === 413 && abrufe.n === 1, `Quelle (Content-Length 100) ueber 50: ${qLaenge.status}`);

            // Unbekannte Laenge (Strom, Quelle ohne Content-Length): Abbruch, sobald mehr flossen; gezaehlt nur, was hinausging.
            const strom = new AbrufSpion();
            setze({
                datei: () =>
                    DateiErgebnis.aus(
                        {
                            art: 'datei',
                            name: 's.txt',
                            mimeType: 'text/plain',
                            inhalt: teileStrom(['eins-', 'zwei-', 'drei'].map((t) => Buffer.from(t))),
                        },
                        'base',
                    ),
                optionen: { abruf: strom.abruf, maxBytes: 10 },
            });
            const s = await netz.anfrage('GET', '/d');
            await T.bis(async () => strom.geschlossen > 0);
            await T.ruhe();
            // Wie viel der zwei erlaubten Teile vor dem Abbruch noch an die Antwort ging, haengt am Takt: nie mehr als 10, nie
            // weniger als beim Leser ankam.
            T.erwarte(
                s.abgebrochen &&
                    s.body.length <= strom.gezaehlt &&
                    strom.gezaehlt <= 10 &&
                    strom.anmeldungen.length === 1 &&
                    strom.geschlossen === 1,
                `Strom ueber maxBytes: ${s.status} abgebrochen=${s.abgebrochen} ${s.body.length} Bytes, ${strom.gezaehlt} gezaehlt`,
            );
            const ohneLaenge: DateiQuelle = {
                lade: async () =>
                    new Response(teileStrom([QUELLE_DATEN.slice(0, 50), QUELLE_DATEN.slice(50)]), {
                        status: 200,
                        headers: { etag: '"o-1"' },
                    }),
            };
            setze({
                datei: () => DateiErgebnis.aus({ art: 'datei', name: 'o.png', mimeType: 'image/png', inhalt: ohneLaenge }, 'base'),
                optionen: { maxBytes: 60 },
            });
            const o = await netz.anfrage('GET', '/d');
            T.erwarte(
                o.abgebrochen && o.body.length <= 60,
                `Quelle ohne Laenge ueber maxBytes: abgebrochen=${o.abgebrochen} ${o.body.length}`,
            );
        });
        // Abgebrochene Stroeme geben ihren Platz erst frei, wenn liefere zurueckkehrt — kurz nach dem Ende beim Leser.
        await T.bis(async () => DateiAuslieferung.laufendeStroeme === 0);
    }

    private async geheimFensterFall(): Promise<void> {
        const T = DateiAusgabeTests;
        const wert = DaGeheimDog.wert;
        const muster = DateiAuslieferung.geheimnisBytes([wert, Buffer.from(wert).toString('base64'), wert]);
        T.erwarte(muster.length === 2, `geheimnisBytes: ${muster.length} Muster statt 2 (doppelte fallen weg)`);
        const latin = DateiAuslieferung.geheimnisBytes(['äbcdefgh', '€uro-1234', '']);
        T.erwarte(latin.length === 3, `geheimnisBytes mit latin1/Euro: ${latin.length} Muster statt 3`);
        // Der Text-Rueckfall bekommt nie mehr als ein Fenster; die Byte-Suche gibt ihm nur Name und Typ.
        const block = DateiAuslieferung.PRUEF_BLOCK_BYTES;
        const fenster = block + DateiAuslieferung.TEXT_UEBERLAPP;
        let laengste = 0;
        const geheim = (t: string): boolean => {
            laengste = Math.max(laengste, t.length);
            return t.includes(wert);
        };
        const inhalt = (vorher: number, gesamt: number): Buffer =>
            Buffer.concat([Buffer.alloc(vorher, 'x'), Buffer.from(wert), Buffer.alloc(gesamt - vorher - wert.length, 'y')]);
        const code = (a: Antwort): string => {
            try {
                return String(JSON.parse(a.body.toString()).code);
            } catch {
                return '';
            }
        };
        await this.direkt(async (netz, setze) => {
            // Bytes (300 KB), der Wert ueber einer Blockgrenze: Text-Rueckfall in Fenstern, Byte-Suche ohne Text.
            const bytes = inhalt(block - 10, 300_000);
            const bytesDatei = () =>
                DateiErgebnis.aus({ art: 'datei', name: 'g.bin', mimeType: 'application/octet-stream', inhalt: bytes }, 'base');
            laengste = 0;
            setze({ datei: bytesDatei, optionen: { geheim } });
            const text = await netz.anfrage('GET', '/d');
            T.erwarte(text.status === 502 && code(text) === 'datei_geheimnis', `Bytes, Text-Rueckfall: ${text.status} ${code(text)}`);
            T.erwarte(laengste > 0 && laengste <= fenster, `Text-Rueckfall las ${laengste} Zeichen am Stueck (Fenster ${fenster})`);
            laengste = 0;
            setze({ datei: bytesDatei, optionen: { geheim, geheimnisse: () => muster } });
            const byte = await netz.anfrage('GET', '/d');
            T.erwarte(byte.status === 502 && code(byte) === 'datei_geheimnis', `Bytes, Byte-Suche: ${byte.status} ${code(byte)}`);
            T.erwarte(laengste < 100, `Byte-Suche gab dem Text-Rueckfall ${laengste} Zeichen`);

            // Strom: der Wert ueber eine Stueckgrenze (Byte-Suche) und ueber eine Blockgrenze in einem Riesen-Stueck (Text).
            const geteilt = () =>
                DateiErgebnis.aus(
                    {
                        art: 'datei',
                        name: 'g.txt',
                        mimeType: 'text/plain',
                        inhalt: teileStrom([
                            Buffer.from('A'.repeat(1000) + wert.slice(0, 6)),
                            Buffer.from(wert.slice(6) + 'B'.repeat(1000)),
                        ]),
                    },
                    'base',
                );
            laengste = 0;
            setze({ datei: geteilt, optionen: { geheim, geheimnisse: () => muster } });
            const naht = await netz.anfrage('GET', '/d');
            T.erwarte(
                naht.abgebrochen && !naht.body.includes(wert) && !naht.body.includes(wert.slice(0, 6)) && laengste < 100,
                `Strom, Wert ueber der Stueckgrenze: abgebrochen=${naht.abgebrochen}, ${naht.body.length} Bytes, Text ${laengste}`,
            );
            laengste = 0;
            const riesig = inhalt(2 * block - 10, 300_000);
            setze({
                datei: () =>
                    DateiErgebnis.aus({ art: 'datei', name: 'r.txt', mimeType: 'text/plain', inhalt: teileStrom([riesig]) }, 'base'),
                optionen: { geheim },
            });
            const block2 = await netz.anfrage('GET', '/d');
            T.erwarte(
                block2.abgebrochen && !block2.body.includes(wert) && laengste > 0 && laengste <= fenster,
                `Strom, Wert ueber der Blockgrenze im Riesen-Stueck: abgebrochen=${block2.abgebrochen}, Text ${laengste} (Fenster ${fenster})`,
            );

            // Ohne Wert: der Strom kommt Byte fuer Byte unverfaelscht an (Rest und Naht richtig weitergegeben), beide Wege.
            const teile = [1, 10, 70_000, 5, 200_000, 3, 17].map((n) => randomBytes(n));
            for (const [label, optionen] of [
                ['Byte-Suche', { geheimnisse: () => muster }],
                ['Text-Rueckfall', { geheim }],
            ] as const) {
                setze({
                    datei: () =>
                        DateiErgebnis.aus(
                            { art: 'datei', name: 'z.bin', mimeType: 'application/octet-stream', inhalt: teileStrom(teile) },
                            'base',
                        ),
                    optionen,
                });
                const a = await netz.anfrage('GET', '/d');
                T.erwarte(
                    a.status === 200 && !a.abgebrochen && a.body.equals(Buffer.concat(teile)),
                    `${label}: sauberer Strom verfaelscht (${a.status}, ${a.body.length} Bytes)`,
                );
            }
        });
    }

    /** Wartet (hoechstens 3 s), bis die Bedingung gilt; sonst Fehler. */
    private static async bis(bedingung: () => Promise<boolean>): Promise<void> {
        const ende = Date.now() + 3_000;
        while (!(await bedingung())) {
            if (Date.now() > ende) throw new Error('Bedingung nach 3 s nicht erfuellt');
            await new Promise((r) => setTimeout(r, 50));
        }
    }
}
