// KennelAusgabeMerker — haelt die zuletzt beobachtete Art der Lead-Ausgabe je Kennel-Lineage in KennelKopf fest, ohne einen
// Schreibzugriff je Lauf: geschrieben wird nur, wenn die Art von der gespeicherten abweicht, und je Lineage hoechstens einmal
// in MINDESTABSTAND_MS.
//
// Im Prozess merkt er sich je Lineage die gespeicherte Art, befristet (GUELTIG_MS): solange sie gilt und gleich bleibt,
// kostet ein Lauf (auch ein Cache-Treffer) keine Abfrage. Ist sie abgelaufen oder unbekannt, liest er die gespeicherte Art und
// schreibt nur bei Abweichung. Die Frist faengt ab, dass eine zweite Instanz (Deploy-Ueberlapp) die Spalte inzwischen anders
// gesetzt hat oder der Kopf neu angelegt wurde. Innerhalb des Mindestabstands nach einem Schreiben bleibt eine abweichende Art
// unbeachtet (die Merkung bleibt der gespeicherte Stand); erst eine Beobachtung danach schreibt. Nach einem Fehler ruht die
// Lineage STOERUNG_MS lang (Negativ-Merkung), damit eine langsame oder gesperrte Datenbank nicht je Lauf erneut gefragt wird.
// Je Lineage laeuft hoechstens ein Abgleich; Gleichzeitige warten darauf und treffen danach die Merkung.
import type { IKennelKopfStore } from '../store/IKennelKopfStore';
import type { KennelAusgabeArt } from './KennelAusgabe';

type AusgabeStore = Pick<IKennelKopfStore, 'findKennelHeads' | 'setzeKennelAusgabe'>;

interface Merkung {
    /** Die gespeicherte Art — null: Negativ-Merkung nach einem Fehler. */
    art: KennelAusgabeArt | null;
    bis: number;
    /** Vor diesem Zeitpunkt schreibt diese Lineage nicht erneut (Mindestabstand nach dem letzten Schreiben). */
    schreibenAb: number;
}

export class KennelAusgabeMerker {
    static readonly GUELTIG_MS = 10 * 60_000;
    static readonly MINDESTABSTAND_MS = 60_000;
    static readonly STOERUNG_MS = 30_000;
    /** Obergrenze der Merkungen — darueber faellt die aelteste heraus (sie kostet dann nur eine Abfrage). */
    static readonly MAX_MERKUNGEN = 5_000;

    private readonly merkungen = new Map<string, Merkung>();
    private readonly laufend = new Map<string, Promise<void>>();

    constructor(
        private readonly store: AusgabeStore,
        private readonly jetzt: () => number = Date.now,
    ) {}

    /** Ein erfolgreicher Standard-Lauf dieser Lineage lieferte diese Art. Wirft nie; ein Fehler wird geloggt. */
    async beobachte(lineageId: string, art: KennelAusgabeArt): Promise<void> {
        const merkung = this.gueltig(lineageId);
        if (merkung && (merkung.art === null || merkung.art === art || merkung.schreibenAb > this.jetzt())) return;
        const laufend = this.laufend.get(lineageId);
        if (laufend) {
            await laufend;
            return this.beobachte(lineageId, art);
        }
        const abgleich = this.gleicheAb(lineageId, art, merkung).finally(() => this.laufend.delete(lineageId));
        this.laufend.set(lineageId, abgleich);
        await abgleich;
    }

    /** Wartet, bis kein Abgleich mehr laeuft (Tests, Herunterfahren). */
    async ruhe(): Promise<void> {
        while (this.laufend.size > 0) await Promise.allSettled([...this.laufend.values()]);
    }

    /** Vergisst alle Merkungen — wie ein Neustart des Prozesses. */
    vergiss(): void {
        this.merkungen.clear();
    }

    private async gleicheAb(lineageId: string, art: KennelAusgabeArt, merkung: Merkung | undefined): Promise<void> {
        try {
            // Eine gueltige, andere Merkung ist der gespeicherte Stand — dann ohne Lesen schreiben.
            const gespeichert = merkung ? merkung.art : await this.gespeichert(lineageId);
            if (gespeichert === undefined) return;
            if (gespeichert === art) {
                this.merke(lineageId, { art, schreibenAb: merkung?.schreibenAb ?? 0 });
                return;
            }
            await this.store.setzeKennelAusgabe(lineageId, art, new Date(this.jetzt()));
            this.merke(lineageId, { art, schreibenAb: this.jetzt() + KennelAusgabeMerker.MINDESTABSTAND_MS });
        } catch (err) {
            this.merke(lineageId, { art: null, schreibenAb: merkung?.schreibenAb ?? 0 }, KennelAusgabeMerker.STOERUNG_MS);
            console.warn(`[KennelAusgabe] ${lineageId}: Art nicht festgehalten — ${(err as Error)?.message ?? err}`);
        }
    }

    /** Die gespeicherte Art (null = noch keine), undefined ohne Kopfzeile. */
    private async gespeichert(lineageId: string): Promise<KennelAusgabeArt | null | undefined> {
        const [kopf] = await this.store.findKennelHeads([lineageId]);
        return kopf ? (kopf.ausgabe ?? null) : undefined;
    }

    private gueltig(lineageId: string): Merkung | undefined {
        const merkung = this.merkungen.get(lineageId);
        return merkung && merkung.bis > this.jetzt() ? merkung : undefined;
    }

    private merke(lineageId: string, merkung: Omit<Merkung, 'bis'>, dauerMs = KennelAusgabeMerker.GUELTIG_MS): void {
        this.merkungen.delete(lineageId);
        if (this.merkungen.size >= KennelAusgabeMerker.MAX_MERKUNGEN) {
            const aelteste = this.merkungen.keys().next().value;
            if (aelteste !== undefined) this.merkungen.delete(aelteste);
        }
        this.merkungen.set(lineageId, { ...merkung, bis: this.jetzt() + dauerMs });
    }
}
