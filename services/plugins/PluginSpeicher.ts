// Der eigene Speicher eines Plugins (core 0.3.9, `IPluginHost.speicher`/`speicherGlobal`).
//
// Liegt in der JSON-Ablage des Servers (App-Config `jsonAblage`, IJsonAblage), unter einem Praefix, das nur dieses Plugin kennt:
//   - je Nutzer `user:<id>:plugin:<name>:` — raeumt mit dem Konto ab (`user:<id>:` gehoert dem Nutzer),
//   - global    `plugin:<name>:` — z. B. hookId → Nutzer.
// Dog-Code erreicht keinen der beiden Bereiche: die jsonStore-Bruecke (JsonStoreBruecke) weist jeden Schluessel ab, der
// in einem Plugin-Bereich landen wuerde, und blendet sie in list()/snapshot() aus (`istPluginSchluessel`).
//
// Grenzen: Schluessel nach PLUGIN_SPEICHER_SCHLUESSEL_RX, Wert hoechstens PLUGIN_SPEICHER_WERT_MAX Bytes JSON, liste()
// hoechstens PLUGIN_SPEICHER_LISTE_MAX und in der Datenbank gefiltert. delete() liefert, ob es den Schluessel gab
// (deleteMany zaehlt): von zwei gleichzeitigen Aufrufen bekommt genau einer true — darauf bauen Einmal-Codes.
import {
    DOG_PLUGIN_NAME_RX,
    PLUGIN_SPEICHER_LISTE_MAX,
    PLUGIN_SPEICHER_SCHLUESSEL_RX,
    PLUGIN_SPEICHER_WERT_MAX,
    type IPluginSpeicher,
} from '@martinschmieschek/slopdogs-core';
import type { IJsonAblage, IJsonAblageTx } from '../../config/json/IJsonAblage';

/** Was der Speicher von der Ablage braucht (Tests: eine Attrappe). */
export type PluginSpeicherAblage = Pick<IJsonAblage, 'get' | 'getMany' | 'set' | 'delete' | 'listPrefix' | 'deletePrefix' | 'transaktion'>;

/** Viele Schluessel auf einmal; was es nicht gibt, fehlt in der Antwort. */
export interface IPluginSpeicherLeser {
    viele(schluessel: readonly string[]): Promise<ReadonlyMap<string, unknown>>;
}

/** Der Speicher waehrend einer Transaktion. Gilt nur, solange `lauf` laeuft. */
export interface IPluginSpeicherTx extends IPluginSpeicherLeser {
    set(schluessel: string, wert: unknown): Promise<void>;
    delete(schluessel: string): Promise<boolean>;
    loeschePraefix(praefix: string): Promise<number>;
    /** Eine weitere Sperre bis zum Ende. Nur aufsteigend (Zeichenfolge), sonst Fehler: so kann es keinen Deadlock geben. */
    sperre(name: string): Promise<void>;
}

export interface IPluginTransaktionsSpeicher extends IPluginSpeicher, IPluginSpeicherLeser {
    /**
     * Alles oder nichts. Nimmt zuerst die Sperren (mindestens eine, Namen frei gewaehlt, nur fuer diesen Speicher); wer dieselbe
     * Sperre will, wartet. Wirft `lauf`, ist nichts geschrieben. `lauf` ruft nichts ausserhalb des Speichers.
     */
    transaktion<T>(sperren: readonly string[], lauf: (tx: IPluginSpeicherTx) => Promise<T>): Promise<T>;
}

/** Ein Fehler des Plugin-Speichers — der Text nennt nie einen Wert. */
export class PluginSpeicherFehler extends Error {
    constructor(
        readonly code: 'schluessel_ungueltig' | 'wert_zu_gross' | 'wert_ungueltig' | 'nutzer_ungueltig' | 'sperre_ungueltig',
        message: string,
    ) {
        super(message);
        this.name = 'PluginSpeicherFehler';
    }
}

export class PluginSpeicher implements IPluginTransaktionsSpeicher {
    /** Eine Nutzer-ID, die als Praefix-Teil taugt: kein `:` (sonst kaeme man in fremde Bereiche), keine Dog-Identitaet. */
    static readonly NUTZER_ID_RX = /^[A-Za-z0-9_-]{1,128}$/;
    /** Ein voller Schluessel in einem Plugin-Bereich: `plugin:…` oder `user:<id>:plugin:…`. */
    // Ohne Gross-/Kleinschreibung: SQLite vergleicht `startsWith` (LIKE) fuer ASCII ohne sie — `PLUGIN:x` faende sonst
    // den Weg in einen Plugin-Bereich (Xata-Review).
    private static readonly PLUGIN_BEREICH_RX = /^(?:user:[^:]*:)?plugin:/i;

    private constructor(
        private readonly ablage: PluginSpeicherAblage,
        private readonly praefix: string,
    ) {}

    /** Der Speicher eines Plugins fuer einen Nutzer. Wirft fuer einen ungueltigen Plugin-Namen oder eine ungueltige Nutzer-ID. */
    static fuerNutzer(ablage: PluginSpeicherAblage, plugin: string, nutzerId: string): PluginSpeicher {
        PluginSpeicher.pruefePlugin(plugin);
        if (typeof nutzerId !== 'string' || !PluginSpeicher.NUTZER_ID_RX.test(nutzerId)) {
            throw new PluginSpeicherFehler('nutzer_ungueltig', 'Plugin-Speicher: ungueltige Nutzer-ID');
        }
        return new PluginSpeicher(ablage, `user:${nutzerId}:plugin:${plugin}:`);
    }

    /** Der Speicher eines Plugins ohne Nutzer. */
    static global(ablage: PluginSpeicherAblage, plugin: string): PluginSpeicher {
        PluginSpeicher.pruefePlugin(plugin);
        return new PluginSpeicher(ablage, `plugin:${plugin}:`);
    }

    /**
     * Liegt dieser volle Schluessel der Ablage in einem Plugin-Bereich? Fuer die jsonStore-Bruecke: Dog-Code (auch der
     * Super-User mit rohem Praefix) liest, schreibt und sieht dort nichts.
     */
    static istPluginSchluessel(vollerSchluessel: string): boolean {
        return typeof vollerSchluessel === 'string' && PluginSpeicher.PLUGIN_BEREICH_RX.test(vollerSchluessel);
    }

    async get(schluessel: string): Promise<unknown> {
        return this.ablage.get(this.voll(schluessel));
    }

    async set(schluessel: string, wert: unknown): Promise<void> {
        const voll = this.voll(schluessel);
        await this.ablage.set(voll, PluginSpeicher.geprueft(wert));
    }

    /** Der Wert, wie ihn JSON wiedergibt; wirft, wenn er keiner ist oder zu gross. */
    private static geprueft(wert: unknown): unknown {
        let json: string | undefined;
        try {
            json = JSON.stringify(wert);
        } catch {
            json = undefined;
        }
        if (json === undefined) throw new PluginSpeicherFehler('wert_ungueltig', 'Plugin-Speicher: Wert ist kein JSON');
        if (Buffer.byteLength(json, 'utf8') > PLUGIN_SPEICHER_WERT_MAX) {
            throw new PluginSpeicherFehler('wert_zu_gross', `Plugin-Speicher: Wert groesser als ${PLUGIN_SPEICHER_WERT_MAX} Bytes`);
        }
        return JSON.parse(json);
    }

    async delete(schluessel: string): Promise<boolean> {
        return this.ablage.delete(this.voll(schluessel));
    }

    async viele(schluessel: readonly string[]): Promise<ReadonlyMap<string, unknown>> {
        return this.vieleAus(this.ablage, schluessel);
    }

    async transaktion<T>(sperren: readonly string[], lauf: (tx: IPluginSpeicherTx) => Promise<T>): Promise<T> {
        if (sperren.length === 0) throw new PluginSpeicherFehler('sperre_ungueltig', 'Plugin-Speicher: Transaktion ohne Sperre');
        const reihe = [...new Set(sperren)].sort();
        return this.ablage.transaktion(async (db) => {
            const tx = this.inTransaktion(db);
            for (const name of reihe) await tx.sperre(name);
            return lauf(tx);
        });
    }

    private inTransaktion(db: IJsonAblageTx): IPluginSpeicherTx {
        let letzte: string | null = null;
        return {
            viele: (schluessel) => this.vieleAus(db, schluessel),
            set: async (schluessel, wert) => db.set(this.voll(schluessel), PluginSpeicher.geprueft(wert)),
            delete: async (schluessel) => db.delete(this.voll(schluessel)),
            loeschePraefix: async (praefix) => db.deletePrefix(this.voll(praefix)),
            sperre: async (name) => {
                const voll = this.voll(name);
                if (letzte !== null && name <= letzte) {
                    throw new PluginSpeicherFehler('sperre_ungueltig', 'Plugin-Speicher: Sperren nur aufsteigend');
                }
                letzte = name;
                // Neben dem Bereich (`plugin:x!sperre:` statt `plugin:x:`): liste() und leere() sehen Sperren nie.
                await db.sperre(`${this.praefix.slice(0, -1)}!sperre:${voll.slice(this.praefix.length)}`);
            },
        };
    }

    private async vieleAus(quelle: Pick<IJsonAblageTx, 'getMany'>, schluessel: readonly string[]): Promise<ReadonlyMap<string, unknown>> {
        const werte = await quelle.getMany([...new Set(schluessel)].map((s) => this.voll(s)));
        return new Map([...werte].map(([k, wert]) => [k.slice(this.praefix.length), wert]));
    }

    async liste(praefix: string, grenze: number = PLUGIN_SPEICHER_LISTE_MAX): Promise<string[]> {
        if (typeof praefix !== 'string' || (praefix !== '' && !/^[A-Za-z0-9:._-]{1,200}$/.test(praefix))) {
            throw new PluginSpeicherFehler('schluessel_ungueltig', 'Plugin-Speicher: ungueltiges Praefix');
        }
        const n = Number.isFinite(grenze)
            ? Math.min(Math.max(Math.floor(grenze), 0), PLUGIN_SPEICHER_LISTE_MAX)
            : PLUGIN_SPEICHER_LISTE_MAX;
        if (n === 0) return [];
        const voll = await this.ablage.listPrefix(this.praefix + praefix, n);
        return voll.map((k) => k.slice(this.praefix.length));
    }

    async leere(): Promise<number> {
        return this.ablage.deletePrefix(this.praefix);
    }

    private voll(schluessel: string): string {
        if (typeof schluessel !== 'string' || !PLUGIN_SPEICHER_SCHLUESSEL_RX.test(schluessel)) {
            throw new PluginSpeicherFehler('schluessel_ungueltig', 'Plugin-Speicher: ungueltiger Schluessel');
        }
        return this.praefix + schluessel;
    }

    private static pruefePlugin(plugin: string): void {
        if (typeof plugin !== 'string' || !DOG_PLUGIN_NAME_RX.test(plugin)) {
            throw new PluginSpeicherFehler('schluessel_ungueltig', 'Plugin-Speicher: ungueltiger Plugin-Name');
        }
    }

    /** Der Speicher gehoert in keine Ausgabe. */
    toJSON(): string {
        return '[plugin-speicher]';
    }
}
