/**
 * Teil 8 (Punkt 4) — Datei-Grenzen des Besitzers: groesste Datei und Besucher-Downloads je Tag (Anzahl, MB).
 *
 * Drei Tueren und der Zaehler:
 *   - REST `GET/PUT /api/verbindungen/google/grenzen`: nur angemeldet, nur das eigene Konto, Same-Origin, Pruefung (400).
 *   - MCP `set_verbindung_einstellungen` und `list_keys` (`dateiGrenzen`, auch ohne Google-Verbindung).
 *   - `DateiGrenzen.reserviere` direkt: Besitzer zaehlt nie, 0/0 schreibt nichts, Anzahl- und MB-Grenze, Tageswechsel,
 *     `schliesse` gleicht ab (idempotent), parallele Reservierungen ueberschreiten die Anzahl nie.
 *
 * Keine echte Google-Verbindung (der OAuth-Klient hat ein `fetch`, das jeden Aufruf ablehnt); die Auth-DB ist die echte.
 * Alles, was die Suite anlegt (Nutzer-IDs mit Praefix), raeumt `run()` wieder ab.
 */
import { randomBytes } from 'crypto';
import express from 'express';
import { VerbindungenRouteHandler } from '../../api/routes/VerbindungenRouteHandler';
import { SameOriginGuard } from '../../mcp/auth/sameOriginGuard';
import type { AuthCtx } from '../../mcp/auth/middleware';
import { getKeyTools } from '../../mcp/tools/keys';
import type { ToolDeps } from '../../mcp/tools/types';
import { KeyStoreService, MasterKeyring } from '../../services/KeyStoreService';
import { AnmeldungsKatalog } from '../../services/anmeldungen/AnmeldungsKatalog';
import { DateiGrenzen, type DateiGrenzenPrisma } from '../../services/dateien/DateiGrenzen';
import { GoogleOAuthKlient } from '../../services/verbindungen/GoogleOAuth';
import { GoogleVerbindungen } from '../../services/verbindungen/GoogleVerbindungen';
import { VerbindungsStore } from '../../services/verbindungen/VerbindungsStore';
import { createPrismaAuthClient } from '../../store/createPrismaAuthClient';
import type { PrismaClient } from '../../store/generated/prisma-auth-client';
import { MiniHttp } from './miniHttp';
import type { TestResultSink } from './packageCandidates';

const KIB = 1024;
const TAG_MS = 24 * 60 * 60 * 1000;

export class GrenzenTests {
    private static readonly PREFIX = 'grenzentest-';

    private readonly A = `${GrenzenTests.PREFIX}a-${randomBytes(4).toString('hex')}`;
    private readonly B = `${GrenzenTests.PREFIX}b-${randomBytes(4).toString('hex')}`;
    private readonly L = `${GrenzenTests.PREFIX}leser-${randomBytes(4).toString('hex')}`;
    private readonly keyring = MasterKeyring.fromKeys({ 1: randomBytes(32) });
    private readonly uhr = { jetzt: new Date('2026-12-14T10:00:00Z') };
    private prisma!: PrismaClient;
    private grenzen!: DateiGrenzen;
    private google!: GoogleVerbindungen;

    constructor(private readonly addResult: TestResultSink) {}

    async run(): Promise<void> {
        try {
            this.prisma = createPrismaAuthClient();
            this.grenzen = new DateiGrenzen(this.prisma as unknown as DateiGrenzenPrisma, () => this.uhr.jetzt.getTime());
            const keinNetz = async (): Promise<Response> => {
                throw new Error('Kein Netz in den Grenzen-Tests');
            };
            this.google = new GoogleVerbindungen(
                new VerbindungsStore(this.prisma, this.keyring, () => this.uhr.jetzt.getTime()),
                new GoogleOAuthKlient(
                    { clientId: 'grenzen-client', clientSecret: 'grenzen-secret', redirectUri: 'http://slopdogs.test/cb' },
                    keinNetz,
                ),
                { fetch: keinNetz, now: () => this.uhr.jetzt.getTime() },
            );
            await this.aufraeumen();
        } catch (error) {
            this.addResult('Grenzen: Auth-DB mit DateiGrenze erreichbar', false, String(error));
            await this.prisma?.$disconnect().catch(() => undefined);
            return;
        }
        try {
            await this.check('Grenzen: REST GET/PUT nur angemeldet, nur das eigene Konto, ohne Google-Verbindung', () => this.restFall());
            await this.check('Grenzen: REST Pruefung (0/26 MB, negativ, Kommazahl → 400; "12" als Text ok) und Same-Origin', () =>
                this.restPruefungFall(),
            );
            await this.check('Grenzen: MCP set_verbindung_einstellungen (Text-Zahl, Grenzwerte, Fehler) und list_keys dateiGrenzen', () =>
                this.mcpFall(),
            );
            await this.check('Grenzen: der Besitzer zaehlt nie; beide Grenzen 0 → es wird nichts geschrieben', () => this.besitzerFall());
            await this.check('Grenzen: Anzahl-Grenze greift genau bei N, Bereichs-Anfragen zaehlen nicht als Abruf', () =>
                this.anzahlFall(),
            );
            await this.check('Grenzen: MB-Grenze mit erwarteten Bytes (zu gross, Summe, genau voll)', () => this.mbFall());
            await this.check('Grenzen: neuer Tag (Europe/Berlin) setzt den Zaehler zurueck', () => this.tagFall());
            await this.check('Grenzen: parallele Abrufe ohne Laenge sprengen die MB-Grenze nicht (Nira-PoC)', () =>
                this.parallelOhneLaengeFall(),
            );
            await this.check('Grenzen: schliesse gleicht die Bytes ab (bekannte und unbekannte Laenge) und ist idempotent', () =>
                this.schliesseFall(),
            );
            await this.check('Grenzen: parallele Reservierungen (N+3) ueberschreiten die Anzahl nie und erreichen N', () =>
                this.parallelFall(),
            );
        } finally {
            await this.aufraeumen().catch(() => undefined);
            await this.prisma.$disconnect().catch(() => undefined);
        }
    }

    // --- Werkzeuge der Suite ---

    private async check(name: string, fall: () => Promise<void>): Promise<void> {
        try {
            await fall();
            this.addResult(name, true);
        } catch (error) {
            this.addResult(name, false, String(error));
        }
    }

    private async aufraeumen(): Promise<void> {
        await this.prisma.dateiGrenze.deleteMany({ where: { userId: { startsWith: GrenzenTests.PREFIX } } });
    }

    private async neu(): Promise<void> {
        await this.aufraeumen();
        this.uhr.jetzt = new Date('2026-12-14T10:00:00Z');
    }

    private static erwarte(bedingung: boolean, text: string): void {
        if (!bedingung) throw new Error(text);
    }

    private als(id: string | null): AuthCtx {
        return id ? { user: { id, email: `${id}@test.invalid`, name: null }, isSuperUser: false } : { user: null, isSuperUser: false };
    }

    /** Was die Datenbank fuer den Besitzer zaehlt (Roh-Zeile), null ohne Zeile. */
    private zeile(userId: string) {
        return this.prisma.dateiGrenze.findUnique({ where: { userId } });
    }

    private async reserviere(besitzer: string, leser: string | null, bytes: number | null, zaehltAlsAbruf = true) {
        return this.grenzen.reserviere(besitzer, leser, bytes, zaehltAlsAbruf);
    }

    private async restApp(grenzen: DateiGrenzen | null = this.grenzen): Promise<MiniHttp> {
        const katalog = AnmeldungsKatalog.ausBaseDogs([], () => null);
        const app = express();
        app.use(express.json());
        app.use(MiniHttp.identity());
        new VerbindungenRouteHandler(
            katalog,
            new KeyStoreService(this.prisma, this.keyring),
            this.google,
            new SameOriginGuard(() => 'http://slopdogs.test'),
            grenzen,
        ).registerRoutes(app);
        return MiniHttp.start(app);
    }

    // --- Faelle: REST ---

    private async restFall(): Promise<void> {
        await this.neu();
        const server = await this.restApp();
        try {
            const pfad = '/api/verbindungen/google/grenzen';
            const a = { [MiniHttp.USER]: this.A };
            const b = { [MiniHttp.USER]: this.B };
            const anonym = await server.request('GET', pfad);
            const anonymPut = await server.request('PUT', pfad, {}, { maxDateiMb: 5 });
            GrenzenTests.erwarte(anonym.status === 401 && anonymPut.status === 401, `anonym: ${anonym.status} ${anonymPut.status}`);
            GrenzenTests.erwarte((await this.zeile(this.A)) === null, 'anonymes PUT hat eine Zeile angelegt');

            // Ohne Google-Verbindung: Standard, mit heute-Stand.
            const standard = JSON.parse((await server.request('GET', pfad, a)).body) as Record<string, unknown>;
            const heute = standard.heute as { tag: string; abrufe: number; mb: number } | undefined;
            GrenzenTests.erwarte(
                standard.maxDateiMb === 25 &&
                    standard.besucherAbrufeTag === 0 &&
                    standard.besucherMbTag === 0 &&
                    heute?.tag === '2026-12-14' &&
                    heute.abrufe === 0 &&
                    heute.mb === 0,
                `Standard: ${JSON.stringify(standard)}`,
            );

            const gesetzt = await server.request('PUT', pfad, a, { maxDateiMb: 12, besucherAbrufeTag: 30, besucherMbTag: 500 });
            const g = JSON.parse(gesetzt.body) as Record<string, unknown>;
            GrenzenTests.erwarte(
                gesetzt.status === 200 && g.maxDateiMb === 12 && g.besucherAbrufeTag === 30 && g.besucherMbTag === 500 && !!g.heute,
                `PUT: ${gesetzt.status} ${gesetzt.body}`,
            );

            // Teilweise: fehlende Felder bleiben.
            const teil = JSON.parse((await server.request('PUT', pfad, a, { besucherAbrufeTag: 10 })).body) as Record<string, unknown>;
            GrenzenTests.erwarte(
                teil.maxDateiMb === 12 && teil.besucherAbrufeTag === 10 && teil.besucherMbTag === 500,
                `teilweise: ${JSON.stringify(teil)}`,
            );

            // Nur das eigene Konto: B sieht die Standardwerte; eine userId im Body aendert nichts bei A.
            const bSieht = JSON.parse((await server.request('GET', pfad, b)).body) as Record<string, unknown>;
            GrenzenTests.erwarte(bSieht.maxDateiMb === 25 && bSieht.besucherAbrufeTag === 0, `B sieht: ${JSON.stringify(bSieht)}`);
            const fremd = await server.request('PUT', pfad, b, { userId: this.A, maxDateiMb: 3 });
            const aDanach = await this.grenzen.lese(this.A);
            const bDanach = await this.grenzen.lese(this.B);
            GrenzenTests.erwarte(
                fremd.status === 200 && aDanach.maxDateiMb === 12 && bDanach.maxDateiMb === 3,
                `fremde userId im Body: ${fremd.status} A=${aDanach.maxDateiMb} B=${bDanach.maxDateiMb}`,
            );

            // Der Zaehlerstand erscheint in `heute`.
            await this.grenzen.reserviere(this.A, this.L, 20 * KIB);
            const mitZaehler = JSON.parse((await server.request('GET', pfad, a)).body) as { heute: { abrufe: number; mb: number } };
            GrenzenTests.erwarte(
                mitZaehler.heute.abrufe === 1 && mitZaehler.heute.mb === 0.02,
                `heute: ${JSON.stringify(mitZaehler.heute)}`,
            );
            GrenzenTests.erwarte(!gesetzt.body.includes('userId'), 'userId in der Antwort');
        } finally {
            await server.close();
        }
        // Ohne DateiGrenzen im Server: 503, kein Absturz.
        const ohne = await this.restApp(null);
        try {
            const r = await ohne.request('GET', '/api/verbindungen/google/grenzen', { [MiniHttp.USER]: this.A });
            GrenzenTests.erwarte(r.status === 503 && JSON.parse(r.body).error === 'grenzen_aus', `ohne Grenzen: ${r.status} ${r.body}`);
        } finally {
            await ohne.close();
        }
    }

    private async restPruefungFall(): Promise<void> {
        await this.neu();
        const server = await this.restApp();
        try {
            const pfad = '/api/verbindungen/google/grenzen';
            const a = { [MiniHttp.USER]: this.A };
            const fremdeSeite = await server.request('PUT', pfad, { ...a, origin: 'https://evil.example' }, { maxDateiMb: 5 });
            GrenzenTests.erwarte(fremdeSeite.status === 403, `fremde Seite: ${fremdeSeite.status}`);
            GrenzenTests.erwarte((await this.zeile(this.A)) === null, 'fremde Seite hat geschrieben');
            for (const body of [
                { maxDateiMb: 0 },
                { maxDateiMb: 26 },
                { maxDateiMb: -1 },
                { maxDateiMb: 1.5 },
                { maxDateiMb: 'viel' },
                { besucherAbrufeTag: -1 },
                { besucherAbrufeTag: 100001 },
                { besucherMbTag: 102401 },
                { besucherMbTag: null },
            ]) {
                const r = await server.request('PUT', pfad, a, body);
                const antwort = JSON.parse(r.body) as Record<string, unknown>;
                GrenzenTests.erwarte(
                    r.status === 400 && antwort.error === 'ungueltig' && typeof antwort.error_description === 'string',
                    `${JSON.stringify(body)}: ${r.status} ${r.body}`,
                );
            }
            GrenzenTests.erwarte((await this.zeile(this.A)) === null, 'ein ungueltiges PUT hat gespeichert');
            // Grenzwerte und Text-Zahl.
            for (const [body, erwartet] of [
                [{ maxDateiMb: 1 }, 1],
                [{ maxDateiMb: 25 }, 25],
                [{ maxDateiMb: '12' }, 12],
            ] as const) {
                const r = await server.request('PUT', pfad, { ...a, 'sec-fetch-site': 'same-origin' }, body);
                GrenzenTests.erwarte(
                    r.status === 200 && JSON.parse(r.body).maxDateiMb === erwartet,
                    `${JSON.stringify(body)}: ${r.status} ${r.body}`,
                );
            }
            const oben = await server.request('PUT', pfad, a, { besucherAbrufeTag: 100000, besucherMbTag: 102400 });
            GrenzenTests.erwarte(oben.status === 200, `obere Grenzen: ${oben.status} ${oben.body}`);
            const null0 = await server.request('PUT', pfad, a, { besucherAbrufeTag: 0, besucherMbTag: '0' });
            GrenzenTests.erwarte(
                null0.status === 200 && JSON.parse(null0.body).besucherMbTag === 0,
                `0 = unbegrenzt: ${null0.status} ${null0.body}`,
            );
        } finally {
            await server.close();
        }
    }

    // --- Faelle: MCP ---

    private async mcpFall(): Promise<void> {
        await this.neu();
        const katalog = AnmeldungsKatalog.ausBaseDogs([], () => null);
        const deps = {
            keyStore: new KeyStoreService(this.prisma, this.keyring),
            anmeldungen: { katalog, google: this.google, grenzen: this.grenzen },
        } as unknown as ToolDeps;
        const tool = (name: string) => getKeyTools().find((t) => t.name === name)!;
        const text = async (name: string, args: Record<string, unknown>, ctx: AuthCtx) => {
            const res = await tool(name).handler(args, ctx, deps);
            return { t: String(res.content[0]?.text ?? ''), fehler: !!res.isError };
        };

        // Schema: ganze Zahlen mit Grenzen, nichts sonst.
        const schema = tool('set_verbindung_einstellungen').inputSchema as unknown as {
            additionalProperties: boolean;
            properties: Record<string, { type: string; minimum: number; maximum: number }>;
        };
        GrenzenTests.erwarte(
            schema.additionalProperties === false &&
                schema.properties.maxDateiMb?.type === 'integer' &&
                schema.properties.maxDateiMb.minimum === 1 &&
                schema.properties.maxDateiMb.maximum === 25 &&
                schema.properties.besucherAbrufeTag?.maximum === 100000 &&
                schema.properties.besucherMbTag?.maximum === 102400,
            `Schema: ${JSON.stringify(schema)}`,
        );

        const anonym = await text('set_verbindung_einstellungen', { maxDateiMb: 5 }, this.als(null));
        GrenzenTests.erwarte(anonym.fehler && anonym.t.includes('login_required'), `anonym: ${anonym.t}`);

        // Auch ohne Google-Verbindung; Text-Zahl; Grenzwerte.
        const textZahl = await text('set_verbindung_einstellungen', { maxDateiMb: '12', besucherAbrufeTag: 5 }, this.als(this.A));
        GrenzenTests.erwarte(
            !textZahl.fehler &&
                textZahl.t.includes('"maxDateiMb": 12') &&
                textZahl.t.includes('"besucherAbrufeTag": 5') &&
                textZahl.t.includes('"heute"') &&
                textZahl.t.includes('"folge"'),
            `Text-Zahl: ${textZahl.t}`,
        );
        for (const [args, feld, wert] of [
            [{ maxDateiMb: 1 }, 'maxDateiMb', 1],
            [{ maxDateiMb: 25 }, 'maxDateiMb', 25],
            [{ besucherAbrufeTag: 100000 }, 'besucherAbrufeTag', 100000],
            [{ besucherMbTag: 102400 }, 'besucherMbTag', 102400],
            [{ besucherAbrufeTag: 0, besucherMbTag: 0 }, 'besucherMbTag', 0],
        ] as const) {
            const r = await text('set_verbindung_einstellungen', args, this.als(this.A));
            GrenzenTests.erwarte(!r.fehler && r.t.includes(`"${feld}": ${wert}`), `${JSON.stringify(args)}: ${r.t}`);
        }
        for (const args of [
            { maxDateiMb: 0 },
            { maxDateiMb: 26 },
            { besucherAbrufeTag: -1 },
            { besucherMbTag: 102401 },
            { maxDateiMb: 2.5 },
        ]) {
            const r = await text('set_verbindung_einstellungen', args, this.als(this.A));
            GrenzenTests.erwarte(r.fehler && r.t.includes('ungueltig'), `${JSON.stringify(args)} nicht abgelehnt: ${r.t}`);
        }

        // list_keys: der Block dateiGrenzen steht auch ohne Verbindung — und ist je Nutzer.
        await text('set_verbindung_einstellungen', { maxDateiMb: 7, besucherAbrufeTag: 40, besucherMbTag: 80 }, this.als(this.A));
        await this.grenzen.reserviere(this.A, this.L, 3 * KIB);
        const liste = JSON.parse((await text('list_keys', {}, this.als(this.A))).t) as {
            dateiGrenzen?: { maxDateiMb: number; besucherAbrufeTag: number; besucherMbTag: number; heute: { abrufe: number } };
            verbindungen: { google: { verbunden: boolean } };
        };
        GrenzenTests.erwarte(
            liste.verbindungen.google.verbunden === false &&
                liste.dateiGrenzen?.maxDateiMb === 7 &&
                liste.dateiGrenzen.besucherAbrufeTag === 40 &&
                liste.dateiGrenzen.besucherMbTag === 80 &&
                liste.dateiGrenzen.heute.abrufe === 1,
            `list_keys A: ${JSON.stringify(liste.dateiGrenzen)}`,
        );
        const listeB = JSON.parse((await text('list_keys', {}, this.als(this.B))).t) as {
            dateiGrenzen?: { maxDateiMb: number; besucherAbrufeTag: number };
        };
        GrenzenTests.erwarte(
            listeB.dateiGrenzen?.maxDateiMb === 25 && listeB.dateiGrenzen.besucherAbrufeTag === 0,
            `list_keys B: ${JSON.stringify(listeB.dateiGrenzen)}`,
        );
        const beschreibung =
            tool('list_keys').description + tool('set_verbindung_einstellungen').description + tool('set_verbindung_schreiben').description;
        GrenzenTests.erwarte(
            beschreibung.includes('tageslimit_besitzer') && beschreibung.includes('set_verbindung_einstellungen'),
            'Beschreibungen verweisen nicht aufeinander',
        );
    }

    // --- Faelle: der Zaehler ---

    private async besitzerFall(): Promise<void> {
        await this.neu();
        // Eine Grenze von 1 Abruf: der Besitzer selbst zaehlt nie, beliebig oft.
        await this.grenzen.setze(this.A, { besucherAbrufeTag: 1, besucherMbTag: 1 });
        for (let i = 0; i < 5; i++) {
            const r = await this.reserviere(this.A, this.A, 10 * 1024 * KIB);
            GrenzenTests.erwarte(r.ok, 'Besitzer abgewiesen');
            if (r.ok) r.zaehler.zaehle(10 * 1024 * KIB);
            if (r.ok) await r.zaehler.schliesse();
        }
        const nachBesitzer = await this.zeile(this.A);
        GrenzenTests.erwarte(
            nachBesitzer?.abrufeHeute === 0 && nachBesitzer.abrufKibHeute === 0 && nachBesitzer.abrufTag === null,
            `Besitzer hat gezaehlt: ${JSON.stringify(nachBesitzer)}`,
        );

        // Beide Grenzen 0 = unbegrenzt: alle ok, und nichts wird in die Datenbank geschrieben.
        await this.grenzen.setze(this.B, { maxDateiMb: 10 });
        for (let i = 0; i < 20; i++) {
            const r = await this.reserviere(this.B, this.L, 5 * 1024 * KIB);
            GrenzenTests.erwarte(r.ok, 'unbegrenzt abgewiesen');
            if (r.ok) {
                r.zaehler.zaehle(5 * 1024 * KIB);
                await r.zaehler.schliesse();
            }
        }
        const unbegrenzt = await this.zeile(this.B);
        GrenzenTests.erwarte(
            unbegrenzt?.abrufeHeute === 0 && unbegrenzt.abrufKibHeute === 0 && unbegrenzt.abrufTag === null,
            `0/0 hat geschrieben: ${JSON.stringify(unbegrenzt)}`,
        );
        // Ohne Zeile ebenso: keine Zeile entsteht durch einen Abruf.
        const ohneZeile = await this.reserviere(`${GrenzenTests.PREFIX}ohne`, this.L, 100);
        GrenzenTests.erwarte(ohneZeile.ok && (await this.zeile(`${GrenzenTests.PREFIX}ohne`)) === null, 'ohne Zeile: Zeile entstanden');
    }

    private async anzahlFall(): Promise<void> {
        await this.neu();
        const n = 4;
        await this.grenzen.setze(this.A, { besucherAbrufeTag: n });
        for (let i = 0; i < n; i++) {
            const r = await this.reserviere(this.A, i % 2 ? this.L : null, 100);
            GrenzenTests.erwarte(r.ok, `Abruf ${i + 1} von ${n} abgewiesen`);
        }
        const voll = await this.reserviere(this.A, this.L, 100);
        GrenzenTests.erwarte(!voll.ok && voll.code === 'tageslimit_besitzer', `Abruf ${n + 1} nicht abgewiesen`);
        const anonymVoll = await this.reserviere(this.A, null, 100);
        GrenzenTests.erwarte(!anonymVoll.ok, 'anonym nicht abgewiesen');
        GrenzenTests.erwarte((await this.zeile(this.A))?.abrufeHeute === n, `Zaehler ueber N: ${(await this.zeile(this.A))?.abrufeHeute}`);
        // Der Besitzer ist nie betroffen.
        GrenzenTests.erwarte((await this.reserviere(this.A, this.A, 100)).ok, 'Besitzer bei vollem Limit abgewiesen');

        // Kleine Bereichs-Anfragen (zaehltAlsAbruf false) zaehlen nicht als Abruf — auch nicht bei vollem Limit der Anzahl
        // (sie sind Teil eines Abrufs, der schon gezaehlt ist).
        const bereich = await this.reserviere(this.A, this.L, 100, false);
        GrenzenTests.erwarte(bereich.ok, 'Bereichs-Anfrage bei vollem Limit abgewiesen');
        GrenzenTests.erwarte((await this.zeile(this.A))?.abrufeHeute === n, 'Bereichs-Anfrage hat als Abruf gezaehlt');
        // Die Grenze gesenkt wirkt sofort.
        await this.grenzen.setze(this.A, { besucherAbrufeTag: 2 });
        GrenzenTests.erwarte(!(await this.reserviere(this.A, this.L, 100)).ok, 'gesenkte Grenze wirkt nicht');
    }

    private async mbFall(): Promise<void> {
        await this.neu();
        await this.grenzen.setze(this.A, { besucherMbTag: 1 }); // 1 MB = 1024 KiB
        const zuGross = await this.reserviere(this.A, this.L, 1025 * KIB);
        GrenzenTests.erwarte(!zuGross.ok && zuGross.code === 'tageslimit_besitzer', 'Abruf ueber der Tagesgrenze nicht abgewiesen');
        GrenzenTests.erwarte((await this.zeile(this.A))?.abrufKibHeute === 0, 'abgewiesener Abruf hat gezaehlt');
        const erste = await this.reserviere(this.A, this.L, 600 * KIB);
        GrenzenTests.erwarte(erste.ok, 'erster Abruf (600 KiB) abgewiesen');
        const zweite = await this.reserviere(this.A, this.L, 600 * KIB);
        GrenzenTests.erwarte(!zweite.ok, 'zweiter Abruf (Summe 1200 KiB) nicht abgewiesen');
        const dritte = await this.reserviere(this.A, null, 424 * KIB); // genau voll: 1024 KiB
        GrenzenTests.erwarte(dritte.ok, 'Abruf bis genau zur Grenze abgewiesen');
        const eins = await this.reserviere(this.A, this.L, 1);
        GrenzenTests.erwarte(!eins.ok, 'ein Byte ueber der Grenze nicht abgewiesen');
        GrenzenTests.erwarte((await this.zeile(this.A))?.abrufKibHeute === 1024, `Stand ${(await this.zeile(this.A))?.abrufKibHeute} KiB`);
        const stand = await this.grenzen.stand(this.A);
        GrenzenTests.erwarte(stand.heute.mb === 1 && stand.heute.abrufe === 2, `stand(): ${JSON.stringify(stand.heute)}`);
    }

    /**
     * Nira-PoC als Regressionstest: 10 MB Grenze, 9 MB verbraucht, 5 parallele Abrufe ohne Laenge. Vorher gingen alle durch
     * (je 0 reserviert, Stand danach 49 MB); jetzt hoechstens einer, und der Stand bleibt unter Grenze plus einer Datei.
     */
    private async parallelOhneLaengeFall(): Promise<void> {
        await this.neu();
        await this.grenzen.setze(this.A, { besucherMbTag: 10, maxDateiMb: 25 });
        const vorab = await this.reserviere(this.A, this.L, 9 * 1024 * KIB);
        GrenzenTests.erwarte(vorab.ok, '9 MB vorab abgewiesen');
        const fuenf = await Promise.all([1, 2, 3, 4, 5].map(() => this.reserviere(this.A, this.L, null)));
        const durch = fuenf.filter((r) => r.ok);
        GrenzenTests.erwarte(durch.length === 1, `${durch.length} von 5 parallelen Abrufen ohne Laenge durch (erwartet 1)`);
        GrenzenTests.erwarte(
            (await this.zeile(this.A))?.abrufKibHeute === 10 * 1024,
            `reserviert ${(await this.zeile(this.A))?.abrufKibHeute} KiB statt des Rests (10240)`,
        );
        for (const r of durch) {
            if (!r.ok) continue;
            r.zaehler.zaehle(512 * KIB);
            await r.zaehler.schliesse();
        }
        GrenzenTests.erwarte(
            (await this.zeile(this.A))?.abrufKibHeute === 9 * 1024 + 512,
            `nach dem Abgleich ${(await this.zeile(this.A))?.abrufKibHeute} KiB statt 9728`,
        );
        // Gegenprobe: am vollen Tag bekommt ein Abruf ohne Laenge nichts mehr.
        await this.grenzen.setze(this.A, { besucherMbTag: 9 });
        GrenzenTests.erwarte(!(await this.reserviere(this.A, this.L, null)).ok, 'voller Tag: Abruf ohne Laenge durch');
    }

    private async tagFall(): Promise<void> {
        await this.neu();
        await this.grenzen.setze(this.A, { besucherAbrufeTag: 2, besucherMbTag: 1 });
        GrenzenTests.erwarte((await this.reserviere(this.A, this.L, 1000 * KIB)).ok, 'erster Abruf abgewiesen');
        GrenzenTests.erwarte(!(await this.reserviere(this.A, this.L, 100 * KIB)).ok, 'MB-Grenze haelt nicht');
        GrenzenTests.erwarte((await this.reserviere(this.A, this.L, 10)).ok, 'zweiter Abruf (klein) abgewiesen');
        GrenzenTests.erwarte(!(await this.reserviere(this.A, this.L, 1)).ok, 'Anzahl-Grenze haelt nicht');

        // 23:59 Berlin ist noch derselbe Tag, 00:00 Berlin (23:00 UTC) der naechste.
        this.uhr.jetzt = new Date('2026-12-14T22:59:00Z');
        GrenzenTests.erwarte(!(await this.reserviere(this.A, this.L, 1)).ok, 'vor Mitternacht Berlin schon zurueckgesetzt');
        this.uhr.jetzt = new Date('2026-12-14T23:00:00Z');
        GrenzenTests.erwarte((await this.reserviere(this.A, this.L, 1000 * KIB)).ok, 'nach Mitternacht Berlin nicht zurueckgesetzt');
        const z = await this.zeile(this.A);
        GrenzenTests.erwarte(
            z?.abrufTag === '2026-12-15' && z.abrufeHeute === 1 && z.abrufKibHeute === 1000,
            `neuer Tag: ${JSON.stringify(z)}`,
        );
        const stand = await this.grenzen.stand(this.A);
        GrenzenTests.erwarte(
            stand.heute.tag === '2026-12-15' && stand.heute.abrufe === 1,
            `stand neuer Tag: ${JSON.stringify(stand.heute)}`,
        );
        // Einen Tag spaeter ohne einen Abruf zeigt stand() null.
        this.uhr.jetzt = new Date(this.uhr.jetzt.getTime() + TAG_MS);
        const leer = await this.grenzen.stand(this.A);
        GrenzenTests.erwarte(leer.heute.abrufe === 0 && leer.heute.mb === 0, `stand ohne Abruf: ${JSON.stringify(leer.heute)}`);
    }

    private async schliesseFall(): Promise<void> {
        await this.neu();
        await this.grenzen.setze(this.A, { besucherMbTag: 10 });
        // Bekannte Laenge, weniger gestroemt (Abbruch): die Differenz geht zurueck.
        const abbruch = await this.reserviere(this.A, this.L, 1000 * KIB);
        GrenzenTests.erwarte(abbruch.ok, 'Abruf abgewiesen');
        if (!abbruch.ok) return;
        GrenzenTests.erwarte((await this.zeile(this.A))?.abrufKibHeute === 1000, 'Reservierung nicht gezaehlt');
        abbruch.zaehler.zaehle(300 * KIB);
        await abbruch.zaehler.schliesse();
        GrenzenTests.erwarte(
            (await this.zeile(this.A))?.abrufKibHeute === 300,
            `nach Abbruch ${(await this.zeile(this.A))?.abrufKibHeute} KiB`,
        );
        // Idempotent: ein zweites schliesse und weiteres zaehle aendern nichts.
        abbruch.zaehler.zaehle(5000 * KIB);
        await abbruch.zaehler.schliesse();
        await abbruch.zaehler.schliesse();
        GrenzenTests.erwarte((await this.zeile(this.A))?.abrufKibHeute === 300, 'schliesse nicht idempotent');

        // Unbekannte Laenge (Nira): reserviert die groesste Datei, hoechstens den Rest des Tages; am Ende die echten Bytes.
        await this.grenzen.setze(this.A, { maxDateiMb: 2 });
        const unbekannt = await this.reserviere(this.A, null, null);
        GrenzenTests.erwarte(unbekannt.ok, 'Abruf ohne Laenge abgewiesen');
        if (!unbekannt.ok) return;
        GrenzenTests.erwarte(
            (await this.zeile(this.A))?.abrufKibHeute === 300 + 2048 && (await this.zeile(this.A))?.abrufeHeute === 2,
            `unbekannte Laenge: ${(await this.zeile(this.A))?.abrufKibHeute} KiB reserviert statt 2348`,
        );
        unbekannt.zaehler.zaehle(100 * KIB);
        unbekannt.zaehler.zaehle(24 * KIB);
        await unbekannt.zaehler.schliesse();
        GrenzenTests.erwarte(
            (await this.zeile(this.A))?.abrufKibHeute === 424,
            `nachgetragen ${(await this.zeile(this.A))?.abrufKibHeute} KiB`,
        );

        // Ein Abgleich ueber Mitternacht belastet den neuen Tag nicht.
        const ueberMitternacht = await this.reserviere(this.A, this.L, 100 * KIB);
        GrenzenTests.erwarte(ueberMitternacht.ok, 'Abruf vor Mitternacht abgewiesen');
        if (!ueberMitternacht.ok) return;
        this.uhr.jetzt = new Date('2026-12-14T23:30:00Z');
        const neuerTag = await this.reserviere(this.A, this.L, 50 * KIB);
        GrenzenTests.erwarte(neuerTag.ok, 'Abruf am neuen Tag abgewiesen');
        if (!neuerTag.ok) return;
        ueberMitternacht.zaehler.zaehle(500 * KIB);
        await ueberMitternacht.zaehler.schliesse();
        GrenzenTests.erwarte(
            (await this.zeile(this.A))?.abrufKibHeute === 50,
            `Abgleich belastet den neuen Tag: ${(await this.zeile(this.A))?.abrufKibHeute} KiB`,
        );
        // Ungueltige Bytes (NaN, negativ) werden nicht gezaehlt.
        neuerTag.zaehler.zaehle(Number.NaN);
        neuerTag.zaehler.zaehle(-5);
        await neuerTag.zaehler.schliesse();
        GrenzenTests.erwarte((await this.zeile(this.A))?.abrufKibHeute === 0, 'NaN/negativ gezaehlt');
    }

    private async parallelFall(): Promise<void> {
        await this.neu();
        const n = 6;
        // Frische Zeile (kein Zaehlerstand heute): auch der erste Abruf des Tages laeuft parallel.
        await this.grenzen.setze(this.A, { besucherAbrufeTag: n });
        const antworten = await Promise.all(Array.from({ length: n + 3 }, () => this.reserviere(this.A, this.L, 10)));
        const ok = antworten.filter((r) => r.ok).length;
        const zaehlt = (await this.zeile(this.A))?.abrufeHeute;
        GrenzenTests.erwarte(zaehlt !== undefined && zaehlt <= n, `Anzahl ueberschritten: ${zaehlt} von ${n}`);
        GrenzenTests.erwarte(ok === n && zaehlt === n, `parallel: ${ok} ok, ${zaehlt} gezaehlt, erwartet genau ${n}`);

        // Dasselbe mit der MB-Grenze: 5 MB, je 1000 KiB, 8 Abrufe → genau 5 (1 + 5 x 1000 KiB passt, 6 x nicht).
        await this.grenzen.setze(this.B, { besucherMbTag: 5 });
        await this.reserviere(this.B, this.L, 1); // erster Abruf des Tages legt den Tag fest
        const mb = await Promise.all(Array.from({ length: 8 }, () => this.reserviere(this.B, null, 1000 * KIB)));
        const kib = (await this.zeile(this.B))?.abrufKibHeute ?? 0;
        GrenzenTests.erwarte(kib <= 5 * KIB, `MB ueberschritten: ${kib} KiB`);
        GrenzenTests.erwarte(mb.filter((r) => r.ok).length === 5, `MB parallel: ${mb.filter((r) => r.ok).length} ok, erwartet 5`);
    }
}
