// Die Freigabe-Tabelle im Kennel-Lauf (Teil 7, core `IFreigabenAnbieter`): ein Base-Dog fragt `kontext.freigabe(id)`.
//
// Geantwortet wird nur Dog-Klassen aus einem Paket, das ein registriertes Plugin stellt (BaseDogPacks.packageOf der
// Klasse, die der Core mitgibt) — jede andere Klasse (fremdes Paket, Nachbau, Sandbox-Dog) bekommt null und erfaehrt so
// nicht einmal, ob es die ID gibt. Die Zeile geht als LaufFreigabe hinaus (Drive-ID nur fuer den Dog, nie in Ausgaben).
// Nach dem Lauf (`laufEnde`) antwortet der Anbieter nicht mehr.
import type { LaufFreigabe } from '@martinschmieschek/slopdogs-core';
import type { FreigabeAnfrageAnAnbieter, IFreigabenAnbieter } from '@martinschmieschek/slopdogs-core/runtime';
import type { FreigabenLaufKontext } from '../../api/routes/KennelRunHandler';
import type { PaketVon, PluginRegistry } from './PluginRegistry';

export class PluginFreigabenAnbieter implements IFreigabenAnbieter {
    constructor(
        private readonly registry: PluginRegistry,
        private readonly paketVon: PaketVon,
        private readonly laufEnde: AbortSignal,
    ) {}

    /** Die Andockstelle fuer KennelRunHandler.useLaufErweiterungen: je Lauf ein Anbieter, ohne Plugins keiner. */
    static erweiterung(
        registry: PluginRegistry,
        paketVon: PaketVon,
    ): ((ctx: FreigabenLaufKontext) => IFreigabenAnbieter | null) | undefined {
        if (registry.eintraege.length === 0 || !registry.host) return undefined;
        return (ctx) => new PluginFreigabenAnbieter(registry, paketVon, ctx.laufEnde);
    }

    async freigabe(anfrage: FreigabeAnfrageAnAnbieter): Promise<LaufFreigabe | null> {
        if (this.laufEnde.aborted) return null;
        const freigaben = this.registry.host?.freigaben;
        if (!freigaben || typeof anfrage?.publicId !== 'string') return null;
        if (!this.registry.stelltPaket(this.paketVon(anfrage.klasse)?.name)) return null;
        const zeile = await freigaben.finde(anfrage.publicId);
        if (!zeile || this.laufEnde.aborted) return null;
        return Object.freeze({
            publicId: zeile.publicId,
            besitzerId: zeile.ownerId,
            driveFileId: zeile.driveFileId,
            name: zeile.name,
            mimeType: zeile.mimeType,
            groesse: zeile.size,
            oeffentlich: zeile.driveOeffentlich === true,
        });
    }
}
