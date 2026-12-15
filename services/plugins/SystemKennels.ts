// System-Kennels der Plugins (Teil 7.8): ein Plugin nennt einen Kennel (z. B. `datei` mit dem Lead
// `base:DriveDateiAusgabeRetriever`), den der Server beim Start OHNE Besitzer anlegt (system_owned wie die Seeds: aendern
// nur Maintainer). Angelegt wird nur, wenn er fehlt und alle seine Base-Dogs in der Config stehen. Gibt es schon einen
// Kennel dieser ID MIT Besitzer, bleibt er unangetastet — dann zeigt auch der Kurzweg nicht dorthin (404), damit niemand
// eine Plugin-Adresse mit einem eigenen Kennel gleichen Namens besetzt (Kennel-Squatting). Seit M2 (Teil 7) legt niemand
// ausser dem Seed einen Kennel mit einer solchen ID an (KennelController.reserviereSystemIds); ein Altbestand von vorher
// ist eine Stoerung: laut im Log (console.error mit Handlungsanweisung), `fremde` nennt ihn fuer /api/health, und
// /k/<id> liefert den fremden Kennel nicht aus (KennelRunHandler.gesperrterSystemKennel).
//
// `istSystemKennel` beantwortet die Frage fuer den Kurzweg: es gibt den Kennel, und er hat keinen Besitzer. Die Antwort
// wird kurz gemerkt (eine Abfrage je Kennel und Minute), auch ein Nein.
import type { PluginSystemKennel } from '@martinschmieschek/slopdogs-core';
import type { IKennelConfig } from '@martinschmieschek/slopdogs-core/runtime';
import type { IStore } from '../../store/IStore';
import { saveKennelSeed } from '../../seed-data/seed-helpers';

/** Den Kopf eines Kennels lesen (KennelController.getById), schmal. */
export type KennelKopfLeser = (kennelId: string) => Promise<(Pick<IKennelConfig, 'id'> & { lineageId?: string; ownerId?: unknown }) | null>;

export type SystemKennelAusgang = 'angelegt' | 'vorhanden' | 'fremd' | 'fehlende_dogs' | 'fehler';

export class SystemKennels {
    /** So lange gilt eine Antwort von `istSystemKennel`. */
    static readonly MERKEN_MS = 60_000;
    private readonly gemerkt = new Map<string, { ja: boolean; bis: number }>();
    /** System-Kennel-IDs, unter denen beim Start ein Kennel MIT Besitzer lag (Stoerung, bis ein Maintainer klaert). */
    private readonly fremdBelegt = new Set<string>();

    constructor(
        private readonly kennelsStore: IStore,
        private readonly kopf: KennelKopfLeser,
        private readonly optionen: {
            now?: () => number;
            warn?: (text: string) => void;
            /** Eine Stoerung, die ein Maintainer klaeren muss (Default: console.error). */
            stoerung?: (text: string) => void;
        } = {},
    ) {}

    /** Die System-Kennel-IDs, die beim Start fremd belegt waren — `/api/health` meldet sie als gestoert. */
    get fremde(): string[] {
        return [...this.fremdBelegt];
    }

    private get now(): number {
        return (this.optionen.now ?? Date.now)();
    }

    private warn(text: string): void {
        (this.optionen.warn ?? ((t: string) => console.warn(t)))(text);
    }

    /** Legt den Kennel ohne Besitzer an, wenn er fehlt und alle Base-Dogs da sind. Wirft nie. */
    async sorge(kennel: PluginSystemKennel, baseDogNamen: ReadonlySet<string>): Promise<SystemKennelAusgang> {
        const fehlt = kennel.dogIds.filter((d) => !d.startsWith('base:') || !baseDogNamen.has(d.slice('base:'.length)));
        if (fehlt.length > 0) {
            this.warn(`[plugins] System-Kennel ${kennel.id}: ${fehlt.join(', ')} nicht in der Config — nicht angelegt`);
            return 'fehlende_dogs';
        }
        try {
            const vorhanden = await this.lies(kennel.id);
            if (vorhanden) {
                if (vorhanden.besitzer) {
                    this.fremdBelegt.add(kennel.id);
                    (this.optionen.stoerung ?? ((t: string) => console.error(t)))(
                        `[plugins] Stoerung: der System-Kennel ${kennel.id} ist belegt — ein Kennel dieser ID gehoert dem Nutzer ${vorhanden.besitzer}. ` +
                            `Die Adressen des Plugins (/k/${kennel.id}, Kurzweg) liefern bis zur Klaerung nichts aus (503 bzw. 404); /api/health meldet ` +
                            `stoerungen.systemKennelFremd. Maintainer: den Kennel unter neuer ID sichern (Export, Import mit anderer ID) und den ` +
                            `Besitzer informieren, dann den Kennel ${kennel.id} loeschen und den Server neu starten — der Start legt den System-Kennel an.`,
                    );
                    return 'fremd';
                }
                return 'vorhanden';
            }
            await saveKennelSeed(this.kennelsStore, kennel.id, {
                name: kennel.name,
                description: kennel.beschreibung,
                dogIds: [...kennel.dogIds],
            });
            this.gemerkt.delete(kennel.id);
            console.log(`[plugins] System-Kennel ${kennel.id} angelegt (ohne Besitzer)`);
            return 'angelegt';
        } catch (err) {
            this.warn(`[plugins] System-Kennel ${kennel.id}: Anlegen scheiterte (${(err as Error)?.name ?? 'Fehler'})`);
            return 'fehler';
        }
    }

    /** Gibt es den Kennel, und gehoert er niemandem (system_owned)? Gemerkt fuer MERKEN_MS. Ein Lesefehler zaehlt als nein. */
    async istSystemKennel(kennelId: string): Promise<boolean> {
        const jetzt = this.now;
        const merk = this.gemerkt.get(kennelId);
        if (merk && merk.bis > jetzt) return merk.ja;
        let ja = false;
        try {
            const k = await this.lies(kennelId);
            ja = !!k && !k.besitzer;
        } catch {
            ja = false;
        }
        if (this.gemerkt.size > 100) this.gemerkt.clear();
        this.gemerkt.set(kennelId, { ja, bis: jetzt + SystemKennels.MERKEN_MS });
        return ja;
    }

    /** Vergisst die gemerkten Antworten (Tests, nach einem Anlegen). */
    vergiss(): void {
        this.gemerkt.clear();
    }

    private async lies(kennelId: string): Promise<{ besitzer: string | null } | null> {
        const k = await this.kopf(kennelId);
        if (!k) return null;
        // Nur die Lineage selbst — nie eine Version, deren GUID zufaellig so heisst.
        const lineage = typeof k.lineageId === 'string' && k.lineageId ? k.lineageId : String(k.id ?? '');
        if (lineage !== kennelId) return null;
        const owner = k.ownerId;
        return { besitzer: typeof owner === 'string' && owner.length > 0 ? owner : null };
    }
}
