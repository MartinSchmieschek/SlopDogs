/**
 * Projekt-Dog Phase 6 (Startup-Block D, unter `projekte`): der Aenderungs-Lauscher ueber echte Laeufe — ProjektMelder auf der
 * Projekt-Ablage der App, ProjektLauscherLauf auf einem Lauf-Handler mit der Andockstelle `projekt`. Statt Timern ein Uhrwerk
 * (keine echte Wartezeit): die Suite stellt die Uhr vor und feuert, was faellig ist.
 *
 *   - Zustellung: eine Aenderung → genau ein Lauf (Quelle projekt-lauscher, Weg lauscher, Projekt aus der Vorgabe, als Besitzer);
 *     der Body traegt nur die kurzen Ereignisse (feste Felder, kein Langtext, keine Nutzer-ID).
 *   - Schreiben: lauscherSchreiben = false → ein Schreibversuch aus dem Lauscher-Lauf wird abgelehnt; = true → angenommen,
 *     Herkunft `lauscher`.
 *   - Editor bindet einen fremden Lauscher-Kennel: kein Lauf (binder_nicht_besitzer) — weder als Editor noch als Besitzer;
 *     bindet er seinen eigenen Lauscher-Kennel, laeuft er als dieser Besitzer; verliert er seine Rolle im Projekt, laeuft nichts mehr.
 *     Ein Lauscher-Kennel mit Editor laeuft nie (editoren); hat ein Editor gespeichert (MCP update_kennel), laeuft er auch ohne
 *     Editor erst nach neuer Bestaetigung des Besitzers.
 *   - Lauscher-Kennel mit fremdem Dog: kein Lauf (Grund fremde_dogs), Rueckfall gesetzt.
 *   - Zwei Melder auf derselben Datenbank: ein Lauf.
 *   - Zulassung wie MCP: 429 → Wartezeit der Schleuse, 503 → 60 s, ohne Lauf; Abbruch beim Warten verlaesst die Schlange; ein
 *     Abbruch waehrend des Laufs gibt den Platz erst nach dem Lauf frei.
 *
 * Kennels, Dogs und die Projekte der Test-Nutzer raeumt die Suite wieder ab.
 */
import { randomBytes } from 'crypto';
import type { ProjektVerwaltungsErgebnis } from '@martinschmieschek/slopdogs-core';
import { KennelRunHandler } from '../../api/routes/KennelRunHandler';
import type { IProjektStore, ProjektZugangZeile } from '../../config/projekte/IProjektStore';
import type { AuthCtx } from '../../mcp/auth/middleware';
import { getKennelTools } from '../../mcp/tools/kennels';
import type { ToolDeps } from '../../mcp/tools/types';
import { KennelCallCounter } from '../../services/KennelCallCounter';
import { AdmissionDenial, PendingAdmission, RunTicket } from '../../server-app/runAdmission';
import { LeadOutcome } from '../../services/LeadOutcome';
import { ProjektDienst } from '../../services/projekte/ProjektDienst';
import { ProjektLauscherLauf, type ProjektLauscherLaeufer } from '../../services/projekte/ProjektLauscherLauf';
import {
    MELDER_ENTPRELL_MS,
    MELDER_MINDESTABSTAND_MS,
    ProjektMelder,
    type ProjektMelderLaufErgebnis,
    type ProjektMelderTimer,
    type ProjektMeldung,
} from '../../services/projekte/ProjektMelder';
import type { IKennelStatsStore } from '../../store/IKennelStatsStore';
import type { TestResultSink } from './packageCandidates';
import type { ProjektTestDeps } from './projektTests';
import { TestKennels } from './testKennels';

/** Die Antwort des ProjektDog (Lead des Kennels). */
interface Antwort {
    projekt?: string | null;
    ok?: boolean;
    fehler?: string;
    grund?: string;
}

/** Ein begonnener Lauf, wie der Lauf-Handler ihn bekam. */
interface Lauf {
    readonly kennel: string;
    readonly nutzer: string | null;
    readonly quelle: string | undefined;
    readonly weg: string | undefined;
    readonly projekt: string | undefined;
    readonly anfrageBody: boolean | undefined;
}

/** Eine Meldung, wie der Melder sie an `laufe` gab, mit dem Ausgang. */
interface Meldung {
    readonly kennel: string;
    readonly ausfuehrender: string;
    readonly body: ProjektMeldung;
    readonly ergebnis: ProjektMelderLaufErgebnis;
}

const PREFIX = 'plx-';
/** Lauscher- und Voll-Kennel: Lead ProjektDog, Body vom BodyRetriever (nur Base-Dogs: eigene Hand des Besitzers). */
const DOGS = ['base:ProjektDog', 'base:BodyRetriever'];
/** Steht im Langtext — darf nie im Body eines Lauscher-Laufs auftauchen. */
const LANGTEXT = 'plx-langtext-nie-im-body';
/** Die Felder eines Ereignisses im Body, und nur diese. */
const MELDUNG_FELDER = ['art', 'knoten', 'kurz', 'nr', 'status', 'titel', 'vonArt', 'wartetAuf'];
const NO_STATS = {
    incrementKennelCalls: async () => {},
    readKennelCallAggregates: async () => [],
    deleteKennelStats: async () => {},
} as unknown as IKennelStatsStore;

/** Uhr und Timer des Melders in einem: `vor` stellt die Uhr vor und feuert alles Faellige gleichzeitig (wie zwei Instanzen). */
class Uhrwerk implements ProjektMelderTimer {
    jetzt = Date.now();
    private naechste = 1;
    private readonly offen = new Map<number, { readonly faellig: number; readonly fn: () => unknown }>();

    readonly uhr = (): number => this.jetzt;

    setze(fn: () => unknown, ms: number): unknown {
        const id = this.naechste++;
        this.offen.set(id, { faellig: this.jetzt + ms, fn });
        return id;
    }

    loesche(handle: unknown): void {
        this.offen.delete(handle as number);
    }

    async vor(ms: number): Promise<void> {
        this.jetzt += ms;
        // Was beim Feuern neu gesetzt wird, liegt in der Zukunft (Frist, Sperre) — hoechstens ein paar Runden.
        for (let runde = 0; runde < 5; runde++) {
            const faellig = [...this.offen].filter(([, t]) => t.faellig <= this.jetzt);
            if (faellig.length === 0) return;
            for (const [id] of faellig) this.offen.delete(id);
            await Promise.all(faellig.map(([, t]) => Promise.resolve(t.fn())));
        }
    }
}

export class ProjektLauscherTests {
    private readonly lauf = randomBytes(3).toString('hex');
    private readonly O = `${PREFIX}besitzer`;
    private readonly E = `${PREFIX}editor`;
    private readonly F = `${PREFIX}fremd`;
    private readonly nutzer = [this.O, this.E, this.F];
    private kennels!: TestKennels;
    private dienst!: ProjektDienst;
    private handler!: KennelRunHandler;
    private toolDeps!: ToolDeps;
    private lauscher!: ProjektLauscherLauf;
    /** Die angeschlossenen Melder: der Dienst stoesst jeden an. */
    private readonly melder: ProjektMelder[] = [];
    private readonly laeufe: Lauf[] = [];
    private readonly meldungen: Meldung[] = [];
    private readonly log: string[] = [];
    /** Das Lead-Ergebnis des letzten Laufs (die Antwort des ProjektDog). */
    private letzteAntwort: unknown = null;

    constructor(
        private readonly addResult: TestResultSink,
        private readonly deps: ProjektTestDeps,
    ) {}

    private get store(): IProjektStore {
        return this.deps.projekte.store;
    }

    async run(): Promise<void> {
        this.kennels = new TestKennels(this.deps.nodesStore, this.deps.kennelsController);
        this.dienst = new ProjektDienst({
            store: this.store,
            kennels: this.deps.projekte.kennels,
            beiAenderung: (pid) => {
                for (const m of this.melder) m.angestossen(pid);
            },
        });
        this.handler = this.bauHandler();
        this.toolDeps = this.deps.toolDepsFor(this.handler);
        this.lauscher = new ProjektLauscherLauf({ store: this.store, kennels: this.deps.projekte.kennels });
        this.lauscher.verbinde(this.handler, null);
        try {
            await this.projekteAufraeumen();
            await this.fall(
                'Lauscher D: Aenderung → genau ein Lauf (projekt-lauscher, Weg lauscher, als Besitzer), Body nur kurze Ereignisse',
                () => this.zustellFall(),
            );
            await this.fall('Lauscher D: lauscherSchreiben aus → Schreibversuch abgelehnt, an → angenommen (vonArt lauscher)', () =>
                this.schreibenFall(),
            );
            await this.fall('Lauscher D: Editor bindet fremden Lauscher-Kennel → kein Lauf; eigenen → Lauf als er selbst', () =>
                this.editorFall(),
            );
            await this.fall('Lauscher D: Lauscher-Kennel mit fremdem Dog → kein Lauf (fremde_dogs), Rueckfall gesetzt', () =>
                this.fremderDogFall(),
            );
            await this.fall('Lauscher D: zwei Melder auf derselben Datenbank → ein Lauf', () => this.zweiMelderFall());
            await this.fall(
                'Lauscher D: Zulassung — 429 Wartezeit, 503 60 s, ohne Lauf; Abbruch beim Warten raus, im Lauf Platz erst danach frei',
                () => this.zulassungFall(),
            );
        } finally {
            await this.ohneMelder();
            await this.kennels.cleanup();
            await this.projekteAufraeumen().catch(() => undefined);
        }
    }

    // ------------------------------------------------------------------ Faelle

    private async zustellFall(): Promise<void> {
        const uhr = new Uhrwerk();
        this.neuerMelder(uhr);
        const pid = await this.projekt(this.O, 'Zustellung');
        const kv = await this.kennel('z-voll', { ownerId: this.O });
        await this.binde(this.O, pid, kv, 'voll');
        const kl = await this.kennel('z-lauscher', { ownerId: this.O });
        await this.binde(this.O, pid, kl, 'lauscher');
        // Die Bindung selbst meldet nichts: der Lauscher beginnt nach seinem Bindungs-Ereignis.
        await uhr.vor(MELDER_ENTPRELL_MS);
        ProjektLauscherTests.erwarte(this.meldungenAn(kl).length === 0, 'Lauf schon fuer die Bindung');

        await this.ok(kv, this.O, { op: 'anlegen', art: 'frage', titel: 'Was tun?', kurz: 'Kurz gefragt', text: LANGTEXT });
        await this.ok(kv, this.O, { op: 'anlegen', art: 'aufgabe', titel: 'Bauen', text: LANGTEXT });
        // Vor Ablauf der Entprellung laeuft nichts.
        await uhr.vor(MELDER_ENTPRELL_MS - 1000);
        ProjektLauscherTests.erwarte(this.meldungenAn(kl).length === 0, 'Lauf vor Ablauf der Entprellung');
        await uhr.vor(1000);

        const meldungen = this.meldungenAn(kl);
        ProjektLauscherTests.erwarte(meldungen.length === 1, `Meldungen: ${meldungen.length}`);
        const [m] = meldungen;
        ProjektLauscherTests.erwarte(m.ergebnis.ok && m.ausfuehrender === this.O, `Ausgang: ${JSON.stringify(m.ergebnis)}`);
        const laeufe = this.laeufeVon(kl);
        ProjektLauscherTests.erwarte(laeufe.length === 1, `Laeufe des Lauscher-Kennels: ${laeufe.length}`);
        const l = laeufe[0];
        ProjektLauscherTests.erwarte(
            l.quelle === 'projekt-lauscher' && l.weg === 'lauscher' && l.projekt === pid && l.anfrageBody === true && l.nutzer === this.O,
            `Lauf: ${JSON.stringify(l)}`,
        );
        // Der Lauscher-Lauf liest sein Projekt (ProjektDog mit dem Body als Ansicht).
        const antwort = this.letzteAntwort as Antwort | null;
        ProjektLauscherTests.erwarte(antwort?.ok === true && antwort.projekt === pid, `Antwort: ${JSON.stringify(antwort)}`);

        // Body: nur die kurzen Ereignisse, feste Felder, kein Langtext, keine Nutzer-ID.
        const body = m.body;
        const kopf = (await this.store.kopf(pid))!;
        ProjektLauscherTests.erwarte(body.projekt === pid && body.bis === kopf.ereignisNr && body.weitere === 0, `Kopf: ${body.bis}`);
        ProjektLauscherTests.erwarte(
            body.ereignisse.length === 2 &&
                body.ereignisse.every((e) => e.art === 'angelegt') &&
                body.ereignisse[0].titel === 'Was tun?' &&
                body.ereignisse[1].titel === 'Bauen',
            `Ereignisse: ${JSON.stringify(body.ereignisse)}`,
        );
        ProjektLauscherTests.erwarte(
            body.ereignisse.every((e) => JSON.stringify(Object.keys(e).sort()) === JSON.stringify(MELDUNG_FELDER)),
            `Felder: ${JSON.stringify(body.ereignisse.map((e) => Object.keys(e)))}`,
        );
        const roh = JSON.stringify(body);
        ProjektLauscherTests.erwarte(!roh.includes(LANGTEXT), 'Langtext im Body');
        ProjektLauscherTests.erwarte(!roh.includes(this.O), 'Nutzer-ID im Body');
        ProjektLauscherTests.erwarte((await this.store.zugang(pid, kl))?.gemeldetBis === kopf.ereignisNr, 'gemeldetBis nicht gesetzt');

        // Ohne neue Aenderung laeuft nichts mehr, auch nach der Sperre nicht.
        await uhr.vor(MELDER_MINDESTABSTAND_MS + 1000);
        ProjektLauscherTests.erwarte(this.meldungenAn(kl).length === 1, 'zweiter Lauf ohne Aenderung');
        ProjektLauscherTests.erwarte(!this.log.join('\n').includes(this.O), 'Nutzer-ID im Log des Melders');
        await this.ohneMelder();
    }

    private async schreibenFall(): Promise<void> {
        const pid = await this.projekt(this.O, 'Schreiben');
        const kl = await this.kennel('s-lauscher', { ownerId: this.O });
        await this.binde(this.O, pid, kl, 'lauscher');
        const zugang = (await this.store.zugang(pid, kl))!;
        const pruefung = await this.lauscher.pruefe(zugang);
        ProjektLauscherTests.erwarte(pruefung.ok && pruefung.ausfuehrender === this.O, `Pruefung: ${JSON.stringify(pruefung)}`);
        // Der Melder schickt nie eine Operation; ein Lauscher-Kennel, dessen Dogs eine bilden, laeuft genauso — hier direkt als Body.
        const versuch = { op: 'anlegen', art: 'frage', titel: 'vom Lauscher' } as unknown as ProjektMeldung;
        const stand = (await this.store.kopf(pid))!.ereignisNr;
        const zu = await this.lauscher.laufe(zugang, this.O, versuch, new AbortController().signal);
        const abgelehnt = this.letzteAntwort as Antwort | null;
        ProjektLauscherTests.erwarte(zu.ok, `Lauf: ${JSON.stringify(zu)}`);
        ProjektLauscherTests.erwarte(
            abgelehnt?.ok === false && abgelehnt.fehler === 'keine_rechte' && abgelehnt.grund === 'lauscher_schreiben_aus',
            `lauscherSchreiben aus: ${JSON.stringify(abgelehnt)}`,
        );
        ProjektLauscherTests.erwarte((await this.store.kopf(pid))!.ereignisNr === stand, 'abgelehnt, aber geschrieben');

        ProjektLauscherTests.daten(await this.dienst.aendern(this.O, pid, { einstellung: { lauscherSchreiben: true } }), 'an');
        const auf = await this.lauscher.laufe(zugang, this.O, versuch, new AbortController().signal);
        const angenommen = this.letzteAntwort as Antwort | null;
        ProjektLauscherTests.erwarte(auf.ok && angenommen?.ok === true, `lauscherSchreiben an: ${JSON.stringify(angenommen)}`);
        const [e] = await this.store.ereignisse(pid, { grenze: 1 });
        ProjektLauscherTests.erwarte(
            e?.art === 'angelegt' && e.vonArt === 'lauscher' && e.von === this.O,
            `Herkunft: ${e?.art}/${e?.vonArt}/${e?.von}`,
        );
        // Ohne Vorgabe des Melders (execute_kennel) hat der Lauscher-Kennel kein Projekt — auch mit lauscherSchreiben nicht.
        const mcp = await this.schreibe(kl, this.O, { op: 'anlegen', art: 'frage', titel: 'per MCP' });
        ProjektLauscherTests.erwarte(mcp.ok === false && mcp.fehler === 'kein_projekt', `MCP am Lauscher: ${JSON.stringify(mcp)}`);
    }

    private async editorFall(): Promise<void> {
        const uhr = new Uhrwerk();
        this.neuerMelder(uhr);
        const pid = await this.projekt(this.O, 'Fremder Lauscher');
        const kv = await this.kennel('e-voll', { ownerId: this.O, editors: [this.E] });
        await this.binde(this.O, pid, kv, 'voll');
        // E ist Editor im Projekt und am Kennel von F — er bindet ihn als Lauscher: das Binden geht, ein Lauf nie.
        const kx = await this.kennel('e-lauscher', { ownerId: this.F, editors: [this.E] });
        await this.binde(this.E, pid, kx, 'lauscher');
        const fremd = (await this.store.zugang(pid, kx))!;
        ProjektLauscherTests.erwarte(fremd.gebundenVon === this.E, `gebundenVon: ${fremd.gebundenVon}`);
        const fremdPruefung = await this.lauscher.pruefe(fremd);
        ProjektLauscherTests.erwarte(
            !fremdPruefung.ok && fremdPruefung.grund === 'binder_nicht_besitzer',
            `Fremder Lauscher: ${JSON.stringify(fremdPruefung)}`,
        );
        // Sein eigener Lauscher-Kennel laeuft als er selbst.
        const ke = await this.kennel('e-eigen', { ownerId: this.E });
        await this.binde(this.E, pid, ke, 'lauscher');
        const eigen = (await this.store.zugang(pid, ke))!;
        const pruefung = await this.lauscher.pruefe(eigen);
        ProjektLauscherTests.erwarte(pruefung.ok && pruefung.ausfuehrender === this.E, `Pruefung: ${JSON.stringify(pruefung)}`);

        await this.ok(kv, this.O, { op: 'anlegen', art: 'frage', titel: 'Fuer den Lauscher' });
        await uhr.vor(MELDER_ENTPRELL_MS);
        ProjektLauscherTests.erwarte(this.laeufeVon(kx).length === 0, 'der fremde Lauscher-Kennel lief');
        ProjektLauscherTests.erwarte(!this.laeufe.some((x) => x.nutzer === this.F), 'ein Lauf lief als Besitzer F');
        const laeufe = this.laeufeVon(ke);
        ProjektLauscherTests.erwarte(laeufe.length === 1 && laeufe[0].nutzer === this.E, `Lauf als: ${laeufe.map((x) => x.nutzer)}`);

        // Lauscher-Kennel des Besitzers mit Editor: laeuft nie (grund editoren) — ein Editor aendert den Code, der als Besitzer
        // laeuft, auch auf Wegen ohne Speichern (Kopfversion loeschen).
        const ko = await this.kennel('e-mit-editor', { ownerId: this.O, editors: [this.E] });
        await this.binde(this.O, pid, ko, 'lauscher');
        const mitEditor = await this.lauscher.pruefe((await this.store.zugang(pid, ko))!);
        ProjektLauscherTests.erwarte(!mitEditor.ok && mitEditor.grund === 'editoren', `Lauscher mit Editor: ${JSON.stringify(mitEditor)}`);
        // Der echte Weg des Editors (MCP update_kennel leert die Besitz-Bestaetigung): auch ohne Editor laeuft der Lauscher danach
        // erst, wenn der Besitzer neu bestaetigt.
        const editorSpeichert = await this.mcp('update_kennel', this.E, { id: ko, description: 'vom Editor' });
        ProjektLauscherTests.erwarte(!editorSpeichert.isError, `Editor speichert: ${editorSpeichert.text}`);
        ProjektLauscherTests.erwarte((await this.deps.kennelsController.save({ id: ko, editors: [] })).ok, 'Editor am Lauscher entziehen');
        const nachEditor = await this.lauscher.pruefe((await this.store.zugang(pid, ko))!);
        ProjektLauscherTests.erwarte(
            !nachEditor.ok && nachEditor.grund === 'nicht_bestaetigt',
            `nach Editor-Speichern: ${JSON.stringify(nachEditor)}`,
        );
        const bestaetigt = await this.mcp('update_kennel', this.O, { id: ko, besitzBestaetigen: true });
        ProjektLauscherTests.erwarte(!bestaetigt.isError, `Besitzer bestaetigt: ${bestaetigt.text}`);
        const wieder = await this.lauscher.pruefe((await this.store.zugang(pid, ko))!);
        ProjektLauscherTests.erwarte(wieder.ok && wieder.ausfuehrender === this.O, `nach Bestaetigung: ${JSON.stringify(wieder)}`);

        // Der Binder verliert seine Rolle im Projekt (nicht mehr Editor am Besitzer-Kennel): der Lauscher laeuft nicht mehr.
        ProjektLauscherTests.erwarte((await this.deps.kennelsController.save({ id: kv, editors: [] })).ok, 'Editor entziehen');
        const ohneRolle = await this.lauscher.pruefe((await this.store.zugang(pid, ke))!);
        ProjektLauscherTests.erwarte(
            !ohneRolle.ok && ohneRolle.grund === 'binder_ohne_rolle',
            `Binder ohne Rolle: ${JSON.stringify(ohneRolle)}`,
        );
        await this.ohneMelder();
    }

    private async fremderDogFall(): Promise<void> {
        const uhr = new Uhrwerk();
        this.neuerMelder(uhr);
        const pid = await this.projekt(this.O, 'Fremder Dog');
        const kv = await this.kennel('f-voll', { ownerId: this.O });
        await this.binde(this.O, pid, kv, 'voll');
        const dog = await this.kennels.codeDog('PlxFremderDog', 'return 1;', { visibility: 'public', ownerId: this.F });
        const kl = await this.kennel('f-lauscher', { ownerId: this.O }, [...DOGS, dog.lineageId]);
        await this.binde(this.O, pid, kl, 'lauscher');
        const pruefung = await this.lauscher.pruefe((await this.store.zugang(pid, kl))!);
        ProjektLauscherTests.erwarte(!pruefung.ok && pruefung.grund === 'fremde_dogs', `Pruefung: ${JSON.stringify(pruefung)}`);

        await this.ok(kv, this.O, { op: 'anlegen', art: 'frage', titel: 'Ungehoert' });
        await uhr.vor(MELDER_ENTPRELL_MS);
        ProjektLauscherTests.erwarte(this.meldungenAn(kl).length === 0 && this.laeufeVon(kl).length === 0, 'Lauf trotz fremdem Dog');
        const zeile = (await this.store.zugang(pid, kl))!;
        ProjektLauscherTests.erwarte(
            zeile.fehlerFolge === 1 && zeile.sperreBis > uhr.jetzt,
            `Rueckfall: fehlerFolge ${zeile.fehlerFolge}, sperreBis ${zeile.sperreBis - uhr.jetzt} ms`,
        );
        ProjektLauscherTests.erwarte(
            this.log.some((z) => z.includes(`kennel=${kl}`) && z.includes('fremde_dogs')),
            'Grund nicht im Log des Melders',
        );
        await this.ohneMelder();
    }

    private async zweiMelderFall(): Promise<void> {
        const uhr = new Uhrwerk();
        this.neuerMelder(uhr);
        this.neuerMelder(uhr);
        const pid = await this.projekt(this.O, 'Zwei Melder');
        const kv = await this.kennel('m-voll', { ownerId: this.O });
        await this.binde(this.O, pid, kv, 'voll');
        const kl = await this.kennel('m-lauscher', { ownerId: this.O });
        await this.binde(this.O, pid, kl, 'lauscher');
        await this.ok(kv, this.O, { op: 'anlegen', art: 'frage', titel: 'Einmal melden' });
        // Beide Melder feuern gleichzeitig; nur einer bekommt den Anspruch.
        await uhr.vor(MELDER_ENTPRELL_MS);
        ProjektLauscherTests.erwarte(this.meldungenAn(kl).length === 1, `Meldungen: ${this.meldungenAn(kl).length}`);
        ProjektLauscherTests.erwarte(this.laeufeVon(kl).length === 1, `Laeufe: ${this.laeufeVon(kl).length}`);
        // Auch das Nachfassen des Verlierers nach Ablauf des Anspruchs laeuft nicht noch einmal.
        await uhr.vor(MELDER_MINDESTABSTAND_MS * 3);
        ProjektLauscherTests.erwarte(this.meldungenAn(kl).length === 1, 'zweiter Lauf beim Nachfassen');
        await this.ohneMelder();
    }

    private async zulassungFall(): Promise<void> {
        const pid = await this.projekt(this.O, 'Zulassung');
        const kl = await this.kennel('a-lauscher', { ownerId: this.O });
        await this.binde(this.O, pid, kl, 'lauscher');
        const zugang = (await this.store.zugang(pid, kl))!;
        const meldung: ProjektMeldung = { projekt: pid, titel: 'Zulassung', bis: 0, ereignisse: [], weitere: 0 };
        const mitZulassung = (requestRun: () => PendingAdmission, laeufer: ProjektLauscherLaeufer = this.handler): ProjektLauscherLauf => {
            const lauf = new ProjektLauscherLauf({ store: this.store, kennels: this.deps.projekte.kennels });
            lauf.verbinde(laeufer, { requestRun });
            return lauf;
        };
        const abgewiesen = (denial: AdmissionDenial) => () => {
            const pending = new PendingAdmission(() => undefined);
            pending.decide({ granted: false, denial });
            return pending;
        };
        const vorher = this.laeufeVon(kl).length;
        const viele = await mitZulassung(abgewiesen(AdmissionDenial.sourceRate(30, 7))).laufe(zugang, this.O, meldung, this.signal());
        ProjektLauscherTests.erwarte(
            !viele.ok && viele.grund === 'zu_viele_laeufe' && viele.erneutNachMs === 7000,
            `429: ${JSON.stringify(viele)}`,
        );
        const voll = await mitZulassung(abgewiesen(AdmissionDenial.queueFull())).laufe(zugang, this.O, meldung, this.signal());
        ProjektLauscherTests.erwarte(
            !voll.ok && voll.grund === 'server_beschaeftigt' && voll.erneutNachMs === 60_000,
            `503: ${JSON.stringify(voll)}`,
        );

        // Abbruch, waehrend die Anfrage wartet: sie verlaesst die Schlange, kein Lauf.
        let zurueckgezogen = 0;
        const warten = new AbortController();
        const wartend = await mitZulassung(() => {
            const pending = new PendingAdmission(() => zurueckgezogen++);
            setTimeout(() => warten.abort(), 5);
            return pending;
        }).laufe(zugang, this.O, meldung, warten.signal);
        ProjektLauscherTests.erwarte(
            !wartend.ok && wartend.grund === 'abgebrochen' && zurueckgezogen === 1,
            `Abbruch beim Warten: ${JSON.stringify(wartend)}, zurueckgezogen ${zurueckgezogen}`,
        );
        ProjektLauscherTests.erwarte(this.laeufeVon(kl).length === vorher, 'abgewiesen, aber gelaufen');

        // Zugelassen, Abbruch mitten im Lauf: der Platz bleibt belegt, bis runKennel zurueck ist.
        let freigegeben = 0;
        let freiImLauf = -1;
        const imLauf = new AbortController();
        const laeufer: ProjektLauscherLaeufer = {
            loadKennelConfig: (id, version) => this.handler.loadKennelConfig(id, version),
            eigeneHandLuecke: (config, nutzerId) => this.handler.eigeneHandLuecke(config, nutzerId),
            mergeQueryParams: (defaults, query) => this.handler.mergeQueryParams(defaults, query),
            rohQueryFuer: (config, query) => this.handler.rohQueryFuer(config, query),
            runKennel: async (...args) => {
                imLauf.abort();
                freiImLauf = freigegeben;
                return this.handler.runKennel(...args);
            },
        };
        const zugelassen = await mitZulassung(() => {
            const pending = new PendingAdmission(() => undefined);
            pending.decide({ granted: true, ticket: new RunTicket(() => freigegeben++) });
            return pending;
        }, laeufer).laufe(zugang, this.O, meldung, imLauf.signal);
        ProjektLauscherTests.erwarte(zugelassen.ok, `zugelassen: ${JSON.stringify(zugelassen)}`);
        ProjektLauscherTests.erwarte(freiImLauf === 0 && freigegeben === 1, `Platz: im Lauf ${freiImLauf}, danach ${freigegeben}`);
        ProjektLauscherTests.erwarte(this.laeufeVon(kl).length === vorher + 1, 'zugelassener Lauf fehlt');
    }

    // ------------------------------------------------------------------ Hilfen

    private signal(): AbortSignal {
        return new AbortController().signal;
    }

    /** Ein Melder auf der Ablage der App mit dem Uhrwerk; `laufe` wird mitgeschrieben. */
    private neuerMelder(uhr: Uhrwerk): ProjektMelder {
        const melder = new ProjektMelder({
            store: this.store,
            pruefe: (zugang) => this.lauscher.pruefe(zugang),
            laufe: async (zugang: ProjektZugangZeile, ausfuehrender, body, signal) => {
                const ergebnis = await this.lauscher.laufe(zugang, ausfuehrender, body, signal);
                this.meldungen.push({ kennel: zugang.kennelId, ausfuehrender, body, ergebnis });
                return ergebnis;
            },
            uhr: uhr.uhr,
            timer: uhr,
            log: (text) => this.log.push(text),
        });
        this.melder.push(melder);
        return melder;
    }

    private async ohneMelder(): Promise<void> {
        for (const melder of this.melder.splice(0)) await melder.schliesse();
    }

    /** Ein Lauf-Handler mit der Andockstelle `projekt`; schreibt jeden Lauf und das Lead-Ergebnis mit. */
    private bauHandler(): KennelRunHandler {
        const handler = new KennelRunHandler({
            kennelsController: this.deps.kennelsController,
            nodesStore: this.deps.nodesStore,
            baseDogsMap: this.deps.baseDogsMap,
            callCounter: new KennelCallCounter(NO_STATS, { flushIntervalMs: 0 }),
        });
        handler.useLaufErweiterungen({ projekt: this.dienst.laufErweiterung(this.deps.projekte.klasseErlaubt) });
        const lauf = handler.runKennel.bind(handler);
        handler.runKennel = (async (...args: Parameters<KennelRunHandler['runKennel']>) => {
            const [config, , , capabilityCtx, , attribution, optionen] = args;
            this.laeufe.push({
                kennel: KennelRunHandler.lineageVon(config),
                nutzer: capabilityCtx?.userId ?? null,
                quelle: attribution?.source,
                weg: optionen?.weg,
                projekt: optionen?.projekt,
                anfrageBody: optionen?.anfrageBody,
            });
            const waves = await lauf(...args);
            const lead = LeadOutcome.of(waves, config.dogIds?.[0]);
            this.letzteAntwort = lead.status === 'ok' ? lead.result : null;
            return waves;
        }) as KennelRunHandler['runKennel'];
        return handler;
    }

    private meldungenAn(kennel: string): Meldung[] {
        return this.meldungen.filter((m) => m.kennel === kennel);
    }

    private laeufeVon(kennel: string): Lauf[] {
        return this.laeufe.filter((l) => l.kennel === kennel && l.quelle === 'projekt-lauscher');
    }

    private async projekt(nutzer: string, titel: string): Promise<string> {
        return ProjektLauscherTests.daten(await this.dienst.anlegen(nutzer, { titel }), `anlegen ${titel}`).pid;
    }

    /** Ein Kennel (privat, vom Besitzer bestaetigt); gibt die Lineage zurueck. */
    private async kennel(name: string, extra: Record<string, unknown>, dogIds: string[] = DOGS): Promise<string> {
        const id = `${PREFIX}${this.lauf}-${name}`;
        await this.kennels.kennel({ id, name: `Lauscher ${name}`, dogIds, visibility: 'private', ...extra } as never);
        return id;
    }

    private async binde(nutzer: string, pid: string, kennel: string, art: 'voll' | 'lauscher'): Promise<void> {
        ProjektLauscherTests.daten(await this.dienst.binden(nutzer, pid, { kennel, art }), `binden ${kennel} als ${art}`);
    }

    /** Ein Kennel-Werkzeug (MCP) als dieser Nutzer: Fehler und Text der Antwort. */
    private async mcp(werkzeug: string, nutzer: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
        const tool = getKennelTools().find((t) => t.name === werkzeug)!;
        const ctx: AuthCtx = { user: { id: nutzer, email: `${nutzer}@test.invalid`, name: null }, isSuperUser: false };
        const r = await tool.handler(args, ctx, this.toolDeps);
        return { isError: !!r.isError, text: r.content[0]?.text ?? '' };
    }

    /** execute_kennel mit Body als dieser Nutzer. */
    private async schreibe(kennel: string, nutzer: string, body: Record<string, unknown>): Promise<Antwort> {
        const tool = getKennelTools().find((t) => t.name === 'execute_kennel')!;
        const ctx: AuthCtx = { user: { id: nutzer, email: `${nutzer}@test.invalid`, name: null }, isSuperUser: false };
        const r = await tool.handler({ id: kennel, body }, ctx, this.toolDeps);
        if (r.isError) throw new Error(`execute_kennel ${kennel}: ${r.content[0]?.text ?? ''}`);
        return JSON.parse(r.content[0]?.text ?? '{}') as Antwort;
    }

    private async ok(kennel: string, nutzer: string, body: Record<string, unknown>): Promise<void> {
        const a = await this.schreibe(kennel, nutzer, body);
        ProjektLauscherTests.erwarte(a.ok === true, `${String(body.op)} als ${nutzer}: ${a.fehler}/${a.grund ?? ''}`);
    }

    private async projekteAufraeumen(): Promise<void> {
        for (const nutzer of this.nutzer) for (const kopf of await this.store.koepfeVonBesitzer(nutzer)) await this.store.loesche(kopf.pid);
    }

    private static daten<T>(r: ProjektVerwaltungsErgebnis<T>, was: string): T {
        if (!r.ok) throw new Error(`${was}: ${r.fehler} ${r.text}`);
        return r.daten;
    }

    private async fall(name: string, f: () => Promise<void>): Promise<void> {
        try {
            await f();
            this.addResult(name, true);
        } catch (error) {
            this.addResult(name, false, error instanceof Error ? error.message : String(error));
        } finally {
            await this.ohneMelder();
        }
    }

    private static erwarte(bedingung: unknown, text: string): asserts bedingung {
        if (!bedingung) throw new Error(text);
    }
}
