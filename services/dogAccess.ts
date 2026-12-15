// Dog-Zugriff im Lauf — wer darf welchen Dog ausfuehren, und mit wessen Kapazitaeten?
// Eine Definition fuer den Lauf (KennelRunHandler) und die Redaktion (wavesRedaction):
// die Rechte eines Dogs sind die seines Lineage-Kopfes, nie die einer gepinnten alten Version. Die Besitz-Bestaetigung
// (B1) dagegen ist die der Zeile, die tatsaechlich laeuft — siehe BesitzBestaetigung.
import {
    SerializedDog,
    MimicDog,
    type IKennelConfig,
    type IMimicDogConfig,
    type ISerializedDogConfig,
    type VmGlobalCapabilityContext,
} from '@martinschmieschek/slopdogs-core/runtime';
import type { IStore } from '../store/IStore';
import type { AuthCtx } from '../mcp/auth/middleware';
import {
    accessOf,
    aclOf,
    canRead,
    canRun,
    effectiveVisibility,
    isFrozen,
    parseList,
    type Access,
    type AclEntity,
    type Visibility,
} from '../mcp/auth/visibility';

/** Ein Verweis auf einen Dog: Version-GUID und/oder lineageId. */
export interface DogRef {
    id?: string | null;
    lineageId?: string | null;
}

/**
 * Wann gehoert ein Kennel oder Dog jemandem „aus eigener Hand“? (B1, 15.12.) — EINE Regel fuer die drei Pruefungen,
 * die fremden Code nicht mit den Mitteln eines Nutzers laufen lassen: Verbindung lesen (verbindungenErlaubt), Ablage
 * schreiben (`eigeneDogs`/`besitzerDogs` im Ablage-Kontext) und besitzerDogs.
 *
 * Die Markierung `besitzBestaetigtVon` (Spalte am Kopf, wie `besucherSchluesselVon`) sagt, wer die Entitaet als eigene
 * angenommen hat. Bestaetigt ist sie nur, wenn das der Besitzer ist:
 * - Anlegen (auch Import) setzt sie auf den Besitzer — wer anlegt, ist der Besitzer.
 * - Speichern durch den Besitzer und sein ausdrueckliches Bestaetigen (`besitzBestaetigen: true`) setzen sie auf ihn.
 * - Speichern durch jemand anderen (Editor, Super-User) und jede Uebertragung oder Abgabe leeren sie.
 * - Altbestand (null) gilt als unbestaetigt — fail-closed. Er betrifft nur Kennels mit Verbindung oder Schreib-Freigabe
 *   (beides erst seit dem 14.12.), und ein Klick des Besitzers heilt Kennel samt seinen Dogs.
 *
 * Je Zeile, nicht je Lineage (Nachtrag 15.12., Review Xata): Besitzer und Editoren kommen vom Kopf, die Bestaetigung von
 * der Zeile, die laeuft — eine gepinnte alte Dog-Version (Versions-GUID in dogIds) oder ein Kennel per `?version=`.
 * Bestaetigt ist sie nur, wenn ihre eigene Zeile `besitzBestaetigtVon === kopf.ownerId` traegt. Sonst liefe ein Pin auf
 * boesen Code, den ein frueherer Besitzer oder ein Editor gespeichert hat, unter der Bestaetigung des harmlosen Kopfes.
 * Bestaetigen setzt nur die Kopfzeile; alte gepinnte Versionen bleiben fremd (gewollt).
 *
 * Grund: wer einen Kennel samt Dog einseitig uebertraegt, haette sonst Code in der Hand des Opfers, der mit dessen
 * Google-Verbindung laeuft — der Lauf zaehlt die Dogs als „vom Opfer“. Ein Editor ebenso: er aendert den Code eines
 * Dogs, den der Besitzer ausfuehrt. Eingefroren ist keine Ausnahme: gefroren heisst nicht „vom Besitzer geprueft“.
 */
export class BesitzBestaetigung {
    /** Hat der Besitzer selbst die Entitaet als eigene bestaetigt? Ohne Besitzer nie. */
    static bestaetigt(e: AclEntity | null | undefined): boolean {
        const owner = e?.ownerId ?? null;
        return !!owner && e?.besitzBestaetigtVon === owner;
    }

    /** Hat die Entitaet Editoren ausser dem Besitzer? Jeder von ihnen aendert ihren Code. */
    static hatFremdeEditoren(e: AclEntity): boolean {
        const owner = e.ownerId ?? null;
        return parseList(e.editors).some((editor) => editor !== owner);
    }

    /**
     * Ist dieser Nicht-Base-Dog aus der eigenen Hand von `nutzer`? Er gehoert ihm, er hat ihn bestaetigt (angelegt,
     * gespeichert oder ausdruecklich angenommen) und kein anderer kann ihn aendern (keine fremden Editoren).
     */
    static eigeneHand(dog: AclEntity, nutzer: string | null | undefined): boolean {
        return (
            !!nutzer && (dog.ownerId ?? null) === nutzer && BesitzBestaetigung.bestaetigt(dog) && !BesitzBestaetigung.hatFremdeEditoren(dog)
        );
    }

    /**
     * Die Markierung nach einem Speichern: der Besitzer bestaetigt damit, jeder andere leert sie. Fuer die Eingaenge
     * (REST, MCP), die den Speichernden kennen — die Controller kennen ihn nicht.
     */
    static nachSpeichern(besitzer: string | null | undefined, speichernder: string | null | undefined): string | null {
        return besitzer && speichernder === besitzer ? besitzer : null;
    }

    /**
     * Die Markierung beim Anlegen: bestaetigt nur, wenn der Anlegende selbst der Besitzer ist — legt ein Super-User fuer
     * jemand anderen an, nimmt der erst selbst an. Kennt der Weg den Anlegenden nicht (`undefined`: REST-Create, Import,
     * Seeds — dort ist der Besitzer der Anlegende, applyCreateDefaults), gilt der Besitzer als Anleger.
     */
    static nachAnlegen(besitzer: string | null | undefined, anleger: string | null | undefined): string | null {
        if (!besitzer) return null;
        if (anleger === undefined) return besitzer;
        return anleger === besitzer ? besitzer : null;
    }
}

/** Was {@link bestaetigeEigeneDogs} braucht — der Controller der Dogs (getById mit Kopf-ACL, save als neue Version). */
export interface DogKopfSpeicher {
    getById(id: string): Promise<{ ok: boolean; data?: unknown }>;
    save(input: { id: string; besitzBestaetigtVon: string }): Promise<{ ok: boolean; error?: string }>;
}

/** Ein Dog der Mitbestaetigung, so wie der Nutzer ihn wiedererkennt: Referenz im Kennel, Version, Lineage, Name. */
export interface MitbestaetigterDog {
    /** Der Eintrag in den dogIds des Kennels (lineageId, Versions-GUID oder Name). */
    ref: string;
    /** Die Version, auf die die Referenz zeigt (beim Bestaetigen: die vor der neuen, bestaetigten Version). */
    id: string | null;
    lineageId: string | null;
    displayName: string | null;
}

/**
 * Das Ergebnis der Mitbestaetigung (bzw. ihrer Vorschau):
 * - `bestaetigt`: die eigenen Dogs, die jetzt als eigene Hand gelten (Vorschau: gelten wuerden);
 * - `gefroren`: eigene, gefrorene Dogs — keine neue Version (8.25), bleiben unbestaetigt bis zum Auftauen;
 * - `gepinnt`: eigene Dogs, die der Kennel auf eine feste, unbestaetigte Version pinnt — die Bestaetigung gilt nur
 *   der Kopfzeile, die gepinnte Version bleibt fremd (Pin auf die Lineage oder die neue Version umstellen).
 */
export interface EigeneDogsBestaetigt {
    bestaetigt: MitbestaetigterDog[];
    gefroren: MitbestaetigterDog[];
    gepinnt: MitbestaetigterDog[];
    /** Nur gesetzt, wenn nichts gespeichert wurde (Vorschau). */
    vorschau?: true;
}

/**
 * Bestaetigt der Besitzer einen Kennel ausdruecklich, nimmt er damit auch SEINE Dogs darin an — nur die, die in den
 * `dogIds` dieser Kennel-Version stehen (keine Base-Dogs, nie pauschal alle Dogs des Nutzers). Fremde Dogs bleiben
 * fremd; ein gefrorener eigener Dog bekommt keine neue Version (8.25) und bleibt unbestaetigt, bis der Besitzer ihn
 * auftaut. Jede Bestaetigung ist eine neue Version des Dogs (Speichern durch den Besitzer) und gilt nur fuer seine
 * Kopfzeile: ein Pin auf eine unbestaetigte Version (Versions-GUID in dogIds) bleibt fremd und steht in `gepinnt`.
 *
 * Die Antwort nennt jeden Dog (Version, Lineage, Name), damit Nutzer und Agent sehen, was sie angenommen haben — ein
 * eingeschleuster Dog (uebertragen, per Namen aufgeloest) faellt so auf. `vorschau: true` speichert nichts und liefert
 * dieselbe Liste VOR dem Bestaetigen.
 */
export async function bestaetigeEigeneDogs(
    dogs: DogKopfSpeicher,
    dogIds: unknown,
    nutzer: string,
    optionen: { vorschau?: boolean } = {},
): Promise<EigeneDogsBestaetigt> {
    const ergebnis: EigeneDogsBestaetigt = {
        bestaetigt: [],
        gefroren: [],
        gepinnt: [],
        ...(optionen.vorschau ? { vorschau: true as const } : {}),
    };
    const refs = Array.isArray(dogIds) ? dogIds.filter((d): d is string => typeof d === 'string' && !d.startsWith('base:')) : [];
    for (const ref of [...new Set(refs)]) {
        const kopf = await dogs.getById(ref);
        const dog = kopf.ok ? (kopf.data as (AclEntity & { lineageId?: string; displayName?: string }) | null | undefined) : null;
        if (!dog || (dog.ownerId ?? null) !== nutzer || BesitzBestaetigung.bestaetigt(dog)) continue;
        const eintrag: MitbestaetigterDog = {
            ref,
            id: typeof dog.id === 'string' ? dog.id : null,
            lineageId: typeof dog.lineageId === 'string' && dog.lineageId ? dog.lineageId : null,
            displayName: typeof dog.displayName === 'string' ? dog.displayName : null,
        };
        // Ein Pin (die Referenz ist eine Versions-GUID) laeuft genau diese Zeile — eine neue Kopf-Version aendert sie nicht.
        if (eintrag.id === ref && eintrag.lineageId !== null && eintrag.lineageId !== ref) {
            ergebnis.gepinnt.push(eintrag);
            continue;
        }
        if (isFrozen(dog)) {
            ergebnis.gefroren.push(eintrag);
            continue;
        }
        if (optionen.vorschau) {
            ergebnis.bestaetigt.push(eintrag);
            continue;
        }
        const r = await dogs.save({ id: eintrag.lineageId || ref, besitzBestaetigtVon: nutzer });
        if (r.ok) ergebnis.bestaetigt.push(eintrag);
    }
    return ergebnis;
}

/**
 * Die Rechte der Dogs eines Laufs, aufgeloest auf den Kopf ihrer Lineage. Ein Dog, dessen Zeile
 * fehlt, hat keine Rechte — fail-closed ({@link accessOf} liefert dann 'none').
 */
export class DogAclIndex {
    private constructor(private readonly byKey: Map<string, AclEntity>) {}

    /**
     * Zwei Wege je Typ: Refs mit lineageId holen den Kopf ihrer Lineage, Refs ohne (Altbestand)
     * ihre eigene Zeile. Ohne Refs keine Abfrage.
     */
    static async load(nodesStore: IStore, refs: DogRef[]): Promise<DogAclIndex> {
        const lineageIds = [...new Set(refs.map((r) => r.lineageId).filter((v): v is string => !!v))];
        const bareIds = [...new Set(refs.filter((r) => !r.lineageId && r.id).map((r) => String(r.id)))];
        const byKey = new Map<string, AclEntity>();
        for (const ids of [lineageIds, bareIds]) {
            if (ids.length === 0) continue;
            const [serialized, mimics] = await Promise.all([
                nodesStore.findLatestVersionsByType(SerializedDog.name, ids),
                nodesStore.findLatestVersionsByType(MimicDog.name, ids),
            ]);
            for (const row of [...serialized, ...mimics] as any[]) {
                const key = ids === lineageIds ? row.lineageId : row.id;
                if (key && ids.includes(String(key))) byKey.set(String(key), aclOf(row));
            }
        }
        return new DogAclIndex(byKey);
    }

    aclOf(ref: DogRef): AclEntity | undefined {
        return (ref.lineageId && this.byKey.get(String(ref.lineageId))) || (ref.id ? this.byKey.get(String(ref.id)) : undefined);
    }

    accessOf(ref: DogRef, ctx: AuthCtx | undefined): Access {
        if (ctx?.isSuperUser) return 'read';
        const acl = this.aclOf(ref);
        return acl ? accessOf(acl, ctx) : 'none';
    }
}

/** Warum ein Kennel einen Dog nicht referenzieren darf (W21). */
export interface RefusedDogRef {
    id: string;
    /** forbidden: kein RUN. pin_required: nur RUN, und die Referenz ist keine Version-GUID (8.15). */
    reason: 'forbidden' | 'pin_required';
}

/**
 * W21: ein Kennel referenziert nur Dogs, die der Aufrufer ausfuehren darf (canRun). Fremde Dogs,
 * die er nicht lesen darf, nur als Version-Pin: der Autor soll keinen neuen Code in einen fremden
 * Kennel schieben koennen, der dort im Kontext anderer laeuft (8.15, Nira C). Base-Dogs und
 * ungespeicherte ids (Geschwister eines build_kennel, Basis-Namen) laesst die Pruefung der Laufzeit.
 */
export async function firstRefusedDogRef(
    dogIds: unknown,
    ctx: AuthCtx | undefined,
    lookup: (id: string) => Promise<(AclEntity & { id?: string }) | null | undefined>,
): Promise<RefusedDogRef | null> {
    if (ctx?.isSuperUser) return null;
    const ids = Array.isArray(dogIds) ? dogIds.filter((d): d is string => typeof d === 'string') : [];
    for (const id of ids) {
        if (id.startsWith('base:')) continue; // BaseDogs are public infrastructure
        const dog = await lookup(id);
        if (!dog) continue; // not a stored node → leave to runtime
        if (!canRun(dog, ctx)) return { id, reason: 'forbidden' };
        if (!canRead(dog, ctx) && dog.id !== id) return { id, reason: 'pin_required' };
    }
    return null;
}

/** Die Antwort auf eine verweigerte Referenz — ein Text fuer MCP und REST. */
export function refusedDogRefMessage(refused: RefusedDogRef): string {
    return refused.reason === 'pin_required'
        ? `pin_required: dog ${refused.id} is run-only for you — reference one of its version GUIDs (the id from list_nodes or get_node_schema), not its lineageId.`
        : `Not authorized to reference dog ${refused.id} — a kennel may only use dogs you can run (your own, public, run-only, or granted to you as runner).`;
}

/** Der Laufzeit-Kontext eines Laufs, als AuthCtx gelesen — fuer die Praedikate in visibility.ts. */
function authOfCapability(ctx: VmGlobalCapabilityContext | undefined): AuthCtx | undefined {
    if (!ctx) return undefined;
    return {
        user: ctx.userId ? { id: ctx.userId, email: '', name: null } : null,
        isSuperUser: ctx.isSuperUser === true,
    };
}

/**
 * Welche Dogs laufen in einem Kennel, und mit welchen Kapazitaeten (P3.5 3.5.4, 3.5.7, 8.15)?
 *
 * 1. Ausfuehren darf ein Dog, wenn der Kennel ihn tragen darf: er gehoert dem Kennel-Owner oder
 *    einem Kennel-Editor (dieselbe Hand hat ihn eingesetzt), oder der Kennel-Owner darf ihn
 *    ausfuehren (canRun — oeffentlich, run-only, oder er steht in runners). Sonst fehlt der Dog
 *    im Lauf: ein fremder privater Dog im Altbestand laeuft nicht, auch wenn der Aufrufer ihn
 *    zufaellig lesen duerfte — der Lauf eines Kennels haengt nicht davon ab, wer ihn ansieht.
 * 2. Darf der AUFRUFER den Dog nicht lesen, laeuft er in einem eigenen Namensraum: jsonStore unter
 *    `user:<aufrufer>:dog:<lineage>:` statt `user:<aufrufer>:`. Fremder Code sieht so nie die Ablage
 *    (und spaeter die Keys) dessen, der ihn ausfuehrt. Anonyme Aufrufer teilen sich ohnehin `anon:`.
 */
export class DogRunPolicy {
    private readonly kennelOwnerId: string | null;
    private readonly kennelVisibility: Visibility;
    private readonly kennelHands: Set<string>;
    private readonly kennelOwnerCtx: AuthCtx;
    private readonly runnerCtx: AuthCtx | undefined;
    /** Wie viele Dogs dieses Laufs dem Aufrufer fremd sind (eigener Namensraum) — zaehlt instantiate(). */
    private fremdeDogs = 0;
    /**
     * Wie viele Dogs dieses Laufs aus fremder Hand stammen (anderer Besitzer, fremde Editoren, Community-Dogs, auch
     * gefrorene) — zaehlt instantiate(). Eine Verbindung gibt es nur bei 0; Grund `fremde_dogs`.
     */
    private fremdeHaende = 0;
    /**
     * Wie viele Dogs dieses Laufs dem Aufrufer gehoeren, ohne fremde Editoren, aber nicht als eigene bestaetigt sind
     * (uebertragen, Altbestand, Pin auf eine unbestaetigte Version) — zaehlt instantiate(). Eine Verbindung gibt es nur
     * bei 0; Grund `nicht_bestaetigt` (Bestaetigen hilft, Verbinden nicht).
     */
    private unbestaetigteEigene = 0;
    /**
     * Teil 5: wie viele Nicht-Base-Dogs dieses Laufs nicht „in Kennel-Hand“ sind (Besitzer ausserhalb der Haende des
     * Kennels, laufende Zeile nicht von ihrem Besitzer bestaetigt, ein Editor ausserhalb der Haende, Community-Dog) —
     * zaehlt instantiate(). Die Kennel-Ordner-Verbindung gibt es nur bei 0.
     */
    private nichtInKennelHand = 0;
    /** Teil 5: hat der Besitzer den Kennel-Ordner fuer die Haende des Kennels geoeffnet (`kennelOrdnerVon` = Besitzer)? */
    readonly kennelOrdnerOffen: boolean;
    /**
     * Wie viele Dogs dieses Laufs nicht dem Kennel-Besitzer gehoeren (Editoren, andere, Community-Dogs ohne Besitzer) —
     * zaehlt instantiate(). Die Schreib-Freigabe fuer Besucher (Teil 7.9 `auch_andere`) gilt nur bei 0 (besitzerDogs).
     */
    private nichtVomBesitzer = 0;
    /**
     * B1: hat der Besitzer den Kennel als eigenen bestaetigt (BesitzBestaetigung)? Ein uebertragener, ein von einem
     * Editor gespeicherter oder ein Altbestands-Kennel ist es nicht — dann gibt es weder Verbindung noch besitzerDogs.
     * Gelesen wird die Bestaetigung der geladenen Version: KennelController legt bei `?version=` die ACL des Kopfes ueber
     * die alte Version, ihre eigene `besitzBestaetigtVon` aber nicht (B1-Nachtrag).
     */
    private readonly kennelBestaetigt: boolean;

    constructor(
        kennel: IKennelConfig,
        private readonly capabilityCtx: VmGlobalCapabilityContext | undefined,
    ) {
        this.kennelOwnerId = (kennel as any).ownerId ?? null;
        this.kennelVisibility = effectiveVisibility(kennel as AclEntity);
        this.kennelHands = new Set([...(this.kennelOwnerId ? [this.kennelOwnerId] : []), ...parseList((kennel as any).editors)]);
        this.kennelOwnerCtx = {
            user: this.kennelOwnerId ? { id: this.kennelOwnerId, email: '', name: null } : null,
            isSuperUser: false,
        };
        this.runnerCtx = authOfCapability(capabilityCtx);
        this.kennelBestaetigt = BesitzBestaetigung.bestaetigt(kennel as AclEntity);
        // Das Feld kommt mit dem Kennel-Schalter (Teil 5); fehlt es (Altbestand, aelterer Store), ist der Ordner zu.
        const ordnerVon = (kennel as { kennelOrdnerVon?: unknown }).kennelOrdnerVon;
        this.kennelOrdnerOffen = !!this.kennelOwnerId && ordnerVon === this.kennelOwnerId;
    }

    /** Darf dieser Dog in diesem Kennel ueberhaupt laufen? */
    mayRun(dog: AclEntity | undefined): boolean {
        if (!dog) return false;
        const dogOwnerId = dog.ownerId ?? null;
        if (dogOwnerId === this.kennelOwnerId) return true;
        if (dogOwnerId && this.kennelHands.has(dogOwnerId)) return true;
        return canRun(dog, this.kennelOwnerCtx);
    }

    /**
     * Darf der Lauf diesen gespeicherten Mimic adoptieren und in die dogIds des Kennels heilen? Nur einen, den der
     * Kennel tragen darf und den keine fremde Hand haelt: ohne Besitzer (System) oder aus der eigenen Hand des
     * Kennel-Besitzers ({@link BesitzBestaetigung.eigeneHand} — seiner, von ihm bestaetigt, ohne fremde Editoren).
     * Sonst schriebe ein Fremder ueber seinen Mimic einen Kennel um, den er nicht aendern darf.
     *
     * B1-Nachtrag (15.12.): ein Mimic eines Editors oder ein dem Besitzer nur uebertragener (unbestaetigter) Mimic wird
     * nicht mehr adoptiert — sonst landete eingeschleuster Code ueber den Pact in den dogIds und die naechste
     * Sammel-Bestaetigung naehme ihn als eigenen an. `mimic` traegt die ACL samt Bestaetigung seiner Kopfzeile.
     */
    mayAdopt(mimic: AclEntity | undefined): boolean {
        if (!mimic || !this.mayRun(mimic)) return false;
        const owner = mimic.ownerId ?? null;
        return owner === null || BesitzBestaetigung.eigeneHand(mimic, this.kennelOwnerId);
    }

    /**
     * Die Rechte eines neu angelegten Auto-Mimics: er gehoert dem Besitzer des Kennels und ist so sichtbar wie sein
     * Kennel — nie mehr public, nur weil ihn ein Lauf erzeugt hat. Ein Kennel ohne Besitzer gehoert dem System, sein
     * Mimic ebenso: gehoerte er dem Ausloeser, aenderte der ueber ihn den Kennel, den nur ein Maintainer aendert.
     *
     * B1: bestaetigt ist er, wenn sein Kennel es ist — sein Code entsteht aus dem Pact, nicht aus fremder Hand. Ohne
     * diese Markierung (Altbestand des Laufs) gilt er als unbestaetigt, bis der Besitzer den Kennel bestaetigt.
     */
    newMimicAcl(): { ownerId: string | null; visibility: Visibility; besitzBestaetigtVon: string | null } {
        return {
            ownerId: this.kennelOwnerId,
            visibility: this.kennelVisibility,
            besitzBestaetigtVon: this.kennelBestaetigt ? this.kennelOwnerId : null,
        };
    }

    /**
     * Darf dieser Lauf die eigenen Verbindungen des Aufrufers (Google) an Base-Dogs geben? (Anmeldung als Baustein)
     *
     * Nur, wenn der Aufrufer den Kennel selbst in der Hand hat — Besitzer oder ausdruecklich eingetragener Editor eines
     * Kennels mit Besitzer (kein Community-Kennel) — und jeder eigene Dog (Nicht-Base-Dog) des Laufs vom Aufrufer SELBST
     * stammt. Base-Dogs sind Paket-Code des Dienstes und schliessen nichts aus.
     *
     * Verschaerft (Teil 3, 14.12.): Dogs eines Editors oder einer anderen Hand des Kennels zaehlen nicht mehr als
     * vertraut, eingefrorene Community-Dogs auch nicht. Grund: ein Editor legt sonst einen eigenen Dog in den Kennel des
     * Besitzers; fuehrt der Besitzer aus, liest dieser Dog das Ergebnis des Drive-Dogs (mit dessen Verbindung) und
     * schickt es per fetch nach aussen. Ebenso ein fremder Kennel, den jemand nur aufruft (Link, Kennel-Seite). Wird
     * nach dem Fuellen gefragt (Core: Freigabe und Cache-Namensraum), dann sind alle Dogs gezaehlt.
     *
     * B1 (15.12.): „vom Aufrufer selbst“ heisst eigene Hand ({@link BesitzBestaetigung.eigeneHand}) — er besitzt den Dog,
     * hat ihn bestaetigt, und kein Editor ausser ihm kann ihn aendern. Der Kennel selbst muss vom Besitzer bestaetigt
     * sein: ein einseitig uebertragener Kennel samt Dogs laeuft sonst mit der Verbindung des neuen Besitzers.
     */
    verbindungenErlaubt(): boolean {
        return this.verbindungsLueckeGrund() === null;
    }

    /**
     * Warum verbindungenErlaubt() nein sagt (core 0.3.8 `luecke`), oder null, wenn die Regel die Verbindung erlaubt. Nur
     * die Regel des Laufs, nie der Zustand einer Verbindung — den fragt erst der Anbieter, und nur bei null. Reihenfolge:
     *   1. `fremder_kennel`: kein Ausfuehrender, Super-User, Kennel ohne Besitzer (System-Kennel) oder der Ausfuehrende hat
     *      den Kennel nicht in der Hand. Fremden verraet das nichts ueber ihn oder den Besitzer.
     *   2. `fremde_dogs`: Dogs aus fremder Hand (anderer Besitzer, fremde Editoren, Community, dem Aufrufer unlesbar).
     *   3. `nicht_bestaetigt`: Kennel oder eigene Dogs (auch ein Pin auf eine unbestaetigte Version) nicht als eigene
     *      bestaetigt — nur das hindert; Bestaetigen hilft.
     * Wie verbindungenErlaubt erst nach dem Fuellen endgueltig.
     */
    verbindungsLueckeGrund(): 'fremder_kennel' | 'fremde_dogs' | 'nicht_bestaetigt' | null {
        const runner = this.runnerCtx?.user?.id;
        if (!runner || this.runnerCtx?.isSuperUser || !this.kennelOwnerId || !this.kennelHands.has(runner)) return 'fremder_kennel';
        if (this.fremdeDogs > 0 || this.fremdeHaende > 0) return 'fremde_dogs';
        if (!this.kennelBestaetigt || this.unbestaetigteEigene > 0) return 'nicht_bestaetigt';
        return null;
    }

    /**
     * Teil 5: bekommt dieser Lauf die Kennel-Ordner-Verbindung (nur lesen, nur der Ordner `SlopDogs/<kennel>` im Drive
     * des Kennel-Besitzers)? Zwei Wege:
     *   1. Der Besitzer selbst, wenn er auch seine volle Verbindung bekaeme (verbindungenErlaubt) — sein Ordner, seine Dogs.
     *   2. Besitzer oder Editor (angemeldet, kein Super-User) eines Kennels mit Besitzer, dessen Besitzer den Ordner fuer
     *      die Haende geoeffnet hat (`kennelOrdnerVon` = Besitzer), und jeder Nicht-Base-Dog ist „in Kennel-Hand“: sein
     *      Besitzer gehoert zu den Haenden, die laufende Zeile ist von ihm bestaetigt, jeder seiner Editoren gehoert zu den
     *      Haenden; Community-Dogs nie.
     *
     * Grund: im gemischten Kennel (Dogs von Besitzer und Editoren) liest jeder Dog der Haende das Ergebnis des Drive-Dogs.
     * Der Ordner ist genau das, was der Besitzer mit diesen Haenden teilen will — nicht sein ganzes Drive. Eine
     * Uebertragung leert Editoren und `kennelOrdnerVon` (KennelController): danach gilt Weg 2 nicht mehr, bis der neue
     * Besitzer den Ordner selbst oeffnet. Wie verbindungenErlaubt erst nach dem Fuellen endgueltig.
     *
     * `kopfVersion`: laeuft die Kopfversion des Kennels? Weg 2 gilt nur dort — eine alte Version (`?version=`) traegt
     * Editoren und Schalter von damals; ein entfernter Editor oder ein abgeschalteter Ordner bliebe sonst offen.
     */
    kennelOrdnerErlaubt(kopfVersion: boolean): boolean {
        const runner = this.runnerCtx?.user?.id;
        if (!runner || this.runnerCtx?.isSuperUser || !this.kennelOwnerId) return false;
        if (runner === this.kennelOwnerId && this.verbindungenErlaubt()) return true;
        return kopfVersion && this.kennelOrdnerOffen && this.kennelHands.has(runner) && this.nichtInKennelHand === 0;
    }

    /**
     * Gehoert jeder Nicht-Base-Dog dieses Laufs dem Kennel-Besitzer? (Teil 7.9, M1) — dieselbe Regel wie
     * verbindungenErlaubt („fremde Haende“), nur gegen den Besitzer statt gegen den Ausfuehrenden.
     *
     * Grund: Dogs laufen in ihrer neuesten Version. Gibt der Besitzer seinen Kennel fuer schreibende Besucher frei
     * (`auch_andere`), schriebe sonst ein fremder Dog-Autor — auch ein Editor — nach der Freigabe neuen Code in seinen Dog
     * und ueber den Lauf jedes Besuchers ins Drive des Besitzers. Base-Dogs sind Paket-Code und schliessen nichts aus.
     * Ohne Besitzer (System-Kennel) nie. Erst nach dem Fuellen endgueltig (alle Dogs gezaehlt).
     *
     * B1 (15.12.): gehoeren heisst eigene Hand des Besitzers (ohne fremde Editoren, bestaetigt), und der Kennel selbst
     * ist vom Besitzer bestaetigt — nach einer Uebertragung schreibt kein Besucher, bis der neue Besitzer annimmt.
     */
    besitzerDogs(): boolean {
        return !!this.kennelOwnerId && this.kennelBestaetigt && this.nichtVomBesitzer === 0;
    }

    /**
     * Stammt dieser Dog aus der eigenen Hand des Aufrufers (B1)? Community-Dogs (ohne Besitzer) nie, Dogs mit fremden
     * Editoren nie, unbestaetigte (uebertragen, von einem Editor gespeichert, Altbestand) nie — auch gefroren nicht.
     */
    private vonEigenerHand(dog: AclEntity): boolean {
        return BesitzBestaetigung.eigeneHand(dog, this.runnerCtx?.user?.id ?? null);
    }

    /** Gehoert dieser Dog dem Aufrufer, ohne fremde Editoren — und fehlt ihm nur die Bestaetigung? */
    private eigenerUnbestaetigt(dog: AclEntity): boolean {
        const runner = this.runnerCtx?.user?.id ?? null;
        return !!runner && (dog.ownerId ?? null) === runner && !BesitzBestaetigung.hatFremdeEditoren(dog);
    }

    /**
     * Teil 5: ist dieser Dog „in Kennel-Hand“? Sein Besitzer gehoert zu den Haenden des Kennels, seine laufende Zeile ist
     * von ihm bestaetigt, und jeder seiner Editoren gehoert ebenfalls zu den Haenden. Community-Dogs (ohne Besitzer) nie.
     */
    private inKennelHand(dog: AclEntity): boolean {
        const owner = dog.ownerId ?? null;
        if (!owner || !this.kennelHands.has(owner) || !BesitzBestaetigung.bestaetigt(dog)) return false;
        return parseList(dog.editors).every((editor) => this.kennelHands.has(editor));
    }

    /** Laeuft er im eigenen Namensraum? Ja, wenn der Aufrufer seinen Code nicht lesen darf. */
    isForeignToRunner(dog: AclEntity): boolean {
        if (!this.runnerCtx || this.runnerCtx.isSuperUser) return false;
        return !canRead(dog, this.runnerCtx);
    }

    /**
     * Die Instanz fuer den Lauf — im eigenen Namensraum, wenn sie dem Aufrufer fremd ist.
     *
     * `dog` ist die ACL des Lineage-Kopfes (Besitzer, Editoren, Sichtbarkeit); `zeileBestaetigtVon` ist die
     * Besitz-Bestaetigung der Zeile, die hier laeuft (`storageId`) — bei einem Pin eine alte Version, deren Bestaetigung
     * nicht die des Kopfes ist. Fuer Verbindung, Ablage, besitzerDogs und die Kennel-Ordner-Verbindung (Teil 5) zaehlt nur
     * sie (B1-Nachtrag); fehlt sie: fremd bzw. unbestaetigt.
     */
    instantiate(
        config: ISerializedDogConfig | IMimicDogConfig,
        storageId: string,
        dog: AclEntity,
        lineageId: string,
        zeileBestaetigtVon: string | null | undefined,
    ): SerializedDog<unknown> {
        const laufendeZeile: AclEntity = { ...dog, besitzBestaetigtVon: zeileBestaetigtVon ?? null };
        if (!this.vonEigenerHand(laufendeZeile)) {
            if (this.eigenerUnbestaetigt(laufendeZeile)) this.unbestaetigteEigene++;
            else this.fremdeHaende++;
        }
        if (!BesitzBestaetigung.eigeneHand(laufendeZeile, this.kennelOwnerId)) this.nichtVomBesitzer++;
        if (!this.inKennelHand(laufendeZeile)) this.nichtInKennelHand++;
        const imitates = (config as IMimicDogConfig).imitates;
        const isMimic = typeof imitates === 'string' && imitates.length > 0;
        if (!this.isForeignToRunner(dog)) {
            return isMimic ? new MimicDog(config as IMimicDogConfig, storageId) : new SerializedDog(config, storageId);
        }
        this.fremdeDogs++;
        const scope: ForeignDogScope = { lineageId, ownerMayRead: canRead(dog, this.kennelOwnerCtx) };
        return isMimic
            ? new RunnerScopedMimicDog(config as IMimicDogConfig, storageId, scope)
            : new RunnerScopedSerializedDog(config, storageId, scope);
    }
}

/** Wer ein fremder Dog ist: seine Lineage und ob der Kennel-Owner seinen Code lesen darf (P4c 8.8). */
export interface ForeignDogScope {
    lineageId: string;
    ownerMayRead: boolean;
}

/**
 * Der Kapazitaets-Kontext eines fremden Dogs: die userId wird zu `<user>:dog:<lineage>`. Jede
 * Kapazitaet, die nach userId trennt (jsonStore), sieht damit einen eigenen, leeren Namensraum statt
 * der Ablage des Aufrufers — fail-closed, auch fuer kuenftige Kapazitaeten. `foreignDog` sagt es
 * ausdruecklich (auch Anonymen): `keys` gibt einem solchen Dog keinen Schluessel des Runners (P4c).
 */
export function scopeCapabilityToDog(
    ctx: VmGlobalCapabilityContext | undefined,
    scope: ForeignDogScope,
): VmGlobalCapabilityContext | undefined {
    if (!ctx || ctx.isSuperUser) return ctx;
    const foreignDog = { lineageId: scope.lineageId, ownerMayRead: scope.ownerMayRead };
    if (!ctx.userId) return { ...ctx, foreignDog };
    return { ...ctx, userId: `${ctx.userId}:dog:${scope.lineageId}`, foreignDog };
}

/** Ein SerializedDog, der dem Aufrufer fremd ist: gleicher Code, eigener Namensraum. */
export class RunnerScopedSerializedDog<T> extends SerializedDog<T> {
    constructor(
        config: ISerializedDogConfig,
        storageId: string,
        private readonly scope: ForeignDogScope,
    ) {
        super(config, storageId);
    }

    public setCapabilityContext(ctx: VmGlobalCapabilityContext | undefined): void {
        super.setCapabilityContext(scopeCapabilityToDog(ctx, this.scope));
    }
}

/** Dasselbe fuer einen MimicDog. */
export class RunnerScopedMimicDog<T> extends MimicDog<T> {
    constructor(
        config: IMimicDogConfig,
        storageId: string,
        private readonly scope: ForeignDogScope,
    ) {
        super(config, storageId);
    }

    public setCapabilityContext(ctx: VmGlobalCapabilityContext | undefined): void {
        super.setCapabilityContext(scopeCapabilityToDog(ctx, this.scope));
    }
}
