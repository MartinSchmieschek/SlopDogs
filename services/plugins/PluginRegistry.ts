// Die Plugins der geladenen Config (Teil 7.8): ein Base-Dog-Paket bringt Werkzeuge, Routen, einen Kurzweg, einen
// System-Kennel und eine Ablage selbst mit — als `static plugin: IDogPlugin` an einer seiner Base-Dog-Klassen.
//
// Grundsatz wie bei `static anmeldung` und `mcpGuidance`: die Config entscheidet. Ein Plugin zaehlt nur, wenn seine Klasse
// in den Base-Dogs der geladenen Config steht UND aus einem npm-Paket kommt (BaseDogPacks.packageOf) — eine Klasse, die
// irgendwo anders definiert wurde (Nachbau, Test-Klasse), registriert nichts. Ohne Plugin gibt es nichts davon: keine
// Werkzeuge, keine Routen unter `/api/<name>`, keinen Kurzweg, keinen System-Kennel, `funktionen.<name>` fehlt bzw. ist
// false, Textabschnitte `<!-- <name> -->` fallen aus README und skill.md. Der Server importiert dafuer kein Dog-Paket.
//
// Regeln beim Einsammeln: `version === DOG_PLUGIN_VERSION`, Name nach DOG_PLUGIN_NAME_RX und kein belegter `/api/…`-Name;
// doppelter Name → der erste gilt (Warnung). Was ein Plugin liefert, wird geprueft (Werkzeug-Namen, Routen-Pfade,
// Kurzweg-Praefix gegen feste Pfade, System-Kennel aus vorhandenen Base-Dogs); Ungueltiges faellt mit Warnung weg.
import {
    DOG_PLUGIN_NAME_RX,
    DOG_PLUGIN_VERSION,
    DOG_PLUGIN_WERKZEUG_RX,
    type IDogPlugin,
    type IPluginHost,
    type IPluginInstanz,
    type PluginAblage,
    type PluginKurzweg,
    type PluginRoute,
    type PluginSystemKennel,
    type PluginWerkzeug,
} from '@martinschmieschek/slopdogs-core';
import { FIXED_TOP_LEVEL } from '../../api/routes/spaRouteConstants';
import { API_ROUTES } from '../../api/routes/routeTable';

/** Eine Base-Dog-Klasse (nur als Schluessel und fuer Vergleiche). */
export type DogKlasse = abstract new (...args: never[]) => unknown;

/** Das Paket einer Klasse, wie BaseDogPacks.packageOf es liefert (nur der npm-Name zaehlt). */
export type PaketVon = (dog: unknown) => { readonly name: string } | null;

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
    readonly kurzweg: PluginKurzweg | null;
    readonly systemKennel: PluginSystemKennel | null;
    readonly ablage: PluginAblage | null;
}

export interface PluginRegistryOptionen {
    /** Welche Base-Dogs es gibt (`base:<Klasse>` des System-Kennels muss dabei sein); ohne: nicht geprueft. */
    baseDogNamen?: ReadonlySet<string>;
    warn?: (text: string) => void;
}

export class PluginRegistry {
    /** Pfad unter `/api/<plugin>`: leer oder Segmente aus Kleinbuchstaben/Ziffern/Bindestrich bzw. `:param`. */
    static readonly ROUTEN_PFAD_RX = /^(?:\/(?:[a-z0-9][a-z0-9-]{0,63}|:[A-Za-z][A-Za-z0-9]{0,31}))*$/;
    /** Erstes Pfadsegment eines Kurzwegs. */
    static readonly KURZWEG_PRAEFIX_RX = /^[a-z][a-z0-9-]{0,31}$/;
    /** ID eines System-Kennels (Lineage). */
    static readonly KENNEL_ID_RX = /^[a-z0-9][a-z0-9-]{0,63}$/;
    private static readonly METHODEN = new Set(['GET', 'POST', 'PUT', 'DELETE']);
    /** Feste erste Segmente, die kein Kurzweg ueberdecken darf (Routen, Router, gebaute UI). */
    static readonly FESTE_PFADE: ReadonlySet<string> = new Set([...FIXED_TOP_LEVEL, 'assets', 'media', 'favicon.ico', 'index.html']);
    /** Namen unter `/api/…`, die der Server selbst belegt — ein Plugin dieses Namens ueberdeckte sie. */
    static readonly BELEGTE_API_NAMEN: ReadonlySet<string> = new Set(
        API_ROUTES.map((p) => p.split('/')[2]).filter((s): s is string => typeof s === 'string' && s.length > 0),
    );

    private static readonly anApp = new WeakMap<object, PluginRegistry>();

    private constructor(
        readonly eintraege: readonly RegistriertesPlugin[],
        /** Der Host, mit dem die Plugins erzeugt wurden (Freigabe-Tabelle fuer die Laeufe). */
        readonly host: IPluginHost | null,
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
        const praefixe = new Set<string>();
        const kennelIds = new Set<string>();
        for (const fund of PluginRegistry.finde(dogs, paketVon, warn)) {
            let instanz: IPluginInstanz;
            try {
                instanz = fund.plugin.erzeuge(host) ?? {};
            } catch (err) {
                warn(`[plugins] ${fund.plugin.name}: erzeuge() scheiterte (${(err as Error)?.name ?? 'Fehler'}) — nicht registriert`);
                continue;
            }
            const name = fund.plugin.name;
            let kurzweg = PluginRegistry.pruefeKurzweg(name, instanz.kurzweg, warn);
            if (kurzweg && praefixe.has(kurzweg.praefix)) {
                warn(`[plugins] ${name}: Kurzweg /${kurzweg.praefix}/ ist schon belegt — faellt weg`);
                kurzweg = null;
            }
            if (kurzweg) praefixe.add(kurzweg.praefix);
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
                    kurzweg,
                    systemKennel,
                    ablage: PluginRegistry.pruefeAblage(instanz.ablage),
                }),
            );
        }
        return new PluginRegistry(Object.freeze(eintraege), host);
    }

    /**
     * Nur die Funde (ohne Erzeugen): Klassen mit Paket, `static plugin` gueltiger Form, Name frei. Doppelter Name → der erste
     * gilt, mit Warnung; dasselbe Plugin-Objekt an mehreren Klassen (Vererbung) zaehlt einmal.
     */
    static finde(dogs: Iterable<unknown>, paketVon: PaketVon, warn: (text: string) => void = (t) => console.warn(t)): Fund[] {
        const funde: Fund[] = [];
        const namen = new Set<string>();
        const gesehen = new Set<unknown>();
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
            if (!paket || typeof paket.name !== 'string' || !paket.name) continue;
            if (gesehen.has(plugin)) continue;
            gesehen.add(plugin);
            if (!PluginRegistry.istPlugin(plugin)) {
                warn(`[plugins] ${klasse.name}: static plugin hat nicht die Form von Version ${DOG_PLUGIN_VERSION} — nicht registriert`);
                continue;
            }
            if (PluginRegistry.BELEGTE_API_NAMEN.has(plugin.name)) {
                warn(`[plugins] ${plugin.name}: /api/${plugin.name} gehoert dem Server — nicht registriert`);
                continue;
            }
            if (namen.has(plugin.name)) {
                warn(`[plugins] Plugin ${plugin.name} kommt mehrfach vor (${paket.name}) — das erste gilt`);
                continue;
            }
            namen.add(plugin.name);
            funde.push({ plugin, klasse: klasse as DogKlasse, paket: paket.name });
        }
        return funde;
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
        const pfade = this.eintraege.flatMap((e) => e.routen.map((r) => `/api/${e.name}${r.pfad}`));
        const kurz = this.kurzwege().map(({ kurzweg }) => `/${kurzweg.praefix}/:id`);
        return [...new Set([...pfade, ...kurz])];
    }

    /** Alle Kurzwege (je Plugin hoechstens einer). */
    kurzwege(): Array<{ plugin: string; kurzweg: PluginKurzweg; systemKennel: PluginSystemKennel | null }> {
        return this.eintraege.flatMap((e) => (e.kurzweg ? [{ plugin: e.name, kurzweg: e.kurzweg, systemKennel: e.systemKennel }] : []));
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

    private static pruefeKurzweg(name: string, roh: unknown, warn: (t: string) => void): PluginKurzweg | null {
        if (roh === undefined || roh === null) return null;
        const k = roh as Partial<PluginKurzweg>;
        const gueltig =
            typeof k.praefix === 'string' &&
            PluginRegistry.KURZWEG_PRAEFIX_RX.test(k.praefix) &&
            k.idMuster instanceof RegExp &&
            typeof k.ziel === 'function';
        if (!gueltig) {
            warn(`[plugins] ${name}: Kurzweg ohne gueltige Form — faellt weg`);
            return null;
        }
        if (PluginRegistry.FESTE_PFADE.has(k.praefix!)) {
            warn(`[plugins] ${name}: Kurzweg /${k.praefix}/ ueberdeckte einen festen Pfad — faellt weg`);
            return null;
        }
        return k as PluginKurzweg;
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
