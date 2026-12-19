// ProjektRollen — wer in einem Projekt was ist, je Aufruf gerechnet (nichts gespeichert, Memo nur in der Instanz).
//
// Regeln (SPEC 2 und 3):
// - Eine Bindung lebt, wenn der Kennel (Kopfversion) existiert, sein Geburtsstempel noch der vom Binden ist, er einen
//   Besitzer hat und der Binder ihn heute noch in der Hand hat (canMutate ohne Super-User-Sonderweg). Eingefroren zaehlt
//   dabei nicht: ein eingefrorener Kennel bleibt gebunden und lesbar, das Schreiben lehnt ProjektRegeln (`eingefroren`) ab.
// - aclRolle(U, K): Besitzer oder Editor des Kennels → editor; liest angemeldet → leser; liest anonym → anonym;
//   darf nur ausfuehren (run-only, runners) → anonym ohne Lesen (`darfLesen = false`, nur Einwerfen); sonst keine.
// - Projektrolle(U): besitzer = Projekt-Besitzer; sonst das Maximum ueber die lebenden Bindungen des Projekt-Besitzers
//   (voll/gemini/lesen; lesen hoechstens leser) von aclRolle(U); Bindungen anderer Binder zaehlen nie (keine
//   Selbststuetzung); anonym zaehlt nicht. Ergebnis besitzer | editor | leser | keine.
// - Rolle ueber eine Bindung B: der Projekt-Besitzer ueber eine Bindung, die er selbst gesetzt hat, mit Lesen am
//   Kennel → besitzer; sonst min(aclRolle(U, K), Rolle des Binders) — auch fuer den Projekt-Besitzer ueber eine
//   Bindung eines Editors (sonst handelte er unter P3 mit der Besitzerrolle, wo der Kennel und seine Dogs dem Editor
//   gehoeren). Rolle des Binders = besitzer, wenn er der Projekt-Besitzer ist, sonst seine Projektrolle.
// Super-User bekommen keine Sonderrolle: jedes Praedikat laeuft mit `isSuperUser: false`.

import type { ProjektZugangZeile } from '../../config/projekte/IProjektStore';
import type { AuthCtx } from '../../mcp/auth/middleware';
import { canMutate, canRead, canRun, isCommunityOwned, parseList, type AclEntity, type Visibility } from '../../mcp/auth/visibility';
import { ProjektRang, type ProjektRolleOderKeine } from './projektTypen';

/** Der Kopf eines Kennels, soweit die Rollen ihn brauchen. */
export interface ProjektKennelAcl {
    readonly lineageId: string;
    readonly name: string | null;
    readonly ownerId: string | null;
    readonly editors: readonly string[];
    readonly viewers: readonly string[];
    readonly runners: readonly string[];
    readonly visibility: Visibility | string | null;
    readonly frozen: boolean;
    readonly besitzBestaetigtVon: string | null;
    readonly besucherSchreibenVon: string | null;
    /**
     * Die Dogs der Kopfversion (fuer die Bindungspruefung „ProjektDog im Kennel“). Fehlt es (eine Welt ohne Dogs, z. B. in
     * Tests), prueft der Dienst nicht — die echte ProjektKennelWelt setzt es immer.
     */
    readonly dogIds?: readonly string[];
    /**
     * Die ACL-Spalten des Kopfes (aclOf) — die eine Quelle fuer alle Rechte (Besitzer, Editoren, canRead/canRun/canMutate);
     * die Felder oben sind nur Anzeige. Fehlt `lineageId`, ergaenzen die Rollen sie (Landing-Sperre).
     */
    readonly acl: AclEntity;
}

/** Die Kennel-Welt, wie der Dienst sie den Rollen gibt. */
export interface ProjektKennelAuskunft {
    /** Kopfversion der Lineage; null = es gibt den Kennel nicht; ein Lesefehler wirft (nie als tot werten, Nira F1). */
    kopf(lineageId: string): Promise<ProjektKennelAcl | null>;
    /** Der aktuelle Geburtsstempel (KennelGeburt) oder null. */
    geburt(lineageId: string): Promise<string | null>;
}

export type ProjektTotGrund = 'kennel_fehlt' | 'neu_angelegt' | 'binder_ohne_recht';

export type ProjektBindungLebt =
    { readonly lebt: true; readonly kennel: ProjektKennelAcl } | { readonly lebt: false; readonly grund: ProjektTotGrund };

/** Eine Rolle am Kennel oder im Lauf; `darfLesen` = canRead (run-only darf nur einwerfen). */
export interface ProjektRolleMitLesen {
    readonly rolle: ProjektRolleOderKeine;
    readonly darfLesen: boolean;
}

/** Projektrolle eines Nutzers — anonym gibt es im Projekt nicht. */
export type ProjektNutzerRolle = 'besitzer' | 'editor' | 'leser' | 'keine';

/** Die Bindungsarten, aus denen die Projektrolle kommt (nur die des Projekt-Besitzers). */
const ROLLEN_ARTEN: ReadonlySet<string> = new Set(['voll', 'gemini', 'lesen']);

export class ProjektRollen {
    private readonly lebtMemo = new Map<string, Promise<ProjektBindungLebt>>();
    private readonly projektRolleMemo = new Map<string, Promise<ProjektNutzerRolle>>();

    /**
     * @param besitzerId Projekt-Besitzer (ProjektKopf.besitzerId)
     * @param zugaenge   alle Bindungen des Projekts (eine Abfrage je Aufruf)
     */
    constructor(
        private readonly auskunft: ProjektKennelAuskunft,
        private readonly besitzerId: string,
        private readonly zugaenge: readonly ProjektZugangZeile[],
    ) {}

    /** Lebt die Bindung heute? Je Kennel einmal gefragt (Memo der Instanz). */
    lebt(zugang: ProjektZugangZeile): Promise<ProjektBindungLebt> {
        const schluessel = `${zugang.kennelId}\u0000${zugang.geburt}\u0000${zugang.gebundenVon}`;
        let ergebnis = this.lebtMemo.get(schluessel);
        if (!ergebnis) {
            ergebnis = this.pruefeLebt(zugang);
            this.lebtMemo.set(schluessel, ergebnis);
        }
        return ergebnis;
    }

    /** Die Rolle eines Nutzers (oder anonym: null) aus der ACL eines Kennels. */
    static aclRolle(nutzerId: string | null, kennel: ProjektKennelAcl): ProjektRolleMitLesen {
        const ctx = ProjektRollen.ctx(nutzerId);
        const liest = canRead(kennel.acl, ctx);
        if (nutzerId !== null && (kennel.acl.ownerId === nutzerId || parseList(kennel.acl.editors).includes(nutzerId))) {
            return { rolle: 'editor', darfLesen: liest };
        }
        if (liest) return { rolle: nutzerId === null ? 'anonym' : 'leser', darfLesen: true };
        if (canRun(kennel.acl, ctx)) return { rolle: 'anonym', darfLesen: false };
        return { rolle: 'keine', darfLesen: false };
    }

    /** Projektrolle eines Nutzers (fuer Binden und als Obergrenze der Bindungen, die er gesetzt hat). */
    projektRolle(nutzerId: string | null): Promise<ProjektNutzerRolle> {
        if (nutzerId === null) return Promise.resolve('keine');
        let ergebnis = this.projektRolleMemo.get(nutzerId);
        if (!ergebnis) {
            ergebnis = this.rechneProjektRolle(nutzerId);
            this.projektRolleMemo.set(nutzerId, ergebnis);
        }
        return ergebnis;
    }

    /** Die Rolle eines Aufrufers (null = anonym) in einem Lauf ueber diese Bindung. Tote Bindung → keine. */
    async rolleUeber(zugang: ProjektZugangZeile, nutzerId: string | null): Promise<ProjektRolleMitLesen> {
        const stand = await this.lebt(zugang);
        if (!stand.lebt) return { rolle: 'keine', darfLesen: false };
        const kennel = stand.kennel;
        // Besitzer nur ueber eine Bindung, die er selbst gesetzt hat, an einem Kennel, der ihm gehoert. Sonst gilt auch fuer
        // ihn min(ACL, Rolle des Binders) — die ACL gibt hoechstens editor (Nira F5: fremde Dogs im fremden Kennel duerfen
        // seinen Aufruf nicht mit Besitzerrechten umformen).
        const eigeneBindung = zugang.gebundenVon === this.besitzerId;
        if (
            nutzerId !== null &&
            nutzerId === this.besitzerId &&
            eigeneBindung &&
            kennel.acl.ownerId === nutzerId &&
            canRead(kennel.acl, ProjektRollen.ctx(nutzerId))
        ) {
            return { rolle: 'besitzer', darfLesen: true };
        }
        const acl = ProjektRollen.aclRolle(nutzerId, kennel);
        const binder: ProjektRolleOderKeine = eigeneBindung ? 'besitzer' : await this.projektRolle(zugang.gebundenVon);
        const rolle = ProjektRang.min(acl.rolle, binder);
        return { rolle, darfLesen: acl.darfLesen && rolle !== 'keine' };
    }

    private async pruefeLebt(zugang: ProjektZugangZeile): Promise<ProjektBindungLebt> {
        const kennel = await this.auskunft.kopf(zugang.kennelId);
        if (!kennel) return { lebt: false, grund: 'kennel_fehlt' };
        const stempel = await this.auskunft.geburt(zugang.kennelId);
        if (stempel === null || stempel !== zugang.geburt) return { lebt: false, grund: 'neu_angelegt' };
        if (isCommunityOwned(kennel.acl)) return { lebt: false, grund: 'binder_ohne_recht' };
        // Eingefroren macht die Bindung nicht tot (s. Kopf): die Hand des Binders ohne die Sperre pruefen.
        const ohneSperre: AclEntity = { ...kennel.acl, lineageId: kennel.acl.lineageId ?? kennel.lineageId, frozen: false };
        if (!canMutate(ohneSperre, ProjektRollen.ctx(zugang.gebundenVon))) return { lebt: false, grund: 'binder_ohne_recht' };
        return { lebt: true, kennel };
    }

    private async rechneProjektRolle(nutzerId: string): Promise<ProjektNutzerRolle> {
        if (nutzerId === this.besitzerId) return 'besitzer';
        let beste: ProjektRolleOderKeine = 'keine';
        for (const zugang of this.zugaenge) {
            if (zugang.gebundenVon !== this.besitzerId || !ROLLEN_ARTEN.has(zugang.art)) continue;
            // Ein unlesbarer Kennel traegt keine Rolle bei (fail-closed), laesst die Rechnung aber nicht scheitern.
            const stand = await this.lebt(zugang).catch(() => null);
            if (!stand?.lebt) continue;
            let rolle = ProjektRollen.aclRolle(nutzerId, stand.kennel).rolle;
            if (zugang.art === 'lesen') rolle = ProjektRang.min(rolle, 'leser');
            if (rolle === 'anonym') continue; // anonym ist keine Projektrolle
            beste = ProjektRang.max(beste, rolle);
            if (beste === 'editor') break; // mehr gibt es ueber Bindungen nicht
        }
        return beste as ProjektNutzerRolle;
    }

    /** Ein Aufrufer ohne Super-User-Sonderweg (und ohne Mail: Maintainer-Rechte zaehlen fuer Projekte nicht). */
    private static ctx(nutzerId: string | null): AuthCtx {
        return { user: nutzerId === null ? null : { id: nutzerId, email: '', name: null }, isSuperUser: false };
    }
}
