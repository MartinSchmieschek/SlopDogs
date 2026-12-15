// Teil 7.9 — das Tor zur Kennel-Ablage: entscheidet je Lauf, ob und in wessen Drive ein Base-Dog schreiben darf, prueft
// jede Datei, zaehlt das Tageslimit und protokolliert. Geschrieben wird vom Plugin (PluginAblage.schreibe) — mit einer
// Verbindung, die nur bis zum Laufende gilt. Loeschen und Freigeben gibt es hier nicht.
//
// Regeln (in dieser Reihenfolge):
//   1. nur_ich:     der Ausfuehrende ist angemeldet, alle Nicht-Base-Dogs des Kennels sind von ihm (ctx.eigeneDogs) und
//                   seine Verbindung steht auf nur_ich oder auch_andere → sein Drive, ohne Tageslimit.
//   2. auch_andere: der Kennel hat einen Besitzer, der ihn fuer schreibende Besucher bestaetigt hat, es laeuft die
//                   Kopfversion, alle Nicht-Base-Dogs des Laufs gehoeren dem Besitzer (ctx.besitzerDogs, M1: ein fremder
//                   Dog-Autor aendert seinen Dog sonst nach der Freigabe) und die Verbindung des Besitzers steht auf
//                   auch_andere → Drive des Besitzers, auch anonym, mit Tageslimit (Anzahl und MB, Mitternacht
//                   Europe/Berlin, atomar in der DB).
//   Sonst keine Ablage (null) — und `luecke` (core 0.3.8) sagt warum, ohne Fremden etwas ueber Besitzer oder
//   Ausfuehrenden zu verraten: anonym, fremder Kennel, fremde Dogs, nicht bestaetigt (Regel des Laufs); erst fuer den
//   eigenen Drive der Zustand: keine/ungueltige Verbindung, Rechte fehlen, Schreiben aus.
//
// Jede Datei hoechstens so gross wie der Besitzer des Drives es einstellt (DateiGrenzen.maxDateiBytes, hoechstens
// ABLAGE_MAX_BYTES).
import type { DateiGrenzen } from '../dateien/DateiGrenzen';
import type {
    IKennelAblage,
    IVerbindung,
    PluginAblage,
    SchreibStufe,
    VerbindungsAnfrage,
    VerbindungsLuecke,
} from '@martinschmieschek/slopdogs-core';
import type { AblageAnfrageAnAnbieter, IAblageAnbieter } from '@martinschmieschek/slopdogs-core/runtime';
import type { AblageLaufKontext } from '../../api/routes/KennelRunHandler';
import type { GoogleVerbindungen } from '../verbindungen/GoogleVerbindungen';
import { MB } from './SchreibEinstellung';

/** Was das Tor von den Verbindungen braucht (GoogleVerbindungen; Tests: eine Attrappe mit derselben Form). */
export type AblageVerbindungen = Pick<GoogleVerbindungen, 'verfuegbar' | 'schreibStand' | 'zaehleSchreiben' | 'direkteVerbindung'>;

export interface KennelAblageTorDeps {
    verbindungen: AblageVerbindungen;
    /** Die Ablage des Plugins (IPluginInstanz.ablage); nur `art: 'google'`. */
    ablage: PluginAblage;
    /** Optional: nur diese Dog-Klassen bekommen eine Ablage (z. B. die aus dem Paket des Plugins). */
    klasseErlaubt?: (klasse: unknown) => boolean;
    now?: () => number;
    /** Eine Zeile je Schreibvorgang (Default: console.log). */
    log?: (zeile: string) => void;
    /** Teil 8 (Punkt 4): die groesste Datei des Drive-Besitzers (seine Einstellung). Ohne: ABLAGE_MAX_BYTES. */
    grenzen?: Pick<DateiGrenzen, 'maxDateiBytes'>;
}

/** Ein Fehler der Ablage, an `code` erkennbar. Die Meldung nennt nie Name, Inhalt, Token oder Drive-ID. */
export class AblageFehler extends Error {
    constructor(
        readonly code: string,
        message: string,
        readonly status = 400,
    ) {
        super(`${code}: ${message}`);
        this.name = 'AblageFehler';
    }
}

/** Groesste Datei je Schreibvorgang — wie der Upload und die Datei-Ausgabe (core DATEI_MAX_BYTES). */
export const ABLAGE_MAX_BYTES = 25 * MB;

const NAME_MAX = 200;
const NAME_VERBOTEN = /[\u0000-\u001f\u007f/\\]/;
const TYP_RX = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}(\s*;\s*[a-z0-9_.+-]{1,32}=[a-z0-9_.+-]{1,64})?$/i;
const PLUGIN_CODE_RX = /^[a-z][a-z0-9_]{1,40}$/;

const MELDUNG: Record<string, [string, number]> = {
    verbindung_fehlt: ['No Google connection for this Drive.', 409],
    verbindung_ungueltig: ['The Google connection of this Drive has expired or was revoked.', 409],
    rechte_fehlen: ['The Google connection of this Drive lacks a right — its owner must reconnect.', 409],
    schreiben_aus: ['Writing into this Drive is off.', 403],
    limit_erreicht: ['Daily write limit of this Drive reached — writing works again after midnight (Europe/Berlin).', 429],
    zu_gross: [`File too large — at most ${ABLAGE_MAX_BYTES / MB} MB per file.`, 413],
    lauf_beendet: ['The run has ended; its storage is closed.', 409],
    name_ungueltig: [`Invalid file name — 1 to ${NAME_MAX} characters, no slashes or control characters.`, 400],
    typ_ungueltig: ['Invalid mimeType — expected type/subtype.', 400],
    inhalt_ungueltig: ['Invalid content — expected Uint8Array or string.', 400],
    ablage_fehler: ['The storage could not be checked.', 503],
    ablage_nicht_verfuegbar: ['The storage of this Drive is not available right now.', 503],
    schreiben_fehlgeschlagen: ['Writing failed.', 502],
};

/**
 * Warum ein Lauf keine Ablage bekommt, allein aus der Regel des Laufs (ohne Datenbank): anonym, sonst der Grund der Regel
 * fuer den eigenen Drive (DogRunPolicy: fremder Kennel, fremde Dogs, nicht bestaetigt). Erlaubt die Regel den eigenen
 * Drive und gibt es trotzdem keinen Anbieter, bietet der Server die Ablage gerade nicht an. Fuer den Lauf-Wrapper
 * (KennelRunHandler), wenn das Tor keinen Anbieter stellt, und fuer das Tor selbst.
 */
export function ablageRegelLuecke(ctx: AblageLaufKontext): VerbindungsLuecke {
    if (!ctx.nutzerId) return { grund: 'anonym' };
    if (ctx.eigeneDogsLuecke) return ctx.eigeneDogsLuecke;
    return ctx.eigeneDogs ? { grund: 'nicht_verfuegbar' } : { grund: 'fremder_kennel' };
}

export class KennelAblageTor {
    private readonly now: () => number;
    private readonly log: (zeile: string) => void;

    constructor(private readonly deps: KennelAblageTorDeps) {
        if (deps.ablage.art !== 'google') throw new Error(`KennelAblageTor: Ablage-Art ${String(deps.ablage.art)} wird nicht unterstuetzt`);
        this.now = deps.now ?? Date.now;
        this.log = deps.log ?? ((zeile) => console.log(zeile));
    }

    static fehler(code: keyof typeof MELDUNG | string): AblageFehler {
        const [text, status] = MELDUNG[code] ?? MELDUNG.schreiben_fehlgeschlagen;
        return new AblageFehler(code, text, status);
    }

    /** `zu_gross` mit der Grenze dieses Drives (Einstellung seines Besitzers, hoechstens ABLAGE_MAX_BYTES). */
    static zuGross(maxBytes: number): AblageFehler {
        const mb = Math.round((maxBytes / MB) * 100) / 100;
        return new AblageFehler('zu_gross', `File too large — this Drive takes at most ${mb} MB per file (set by its owner).`, 413);
    }

    /**
     * Der Anbieter fuer GENAU einen Lauf (KennelLaufErweiterungen.ablage). null, wenn keine der beiden Regeln je greifen
     * kann (der Lauf-Wrapper nennt dann den Grund mit ablageRegelLuecke); sonst entscheidet `ablage()` mit dem Stand der
     * Datenbank (Stufe der Verbindung), und `luecke()` sagt, warum es keine gibt.
     */
    anbieter(ctx: AblageLaufKontext): IAblageAnbieter | null {
        if (!this.deps.verbindungen.verfuegbar) return null;
        if (!KennelAblageTor.nurIchMoeglich(ctx) && !KennelAblageTor.besucherMoeglich(ctx)) return null;
        return { ablage: (anfrage) => this.ablageFuer(ctx, anfrage), luecke: (anfrage) => this.lueckeFuer(ctx, anfrage) };
    }

    private static nurIchMoeglich(ctx: AblageLaufKontext): ctx is AblageLaufKontext & { nutzerId: string } {
        return !!ctx.nutzerId && ctx.eigeneDogs;
    }

    private static besucherMoeglich(ctx: AblageLaufKontext): ctx is AblageLaufKontext & { besitzerId: string } {
        return !!ctx.besitzerId && ctx.besucherSchreibenBestaetigt && ctx.kopfVersion && ctx.besitzerDogs;
    }

    private async ablageFuer(ctx: AblageLaufKontext, anfrage: AblageAnfrageAnAnbieter): Promise<IKennelAblage | null> {
        if (ctx.laufEnde.aborted) return null;
        if (this.deps.klasseErlaubt && !this.deps.klasseErlaubt(anfrage.klasse)) return null;
        const jetzt = new Date(this.now());
        try {
            if (KennelAblageTor.nurIchMoeglich(ctx)) {
                const eigen = await this.deps.verbindungen.schreibStand(ctx.nutzerId, jetzt);
                if (eigen && eigen.stufe !== 'aus') return new LaufAblage(this.lauf(ctx, ctx.nutzerId, 'nur_ich'));
            }
            if (KennelAblageTor.besucherMoeglich(ctx)) {
                const besitzer = await this.deps.verbindungen.schreibStand(ctx.besitzerId, jetzt);
                if (besitzer?.stufe === 'auch_andere') return new LaufAblage(this.lauf(ctx, ctx.besitzerId, 'auch_andere'));
            }
        } catch {
            // Datenbank nicht erreichbar: kein Schreiben, ohne Fehlertext (der Dog sieht nur den Code).
            throw KennelAblageTor.fehler('ablage_fehler');
        }
        return null;
    }

    /**
     * Warum `ablageFuer` hier null gaebe (dieselbe Entscheidung), oder null, wenn es eine Ablage gibt. Der Zustand einer
     * Verbindung wird nur fuer den eigenen Drive genannt (nur_ich): keine oder ungueltige Verbindung, Rechte fehlen,
     * Schreiben aus. Ueber den Drive des Besitzers (auch_andere) erfaehrt ein Besucher nichts — dann gilt die Regel des
     * Laufs (anonym, fremder Kennel, fremde Dogs, nicht bestaetigt).
     */
    private async lueckeFuer(ctx: AblageLaufKontext, anfrage: AblageAnfrageAnAnbieter): Promise<VerbindungsLuecke | null> {
        if (ctx.laufEnde.aborted) return null;
        if (this.deps.klasseErlaubt && !this.deps.klasseErlaubt(anfrage.klasse)) return null;
        const jetzt = new Date(this.now());
        try {
            let eigene: VerbindungsLuecke | null = null;
            if (KennelAblageTor.nurIchMoeglich(ctx)) {
                const stand = await this.deps.verbindungen.schreibStand(ctx.nutzerId, jetzt);
                if (stand && stand.stufe !== 'aus') return null;
                eigene = (await this.verbindungsLuecke(ctx.nutzerId)) ?? { grund: 'schreiben_aus' };
            }
            if (KennelAblageTor.besucherMoeglich(ctx)) {
                const besitzer = await this.deps.verbindungen.schreibStand(ctx.besitzerId, jetzt);
                if (besitzer?.stufe === 'auch_andere') return null;
            }
            return eigene ?? ablageRegelLuecke(ctx);
        } catch {
            return { grund: 'nicht_verfuegbar' };
        }
    }

    /**
     * Der Zustand der eigenen Verbindung als Grund, oder null, wenn sie taugt. direkteVerbindung liest nur die DB (ruft
     * Google nicht) und wirft mit genau den Codes, die ein Grund sind.
     */
    private async verbindungsLuecke(nutzerId: string): Promise<VerbindungsLuecke | null> {
        try {
            await this.deps.verbindungen.direkteVerbindung(nutzerId, this.deps.ablage.rechte);
            return null;
        } catch (err) {
            const code = (err as { code?: unknown })?.code;
            if (code === 'verbindung_ungueltig' || code === 'rechte_fehlen') return { grund: code };
            if (code === 'google_nicht_konfiguriert' || code === 'verbindungen_aus') return { grund: 'nicht_verfuegbar' };
            return { grund: 'nicht_verbunden' };
        }
    }

    private lauf(ctx: AblageLaufKontext, driveVon: string, stufe: Exclude<SchreibStufe, 'aus'>): AblageLauf {
        return {
            ctx,
            driveVon,
            stufe,
            verbindungen: this.deps.verbindungen,
            ablage: this.deps.ablage,
            grenzen: this.deps.grenzen ?? null,
            now: this.now,
            protokolliere: (bytes, nameLaenge, ergebnis) =>
                this.log(
                    `[ablage] kennel=${ctx.kennelId} von=${ctx.nutzerId ?? 'anonym'} drive=${driveVon} stufe=${stufe} ` +
                        `bytes=${bytes < 0 ? '-' : bytes} nameLaenge=${nameLaenge} ergebnis=${ergebnis}`,
                ),
        };
    }
}

/** Was eine Ablage eines Laufs weiss — fest beim Entscheiden, nie vom Dog aenderbar. */
interface AblageLauf {
    readonly ctx: AblageLaufKontext;
    /** In wessen Drive geschrieben wird (Nutzer-ID). */
    readonly driveVon: string;
    readonly stufe: Exclude<SchreibStufe, 'aus'>;
    readonly verbindungen: AblageVerbindungen;
    readonly ablage: PluginAblage;
    /** Die groesste Datei des Drive-Besitzers; ohne: ABLAGE_MAX_BYTES. */
    readonly grenzen: Pick<DateiGrenzen, 'maxDateiBytes'> | null;
    readonly now: () => number;
    readonly protokolliere: (bytes: number, nameLaenge: number, ergebnis: string) => void;
}

/** Die Ablage, die ein Base-Dog in der Hand haelt. Zustand in `#`-Feldern: kein JSON, kein `as any` fuehrt zum Dienst. */
class LaufAblage implements IKennelAblage {
    readonly #lauf: AblageLauf;

    constructor(lauf: AblageLauf) {
        this.#lauf = lauf;
    }

    get stufe(): Exclude<SchreibStufe, 'aus'> {
        return this.#lauf.stufe;
    }

    async lege(datei: {
        name: string;
        mimeType: string;
        inhalt: Uint8Array | string;
    }): Promise<{ name: string; groesse: number; ueberschrieben: boolean }> {
        const lauf = this.#lauf;
        const nameLaenge = typeof datei?.name === 'string' ? datei.name.length : 0;
        let bytes = -1;
        try {
            if (lauf.ctx.laufEnde.aborted) throw KennelAblageTor.fehler('lauf_beendet');
            const name = LaufAblage.pruefeName(datei?.name);
            const mimeType = LaufAblage.pruefeTyp(datei?.mimeType);
            const inhalt = LaufAblage.pruefeInhalt(datei?.inhalt, await this.maxBytes());
            bytes = inhalt.byteLength;
            const verbindung = await this.verbindung();
            await this.freigabe(bytes);
            if (lauf.ctx.laufEnde.aborted) throw KennelAblageTor.fehler('lauf_beendet');
            const ergebnis = await this.schreibe(new LaufVerbindung(verbindung, lauf.ctx.laufEnde), { name, mimeType, inhalt });
            lauf.protokolliere(bytes, nameLaenge, ergebnis.ueberschrieben ? 'ok_ueberschrieben' : 'ok');
            return { name: ergebnis.name, groesse: ergebnis.groesse, ueberschrieben: ergebnis.ueberschrieben };
        } catch (err) {
            const fehler = err instanceof AblageFehler ? err : KennelAblageTor.fehler('schreiben_fehlgeschlagen');
            lauf.protokolliere(bytes, nameLaenge, fehler.code);
            throw fehler;
        }
    }

    toJSON(): string {
        return `[ablage:${this.#lauf.stufe}]`;
    }

    /** Die Verbindung dessen, in dessen Drive geschrieben wird — erst jetzt geholt (liest nur die DB, ruft Google nicht). */
    private async verbindung(): Promise<IVerbindung> {
        const lauf = this.#lauf;
        try {
            return await lauf.verbindungen.direkteVerbindung(lauf.driveVon, lauf.ablage.rechte);
        } catch (err) {
            // Ein Besucher schreibt in ein fremdes Drive: er erfaehrt nicht, ob dessen Verbindung fehlt, abgelaufen ist
            // oder ein Recht fehlt (Teil 8 Punkt 1, Xata N1) — nur „gerade nicht verfuegbar“.
            if (lauf.ctx.nutzerId !== lauf.driveVon) throw KennelAblageTor.fehler('ablage_nicht_verfuegbar');
            const code = (err as { code?: unknown })?.code;
            if (code === 'verbindung_ungueltig' || code === 'rechte_fehlen') throw KennelAblageTor.fehler(code);
            throw KennelAblageTor.fehler('verbindung_fehlt');
        }
    }

    /** Die groesste Datei dieses Drives: die Einstellung seines Besitzers, hoechstens ABLAGE_MAX_BYTES. */
    private async maxBytes(): Promise<number> {
        const grenzen = this.#lauf.grenzen;
        if (!grenzen) return ABLAGE_MAX_BYTES;
        try {
            return Math.min(ABLAGE_MAX_BYTES, await grenzen.maxDateiBytes(this.#lauf.driveVon));
        } catch {
            throw KennelAblageTor.fehler('ablage_fehler');
        }
    }

    /** Gilt die Stufe noch (der Nutzer kann sie mitten im Lauf zuruecknehmen)? Bei auch_andere: atomar zaehlen. */
    private async freigabe(bytes: number): Promise<void> {
        const lauf = this.#lauf;
        const jetzt = new Date(lauf.now());
        let ergebnis: string;
        try {
            if (lauf.stufe === 'auch_andere') {
                ergebnis = await lauf.verbindungen.zaehleSchreiben(lauf.driveVon, bytes, jetzt);
            } else {
                const stand = await lauf.verbindungen.schreibStand(lauf.driveVon, jetzt);
                ergebnis = !stand ? 'verbindung_fehlt' : stand.stufe === 'aus' ? 'schreiben_aus' : 'gezaehlt';
            }
        } catch {
            throw KennelAblageTor.fehler('ablage_fehler');
        }
        if (ergebnis !== 'gezaehlt') throw KennelAblageTor.fehler(ergebnis);
    }

    private async schreibe(verbindung: IVerbindung, datei: { name: string; mimeType: string; inhalt: Uint8Array }) {
        const lauf = this.#lauf;
        let ergebnis: Awaited<ReturnType<PluginAblage['schreibe']>>;
        try {
            // Ziel = wessen Drive: das Plugin ueberschreibt nie eine Datei, die dieser Nutzer freigegeben hat (Review B4).
            ergebnis = await lauf.ablage.schreibe(verbindung, lauf.ctx.kennelId, datei, { nutzerId: lauf.driveVon });
        } catch (err) {
            // Nur ein sauberer Code des Plugins reist weiter, nie sein Text (koennte Name oder Drive-ID tragen).
            const code = (err as { code?: unknown })?.code;
            const sauber = typeof code === 'string' && PLUGIN_CODE_RX.test(code) ? code : 'schreiben_fehlgeschlagen';
            throw new AblageFehler(sauber, MELDUNG[sauber]?.[0] ?? MELDUNG.schreiben_fehlgeschlagen[0], MELDUNG[sauber]?.[1] ?? 502);
        }
        return {
            name: typeof ergebnis?.name === 'string' ? ergebnis.name : datei.name,
            groesse: typeof ergebnis?.groesse === 'number' ? ergebnis.groesse : datei.inhalt.byteLength,
            ueberschrieben: ergebnis?.ueberschrieben === true,
        };
    }

    private static pruefeName(raw: unknown): string {
        if (typeof raw !== 'string' || raw.length === 0 || raw.length > NAME_MAX) throw KennelAblageTor.fehler('name_ungueltig');
        if (NAME_VERBOTEN.test(raw) || raw.trim() !== raw || raw === '.' || raw === '..') throw KennelAblageTor.fehler('name_ungueltig');
        return raw;
    }

    private static pruefeTyp(raw: unknown): string {
        if (typeof raw !== 'string' || raw.length > 200 || !TYP_RX.test(raw)) throw KennelAblageTor.fehler('typ_ungueltig');
        return raw.toLowerCase();
    }

    /**
     * Text als UTF-8 (eine Kodierung, unvermeidlich); Bytes ohne Kopie, wo das sicher ist (Punkt 5, RAM).
     *
     * Die Kopie schuetzte davor, dass der Dog sein Array nach der Pruefung aendert, waehrend das Plugin schreibt. Der
     * Inhalt selbst ist dabei egal (der Dog haette ihn gleich so liefern koennen, das Tor prueft keinen Inhalt) — es geht
     * um die Groesse: an einem wachsenden Puffer (resizable ArrayBuffer, growable SharedArrayBuffer) waechst eine
     * laengen-folgende Ansicht nach der Pruefung ueber Grenze und Tageszaehlung hinaus. Eine Ansicht fester Laenge auf
     * einem nicht teilbaren, nicht veraenderbaren Puffer kann das nicht: ihre Laenge steht (ein Ablosen per `transfer()`
     * macht sie leer — dann scheitert nur der eigene Schreibvorgang). Darum: feste Ansicht ohne Kopie; nur ein wachsender
     * oder geteilter Puffer wird kopiert. Groesse vor und nach.
     */
    private static pruefeInhalt(raw: unknown, maxBytes: number): Uint8Array {
        if (typeof raw === 'string') {
            // Ein Zeichen hat hoechstens 3 UTF-8-Bytes (Surrogatpaare: 4 auf 2) — offensichtlich zu Grosses nicht erst kodieren.
            if (raw.length > maxBytes) throw KennelAblageTor.zuGross(maxBytes);
            const bytes = new TextEncoder().encode(raw);
            if (bytes.byteLength > maxBytes) throw KennelAblageTor.zuGross(maxBytes);
            return bytes;
        }
        if (!(raw instanceof Uint8Array)) throw KennelAblageTor.fehler('inhalt_ungueltig');
        if (raw.byteLength > maxBytes) throw KennelAblageTor.zuGross(maxBytes);
        const puffer = raw.buffer as ArrayBufferLike & { resizable?: boolean; growable?: boolean };
        const geteilt = typeof SharedArrayBuffer !== 'undefined' && puffer instanceof SharedArrayBuffer;
        const fest =
            !geteilt && puffer.resizable !== true && puffer.growable !== true
                ? new Uint8Array(puffer, raw.byteOffset, raw.byteLength)
                : new Uint8Array(raw);
        if (fest.byteLength > maxBytes) throw KennelAblageTor.zuGross(maxBytes);
        return fest;
    }
}

/** Die Verbindung fuer das Plugin: gilt nur bis zum Laufende; ein laufender Aufruf bricht dann ab. */
class LaufVerbindung implements IVerbindung {
    readonly art = 'google' as const;
    readonly #innen: IVerbindung;
    readonly #laufEnde: AbortSignal;

    constructor(innen: IVerbindung, laufEnde: AbortSignal) {
        this.#innen = innen;
        this.#laufEnde = laufEnde;
    }

    fetch(url: string, init: VerbindungsAnfrage = {}): Promise<Response> {
        if (this.#laufEnde.aborted) return Promise.reject(KennelAblageTor.fehler('lauf_beendet'));
        const signal = init.signal ? AbortSignal.any([init.signal, this.#laufEnde]) : this.#laufEnde;
        return this.#innen.fetch(url, { ...init, signal });
    }

    toJSON(): string {
        return '[verbindung:google]';
    }
}
