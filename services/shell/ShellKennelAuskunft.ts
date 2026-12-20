// Was die Shell (Plugin `shell`) ueber einen Kennel wissen darf und wessen Gemini-Key ein Token bezahlt.
//
// Die Shell-Route fragt: welche Faehigkeiten hat der Kennel angemeldet (`shellFaehigkeiten`), wie heisst er, gehoert er dem
// Besucher, darf er ihn bewerten, hat er ihn gemerkt, und wer bezahlt das Gemini-Token? Nur wer den Kennel ausfuehren darf
// (canRun, wie bei /k/), bekommt eine Auskunft — sonst null, damit die Shell nichts ueber private Kennels verraet. Der Name des
// Besitzers bleibt draussen.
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
//
// Eigen und sicher (Nira 5, B7): Gemini mit dem eigenen Key im eigenen Kennel startet in der Shell ohne Karte und bekommt die lange
// Token-Laufzeit nur, wenn der Kennel samt seinen Dogs aus der eigenen, bestaetigten Hand des Besuchers stammt — dieselbe Regel wie
// fuer die Google-Verbindung im Lauf (DogRunPolicy.verbindungsLueckeGrund). Die Regel rechnet der Aufrufer (`eigeneHand`).
import { createHmac } from 'node:crypto';
import { canRun, parseList, type AclEntity } from '../../mcp/auth/visibility';
import { besucherTagVon, type KeyStoreService, type UserKeyRow } from '../KeyStoreService';
import { ShellFaehigkeiten, ShellLaufZiele, type ShellFaehigkeit } from './ShellFaehigkeiten';

export const SHELL_GEMINI_ALIAS = 'gemini';
/**
 * Harter Tagesdeckel fuer Gemini-Tokens aus einem Besitzer-Key, in der Summe des Tages (zaehlt auch Aufrufe der Dog-Laeufe mit): er gilt
 * auch dann, wenn der Besitzer "unbegrenzt" (0) oder mehr eingestellt hat. Die Zaehler stehen in der Datenbank, nicht im Prozess.
 *
 * Die Datenbank zaehlt je Token, nicht je Minute: ein Token aus dem Besitzer-Key lebt seit dogs-gemini 0.2.1 10 statt 5 Minuten.
 * 100 × 10 min = 1000 min am Tag — dasselbe Budget wie vorher 200 × 5 min.
 */
export const SHELL_GEMINI_TAGESDECKEL = 100;
export const SHELL_GEMINI_DOMAINS: readonly string[] = ['generativelanguage.googleapis.com'];
/** Laengster Anzeigename eines Kennels in der Shell-Leiste. */
export const SHELL_NAME_MAX = 120;
/** Ableitungskontext: aus dem Server-Geheimnis entsteht damit ein eigener Schluessel nur fuer die Marken der Shell. */
export const SHELL_MARKEN_KONTEXT = 'slopdogs:shell-erlaubnis:v2';
/** Versionsmarke im Erlaubnis-Schluessel: aendert sich die Bildung, fragt die Shell ueberall neu. */
export const SHELL_ERLAUBNIS_VERSION = 'slopdogs-shell-erlaubnis-v2';
/** Versionsmarke der Konto-Marke. */
export const SHELL_KONTO_VERSION = 'slopdogs-shell-konto-v2';
/** Der Besucher ohne Anmeldung in den Marken: ein eigener Bereich, den keine Nutzer-ID trifft. */
const SHELL_ANONYM = '\u0001anonym';

/** Die Teile eines Kennels, die die Auskunft liest. */
export interface ShellKennelAnsicht extends AclEntity {
    id?: string;
    lineageId?: string;
    /** Anzeigename des Kennels (Kopf). */
    name?: unknown;
    shellFaehigkeiten?: unknown;
    /** Ziele fuer `kennel_lauf` (Lineage-IDs; Array oder JSON-Spalte). */
    shellLaufZiele?: unknown;
    besucherSchluesselVon?: string | null;
}

/** Darf der Besucher den Kennel bewerten? `anmelden` = anonym; `nein` = Besitzer oder Editor (wie KennelStatsService.raterOf). */
export type ShellBewerten = 'ja' | 'anmelden' | 'nein';

/** Wer das Gemini-Token bezahlt: du, der Besitzer (Besucher-Key), niemand (kein Key), oder erst nach Anmeldung. `limit` = Besitzer-Key heute aufgebraucht. */
export type ShellGeminiZahlt = 'du' | 'besitzer' | 'keiner' | 'anmelden' | 'limit';

export interface ShellKennelAuskunftDaten {
    readonly faehigkeiten: ShellFaehigkeit[];
    /** Anzeigename des Kennels (getrimmt, gekappt); fehlt, wenn der Kennel keinen hat. */
    readonly name?: string;
    /**
     * Opaker Schluessel, unter dem die Shell gemerkte Erlaubnisse im Browser ablegt (siehe ShellMarken.erlaubnis): er wechselt mit
     * Lineage, Besitzer, angemeldeten Faehigkeiten, Editoren und Besucher. Fehlt ohne Server-Geheimnis — dann merkt die Shell nichts.
     */
    readonly erlaubnisSchluessel?: string;
    /**
     * Opake Marke des Besuchers, gleich fuer alle Kennels (anonym: eine eigene). Weicht sie von der gemerkten ab, raeumt die Shell
     * alles Gemerkte weg (Kontowechsel, auch an- und abmelden). Fehlt ohne Server-Geheimnis.
     */
    readonly kontoMarke?: string;
    readonly besitz: 'eigen' | 'fremd';
    readonly angemeldet: boolean;
    readonly bewerten: ShellBewerten;
    /** Hat der angemeldete Besucher den Kennel gemerkt? Fehlt fuer anonyme Besucher und ohne Favoriten-Quelle. */
    readonly favorit?: boolean;
    readonly geminiZahlt: ShellGeminiZahlt;
    /** Verbleibende Besucher-Nutzungen des Besitzer-Keys heute; null = unbegrenzt. Nur dem Besitzer selbst gezeigt, sonst fehlt es. */
    readonly geminiRest?: number | null;
    /**
     * B7: Gemini mit eigenem Key im eigenen Kennel, der samt Dogs aus der eigenen, bestaetigten Hand stammt (siehe Kopf). Nur dann
     * startet die Shell Gemini ohne Karte; sonst (und bei jedem Fehler) false.
     */
    readonly eigenSicher: boolean;
    /**
     * Die Ziel-Kennels fuer `kennel_lauf` (Spalte `shellLaufZiele`, nur der Besitzer setzt sie); nur, wenn der Kennel `kennel_lauf`
     * angemeldet hat. Die Shell laesst nur diese laufen; der Server prueft jeden Lauf trotzdem selbst (ShellKennelLauf).
     */
    readonly laufZiele?: readonly string[];
}

/**
 * Nira 6 (B-neu-2, C-neu-1): was die Shell-Seite bei einem Start ohne Karte und bei jeder Gemini-Token-Anfrage zeigt — die Konto-Marke
 * und den Erlaubnis-Schluessel, mit denen sie geladen wurde (beide nur in ihrer Form, sonst fehlen sie), ob ohne Karte gestartet wird,
 * und welche Faehigkeit.
 */
export interface ShellStartPruefung {
    readonly konto?: string;
    readonly erlaubnis?: string;
    readonly ohneKarte: boolean;
    readonly faehigkeit: string;
}

/** `konto_gewechselt`: die Marke passt nicht zur Sitzung. `karte_noetig`: ohne Karte nicht mehr gedeckt. */
export type ShellStartUrteil = 'ok' | 'konto_gewechselt' | 'karte_noetig';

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
    /** Hat dieser Nutzer die Lineage gemerkt (Favorit)? Ohne (oder ohne `bewertbar`): kein `favorit` in der Auskunft. Ein Fehler zaehlt als false. */
    favorit?: (lineageId: string, nutzerId: string) => Promise<boolean>;
    /** N4: so lange (ms) bleibt eine Auskunft je Kennel und Besucher im Speicher; 0 (Standard) = nie. Haelt Link-Wiederholer von der Datenbank fern. */
    merkeMs?: number;
    /**
     * Server-Geheimnis fuer die Marken (Erlaubnis-Schluessel, Konto-Marke). Es wird nur im Konstruktor zu einem eigenen Schluessel
     * abgeleitet und nicht aufbewahrt. Ohne (oder leer): keine Marken, die Shell merkt nichts.
     */
    geheimnis?: string;
    /**
     * B7: stammt der Kennel samt seinen Dogs aus der eigenen, bestaetigten Hand dieses Nutzers (DogRunPolicy.verbindungsLueckeGrund
     * === null mit ihm als Ausfuehrendem)? Ohne, bei Fehler oder anderem als true: nein.
     */
    eigeneHand?: (kennel: ShellKennelAnsicht, nutzerId: string) => Promise<boolean>;
}

/** Was in einen Erlaubnis-Schluessel eingeht. */
export interface ShellErlaubnisTeile {
    readonly lineage: string;
    readonly besitzerId: string | null;
    readonly faehigkeiten: readonly string[];
    readonly editoren: readonly string[];
    /** Nutzer-ID, null = anonym. */
    readonly besucher: string | null;
    /**
     * Die Ziele fuer `kennel_lauf`, nur wenn der Kennel die Faehigkeit angemeldet hat (sonst fehlt es: der Schluessel bleibt fuer alle
     * anderen Kennels, wie er war). Eine geaenderte Zielliste fragt neu.
     */
    readonly laufZiele?: readonly string[];
}

/**
 * Die Marken der Shell im Browser: HMAC-SHA256 mit einem Schluessel, der aus dem Server-Geheimnis abgeleitet ist (C1). Ohne das
 * Geheimnis laesst sich aus einem Namen im localStorage weder Kennel noch Konto zurueckrechnen; ungesalzene Hashes oeffentlicher
 * Werte (Lineage, ownerId) liessen sich dagegen offline durchprobieren. Die Trennung mit NUL haelt die Teile eindeutig.
 */
export class ShellMarken {
    private readonly schluessel: Buffer;

    private constructor(geheimnis: string) {
        this.schluessel = createHmac('sha256', geheimnis).update(SHELL_MARKEN_KONTEXT).digest();
    }

    /** Die Marken zu diesem Geheimnis; null ohne oder mit leerem Geheimnis (ein leerer HMAC-Schluessel waere oeffentlich). */
    static aus(geheimnis: string | undefined): ShellMarken | null {
        return typeof geheimnis === 'string' && geheimnis.length > 0 ? new ShellMarken(geheimnis) : null;
    }

    /**
     * Der Schluessel fuer gemerkte Erlaubnisse eines Kennels. Er bindet an:
     *   - Besucher (A1): ein "Immer" gilt nur fuer das Konto, das es gegeben hat; anonym ist ein eigener Bereich.
     *   - Lineage, Besitzer und angemeldete Faehigkeiten: ein anderer Kennel, ein neuer Besitzer oder eine neue Faehigkeit fragt neu.
     *   - die Editor-Menge (C2, sortiert, ohne Doppelte): eine neue Hand im Kennel ist eine neue Frage — sie kann neuen Code
     *     ausliefern, dem der Besucher nie zugestimmt hat.
     *   - die Ziele fuer `kennel_lauf` (sortiert, ohne Doppelte), nur mit angemeldetem `kennel_lauf`: ein neues Ziel ist eine neue
     *     Frage. Ohne die Faehigkeit fehlt der Teil ganz — die Schluessel aller anderen Kennels bleiben, wie sie waren.
     * Eigene Code-Aenderungen des Besitzers fragen nicht neu (sonst fragte die Shell nach jedem Speichern): der Besucher hat dem
     * Besitzer zugestimmt, die Verantwortung fuer dessen Code bleibt bei ihm. Als Rest bleiben Dogs fremder Autoren im Kennel, die
     * ihren Code aendern koennen; fuer Gemini mit eigenem Key deckt das `eigenSicher` ab (fremde Dogs = Karte).
     */
    erlaubnis(t: ShellErlaubnisTeile): string {
        const editoren = [...new Set(t.editoren)].sort();
        const teile = [
            SHELL_ERLAUBNIS_VERSION,
            t.lineage,
            t.besitzerId ?? '',
            t.faehigkeiten.join(','),
            editoren.join(','),
            t.besucher ?? SHELL_ANONYM,
        ];
        if (t.laufZiele !== undefined) teile.push([...new Set(t.laufZiele)].sort().join(','));
        return this.mac(teile);
    }

    /** Die Konto-Marke: je Besucher, gleich fuer alle Kennels (nur fuer den Kontowechsel im Browser), anonym eine eigene. */
    konto(besucher: string | null): string {
        return this.mac([SHELL_KONTO_VERSION, besucher ?? SHELL_ANONYM]);
    }

    private mac(teile: readonly string[]): string {
        return createHmac('sha256', this.schluessel).update(teile.join('\u0000')).digest('base64url').slice(0, 32);
    }
}

export class ShellKennelAuskunft {
    private static readonly MERKE_MAX = 200;
    private readonly gemerkt = new Map<string, { bis: number; antwort: Promise<ShellKennelAuskunftDaten | null> }>();
    private readonly o: Omit<ShellKennelAuskunftOptionen, 'geheimnis'>;
    private readonly marken: ShellMarken | null;

    constructor(optionen: ShellKennelAuskunftOptionen) {
        // Das Geheimnis bleibt nicht in der Instanz: jeder Plugin-Host traegt die Auskunft, nur der abgeleitete Schluessel bleibt.
        const { geheimnis, ...rest } = optionen;
        this.o = rest;
        this.marken = ShellMarken.aus(geheimnis);
    }

    private static echterNutzer(id: string | null | undefined): string | null {
        return typeof id === 'string' && id.length > 0 && !id.includes(':') ? id : null;
    }

    private static besitzerVon(k: ShellKennelAnsicht): string | null {
        return typeof k.ownerId === 'string' && k.ownerId ? k.ownerId : null;
    }

    /** Der Schluessel des Merk-Speichers — eine Bildung fuer `kennel` und `vergiss`. */
    private static merkSchluessel(kennelId: string, nutzerIdRoh: string | null): string {
        return JSON.stringify([kennelId, ShellKennelAuskunft.echterNutzer(nutzerIdRoh)]);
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
        const schluessel = ShellKennelAuskunft.merkSchluessel(kennelId, nutzerIdRoh);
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
        // Ein Fehler wird nicht gemerkt (nur dieser Eintrag: ein neuerer unter demselben Schluessel bleibt).
        antwort.catch(() => {
            if (this.gemerkt.get(schluessel)?.antwort === antwort) this.gemerkt.delete(schluessel);
        });
        return antwort;
    }

    /** C8: der Besucher hat etwas geaendert, das die Auskunft zeigt (Favorit) — seine gemerkte Auskunft fuer diese Lineage faellt weg. */
    vergiss(lineageId: string, nutzerIdRoh: string | null): void {
        this.gemerkt.delete(ShellKennelAuskunft.merkSchluessel(lineageId, nutzerIdRoh));
    }

    private async kennelOhneMerken(kennelId: string, nutzerIdRoh: string | null): Promise<ShellKennelAuskunftDaten | null> {
        const nutzerId = ShellKennelAuskunft.echterNutzer(nutzerIdRoh);
        const k = await this.lies(kennelId, nutzerId);
        if (!k) return null;
        const faehigkeiten = ShellFaehigkeiten.vonKennel(k);
        const besitzerId = ShellKennelAuskunft.besitzerVon(k);
        const eigen = nutzerId !== null && nutzerId === besitzerId;
        const lineage = k.lineageId ?? k.id ?? kennelId;
        const gemini = faehigkeiten.includes('token:gemini') ? await this.geminiAnzeige(k, nutzerId, eigen) : { zahlt: 'keiner' as const };
        const name = ShellKennelAuskunft.anzeigename(k.name);
        // Favorit nur, wo das Menue ihn zeigt (`bewertbar`): sonst keine Abfrage.
        const favorit = nutzerId !== null && faehigkeiten.includes('bewertbar') ? await this.istFavorit(lineage, nutzerId) : undefined;
        const laufZiele = ShellKennelAuskunft.laufZieleVon(k, faehigkeiten);
        const marken = this.marken
            ? {
                  erlaubnisSchluessel: this.marken.erlaubnis(ShellKennelAuskunft.erlaubnisTeile(k, lineage, faehigkeiten, nutzerId)),
                  kontoMarke: this.marken.konto(nutzerId),
              }
            : {};
        return {
            faehigkeiten,
            ...(name !== undefined ? { name } : {}),
            ...marken,
            besitz: eigen ? 'eigen' : 'fremd',
            angemeldet: nutzerId !== null,
            bewerten: ShellKennelAuskunft.bewerten(k, nutzerId, besitzerId),
            ...(favorit !== undefined ? { favorit } : {}),
            geminiZahlt: gemini.zahlt,
            ...('rest' in gemini ? { geminiRest: gemini.rest } : {}),
            eigenSicher: 'eigenSicher' in gemini && gemini.eigenSicher === true,
            ...(laufZiele !== undefined ? { laufZiele } : {}),
        };
    }

    /** Die Ziele fuer `kennel_lauf` — nur mit angemeldeter Faehigkeit, sonst undefined. */
    private static laufZieleVon(k: ShellKennelAnsicht, faehigkeiten: readonly ShellFaehigkeit[]): string[] | undefined {
        return faehigkeiten.includes('kennel_lauf') ? ShellLaufZiele.vonKennel(k) : undefined;
    }

    /** Was in den Erlaubnis-Schluessel eingeht — eine Bildung fuer die Auskunft und fuer startPruefen. */
    private static erlaubnisTeile(
        k: ShellKennelAnsicht,
        lineage: string,
        faehigkeiten: readonly ShellFaehigkeit[],
        nutzerId: string | null,
    ): ShellErlaubnisTeile {
        const laufZiele = ShellKennelAuskunft.laufZieleVon(k, faehigkeiten);
        return {
            lineage,
            besitzerId: ShellKennelAuskunft.besitzerVon(k),
            faehigkeiten,
            editoren: parseList(k.editors),
            besucher: nutzerId,
            ...(laufZiele !== undefined ? { laufZiele } : {}),
        };
    }

    /** Der Anzeigename: getrimmt, auf SHELL_NAME_MAX Zeichen gekappt (ohne halbes Ersatzpaar am Ende); leer = keiner. */
    private static anzeigename(roh: unknown): string | undefined {
        if (typeof roh !== 'string') return undefined;
        // Steuer- und Richtungszeichen (Bidi) fallen weg: sie liessen den Namen in Karte und Menue anders aussehen, als er ist.
        let name = roh
            .replace(/[\u0000-\u001f\u007f-\u009f؜​-‏‪-‮⁠-⁩﻿]/g, '')
            .trim()
            .slice(0, SHELL_NAME_MAX);
        if (/[\uD800-\uDBFF]$/.test(name)) name = name.slice(0, -1);
        name = name.trimEnd();
        return name.length > 0 ? name : undefined;
    }

    /** Wie KennelStatsService.raterOf: anonym erst anmelden; Besitzer und Editoren bewerten ihren Kennel nie. */
    private static bewerten(k: ShellKennelAnsicht, nutzerId: string | null, besitzerId: string | null): ShellBewerten {
        if (nutzerId === null) return 'anmelden';
        if (nutzerId === besitzerId || parseList(k.editors).includes(nutzerId)) return 'nein';
        return 'ja';
    }

    private async istFavorit(lineage: string, nutzerId: string): Promise<boolean | undefined> {
        if (!this.o.favorit) return undefined;
        try {
            return (await this.o.favorit(lineage, nutzerId)) === true;
        } catch {
            return false;
        }
    }

    /** B7: die Regel der eigenen Hand (Option `eigeneHand`); ohne Option, bei Fehler oder anderem als true: false. */
    private async ausEigenerHand(k: ShellKennelAnsicht, nutzerId: string): Promise<boolean> {
        const eigeneHand = this.o.eigeneHand;
        if (!eigeneHand) return false;
        try {
            return (await eigeneHand(k, nutzerId)) === true;
        } catch {
            return false;
        }
    }

    private async geminiAnzeige(
        k: ShellKennelAnsicht,
        nutzerId: string | null,
        eigen: boolean,
    ): Promise<{ zahlt: ShellGeminiZahlt; rest?: number | null; eigenSicher?: boolean }> {
        const keys = this.o.keys;
        if (!keys?.enabled) return { zahlt: 'keiner' };
        if (nutzerId && (await keys.eigenerFuerDog(nutzerId, SHELL_GEMINI_ALIAS, SHELL_GEMINI_DOMAINS))) {
            if (!eigen) return { zahlt: 'du' };
            // Der Besitzer sieht, wie viel seines Besucher-Keys heute noch frei ist; fremde Besucher nie. Eigen und sicher (B7) nur hier:
            // angemeldet, eigener Key, eigener Kennel.
            const [stand, eigenSicher] = await Promise.all([
                keys.besucherRest(nutzerId, SHELL_GEMINI_ALIAS, SHELL_GEMINI_DOMAINS, this.jetzt(), SHELL_GEMINI_TAGESDECKEL),
                this.ausEigenerHand(k, nutzerId),
            ]);
            return stand && stand !== 'erreicht' ? { zahlt: 'du', rest: stand.rest, eigenSicher } : { zahlt: 'du', eigenSicher };
        }
        const besitzer = this.besitzerFuerBesucher(k, nutzerId);
        const stand = besitzer
            ? await keys.besucherRest(besitzer, SHELL_GEMINI_ALIAS, SHELL_GEMINI_DOMAINS, this.jetzt(), SHELL_GEMINI_TAGESDECKEL)
            : null;
        if (stand === 'erreicht') return { zahlt: 'limit' };
        if (stand) return { zahlt: 'besitzer' };
        return { zahlt: nutzerId ? 'keiner' : 'anmelden' };
    }

    /**
     * B7 fuer das Plugin `gemini` (lange Token-Laufzeit mit eigenem Key): ist der Kennel (Kopf unter seiner Lineage-ID, mit
     * `token:gemini`) der eigene des Nutzers und stammt er samt Dogs aus seiner eigenen, bestaetigten Hand? Immer frisch gerechnet,
     * nie aus dem Merk-Speicher. Anonym, fremd, unbekannt oder bei jedem Fehler: false.
     */
    async geminiEigenSicher(kennelId: string, nutzerIdRoh: string | null): Promise<boolean> {
        const nutzerId = ShellKennelAuskunft.echterNutzer(nutzerIdRoh);
        if (!nutzerId) return false;
        let k: ShellKennelAnsicht | null;
        try {
            k = await this.lies(kennelId, nutzerId);
        } catch {
            return false;
        }
        if (!k || !ShellFaehigkeiten.vonKennel(k).includes('token:gemini')) return false;
        if (ShellKennelAuskunft.besitzerVon(k) !== nutzerId) return false;
        return this.ausEigenerHand(k, nutzerId);
    }

    /**
     * Nira 6: deckt der Server, was die Shell-Seite beim Laden erfuhr, noch? Immer frisch, nie aus dem Merk-Speicher.
     *   - Konto (B-neu-2): eine gesendete Marke muss die des Nutzers dieser Sitzung sein (anonym die anonyme). Ein offener Tab nach
     *     Abmelden, Sitzungsablauf oder Anmeldung eines anderen Kontos bekommt `konto_gewechselt` und baut ab.
     *   - Ohne Karte (C-neu-1): der gesendete Erlaubnis-Schluessel muss der jetzige sein (Lineage, Besitzer, Faehigkeiten, Editoren,
     *     Besucher). Gemini mit eigenem Key braucht dazu den eigenen Kennel aus eigener, bestaetigter Hand (wie `eigenSicher`). Ohne
     *     Marken (kein Server-Geheimnis) gibt es nichts Gemerktes: nur Gemini mit eigenem Key im eigenen, sicheren Kennel.
     * Wirft, wenn der Kopf nicht lesbar ist; die Plugins werten das als `karte_noetig`.
     */
    async startPruefen(kennelId: string, nutzerIdRoh: string | null, p: ShellStartPruefung): Promise<ShellStartUrteil> {
        const nutzerId = ShellKennelAuskunft.echterNutzer(nutzerIdRoh);
        if (this.marken && p.konto !== undefined && p.konto !== this.marken.konto(nutzerId)) return 'konto_gewechselt';
        if (!p.ohneKarte) return 'ok';
        const k = await this.lies(kennelId, nutzerId);
        if (!k) return 'karte_noetig';
        const faehigkeiten = ShellFaehigkeiten.vonKennel(k);
        if (!faehigkeiten.some((f) => f === p.faehigkeit)) return 'karte_noetig';
        const besitzerId = ShellKennelAuskunft.besitzerVon(k);
        const jetzt = this.marken?.erlaubnis(
            ShellKennelAuskunft.erlaubnisTeile(k, k.lineageId ?? k.id ?? kennelId, faehigkeiten, nutzerId),
        );
        const schluesselGilt = jetzt !== undefined && p.erlaubnis === jetzt;
        if (p.faehigkeit === 'token:gemini' && nutzerId && (await this.hatEigenenGeminiKey(nutzerId))) {
            if (this.marken && !schluesselGilt) return 'karte_noetig';
            return besitzerId === nutzerId && (await this.ausEigenerHand(k, nutzerId)) ? 'ok' : 'karte_noetig';
        }
        return schluesselGilt ? 'ok' : 'karte_noetig';
    }

    private async hatEigenenGeminiKey(nutzerId: string): Promise<boolean> {
        const keys = this.o.keys;
        return !!keys?.enabled && !!(await keys.eigenerFuerDog(nutzerId, SHELL_GEMINI_ALIAS, SHELL_GEMINI_DOMAINS));
    }

    /** Der Besitzer, dessen Besucher-Key hier gelten darf (Kennel bestaetigt, Besucher ist nicht er selbst), sonst null. */
    private besitzerFuerBesucher(k: ShellKennelAnsicht, nutzerId: string | null): string | null {
        const besitzer = ShellKennelAuskunft.besitzerVon(k);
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
