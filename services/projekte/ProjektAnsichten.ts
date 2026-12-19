// ProjektAnsichten — die lesenden Ansichten eines Projekt-Laufs (SPEC 6). Liest ueber IProjektStore ausserhalb einer
// Transaktion und baut GENAU die Datenformen, die das Paket `dogs-projekt` erwartet (`typen.ts`, Teil 2); den Text baut
// das Paket. Zaehler, Pfade und Teilbaeume kommen aus der schlanken Sicht (eine Abfrage), nichts ist gespeichert. Jede
// Zeile wird Feld fuer Feld gebaut — keine Nutzer-IDs (auch nicht die des Halters: das Detail sagt nur `genommen` und
// `vonDir`), keine Langtexte in Listen.
// Ob gelesen werden darf, entscheidet vorher ProjektRegeln.pruefeLesen (eine Lauscher-Bindung nur im Lauscher-Lauf).

import type {
    IProjektStore,
    ProjektEreignisZeile,
    ProjektKnotenSchlank,
    ProjektKnotenZeile,
    ProjektKopfZeile,
} from '../../config/projekte/IProjektStore';
import type {
    ProjektDaten,
    ProjektDetailDaten,
    ProjektEreignisDaten,
    ProjektErgebnis,
    ProjektKnotenArt,
    ProjektListeDaten,
    ProjektPfadStueck,
    ProjektVerlaufDaten,
    ProjektWartetAuf,
    ProjektZaehler,
    ProjektZeile,
} from './projektTypen';

/** Zeilen je Liste (`ueberblick`, `wartet`, `knoten`, offene Fragen im Detail). */
const ZEILEN = 30;
/** Text-Ausschnitt im Detail. */
const TEXT_AUSSCHNITT = 3000;
/** Ereignisse im Detail. */
const DETAIL_EREIGNISSE = 10;
const VERLAUF_STANDARD = 20;
const VERLAUF_GRENZE = 50;
const TIEFE_GRENZE = 10;
const ANSICHTEN = ['ueberblick', 'wartet', 'knoten', 'detail', 'verlauf'] as const;
/** Status, die als erledigt zaehlen (Aufgabe/Bereich/Entscheidung erledigt, Frage beantwortet, Eingang uebernommen). */
const ERLEDIGT: ReadonlySet<string> = new Set(['erledigt', 'beantwortet', 'uebernommen']);

type Ansicht = (typeof ANSICHTEN)[number];

/** Der Baum aus der schlanken Sicht: Kinder je Eltern (nach Nummer), Pfade, Teilbaeume. */
class ProjektBaum {
    private readonly je = new Map<number, ProjektKnotenSchlank>();
    private readonly kinderVon = new Map<number | null, number[]>();

    constructor(readonly knoten: readonly ProjektKnotenSchlank[]) {
        for (const k of [...knoten].sort((a, b) => a.nr - b.nr)) {
            this.je.set(k.nr, k);
            const liste = this.kinderVon.get(k.elternNr) ?? [];
            liste.push(k.nr);
            this.kinderVon.set(k.elternNr, liste);
        }
    }

    hat(nr: number): boolean {
        return this.je.has(nr);
    }

    kinder(nr: number | null): readonly ProjektKnotenSchlank[] {
        return (this.kinderVon.get(nr) ?? []).map((n) => this.je.get(n)!);
    }

    /** Vorfahren von oben nach unten, ohne den Knoten selbst. */
    pfad(nr: number): ProjektPfadStueck[] {
        const pfad: ProjektPfadStueck[] = [];
        const gesehen = new Set<number>([nr]);
        let eltern = this.je.get(nr)?.elternNr ?? null;
        while (eltern !== null && !gesehen.has(eltern)) {
            const k = this.je.get(eltern);
            if (!k) break;
            gesehen.add(eltern);
            pfad.unshift({ nr: k.nr, titel: k.titel });
            eltern = k.elternNr;
        }
        return pfad;
    }

    /**
     * Teilbaum unter `nr` (null = ganzes Projekt) bis `tiefe`, in Baumordnung (Tiefensuche, Kinder nach Nummer), ohne die
     * Wurzel. Mit eigenem Stapel statt Rekursion — ein tiefer Zweig sprengt so keinen Aufrufstapel; jeder Knoten hoechstens
     * einmal (Schutz gegen Zyklen, die es nicht geben darf).
     */
    unter(nr: number | null, tiefe: number): ProjektKnotenSchlank[] {
        const aus: ProjektKnotenSchlank[] = [];
        const gesehen = new Set<number>(nr === null ? [] : [nr]);
        const stapel: { readonly k: ProjektKnotenSchlank; readonly stufe: number }[] = [];
        const lege = (eltern: number | null, stufe: number): void => {
            if (stufe > tiefe) return;
            // Rueckwaerts auf den Stapel, damit das kleinste Kind zuerst herunterkommt.
            const kinder = this.kinder(eltern);
            for (let i = kinder.length - 1; i >= 0; i--) stapel.push({ k: kinder[i], stufe });
        };
        lege(nr, 1);
        for (let oben = stapel.pop(); oben; oben = stapel.pop()) {
            if (gesehen.has(oben.k.nr)) continue;
            gesehen.add(oben.k.nr);
            aus.push(oben.k);
            lege(oben.k.nr, oben.stufe + 1);
        }
        return aus;
    }

    /** Alle Nummern des Zweigs, mit der Wurzel. */
    zweig(nr: number): number[] {
        return [nr, ...this.unter(nr, Number.POSITIVE_INFINITY).map((k) => k.nr)];
    }

    /** Zaehler eines Zweigs (Wurzel eingeschlossen). */
    zaehler(nr: number): ProjektZaehler {
        const z = { wartetMensch: 0, wartetWorker: 0, offen: 0, inArbeit: 0, erledigt: 0 };
        for (const n of this.zweig(nr)) {
            const k = this.je.get(n)!;
            if (ProjektAnsichten.wartetSichtbar(k, 'mensch')) z.wartetMensch++;
            if (ProjektAnsichten.wartetSichtbar(k, 'worker')) z.wartetWorker++;
            if (k.status === 'in_arbeit') z.inArbeit++;
            else if (ERLEDIGT.has(k.status)) z.erledigt++;
            else if (k.status !== 'verworfen') z.offen++;
        }
        return z;
    }
}

export class ProjektAnsichten {
    /** @param betrachter Nutzer-ID des Lesenden (null/fehlt = anonym) — nur fuer `vonDir` im Detail, nie ausgegeben. */
    constructor(
        private readonly store: IProjektStore,
        private readonly kopf: Pick<ProjektKopfZeile, 'pid' | 'titel'>,
        private readonly betrachter: string | null = null,
    ) {}

    /** Die Ansicht zu einer (bereinigten) Anfrage ohne `op`. */
    async zeige(anfrage: Readonly<Record<string, unknown>>): Promise<ProjektErgebnis<ProjektDaten>> {
        if (anfrage.op !== undefined) return { ok: false, fehler: 'ungueltig', grund: 'op' };
        const ansicht = anfrage.ansicht ?? 'ueberblick';
        if (typeof ansicht !== 'string' || !(ANSICHTEN as readonly string[]).includes(ansicht)) {
            return { ok: false, fehler: 'ungueltig', grund: 'ansicht' };
        }
        const zahl = (name: string): number | undefined | null => {
            const w = anfrage[name];
            if (w === undefined || w === null) return undefined;
            return typeof w === 'number' && Number.isSafeInteger(w) && w > 0 ? w : null;
        };
        const werte = { knoten: zahl('knoten'), tiefe: zahl('tiefe'), ab: zahl('ab'), vor: zahl('vor'), n: zahl('n') };
        for (const [name, wert] of Object.entries(werte)) if (wert === null) return { ok: false, fehler: 'ungueltig', grund: name };
        const auf = anfrage.auf ?? 'mensch';
        if (auf !== 'mensch' && auf !== 'worker') return { ok: false, fehler: 'ungueltig', grund: 'auf' };

        switch (ansicht as Ansicht) {
            case 'ueberblick':
                return { ok: true, daten: await this.ueberblick() };
            case 'wartet':
                return { ok: true, daten: await this.wartet(auf) };
            case 'knoten':
                return this.teilbaum(werte.knoten ?? null, werte.tiefe ?? 1);
            case 'detail':
                if (werte.knoten == null) return { ok: false, fehler: 'ungueltig', grund: 'knoten' };
                return this.detail(werte.knoten, werte.ab ?? 0);
            case 'verlauf':
                return this.verlauf(werte.knoten ?? null, werte.vor ?? undefined, werte.n ?? VERLAUF_STANDARD);
        }
    }

    /** Oberste Knoten mit den Zaehlern ihres Zweigs. */
    async ueberblick(): Promise<ProjektListeDaten> {
        const baum = new ProjektBaum(await this.store.schlank(this.kopf.pid));
        const oben = baum.kinder(null);
        const gezeigt = oben.slice(0, ZEILEN);
        const zeilen = await this.zeilen(gezeigt.map((k) => k.nr));
        return {
            ansicht: 'ueberblick',
            titel: this.kopf.titel,
            knoten: null,
            zeilen: zeilen.map((z) => ({ ...z, zaehler: baum.zaehler(z.nr) })),
            weitere: oben.length - gezeigt.length,
        };
    }

    /** Was auf `auf` wartet, neueste Aenderung zuerst, mit Pfad; Aufgaben in rueckfrage fehlen (ihre Fragen tragen den Pfad). */
    async wartet(auf: 'mensch' | 'worker'): Promise<ProjektListeDaten> {
        const [schlank, gelesen] = await Promise.all([
            this.store.schlank(this.kopf.pid),
            this.store.wartet(this.kopf.pid, auf, ZEILEN + 1),
        ]);
        const baum = new ProjektBaum(schlank);
        const gezeigt = gelesen.filter((k) => ProjektAnsichten.wartetSichtbar(k, auf)).slice(0, ZEILEN);
        const gesamt = schlank.filter((k) => ProjektAnsichten.wartetSichtbar(k, auf)).length;
        return {
            ansicht: 'wartet',
            titel: this.kopf.titel,
            auf,
            knoten: null,
            zeilen: gezeigt.map((k) => ({ ...ProjektAnsichten.zeile(k), pfad: baum.pfad(k.nr) })),
            weitere: Math.max(0, gesamt - gezeigt.length),
        };
    }

    /** Teilbaum unter `knoten` (null = oberste Ebene) bis `tiefe` (Standard 1, hoechstens 10). */
    async teilbaum(knoten: number | null, tiefe = 1): Promise<ProjektErgebnis<ProjektListeDaten>> {
        const baum = new ProjektBaum(await this.store.schlank(this.kopf.pid));
        if (knoten !== null && !baum.hat(knoten)) return { ok: false, fehler: 'nicht_gefunden', grund: 'knoten' };
        const alle = baum.unter(knoten, Math.min(Math.max(1, tiefe), TIEFE_GRENZE));
        const gezeigt = alle.slice(0, ZEILEN);
        return {
            ok: true,
            daten: {
                ansicht: 'knoten',
                titel: this.kopf.titel,
                knoten,
                zeilen: await this.zeilen(gezeigt.map((k) => k.nr)),
                weitere: alle.length - gezeigt.length,
            },
        };
    }

    /** Ein Knoten mit Text-Ausschnitt ab `ab`, seinen letzten 10 Ereignissen und den offenen Kind-Fragen. */
    async detail(nr: number, ab = 0): Promise<ProjektErgebnis<ProjektDetailDaten>> {
        const [[k], schlank, ereignisse] = await Promise.all([
            this.store.knoten(this.kopf.pid, [nr], true),
            this.store.schlank(this.kopf.pid),
            this.store.ereignisse(this.kopf.pid, { knotenNrs: [nr], grenze: DETAIL_EREIGNISSE }),
        ]);
        if (!k) return { ok: false, fehler: 'nicht_gefunden', grund: 'knoten' };
        const baum = new ProjektBaum(schlank);
        const offeneFragen = baum
            .kinder(nr)
            .filter((c) => c.art === 'frage' && c.status === 'offen')
            .slice(0, ZEILEN);
        const voll = k.text ?? '';
        const start = Math.min(Math.max(0, ab), voll.length);
        const ende = start + TEXT_AUSSCHNITT;
        return {
            ok: true,
            daten: {
                ansicht: 'detail',
                knoten: {
                    ...ProjektAnsichten.zeile(k),
                    pfad: baum.pfad(nr),
                    kurz: k.kurz,
                    freigabeVer: k.freigabeVer,
                    geprueftVer: k.geprueftVer,
                    genommen: k.nimmtVon !== null,
                    vonDir: !!this.betrachter && k.nimmtVon === this.betrachter,
                },
                text: voll.slice(start, ende),
                textAb: start,
                textGesamt: voll.length,
                fortsetzung: ende < voll.length ? ende : null,
                ereignisse: ereignisse.map(ProjektAnsichten.ereignis),
                fragen: await this.zeilen(offeneFragen.map((c) => c.nr)),
            },
        };
    }

    /** Ereignisse absteigend; mit `knoten` die des ganzen Zweigs. `fortsetzung` = kleinste gelieferte Nr, wenn es aeltere gibt. */
    async verlauf(knoten: number | null, vor?: number, n = VERLAUF_STANDARD): Promise<ProjektErgebnis<ProjektVerlaufDaten>> {
        const grenze = Math.min(Math.max(1, n), VERLAUF_GRENZE);
        let knotenNrs: number[] | undefined;
        if (knoten !== null) {
            const baum = new ProjektBaum(await this.store.schlank(this.kopf.pid));
            if (!baum.hat(knoten)) return { ok: false, fehler: 'nicht_gefunden', grund: 'knoten' };
            knotenNrs = baum.zweig(knoten);
        }
        const gelesen = await this.store.ereignisse(this.kopf.pid, {
            ...(knotenNrs ? { knotenNrs } : {}),
            ...(vor !== undefined ? { vorNr: vor } : {}),
            grenze: grenze + 1,
        });
        const gezeigt = gelesen.slice(0, grenze);
        return {
            ok: true,
            daten: {
                ansicht: 'verlauf',
                knoten,
                ereignisse: gezeigt.map(ProjektAnsichten.ereignis),
                fortsetzung: gelesen.length > grenze ? gezeigt[gezeigt.length - 1].nr : null,
            },
        };
    }

    /** Zaehlt ein Knoten in `wartet {auf}`? Aufgaben in rueckfrage nie (ihre offenen Fragen stehen dort). */
    static wartetSichtbar(k: Pick<ProjektKnotenSchlank, 'art' | 'status' | 'wartetAuf'>, auf: string): boolean {
        return k.wartetAuf === auf && !(k.art === 'aufgabe' && k.status === 'rueckfrage');
    }

    /** Zeilen in der Reihenfolge der Nummern (die schlanke Sicht hat kein `ver`). */
    private async zeilen(nrs: readonly number[]): Promise<ProjektZeile[]> {
        if (nrs.length === 0) return [];
        const je = new Map((await this.store.knoten(this.kopf.pid, nrs, false)).map((k) => [k.nr, k]));
        return nrs.filter((nr) => je.has(nr)).map((nr) => ProjektAnsichten.zeile(je.get(nr)!));
    }

    private static zeile(k: ProjektKnotenZeile): ProjektZeile {
        return {
            nr: k.nr,
            art: k.art as ProjektKnotenArt,
            status: k.status,
            wartetAuf: (k.wartetAuf === 'mensch' || k.wartetAuf === 'worker' ? k.wartetAuf : '') as ProjektWartetAuf,
            titel: k.titel,
            ver: k.ver,
        };
    }

    private static ereignis(e: ProjektEreignisZeile): ProjektEreignisDaten {
        return { nr: e.nr, knoten: e.knotenNr, art: e.art, vonArt: e.vonArt, am: e.am, statusNach: e.statusNach, kurz: e.kurz };
    }
}
