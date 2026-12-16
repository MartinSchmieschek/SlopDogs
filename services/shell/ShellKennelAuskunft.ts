// Was die Shell (Plugin `shell`) ueber einen Kennel wissen darf und wessen Gemini-Key ein Token bezahlt.
//
// Die Shell-Route fragt: welche Faehigkeiten hat der Kennel angemeldet (`shellFaehigkeiten`), gehoert er dem Besucher, wie
// heisst der Besitzer, und wer bezahlt das Gemini-Token? Nur wer den Kennel ausfuehren darf (canRun, wie bei /k/), bekommt
// eine Auskunft — sonst null, damit die Shell nichts ueber private Kennels verraet.
//
// Gemini-Key (Reihenfolge, Entscheidung nur hier im Server, nie im Client):
//   1. der eigene Key des angemeldeten Besuchers (Alias `gemini`), gleich welche Nutzung — er geht immer vor,
//   2. sonst der Besucher-Key des Kennel-Besitzers: Key-Store-Nutzung `besucher` mit Tageslimit (Europe/Berlin), und nur wenn der
//      Besitzer den Kennel fuer Besucher-Schluessel bestaetigt hat (`besucherSchluesselVon` = Besitzer, nur an der Kopfversion).
//      Das sind dieselben Funktionen wie bei den Base-Dog-Schluesseln (BaseDogSchluessel, Schritt 2): `besucherSchluesselFuerDog`
//      und `zaehleBesucher`. Wie dort gilt das auch fuer anonyme Besucher, die in Schritt 2 beginnen; jedes gepraegte Token (genauer:
//      jeder Versuch, der den Key holt) zaehlt als eine Besucher-Nutzung. Ist das Limit aufgebraucht: `besucher_limit_erreicht`.
//   3. sonst keiner (`kein_key`).
// Der Besitzer selbst nutzt nur seinen eigenen Key (Schritt 1). Dog-Code kommt an keinen dieser Schluessel (keys.fetch bleibt gesperrt).
import { canRun, type AclEntity } from '../../mcp/auth/visibility';
import { besucherTagVon, type KeyStoreService, type UserKeyRow } from '../KeyStoreService';
import { ShellFaehigkeiten, type ShellFaehigkeit } from './ShellFaehigkeiten';

export const SHELL_GEMINI_ALIAS = 'gemini';
/**
 * Harter Tagesdeckel fuer Gemini-Tokens aus einem Besitzer-Key, in der Summe des Tages (zaehlt auch Aufrufe der Dog-Laeufe mit): er gilt
 * auch dann, wenn der Besitzer "unbegrenzt" (0) oder mehr eingestellt hat. Die Zaehler stehen in der Datenbank, nicht im Prozess.
 */
export const SHELL_GEMINI_TAGESDECKEL = 200;
export const SHELL_GEMINI_DOMAINS: readonly string[] = ['generativelanguage.googleapis.com'];

/** Die Teile eines Kennels, die die Auskunft liest. */
export interface ShellKennelAnsicht extends AclEntity {
    id?: string;
    lineageId?: string;
    shellFaehigkeiten?: unknown;
    besucherSchluesselVon?: string | null;
}

/** Wer das Gemini-Token bezahlt: du, der Besitzer (Besucher-Key), niemand (kein Key), oder erst nach Anmeldung. `limit` = Besitzer-Key heute aufgebraucht. */
export type ShellGeminiZahlt = 'du' | 'besitzer' | 'keiner' | 'anmelden' | 'limit';

export interface ShellKennelAuskunftDaten {
    readonly faehigkeiten: ShellFaehigkeit[];
    readonly besitz: 'eigen' | 'fremd';
    readonly angemeldet: boolean;
    readonly geminiZahlt: ShellGeminiZahlt;
    /** Verbleibende Besucher-Nutzungen des Besitzer-Keys heute; null = unbegrenzt. Nur dem Besitzer selbst gezeigt, sonst fehlt es. */
    readonly geminiRest?: number | null;
}

export interface ShellSchluesselOk {
    readonly wert: string;
    readonly herkunft: 'eigener' | 'besitzer';
    readonly besitzerId?: string;
}
export type ShellSchluesselErgebnis = ShellSchluesselOk | { readonly grund: 'kein_key' | 'besucher_limit_erreicht' };

export type ShellKeyQuelle = Pick<
    KeyStoreService,
    'enabled' | 'eigenerFuerDog' | 'besucherSchluesselFuerDog' | 'besucherRest' | 'decrypt' | 'touch' | 'zaehleBesucher'
>;

export interface ShellKennelAuskunftOptionen {
    /** Der Kopf des Kennels (Lineage-ID oder Version), oder null. */
    kennel: (kennelId: string) => Promise<ShellKennelAnsicht | null>;
    keys?: ShellKeyQuelle;
    now?: () => Date;
    /** N4: so lange (ms) bleibt eine Auskunft je Kennel und Besucher im Speicher; 0 (Standard) = nie. Haelt Link-Wiederholer von der Datenbank fern. */
    merkeMs?: number;
}

export class ShellKennelAuskunft {
    private static readonly MERKE_MAX = 200;
    private readonly gemerkt = new Map<string, { bis: number; antwort: Promise<ShellKennelAuskunftDaten | null> }>();

    constructor(private readonly o: ShellKennelAuskunftOptionen) {}

    private static echterNutzer(id: string | null | undefined): string | null {
        return typeof id === 'string' && id.length > 0 && !id.includes(':') ? id : null;
    }

    private jetzt(): Date {
        return this.o.now?.() ?? new Date();
    }

    private async lies(kennelId: string, nutzerId: string | null): Promise<ShellKennelAnsicht | null> {
        const k = await this.o.kennel(kennelId);
        if (!k) return null;
        // Nur der Kopf unter seiner Lineage-ID: eine alte Versions-ID behielte sonst ihre Faehigkeiten (auch token:gemini).
        if ((k.lineageId ?? k.id) !== kennelId) return null;
        const user = nutzerId ? { id: nutzerId, email: '', name: null } : null;
        return canRun(k, { user, isSuperUser: false }) ? k : null;
    }

    /** Die Auskunft fuer die Shell-Leiste; null = Kennel unbekannt oder nicht ausfuehrbar fuer diesen Besucher. */
    async kennel(kennelId: string, nutzerIdRoh: string | null): Promise<ShellKennelAuskunftDaten | null> {
        const ms = this.o.merkeMs ?? 0;
        if (ms <= 0) return this.kennelOhneMerken(kennelId, nutzerIdRoh);
        const jetzt = this.jetzt().getTime();
        const schluessel = JSON.stringify([kennelId, ShellKennelAuskunft.echterNutzer(nutzerIdRoh)]);
        const alt = this.gemerkt.get(schluessel);
        if (alt && alt.bis > jetzt) return alt.antwort;
        for (const [k, e] of this.gemerkt) if (e.bis <= jetzt) this.gemerkt.delete(k);
        while (this.gemerkt.size >= ShellKennelAuskunft.MERKE_MAX) {
            const aeltester = this.gemerkt.keys().next().value;
            if (aeltester === undefined) break;
            this.gemerkt.delete(aeltester);
        }
        const antwort = this.kennelOhneMerken(kennelId, nutzerIdRoh);
        this.gemerkt.set(schluessel, { bis: jetzt + ms, antwort });
        // Ein Fehler wird nicht gemerkt.
        antwort.catch(() => this.gemerkt.delete(schluessel));
        return antwort;
    }

    private async kennelOhneMerken(kennelId: string, nutzerIdRoh: string | null): Promise<ShellKennelAuskunftDaten | null> {
        const nutzerId = ShellKennelAuskunft.echterNutzer(nutzerIdRoh);
        const k = await this.lies(kennelId, nutzerId);
        if (!k) return null;
        const faehigkeiten = ShellFaehigkeiten.vonKennel(k);
        const besitzerId = typeof k.ownerId === 'string' && k.ownerId ? k.ownerId : null;
        const eigen = nutzerId !== null && nutzerId === besitzerId;
        const gemini = faehigkeiten.includes('token:gemini') ? await this.geminiAnzeige(k, nutzerId, eigen) : { zahlt: 'keiner' as const };
        return {
            faehigkeiten,
            besitz: eigen ? 'eigen' : 'fremd',
            angemeldet: nutzerId !== null,
            geminiZahlt: gemini.zahlt,
            ...('rest' in gemini ? { geminiRest: gemini.rest } : {}),
        };
    }

    private async geminiAnzeige(
        k: ShellKennelAnsicht,
        nutzerId: string | null,
        eigen: boolean,
    ): Promise<{ zahlt: ShellGeminiZahlt; rest?: number | null }> {
        const keys = this.o.keys;
        if (!keys?.enabled) return { zahlt: 'keiner' };
        if (nutzerId && (await keys.eigenerFuerDog(nutzerId, SHELL_GEMINI_ALIAS, SHELL_GEMINI_DOMAINS))) {
            // Der Besitzer sieht, wie viel seines Besucher-Keys heute noch frei ist; fremde Besucher nie.
            const stand = eigen
                ? await keys.besucherRest(nutzerId, SHELL_GEMINI_ALIAS, SHELL_GEMINI_DOMAINS, this.jetzt(), SHELL_GEMINI_TAGESDECKEL)
                : null;
            return stand && stand !== 'erreicht' ? { zahlt: 'du', rest: stand.rest } : { zahlt: 'du' };
        }
        const besitzer = this.besitzerFuerBesucher(k, nutzerId);
        const stand = besitzer
            ? await keys.besucherRest(besitzer, SHELL_GEMINI_ALIAS, SHELL_GEMINI_DOMAINS, this.jetzt(), SHELL_GEMINI_TAGESDECKEL)
            : null;
        if (stand === 'erreicht') return { zahlt: 'limit' };
        if (stand) return { zahlt: 'besitzer' };
        return { zahlt: nutzerId ? 'keiner' : 'anmelden' };
    }

    /** Der Besitzer, dessen Besucher-Key hier gelten darf (Kennel bestaetigt, Besucher ist nicht er selbst), sonst null. */
    private besitzerFuerBesucher(k: ShellKennelAnsicht, nutzerId: string | null): string | null {
        const besitzer = typeof k.ownerId === 'string' && k.ownerId ? k.ownerId : null;
        return besitzer && besitzer !== nutzerId && k.besucherSchluesselVon === besitzer ? besitzer : null;
    }

    /**
     * Der Schluessel fuer ein Gemini-Token in diesem Kennel (Reihenfolge siehe Kopf). Ein Besucher mit eigenem Key bekommt nie den
     * des Besitzers. Der Besitzer-Key wird je Abruf gezaehlt (Tageslimit des Keys). `nutzerId` null = anonym (nur Schritt 2).
     */
    async geminiSchluessel(kennelId: string, nutzerIdRoh: string | null): Promise<ShellSchluesselErgebnis> {
        const nutzerId = ShellKennelAuskunft.echterNutzer(nutzerIdRoh);
        const keys = this.o.keys;
        if (!keys?.enabled) return { grund: 'kein_key' };
        const k = await this.lies(kennelId, nutzerId);
        if (!k || !ShellFaehigkeiten.vonKennel(k).includes('token:gemini')) return { grund: 'kein_key' };
        if (nutzerId) {
            const eigener = await keys.eigenerFuerDog(nutzerId, SHELL_GEMINI_ALIAS, SHELL_GEMINI_DOMAINS);
            if (eigener) return (await this.lese(eigener, 'eigener')) ?? { grund: 'kein_key' };
        }
        const besitzer = this.besitzerFuerBesucher(k, nutzerId);
        if (!besitzer) return { grund: 'kein_key' };
        const zeile = await keys.besucherSchluesselFuerDog(besitzer, SHELL_GEMINI_ALIAS, SHELL_GEMINI_DOMAINS, this.jetzt());
        if (!zeile) {
            const stand = await keys.besucherRest(
                besitzer,
                SHELL_GEMINI_ALIAS,
                SHELL_GEMINI_DOMAINS,
                this.jetzt(),
                SHELL_GEMINI_TAGESDECKEL,
            );
            return { grund: stand === 'erreicht' ? 'besucher_limit_erreicht' : 'kein_key' };
        }
        const heute = besucherTagVon(this.jetzt());
        if (zeile.besucherTag === heute && zeile.besucherHeute >= SHELL_GEMINI_TAGESDECKEL) return { grund: 'besucher_limit_erreicht' };
        if (!(await keys.zaehleBesucher(zeile, this.jetzt(), SHELL_GEMINI_TAGESDECKEL))) return { grund: 'besucher_limit_erreicht' };
        return (await this.lese(zeile, 'besitzer', besitzer)) ?? { grund: 'kein_key' };
    }

    private async lese(zeile: UserKeyRow, herkunft: 'eigener' | 'besitzer', besitzerId?: string): Promise<ShellSchluesselOk | null> {
        const keys = this.o.keys!;
        let wert: string;
        try {
            wert = keys.decrypt(zeile);
        } catch {
            return null;
        }
        await keys.touch(zeile.id).catch(() => undefined);
        return { wert, herkunft, ...(besitzerId ? { besitzerId } : {}) };
    }
}
