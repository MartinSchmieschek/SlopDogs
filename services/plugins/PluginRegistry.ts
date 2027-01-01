// Die Plugins der geladenen Config (Teil 7.8): ein Base-Dog-Paket bringt Werkzeuge, Routen, einen
// System-Kennel und eine Ablage selbst mit — als `static plugin: IDogPlugin` an einer seiner Base-Dog-Klassen.
//
// Grundsatz wie bei `static anmeldung` und `mcpGuidance`: die Config entscheidet. Ein Plugin zaehlt nur, wenn seine Klasse
// in den Base-Dogs der geladenen Config steht UND aus einem npm-Paket kommt (BaseDogPacks.packageOf) — eine Klasse, die
// irgendwo anders definiert wurde (Nachbau, Test-Klasse), registriert nichts. Ohne Plugin gibt es nichts davon: keine
// Werkzeuge, keine Routen unter `/api/<name>`, keinen System-Kennel, `funktionen.<name>` fehlt bzw. ist
// false, Textabschnitte `<!-- <name> -->` fallen aus README und skill.md. Der Server importiert dafuer kein Dog-Paket.
//
// Regeln beim Einsammeln: `version === DOG_PLUGIN_VERSION`, Name nach DOG_PLUGIN_NAME_RX und kein belegter `/api/…`-Name;
// doppelter Name → der erste gilt (Warnung). Was ein Plugin liefert, wird geprueft (Werkzeug-Namen, Routen-Pfade,
// System-Kennel aus vorhandenen Base-Dogs); Ungueltiges faellt mit Warnung weg. Ein `kurzweg` aelterer Plugin-Pakete
// kennt der Server nicht mehr: er wird ignoriert (eine Info-Zeile je Plugin).
//
// Kein stilles Fehlen (Nira A3): faellt ein Plugin aus — Klasse mit `static plugin`, aber kein Paket aufloesbar (anderes
// Install-Layout, gebuendelter Build), falsche Form, Name belegt, doppelt, `erzeuge()` wirft —, steht es mit Grund in
// `ausfaelle` und als Warnung im Log; der Boot schreibt eine Zeile `startZeile()`, `/api/health` meldet die Namen unter
// `stoerungen.pluginAusgefallen`.
import {
    anmeldungenOf,
    DOG_PLUGIN_NAME_RX,
    DOG_PLUGIN_VERSION,
    DOG_PLUGIN_WERKZEUG_RX,
    type IDogPlugin,
    type IPluginHost,
    type IPluginInstanz as CorePluginInstanz,
    type IProjektLaufAnbieter,
    type PluginAblage,
    type PluginRoute,
    type PluginSystemKennel,
    type PluginWerkzeug,
} from '@martinschmieschek/slopdogs-core';
import type { ProjektLaufKontext } from '../../api/routes/KennelRunHandler';
import { API_ROUTES } from '../../api/routes/routeTable';
import { PluginSchluesselSperre } from './PluginSchluesselSperre';

/** Eine Base-Dog-Klasse (nur als Schluessel und fuer Vergleiche). */
export type DogKlasse = abstract new (...args: never[]) => unknown;

/** Das Paket einer Klasse, wie BaseDogPacks.packageOf es liefert (nur der npm-Name zaehlt). */
export type PaketVon = (dog: unknown) => { readonly name: string } | null;

/** Warum ein Plugin nicht registriert wurde. */
export type PluginAusfallGrund = 'kein_paket' | 'form' | 'name_belegt' | 'doppelt' | 'erzeuge';

/** Ein Plugin, das eine Klasse der Config mitbringt, das aber nicht registriert wurde. */
export interface PluginAusfall {
    /** Name des Plugins, ohne gueltigen Namen die Klasse. */
    readonly name: string;
    readonly grund: PluginAusfallGrund;
}

/** Was ein Plugin ueber core hinaus liefern kann. */
export interface IPluginInstanz extends CorePluginInstanz {
    /** Das Projekt eines Laufs fuer die Dogs seines Pakets (PluginProjektLauf). */
    projektLauf?(ctx: ProjektLaufKontext): IProjektLaufAnbieter;
    /** Der Server faehrt herunter: Timer weg, nichts mehr schreiben. */
    schliesse?(): Promise<void>;
}

/** Ein gefundenes, noch nicht erzeugtes Plugin. */
interface Fund {
    plugin: IDogPlugin;
    klasse: DogKlasse;
    paket: string;
}

/** Ein registriertes Plugin samt seiner gepruefter Teile. */
export interface RegistriertesPlugin {
    readonly name: string;
    /** npm-Name des Pakets, das das Plugin stellt. */
    readonly paket: string;
    readonly klasse: DogKlasse;
    readonly instanz: IPluginInstanz;
    readonly werkzeuge: readonly PluginWerkzeug[];
    readonly routen: readonly PluginRoute[];
    readonly systemKennel: PluginSystemKennel | null;
    readonly ablage: PluginAblage | null;
}

export interface PluginRegistryOptionen {
    /** Welche Base-Dogs es gibt (`base:<Klasse>` des System-Kennels muss dabei sein); ohne: nicht geprueft. */
    baseDogNamen?: ReadonlySet<string>;
    warn?: (text: string) => void;
    /**
     * core 0.3.9: der Host je Plugin (eigener Speicher, eigene Schluessel). Ohne: alle Plugins bekommen `host`.
     * `aliase` = die apiKey-Aliase, die Base-Dogs aus dem Paket des Plugins deklarieren, samt Domains; `paket` = das npm-Paket
     * des Plugins (daran haengen seine Rechte aus der App-Config).
     */
    hostFuer?: (plugin: {
        readonly name: string;
        readonly aliase: ReadonlyMap<string, readonly string[]>;
        readonly paket: string;
    }) => IPluginHost;
    /** core 0.3.9: hier reserviert die Registry die apiKey-Aliase der Plugin-Pakete (Policy-Fix). Ohne: eine eigene. */
    schluesselSperre?: PluginSchluesselSperre;
}

export class PluginRegistry {
    /** Pfad unter `/api/<plugin>`: leer oder Segmente aus Kleinbuchstaben/Ziffern/Bindestrich bzw. `:param`. */
    static readonly ROUTEN_PFAD_RX = /^(?:\/(?:[a-z0-9][a-z0-9-]{0,63}|:[A-Za-z][A-Za-z0-9]{0,31}))*$/;
    /** ID eines System-Kennels (Lineage). */
    static readonly KENNEL_ID_RX = /^[a-z0-9][a-z0-9-]{0,63}$/;
    private static readonly METHODEN = new Set(['GET', 'POST', 'PUT', 'DELETE']);
    /** Namen unter `/api/…`, die der Server selbst belegt — ein Plugin dieses Namens ueberdeckte sie. */
    static readonly BELEGTE_API_NAMEN: ReadonlySet<string> = new Set(
        API_ROUTES.map((p) => p.split('/')[2]).filter((s): s is string => typeof s === 'string' && s.length > 0),
    );

    private static readonly anApp = new WeakMap<object, PluginRegistry>();

    private constructor(
        readonly eintraege: readonly RegistriertesPlugin[],
        /** Der Host, mit dem die Plugins erzeugt wurden (Freigabe-Tabelle fuer die Laeufe). */
        readonly host: IPluginHost | null,
        /** core 0.3.9: die apiKey-Aliase der Plugin-Pakete — nur fuer deren Dogs und Routen (Policy-Fix). */
        readonly schluesselSperre: PluginSchluesselSperre = new PluginSchluesselSperre(),
        /** Plugins der Config, die nicht registriert wurden (Nira A3). */
        readonly ausfaelle: readonly PluginAusfall[] = [],
    ) {}

    /** Ohne Plugins (Tests, Configs ohne Plugin-Paket). */
    static leer(): PluginRegistry {
        return new PluginRegistry([], null);
    }

    /**
     * Die Plugins aus den Base-Dogs der Config: findet `static plugin` an Klassen aus einem Paket, erzeugt sie mit `host`
     * und prueft, was sie liefern. Wirft nie: ein kaputtes Plugin faellt mit Warnung weg.
     */
    static ausBaseDogs(
        dogs: Iterable<unknown>,
        paketVon: PaketVon,
        host: IPluginHost,
        optionen: PluginRegistryOptionen = {},
    ): PluginRegistry {
        const warn = optionen.warn ?? ((text: string) => console.warn(text));
        const eintraege: RegistriertesPlugin[] = [];
        const kennelIds = new Set<string>();
        const alleDogs = [...dogs];
        const sperre = optionen.schluesselSperre ?? new PluginSchluesselSperre();
        const ausfaelle: PluginAusfall[] = [];
        const funde = PluginRegistry.finde(alleDogs, paketVon, warn, ausfaelle);
        // Erst alle Aliase reservieren, dann erzeugen: auch ein Plugin, dessen erzeuge() scheitert, gibt seinen Schluessel
        // nicht an fremden Code frei.
        for (const fund of funde) PluginRegistry.reserviereAliase(fund, alleDogs, paketVon, sperre, warn);
        // Auch ein verworfenes Plugin (falsche Form, Name belegt, doppelt) gibt seine Schluessel nicht an Dog-Code frei — die
        // Sperre schlaegt geschlossen fehl (Xata-Review N3). Kein Host bekommt sie: der Plugin-Name ist kein gueltiger.
        PluginRegistry.reserviereVerworfene(funde, alleDogs, paketVon, sperre, warn);
        for (const fund of funde) {
            let instanz: IPluginInstanz;
            const pluginHost =
                optionen.hostFuer?.({ name: fund.plugin.name, aliase: sperre.aliaseVon(fund.plugin.name), paket: fund.paket }) ?? host;
            try {
                instanz = fund.plugin.erzeuge(pluginHost) ?? {};
            } catch (err) {
                PluginRegistry.fallAus(
                    ausfaelle,
                    warn,
                    fund.plugin.name,
                    'erzeuge',
                    `erzeuge() scheiterte (${(err as Error)?.name ?? 'Fehler'})`,
                );
                continue;
            }
            const name = fund.plugin.name;
            if ((instanz as { kurzweg?: unknown }).kurzweg !== undefined) {
                console.info(`[plugins] ${name}: Kurzweg wird nicht mehr unterstuetzt — ignoriert`);
            }
            let systemKennel = PluginRegistry.pruefeSystemKennel(name, instanz.systemKennel, optionen.baseDogNamen, warn);
            if (systemKennel && kennelIds.has(systemKennel.id)) {
                warn(`[plugins] ${name}: System-Kennel ${systemKennel.id} ist schon belegt — faellt weg`);
                systemKennel = null;
            }
            if (systemKennel) kennelIds.add(systemKennel.id);
            eintraege.push(
                Object.freeze({
                    name,
                    paket: fund.paket,
                    klasse: fund.klasse,
                    instanz,
                    werkzeuge: PluginRegistry.pruefeWerkzeuge(name, instanz.werkzeuge, warn),
                    routen: PluginRegistry.pruefeRouten(name, instanz.routen, warn),
                    systemKennel,
                    ablage: PluginRegistry.pruefeAblage(instanz.ablage),
                }),
            );
        }
        return new PluginRegistry(Object.freeze(eintraege), host, sperre, Object.freeze(ausfaelle));
    }

    /** Ein Ausfall: laut ins Log und in die Liste (Health, Startzeile). */
    private static fallAus(
        ausfaelle: PluginAusfall[] | undefined,
        warn: (text: string) => void,
        name: string,
        grund: PluginAusfallGrund,
        text: string,
    ): void {
        ausfaelle?.push(Object.freeze({ name, grund }));
        warn(`[plugins] Warnung: Plugin ${name} faellt aus (${grund}): ${text} — keine Routen, kein Zugang fuer seine Dogs`);
    }

    /** Die apiKey-Aliase aller Base-Dogs aus dem Paket dieses Plugins gehoeren dem Plugin. */
    private static reserviereAliase(
        fund: Fund,
        dogs: readonly unknown[],
        paketVon: PaketVon,
        sperre: PluginSchluesselSperre,
        warn: (text: string) => void,
    ): void {
        const gesehen = new Set<unknown>();
        for (const dog of dogs) {
            const klasse = typeof dog === 'function' ? dog : (dog as { constructor?: unknown } | null)?.constructor;
            if (typeof klasse !== 'function' || gesehen.has(klasse)) continue;
            gesehen.add(klasse);
            if (paketVon(klasse)?.name !== fund.paket) continue;
            for (const a of anmeldungenOf(klasse)) {
                if (a.art !== 'apiKey') continue;
                if (!sperre.reserviere(a.alias, { plugin: fund.plugin.name, paket: fund.paket, domains: a.domains })) {
                    warn(`[plugins] ${fund.plugin.name}: Schluessel-Alias ${a.alias} gehoert schon einem anderen Plugin-Paket`);
                }
            }
        }
    }

    /** Pakete mit `static plugin`, aus denen kein Fund wurde: ihre apiKey-Aliase bleiben trotzdem gesperrt. */
    private static reserviereVerworfene(
        funde: readonly Fund[],
        dogs: readonly unknown[],
        paketVon: PaketVon,
        sperre: PluginSchluesselSperre,
        warn: (text: string) => void,
    ): void {
        const gefunden = new Set(funde.map((f) => f.paket));
        const verworfen = new Map<string, DogKlasse>();
        for (const dog of dogs) {
            const klasse = typeof dog === 'function' ? dog : (dog as { constructor?: unknown } | null)?.constructor;
            if (typeof klasse !== 'function') continue;
            let plugin: unknown;
            try {
                plugin = (klasse as { plugin?: unknown }).plugin;
            } catch {
                plugin = true;
            }
            if (plugin === undefined || plugin === null) continue;
            const paket = paketVon(klasse)?.name;
            if (typeof paket !== 'string' || !paket || gefunden.has(paket) || verworfen.has(paket)) continue;
            verworfen.set(paket, klasse as DogKlasse);
        }
        for (const [paket, klasse] of verworfen) {
            const platzhalter = { plugin: { name: `!${paket}` }, klasse, paket } as unknown as Fund;
            PluginRegistry.reserviereAliase(platzhalter, dogs, paketVon, sperre, warn);
        }
    }

    /**
     * Nur die Funde (ohne Erzeugen): Klassen mit Paket, `static plugin` gueltiger Form, Name frei. Doppelter Name → der erste
     * gilt, mit Warnung; dasselbe Plugin-Objekt an mehreren Klassen (Vererbung) zaehlt einmal.
     */
    static finde(
        dogs: Iterable<unknown>,
        paketVon: PaketVon,
        warn: (text: string) => void = (t) => console.warn(t),
        ausfaelle?: PluginAusfall[],
    ): Fund[] {
        const funde: Fund[] = [];
        const namen = new Set<string>();
        const gesehen = new Set<unknown>();
        const ohnePaket = new Map<unknown, DogKlasse>();
        for (const dog of dogs) {
            const klasse = typeof dog === 'function' ? dog : (dog as { constructor?: unknown } | null)?.constructor;
            if (typeof klasse !== 'function' || gesehen.has(klasse)) continue;
            gesehen.add(klasse);
            let plugin: unknown;
            try {
                plugin = (klasse as { plugin?: unknown }).plugin;
            } catch {
                continue;
            }
            if (plugin === undefined || plugin === null) continue;
            // Erst das Paket: ein Nachbau (ohne Paket) mit demselben Plugin-Objekt darf das echte nicht verdecken.
            const paket = paketVon(klasse);
            if (!paket || typeof paket.name !== 'string' || !paket.name) {
                if (!ohnePaket.has(plugin)) ohnePaket.set(plugin, klasse as DogKlasse);
                continue;
            }
            if (gesehen.has(plugin)) continue;
            gesehen.add(plugin);
            if (!PluginRegistry.istPlugin(plugin)) {
                const text = `static plugin an ${klasse.name} hat nicht die Form von Version ${DOG_PLUGIN_VERSION}`;
                PluginRegistry.fallAus(ausfaelle, warn, PluginRegistry.nameVon(plugin, klasse as DogKlasse), 'form', text);
                continue;
            }
            if (PluginRegistry.BELEGTE_API_NAMEN.has(plugin.name)) {
                PluginRegistry.fallAus(ausfaelle, warn, plugin.name, 'name_belegt', `/api/${plugin.name} gehoert dem Server`);
                continue;
            }
            if (namen.has(plugin.name)) {
                PluginRegistry.fallAus(ausfaelle, warn, plugin.name, 'doppelt', `kommt mehrfach vor (${paket.name}), das erste gilt`);
                continue;
            }
            namen.add(plugin.name);
            funde.push({ plugin, klasse: klasse as DogKlasse, paket: paket.name });
        }
        // Eine Klasse mit Plugin, aber ohne aufloesbares Paket: still waere hier das Gefaehrlichste (keine Sperre seiner
        // Schluessel). Nur wenn dasselbe Plugin nicht doch ueber eine Klasse mit Paket gefunden wurde.
        for (const [plugin, klasse] of ohnePaket) {
            if (gesehen.has(plugin)) continue;
            const text = `${klasse.name} traegt static plugin, aber sein npm-Paket ist nicht aufloesbar (Install-Layout, Bundle?)`;
            PluginRegistry.fallAus(ausfaelle, warn, PluginRegistry.nameVon(plugin, klasse), 'kein_paket', text);
        }
        return funde;
    }

    private static nameVon(plugin: unknown, klasse: DogKlasse): string {
        const name = (plugin as { name?: unknown } | null)?.name;
        return typeof name === 'string' && DOG_PLUGIN_NAME_RX.test(name) ? name : klasse.name;
    }

    /** Die Registry an der Express-App merken (StartupTest: Abgleich Routentabelle ↔ Stack). */
    static merke(app: object, registry: PluginRegistry): void {
        PluginRegistry.anApp.set(app, registry);
    }

    static vonApp(app: object): PluginRegistry | null {
        return PluginRegistry.anApp.get(app) ?? null;
    }

    /** Die Namen der registrierten Plugins. */
    get namen(): string[] {
        return this.eintraege.map((e) => e.name);
    }

    hat(name: string): boolean {
        return this.eintraege.some((e) => e.name === name);
    }

    /** Stellt dieses Paket (npm-Name) ein registriertes Plugin? */
    stelltPaket(paket: string | null | undefined): boolean {
        return !!paket && this.eintraege.some((e) => e.paket === paket);
    }

    /** Die eine Zeile fuer das Start-Log: registrierte Plugins, reservierte Schluessel-Aliase, Ausfaelle. */
    startZeile(): string {
        const liste = (werte: readonly string[]) => (werte.length > 0 ? werte.join(', ') : 'keine');
        return (
            `[plugins] registriert: ${liste(this.namen)}` +
            ` | Schluessel nur fuer ihr Paket: ${liste(this.schluesselSperre.aliase)}` +
            ` | ausgefallen: ${liste(this.ausfaelle.map((a) => `${a.name} (${a.grund})`))}`
        );
    }

    /** `/api/health` → `funktionen`: je Plugin-Name true. */
    funktionen(): Record<string, boolean> {
        return Object.fromEntries(this.eintraege.map((e) => [e.name, true]));
    }

    /**
     * Ein Text (README, skill.md) ohne die Abschnitte fehlender Plugins: alles zwischen `<!-- <name> -->` und
     * `<!-- /<name> -->` faellt weg, wenn `<name>` wie ein Plugin-Name aussieht und kein solches Plugin registriert ist.
     */
    ohneFremdeAbschnitte(text: string): string {
        return text.replace(/\n?<!-- ([a-z][a-z0-9]{1,31}) -->[\s\S]*?<!-- \/\1 -->\n?/g, (abschnitt, name: string) =>
            DOG_PLUGIN_NAME_RX.test(name) && !this.hat(name) ? '\n' : abschnitt,
        );
    }

    /** Die Express-Pfade, die der PluginRouteHandler montiert (StartupTest: Abgleich Routentabelle ↔ Stack). */
    expressPfade(): string[] {
        // `/intern/…` ist keine HTTP-Route: der Server liefert diese Seiten selbst aus (PluginRouteHandler.liefereSeite).
        const pfade = this.eintraege.flatMap((e) =>
            e.routen.filter((r) => r.pfad !== '/intern' && !r.pfad.startsWith('/intern/')).map((r) => `/api/${e.name}${r.pfad}`),
        );
        return [...new Set(pfade)];
    }

    /** Alle System-Kennels. */
    systemKennels(): Array<{ plugin: string; kennel: PluginSystemKennel }> {
        return this.eintraege.flatMap((e) => (e.systemKennel ? [{ plugin: e.name, kennel: e.systemKennel }] : []));
    }

    /** `start()` jedes Plugins, nicht abgewartet (nach listen); Fehler nur im Log. */
    starte(warn: (text: string) => void = (t) => console.warn(t)): void {
        for (const e of this.eintraege) {
            const start = e.instanz.start;
            if (typeof start !== 'function') continue;
            try {
                void Promise.resolve(start.call(e.instanz)).catch((err: unknown) =>
                    warn(`[plugins] ${e.name}: start() scheiterte (${(err as Error)?.name ?? 'Fehler'})`),
                );
            } catch (err) {
                warn(`[plugins] ${e.name}: start() scheiterte (${(err as Error)?.name ?? 'Fehler'})`);
            }
        }
    }

    /** Der Server faehrt herunter: jedes Plugin hoert auf zu schreiben, bevor seine Ablage getrennt wird. Wirft nie. */
    async schliesse(): Promise<void> {
        await Promise.allSettled(this.eintraege.map(async (e) => e.instanz.schliesse?.()));
    }

    /** Konto geloescht: jedes Plugin vergisst den Nutzer (nacheinander, Fehler nur im Log). */
    async vergissNutzer(nutzerId: string, warn: (text: string) => void = (t) => console.warn(t)): Promise<void> {
        for (const e of this.eintraege) {
            if (typeof e.instanz.vergissNutzer !== 'function') continue;
            try {
                await e.instanz.vergissNutzer(nutzerId);
            } catch (err) {
                warn(`[plugins] ${e.name}: vergissNutzer() scheiterte (${(err as Error)?.name ?? 'Fehler'})`);
            }
        }
    }

    // --- Pruefungen ---

    private static istPlugin(p: unknown): p is IDogPlugin {
        const plugin = p as Partial<IDogPlugin> | null;
        return (
            !!plugin &&
            typeof plugin === 'object' &&
            plugin.version === DOG_PLUGIN_VERSION &&
            typeof plugin.name === 'string' &&
            DOG_PLUGIN_NAME_RX.test(plugin.name) &&
            typeof plugin.erzeuge === 'function'
        );
    }

    private static pruefeWerkzeuge(name: string, roh: unknown, warn: (t: string) => void): PluginWerkzeug[] {
        if (!Array.isArray(roh)) return [];
        const out: PluginWerkzeug[] = [];
        const namen = new Set<string>();
        for (const w of roh as Partial<PluginWerkzeug>[]) {
            const gueltig =
                !!w &&
                typeof w.name === 'string' &&
                DOG_PLUGIN_WERKZEUG_RX.test(w.name) &&
                typeof w.description === 'string' &&
                !!w.inputSchema &&
                typeof w.inputSchema === 'object' &&
                typeof w.behandle === 'function';
            if (!gueltig) {
                warn(`[plugins] ${name}: ein Werkzeug hat keine gueltige Form — faellt weg`);
                continue;
            }
            if (namen.has(w.name!)) {
                warn(`[plugins] ${name}: Werkzeug ${w.name} doppelt — das erste gilt`);
                continue;
            }
            namen.add(w.name!);
            out.push(w as PluginWerkzeug);
        }
        return out;
    }

    private static pruefeRouten(name: string, roh: unknown, warn: (t: string) => void): PluginRoute[] {
        if (!Array.isArray(roh)) return [];
        const out: PluginRoute[] = [];
        for (const r of roh as Partial<PluginRoute>[]) {
            const gueltig =
                !!r &&
                typeof r.methode === 'string' &&
                PluginRegistry.METHODEN.has(r.methode) &&
                typeof r.pfad === 'string' &&
                PluginRegistry.ROUTEN_PFAD_RX.test(r.pfad) &&
                (r.anmeldung === 'pflicht' || r.anmeldung === 'frei') &&
                typeof r.behandle === 'function';
            if (!gueltig) {
                warn(`[plugins] ${name}: eine Route hat keine gueltige Form — faellt weg`);
                continue;
            }
            out.push(r as PluginRoute);
        }
        return out;
    }

    private static pruefeSystemKennel(
        name: string,
        roh: unknown,
        baseDogNamen: ReadonlySet<string> | undefined,
        warn: (t: string) => void,
    ): PluginSystemKennel | null {
        if (roh === undefined || roh === null) return null;
        const k = roh as Partial<PluginSystemKennel>;
        const dogIds = Array.isArray(k.dogIds) ? k.dogIds : [];
        const gueltig =
            typeof k.id === 'string' &&
            PluginRegistry.KENNEL_ID_RX.test(k.id) &&
            typeof k.name === 'string' &&
            typeof k.beschreibung === 'string' &&
            dogIds.length > 0 &&
            dogIds.every((d) => typeof d === 'string' && /^base:[A-Za-z_$][A-Za-z0-9_$]*$/.test(d));
        if (!gueltig) {
            warn(`[plugins] ${name}: System-Kennel ohne gueltige Form — faellt weg`);
            return null;
        }
        const fehlt = baseDogNamen ? dogIds.filter((d) => !baseDogNamen.has(d.slice('base:'.length))) : [];
        if (fehlt.length > 0) {
            warn(`[plugins] ${name}: System-Kennel ${k.id} braucht ${fehlt.join(', ')} (nicht in der Config) — faellt weg`);
            return null;
        }
        return Object.freeze({ id: k.id!, name: k.name!, beschreibung: k.beschreibung!, dogIds: Object.freeze([...dogIds]) });
    }

    private static pruefeAblage(roh: unknown): PluginAblage | null {
        const a = roh as Partial<PluginAblage> | null | undefined;
        return a && typeof a === 'object' && typeof a.schreibe === 'function' && typeof a.art === 'string' && Array.isArray(a.rechte)
            ? (a as PluginAblage)
            : null;
    }
}
