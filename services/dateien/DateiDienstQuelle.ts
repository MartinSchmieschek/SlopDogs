// Woher der Server den Datei-Dienst nimmt: aus den Base-Dogs der App-Config, nie per Import.
//
// Grundsatz: die Config (config/default.config.ts, SLOPDOGS_CONFIG, Listen in config/dogs/*.ts) bestimmt, welche
// Base-Dogs drin sind. Ein Paket, das die Config nicht laedt, laedt der Server auch sonst nicht. dogs-drive stellt
// seinen Dienst deshalb an der Dog-Klasse bereit (`DriveDateienRetriever.dateiDienst`); fehlt der Dog, gibt es keine
// Dateifunktion (/api/dateien, /f/, MCP `dateien_*`, Files-Tab), und der Rest laeuft unveraendert.
import type { DriveDateiDienst } from '@martinschmieschek/slopdogs-dogs-drive';

export class DateiDienstQuelle {
    /** Die Version der Form, die dieser Server versteht. */
    static readonly VERSION = 1;

    /** Nur diese Klasse aus diesem Paket liefert den Dienst. */
    static readonly KLASSE = 'DriveDateienRetriever';
    static readonly PAKET = '@martinschmieschek/slopdogs-dogs-drive';

    /**
     * Der Datei-Dienst aus den Base-Dogs der Config: nur `DriveDateienRetriever` aus dem Paket dogs-drive (geprueft ueber
     * `paketVon`, z. B. BaseDogPacks.packageOf), mit gueltiger Form. Kein Treffer: null. Mehrere: der erste, mit Warnung.
     */
    static ausBaseDogs(dogs: Iterable<unknown>, paketVon: (dog: unknown) => { name: string } | null): DriveDateiDienst | null {
        const treffer: DriveDateiDienst[] = [];
        const gesehen = new Set<unknown>();
        for (const dog of dogs) {
            const klasse = typeof dog === 'function' ? dog : (dog as { constructor?: unknown } | null)?.constructor;
            if (!klasse || gesehen.has(klasse)) continue;
            gesehen.add(klasse);
            if ((klasse as { name?: unknown }).name !== DateiDienstQuelle.KLASSE) continue;
            if (paketVon(klasse)?.name !== DateiDienstQuelle.PAKET) continue;
            const dienst = (klasse as { dateiDienst?: unknown }).dateiDienst;
            if (DateiDienstQuelle.passt(dienst)) treffer.push(dienst);
        }
        if (treffer.length > 1) console.warn(`[dateien] ${treffer.length} Datei-Dienste in der Config — der erste gilt`);
        return treffer[0] ?? null;
    }

    /**
     * Ein Text (README, skill.md) ohne die Abschnitte zur Dateifunktion: alles zwischen `<!-- dateien -->` und
     * `<!-- /dateien -->` faellt weg, wenn die Config keinen Datei-Dienst hat.
     */
    static ohneDateiAbschnitte(text: string): string {
        return text.replace(/\n?<!-- dateien -->[\s\S]*?<!-- \/dateien -->\n?/g, '\n');
    }

    private static passt(dienst: unknown): dienst is DriveDateiDienst {
        const d = dienst as Partial<Record<keyof DriveDateiDienst, unknown>> | null | undefined;
        return (
            !!d &&
            d.version === DateiDienstQuelle.VERSION &&
            typeof d.DriveClient === 'function' &&
            typeof d.DriveFehler === 'function' &&
            typeof d.maxBytes === 'number' &&
            d.maxBytes > 0
        );
    }
}
