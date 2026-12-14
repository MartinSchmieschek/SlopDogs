// RAM-Cache fuer kleine oeffentliche Dateien (/f/): je Datei hoechstens 1 MB, insgesamt hoechstens 16 MB, LRU.
// Schluessel = publicId + ETag: ein neuer Inhalt (Ersetzen) hat einen neuen Schluessel; Entziehen sieht /f/ schon an
// der Tabelle (404 vor jedem Cache-Zugriff), `vergiss` raeumt trotzdem sofort.

export class KleinDateiCache {
    static readonly MAX_EINTRAG = 1024 * 1024;
    static readonly MAX_GESAMT = 16 * 1024 * 1024;

    // Map haelt die Einfuege-Reihenfolge: vorne = am laengsten nicht benutzt.
    private readonly eintraege = new Map<string, Uint8Array>();
    private belegt = 0;

    constructor(
        private readonly maxEintrag = KleinDateiCache.MAX_EINTRAG,
        private readonly maxGesamt = KleinDateiCache.MAX_GESAMT,
    ) {}

    static schluessel(publicId: string, etag: string): string {
        return `${publicId}\u0000${etag}`;
    }

    passt(groesse: number | null): boolean {
        return groesse !== null && groesse <= this.maxEintrag;
    }

    hole(schluessel: string): Uint8Array | undefined {
        const wert = this.eintraege.get(schluessel);
        if (!wert) return undefined;
        this.eintraege.delete(schluessel);
        this.eintraege.set(schluessel, wert);
        return wert;
    }

    lege(schluessel: string, wert: Uint8Array): void {
        if (wert.byteLength > this.maxEintrag) return;
        this.entferne(schluessel);
        this.eintraege.set(schluessel, wert);
        this.belegt += wert.byteLength;
        for (const [k, v] of this.eintraege) {
            if (this.belegt <= this.maxGesamt) break;
            this.eintraege.delete(k);
            this.belegt -= v.byteLength;
        }
    }

    /** Alle Fassungen einer Freigabe. */
    vergiss(publicId: string): void {
        for (const k of [...this.eintraege.keys()]) if (k.startsWith(`${publicId}\u0000`)) this.entferne(k);
    }

    get bytes(): number {
        return this.belegt;
    }

    private entferne(schluessel: string): void {
        const alt = this.eintraege.get(schluessel);
        if (!alt) return;
        this.eintraege.delete(schluessel);
        this.belegt -= alt.byteLength;
    }
}
