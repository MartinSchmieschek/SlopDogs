// Die Freigabe-Tabelle im Kennel-Lauf (Teil 7, core `IFreigabenAnbieter`): ein Base-Dog fragt `kontext.freigabe(id)`.
//
// Geantwortet wird nur Dog-Klassen aus einem Paket, das ein registriertes Plugin stellt (BaseDogPacks.packageOf der
// Klasse, die der Core mitgibt) — jede andere Klasse (fremdes Paket, Nachbau, Sandbox-Dog) bekommt null und erfaehrt so
// nicht einmal, ob es die ID gibt. Die Zeile geht als LaufFreigabe hinaus (Drive-ID nur fuer den Dog, nie in Ausgaben).
// Nach dem Lauf (`laufEnde`) antwortet der Anbieter nicht mehr. Den Besitzer jeder herausgegebenen Freigabe meldet er dem
// Lauf (`beiFreigabe`, Teil 8 Punkt 4): /k/ zaehlt den Abruf dann gegen dessen Besucher-Grenzen.
import type { LaufFreigabe } from '@martinschmieschek/slopdogs-core';
import type { DriveDateiAnfrageAnAnbieter, FreigabeAnfrageAnAnbieter, IFreigabenAnbieter } from '@martinschmieschek/slopdogs-core/runtime';
import type { FreigabenLaufKontext } from '../../api/routes/KennelRunHandler';
import type { PaketVon, PluginRegistry } from './PluginRegistry';

export class PluginFreigabenAnbieter implements IFreigabenAnbieter {
    constructor(
        private readonly registry: PluginRegistry,
        private readonly paketVon: PaketVon,
        private readonly laufEnde: AbortSignal,
        private readonly beiFreigabe: (besitzerId: string) => void = () => undefined,
    ) {}

    /** Die Andockstelle fuer KennelRunHandler.useLaufErweiterungen: je Lauf ein Anbieter, ohne Plugins keiner. */
    static erweiterung(
        registry: PluginRegistry,
        paketVon: PaketVon,
    ): ((ctx: FreigabenLaufKontext) => IFreigabenAnbieter | null) | undefined {
        if (registry.eintraege.length === 0 || !registry.host) return undefined;
        return (ctx) => new PluginFreigabenAnbieter(registry, paketVon, ctx.laufEnde, ctx.beiFreigabe);
    }

    async freigabe(anfrage: FreigabeAnfrageAnAnbieter): Promise<LaufFreigabe | null> {
        if (this.laufEnde.aborted) return null;
        const freigaben = this.registry.host?.freigaben;
        if (!freigaben || typeof anfrage?.publicId !== 'string') return null;
        if (!this.registry.stelltPaket(this.paketVon(anfrage.klasse)?.name)) return null;
        const zeile = await freigaben.finde(anfrage.publicId);
        if (!zeile || this.laufEnde.aborted) return null;
        this.beiFreigabe(zeile.ownerId);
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

    /**
     * Teil 8 (Nira): ein Plugin-Dog liefert eine Drive-Datei ueber ihre ID aus (`/k/datei?link=`). Steht sie in der
     * Freigabe-Tabelle, meldet der Anbieter ihre Besitzer dem Lauf (`beiFreigabe`) — der Abruf zaehlt dann gegen deren
     * Grenzen (der Besitzer selbst nie; zwei Besitzer: 409 `besitzer_unklar`). Andere Klassen: nichts. Der Dog erfaehrt
     * nichts.
     */
    async driveDatei(anfrage: DriveDateiAnfrageAnAnbieter): Promise<void> {
        if (this.laufEnde.aborted || typeof anfrage?.driveFileId !== 'string') return;
        const freigaben = this.registry.host?.freigaben as (IPluginFreigabenMitDrive | undefined) | null;
        if (!freigaben || typeof freigaben.besitzerVonDrive !== 'function') return;
        if (!this.registry.stelltPaket(this.paketVon(anfrage.klasse)?.name)) return;
        const besitzer = await freigaben.besitzerVonDrive(anfrage.driveFileId);
        if (this.laufEnde.aborted) return;
        for (const id of besitzer) this.beiFreigabe(id);
    }
}

/** Die Freigabe-Tabelle des Servers (DateiFreigaben) kann zusaetzlich nach Drive-ID suchen. */
interface IPluginFreigabenMitDrive {
    besitzerVonDrive?(driveFileId: string): Promise<string[]>;
}
