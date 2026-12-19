// ProjektRegeln — die Tore eines Projekt-Laufs als reine Entscheidung (SPEC 4): Tor 1 Laufregel (P1 eigener Lauf, P2
// Eingang, P3 Besucher), Tor 2 Bindungsart, Tor 3 Rolle gegen die Einstellung. Tor 4 (der Uebergang mit bedingtem
// Schreiben) ist ProjektUebergaenge. Alles kommt aus dem Kontext, den der Dienst aus dem Lauf baut; kein Body-Feld
// fliesst ein — auch die Herkunft `vonArt` folgt nur aus `weg` bzw. der Regel.

import { ProjektEinstellungen } from './ProjektEinstellungen';
import {
    PROJEKT_OPS,
    ProjektRang,
    type ProjektBindungsArt,
    type ProjektEinstellung,
    type ProjektFehler,
    type ProjektOp,
    type ProjektRolleOderKeine,
    type ProjektVonArt,
    type ProjektWeg,
} from './projektTypen';

/** Was die Tore ueber den Lauf wissen muessen — vom Dienst gesetzt, nie aus der Anfrage. */
export interface ProjektTorKontext {
    /** Art der Bindung des laufenden Kennels. */
    readonly art: ProjektBindungsArt;
    /** Weg des Laufs (Lauf-Option); null = Aufrufer ohne Optionen (Snapshot, Swagger, Build). */
    readonly weg: ProjektWeg | null;
    readonly anfrageBody: boolean;
    readonly nutzerId: string | null;
    readonly superUser: boolean;
    /** Der gebundene Kennel ist eingefroren. */
    readonly eingefroren: boolean;
    /** Der Lauf laeuft auf der Kopfversion (kein `?version=`, keine Versions-GUID, kein Zweig). */
    readonly kopfVersion: boolean;
    /** DogRunPolicy.verbindungenErlaubt: Kennel in der Hand, keine fremden Dogs, bestaetigt. */
    readonly eigeneDogs: boolean;
    /** Warum `eigeneDogs` nicht gilt (z. B. `nicht_bestaetigt`) oder null. */
    readonly eigeneDogsLuecke: string | null;
    /** Alle Nicht-Base-Dogs gehoeren dem Kennel-Besitzer. */
    readonly besitzerDogs: boolean;
    /** besitzBestaetigtVon == ownerId am Kopf. */
    readonly kennelBestaetigt: boolean;
    /** besucherSchreibenVon == ownerId am Kopf. */
    readonly besucherAmKennelBestaetigt: boolean;
    /** Rolle des Aufrufers ueber diese Bindung (ProjektRollen.rolleUeber). */
    readonly rolle: ProjektRolleOderKeine;
    /** canRead am Kennel (run-only liest nicht). */
    readonly darfLesen: boolean;
    readonly einstellung: ProjektEinstellung;
}

export type ProjektRegel = 'P1' | 'P2' | 'P3';

export type ProjektTorAblehnung = { readonly ok: false; readonly fehler: ProjektFehler; readonly grund?: string };
export type ProjektLesenEntscheid = { readonly ok: true } | ProjektTorAblehnung;
export type ProjektSchreibEntscheid =
    { readonly ok: true; readonly regel: ProjektRegel; readonly vonArt: ProjektVonArt } | ProjektTorAblehnung;

/** Wege, auf denen ein eigener Lauf (P1) schreiben kann; `sitzung` (Cookie) und `anonym` nie. */
const P1_WEGE: ReadonlySet<ProjektWeg> = new Set(['mcp', 'bearer', 'shell', 'lauscher']);
/** Wege fuer Besucher (P3): nur mit eigenem Login als Agent. */
const P3_WEGE: ReadonlySet<ProjektWeg> = new Set(['mcp', 'bearer']);
/** Was Besucher nie duerfen. */
const NICHT_FUER_BESUCHER: ReadonlySet<ProjektOp> = new Set(['freigeben', 'abnehmen', 'zurueckweisen', 'zuruecksetzen']);
/**
 * Die Entscheidungen, die auf der Gemini-Seite einen Tipp verlangen: ueber die Shell nur mit `freigebenGemini` — so haengt
 * die Bestaetigung serverseitig an einer Entscheidung des Besitzers, die Karte auf der Seite ist nur Komfort dazu.
 */
const GEMINI_NUR_MIT_EINSTELLUNG: ReadonlySet<ProjektOp> = new Set([
    'freigeben',
    'verwerfen',
    'abnehmen',
    'zurueckweisen',
    'zuruecksetzen',
]);
/** Herkunft aus dem Weg (P1, P3). */
const VON_ART_JE_WEG: Readonly<Partial<Record<ProjektWeg, ProjektVonArt>>> = {
    mcp: 'agent',
    bearer: 'agent',
    shell: 'gemini',
    lauscher: 'lauscher',
};

export class ProjektRegeln {
    /** Ist `op` eine Schreiboperation des Vertrags? */
    static istOp(op: unknown): op is ProjektOp {
        return typeof op === 'string' && PROJEKT_OPS.includes(op);
    }

    /** Lesen (Ansichten): Bindungsart voll/lesen/gemini, lauscher nur im Lauscher-Lauf; Rolle >= anonym mit Lesen. */
    static pruefeLesen(ctx: ProjektTorKontext): ProjektLesenEntscheid {
        const artLiest =
            ctx.art === 'voll' || ctx.art === 'lesen' || ctx.art === 'gemini' || (ctx.art === 'lauscher' && ctx.weg === 'lauscher');
        if (!artLiest) return { ok: false, fehler: 'keine_rechte', grund: `bindung_${ctx.art}` };
        if (!ProjektRang.mindestens(ctx.rolle, 'anonym') || !ctx.darfLesen) return { ok: false, fehler: 'keine_rechte', grund: 'lesen' };
        return { ok: true };
    }

    /** Schreiben: Tor 1 bis 3 in dieser Reihenfolge; das erste, das ablehnt, entscheidet. */
    static pruefeSchreiben(op: unknown, ctx: ProjektTorKontext): ProjektSchreibEntscheid {
        if (!ProjektRegeln.istOp(op)) return { ok: false, fehler: 'ungueltig', grund: 'op' };

        const lauf = ProjektRegeln.laufregel(op, ctx);
        if (!lauf.ok) return lauf;

        const art = ProjektRegeln.bindungsart(op, lauf.regel, ctx);
        if (!art.ok) return art;

        const rolle = ProjektRegeln.rolle(op, ctx);
        if (!rolle.ok) return rolle;

        return lauf;
    }

    /** Tor 1: die Laufregel am gebundenen Kennel. */
    private static laufregel(op: ProjektOp, ctx: ProjektTorKontext): ProjektSchreibEntscheid {
        if (ctx.anfrageBody !== true || ctx.weg === null) return { ok: false, fehler: 'kein_anfrage_body' };
        if (ctx.eingefroren) return { ok: false, fehler: 'eingefroren' };
        if (!ctx.kopfVersion) return { ok: false, fehler: 'lauf_nicht_eigen', grund: 'keine_kopfversion' };
        const weg = ctx.weg;
        const angemeldet = ctx.nutzerId !== null;

        // Eine Eingangs-Bindung schreibt nur unter P2 — auch der Besitzer per Bearer, damit `vonArt` immer `eingang` ist.
        if (ctx.art === 'eingang') {
            if (op !== 'einwerfen') return { ok: false, fehler: 'keine_rechte', grund: 'bindung_eingang' };
            if (!ctx.besitzerDogs) return { ok: false, fehler: 'lauf_nicht_eigen', grund: 'fremde_dogs' };
            if (!ctx.kennelBestaetigt) return { ok: false, fehler: 'lauf_nicht_eigen', grund: 'nicht_bestaetigt' };
            return { ok: true, regel: 'P2', vonArt: 'eingang' };
        }

        if (angemeldet && !ctx.superUser && P1_WEGE.has(weg) && ctx.eigeneDogs) {
            return { ok: true, regel: 'P1', vonArt: VON_ART_JE_WEG[weg]! };
        }

        const besucher =
            angemeldet &&
            P3_WEGE.has(weg) &&
            ctx.einstellung.besucher === true &&
            ctx.besucherAmKennelBestaetigt &&
            ctx.besitzerDogs &&
            !NICHT_FUER_BESUCHER.has(op);
        if (besucher) return { ok: true, regel: 'P3', vonArt: VON_ART_JE_WEG[weg]! };

        return { ok: false, fehler: 'lauf_nicht_eigen', grund: ProjektRegeln.lueckeGrund(op, ctx) };
    }

    /** Warum keine Regel traf — der erste Grund, den der Aufrufer beheben kann. */
    private static lueckeGrund(op: ProjektOp, ctx: ProjektTorKontext): string {
        if (ctx.nutzerId === null) return 'anonym';
        if (ctx.superUser) return 'super_user';
        if (!P1_WEGE.has(ctx.weg!)) return `weg_${ctx.weg}`;
        // P3 haette gegriffen, nur die Operation ist Besuchern verboten.
        const besucherSonst = ctx.einstellung.besucher && P3_WEGE.has(ctx.weg!) && ctx.besucherAmKennelBestaetigt && ctx.besitzerDogs;
        if (besucherSonst && NICHT_FUER_BESUCHER.has(op)) return 'nicht_fuer_besucher';
        return ctx.eigeneDogsLuecke ?? 'nicht_eigen';
    }

    /** Tor 2: was die Bindungsart auf welchem Weg schreiben darf. */
    private static bindungsart(op: ProjektOp, regel: ProjektRegel, ctx: ProjektTorKontext): ProjektTorAblehnung | { readonly ok: true } {
        const nein = (grund: string): ProjektTorAblehnung => ({ ok: false, fehler: 'keine_rechte', grund });
        const weg = ctx.weg;
        if (ctx.art === 'lesen') return nein('bindung_lesen');
        // Shell und Gemini gehoeren zusammen, ebenso Lauscher-Weg und Lauscher-Bindung.
        if (weg === 'shell' && ctx.art !== 'gemini') return nein('weg_shell');
        if (weg === 'lauscher' && ctx.art !== 'lauscher') return nein('weg_lauscher');
        if (ctx.art === 'eingang') return op === 'einwerfen' && regel === 'P2' ? { ok: true } : nein('bindung_eingang');
        if (ctx.art === 'gemini' && weg !== 'shell') return nein('bindung_gemini');
        if (ctx.art === 'lauscher') {
            if (weg !== 'lauscher') return nein('bindung_lauscher');
            if (!ctx.einstellung.lauscherSchreiben) return nein('lauscher_schreiben_aus');
        }
        if (ctx.art === 'voll' && weg !== 'mcp' && weg !== 'bearer') return nein('bindung_voll');
        return { ok: true };
    }

    /**
     * Tor 3: Rolle >= Mindestrolle der Operation; freigeben, verwerfen, abnehmen, zurueckweisen und zuruecksetzen ueber
     * die Shell nur mit freigebenGemini (grund bleibt `freigeben_gemini_aus`, nach dem Namen der Einstellung).
     */
    private static rolle(op: ProjektOp, ctx: ProjektTorKontext): ProjektTorAblehnung | { readonly ok: true } {
        const einstellung = ProjektEinstellungen.aus(ctx.einstellung);
        const mindest = einstellung.mindestRolle(op);
        if (!ProjektRang.mindestens(ctx.rolle, mindest)) return { ok: false, fehler: 'keine_rechte', grund: `rolle_${mindest}` };
        if (GEMINI_NUR_MIT_EINSTELLUNG.has(op) && ctx.weg === 'shell' && ctx.einstellung.freigebenGemini !== true) {
            return { ok: false, fehler: 'keine_rechte', grund: 'freigeben_gemini_aus' };
        }
        return { ok: true };
    }
}
