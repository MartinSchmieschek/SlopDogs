/**
 * =========================================================================
 *  DATEI-GRENZEN — was ein Besitzer fuer sein Drive einstellt (Teil 8, Punkt 4)
 * =========================================================================
 *
 * Je Nutzer eine Zeile `DateiGrenze` (eigene Tabelle: sie ueberlebt das Trennen der Google-Verbindung):
 *   - maxDateiMb (1-25, Standard 25): die groesste Datei seines Drives — Upload (MCP, Upload-Adresse), Kennel-Ablage und
 *     Auslieferung seiner Dateien. Die 8-MiB-Grenze der Sandbox bleibt davon unberuehrt.
 *   - besucherAbrufeTag / besucherMbTag (0 = unbegrenzt): wie oft und wie viel andere am Tag von seinen Dateien laden —
 *     ueber `/k/datei?datei=` (nicht `?link=`) und ueber die Kennel-Ordner-Verbindung (Teil 5, Editoren). Er selbst zaehlt
 *     nie. Ueber der Grenze: 429 `tageslimit_besitzer`.
 *
 * Gezaehlt wird atomar in der Datenbank, je Berliner Tag — dieselbe Marke wie `schreibTag` (SchreibEinstellung.tagVon).
 * Ein Abruf reserviert VOR dem ersten Byte: +1 Abruf (nur einer, der zaehltAlsAbruf: ab Byte 0, mindestens die halbe Datei
 * oder ohne Gesamtgroesse — die kleinen Stuecke eines Players zaehlen nicht; mehrere kleine Bereiche umgehen die Anzahl,
 * hart ist nur die MB-Grenze) und die erwarteten Bytes (Content-Length), beides nur, solange es danach unter der
 * Grenze bleibt. Die Bytes zaehlt der Abruf beim Durchstroemen (`zaehle`, nichts wird gepuffert) und gleicht am Ende ab
 * (`schliesse`). Ohne bekannte Laenge wird die groesste Datei des Besitzers reserviert (hoechstens der Rest des Tages)
 * und am Ende auf die echten Bytes zurueckgebucht: parallele Abrufe ohne Laenge passieren nicht mehr alle; ueberschritten
 * werden kann die MB-Grenze nur, wenn sie kleiner als eine Datei ist, und dann um weniger als eine Datei am Tag. Stehen beide Grenzen auf 0, wird nichts geschrieben.
 */

import type { PrismaClient } from '../../store/generated/prisma-auth-client';
import { SchreibEinstellung } from '../schreiben/SchreibEinstellung';

export type DateiGrenzenPrisma = Pick<PrismaClient, 'dateiGrenze'>;

const MIB = 1024 * 1024;
const KIB = 1024;

/** Was der Nutzer einstellt (und REST, MCP, list_keys, UI zeigen). 0 = unbegrenzt bei den Besucher-Grenzen. */
export interface DateiGrenzenSicht {
    maxDateiMb: number;
    besucherAbrufeTag: number;
    besucherMbTag: number;
}

/** Was heute schon gezaehlt ist (nur Anzeige fuer den Besitzer). */
export interface DateiGrenzenStand extends DateiGrenzenSicht {
    heute: { tag: string; abrufe: number; mb: number };
}

export class DateiGrenzenFehler extends Error {
    constructor(
        readonly code: 'ungueltig' | 'grenzen_aus',
        message: string,
        readonly status: number,
    ) {
        super(message);
        this.name = 'DateiGrenzenFehler';
    }
}

/** Ein reservierter Abruf: Bytes beim Durchstroemen zaehlen, am Ende einmal abgleichen. Idempotent. */
export interface AbrufZaehler {
    /** Synchron, nur im Speicher: die Bytes, die gerade durchgestroemt sind. */
    zaehle(bytes: number): void;
    /** Am Ende (fertig, abgebrochen, Fehler): die Differenz zur Reservierung in die DB. Wirft nie. */
    schliesse(): Promise<void>;
}

/**
 * Fuer die Auslieferung (DateiAuslieferung.liefere, Option `abruf`): vor dem ersten Byte eines Rumpfs (GET 200/206)
 * gefragt, mit der Laenge, die ausgeliefert wird (null = unbekannt) und ob er als Abruf zaehlt (zaehltAlsAbruf). null =
 * Tageslimit des Besitzers erreicht (429 `tageslimit_besitzer`). Der Zaehler wird genau einmal geschlossen.
 */
export type AbrufAnmelden = (erwarteteBytes: number | null, beginntBeiNull: boolean) => Promise<AbrufZaehler | null>;

export type AbrufReservierung = { ok: true; zaehler: AbrufZaehler } | { ok: false; code: 'tageslimit_besitzer' };

/** Zaehlt nichts — der Besitzer selbst, keine Grenze gesetzt, oder ohne Datenbank. */
export const KEIN_ZAEHLER: AbrufZaehler = Object.freeze({
    zaehle: () => undefined,
    schliesse: async () => undefined,
});

/**
 * Zaehlt eine Antwort als Abruf? Ja, wenn sie bei Byte 0 beginnt, wenn sie mindestens die Haelfte der Datei traegt oder
 * wenn die Gesamtgroesse unbekannt ist (im Zweifel zaehlen). Sonst umginge schon ein einzelnes `Range: bytes=1-` das
 * Abruf-Limit; ein Player mit kleinen Folge-Stuecken bleibt bei einem Abruf. Rest-Luecke (bewusst): mehrere kleine Bereiche
 * zaehlen als keiner — hart ist nur die MB-Grenze, denn die Bytes zaehlen immer.
 */
export function zaehltAlsAbruf(start: number, laenge: number | null, gesamt: number | null): boolean {
    if (start === 0 || gesamt === null || laenge === null || gesamt <= 0) return true;
    return laenge * 2 >= gesamt;
}

interface GrenzenZeile {
    userId: string;
    maxDateiMb: number;
    besucherAbrufeTag: number;
    besucherMbTag: number;
    abrufTag: string | null;
    abrufeHeute: number;
    abrufKibHeute: number;
}

export class DateiGrenzen {
    static readonly STANDARD: Readonly<DateiGrenzenSicht> = Object.freeze({ maxDateiMb: 25, besucherAbrufeTag: 0, besucherMbTag: 0 });
    static readonly MAX_DATEI_MB = 25;
    static readonly MAX_ABRUFE_TAG = 100_000;
    static readonly MAX_MB_TAG = 102_400;
    /** Wie oft eine Reservierung nach einem verlorenen Wettlauf neu liest (danach: fail closed, 429). */
    static readonly VERSUCHE = 8;

    constructor(
        private readonly prisma: DateiGrenzenPrisma | null,
        private readonly now: () => number = Date.now,
    ) {}

    /** Die Einstellung (Standard, wenn es keine Zeile gibt). Ohne Datenbank: Standard. */
    async lese(userId: string): Promise<DateiGrenzenSicht> {
        const zeile = await this.zeile(userId);
        return zeile ? DateiGrenzen.sichtVon(zeile) : { ...DateiGrenzen.STANDARD };
    }

    /** Einstellung samt heutigem Stand — nur fuer den Besitzer selbst (REST, MCP list_keys). */
    async stand(userId: string): Promise<DateiGrenzenStand> {
        const zeile = await this.zeile(userId);
        const sicht = zeile ? DateiGrenzen.sichtVon(zeile) : { ...DateiGrenzen.STANDARD };
        const tag = SchreibEinstellung.tagVon(new Date(this.now()));
        const heute = zeile && zeile.abrufTag === tag;
        return {
            ...sicht,
            heute: { tag, abrufe: heute ? zeile.abrufeHeute : 0, mb: heute ? Math.round((zeile.abrufKibHeute / KIB) * 100) / 100 : 0 },
        };
    }

    /** Die groesste Datei dieses Nutzers in Bytes (Standard 25 MiB). */
    async maxDateiBytes(userId: string): Promise<number> {
        return (await this.lese(userId)).maxDateiMb * MIB;
    }

    /**
     * Neue Werte setzen — nur fuer `userId` selbst (der Aufrufer prueft die Anmeldung). Fehlende Felder bleiben, wie sie
     * sind. Ganze Zahlen in den Grenzen, sonst 400. Der heutige Zaehlerstand bleibt.
     */
    async setze(userId: string, eingabe: unknown): Promise<DateiGrenzenSicht> {
        if (!this.prisma) throw new DateiGrenzenFehler('grenzen_aus', 'Datei-Grenzen sind auf diesem Server nicht verfuegbar.', 503);
        const neu = DateiGrenzen.pruefe(eingabe, await this.lese(userId));
        await this.prisma.dateiGrenze.upsert({
            where: { userId },
            create: { userId, ...neu },
            update: { ...neu },
        });
        return neu;
    }

    /**
     * Einen Abruf einer Datei von `besitzerId` durch `leserId` (null = anonym) reservieren. Der Besitzer selbst zaehlt nie.
     * `erwarteteBytes`: die Laenge, die ausgeliefert wird (null = unbekannt); `zaehltAlsAbruf`: false fuer einen
     * kleinen Bereich, der nicht bei Byte 0 beginnt (Funktion zaehltAlsAbruf). Fehlt die Datenbank, wird nicht gezaehlt.
     */
    async reserviere(
        besitzerId: string,
        leserId: string | null,
        erwarteteBytes: number | null,
        zaehltAlsAbruf = true,
    ): Promise<AbrufReservierung> {
        if (!this.prisma || leserId === besitzerId) return { ok: true, zaehler: KEIN_ZAEHLER };
        const zeile = await this.zeile(besitzerId);
        if (!zeile || (zeile.besucherAbrufeTag <= 0 && zeile.besucherMbTag <= 0)) return { ok: true, zaehler: KEIN_ZAEHLER };
        const abrufe = zaehltAlsAbruf ? 1 : 0;
        for (let versuch = 0; versuch < DateiGrenzen.VERSUCHE; versuch++) {
            const z = versuch === 0 ? zeile : await this.zeile(besitzerId);
            if (!z) return { ok: true, zaehler: KEIN_ZAEHLER };
            const heute = SchreibEinstellung.tagVon(new Date(this.now()));
            const reserviertKib = DateiGrenzen.reservierungKib(z, heute, erwarteteBytes);
            if (reserviertKib === null) return { ok: false, code: 'tageslimit_besitzer' };
            const ergebnis = await this.versucheReservierung(z, heute, abrufe, reserviertKib);
            if (ergebnis === 'gezaehlt') return { ok: true, zaehler: this.zaehler(besitzerId, heute, reserviertKib) };
            if (ergebnis === 'voll') return { ok: false, code: 'tageslimit_besitzer' };
        }
        return { ok: false, code: 'tageslimit_besitzer' };
    }

    /**
     * Wie viele KiB ein Abruf vorab belegt. Bekannte Laenge: genau sie. Unbekannte Laenge (Nira, Teil 8): so viel, wie die
     * groesste Datei des Besitzers haben darf (der Strom wird dort abgeschnitten), hoechstens der heutige Rest der MB-Grenze —
     * sonst passierten parallele Abrufe ohne Laenge alle mit 0 und spraengten die Grenze um N Dateien. Am Ende wird auf die
     * echten Bytes zurueckgebucht (`schliesse`). Ohne MB-Grenze: 0 (nichts zu schuetzen). null = heute nichts mehr frei.
     */
    private static reservierungKib(z: GrenzenZeile, heute: string, erwarteteBytes: number | null): number | null {
        if (erwarteteBytes !== null) return DateiGrenzen.kib(erwarteteBytes);
        const sicht = DateiGrenzen.sichtVon(z);
        if (sicht.besucherMbTag <= 0) return 0;
        const rest = sicht.besucherMbTag * KIB - (z.abrufTag === heute ? z.abrufKibHeute : 0);
        if (rest <= 0) return null;
        return Math.min(sicht.maxDateiMb * KIB, rest);
    }

    /** Konto geloescht: die Zeile geht mit. */
    async vergissNutzer(userId: string): Promise<void> {
        if (!this.prisma) return;
        await this.prisma.dateiGrenze.deleteMany({ where: { userId } });
    }

    // ------------------------------------------------------------------ intern

    /**
     * Ein Versuch, atomar: am selben Tag nur, solange danach beide Grenzen halten; an einem neuen Tag als erster. Das
     * Update greift nur, wenn die Grenzen seit dem Lesen gleich blieben (sonst 'nochmal').
     */
    private async versucheReservierung(
        z: GrenzenZeile,
        heute: string,
        abrufe: number,
        kib: number,
    ): Promise<'gezaehlt' | 'voll' | 'nochmal'> {
        const prisma = this.prisma!;
        const maxKib = z.besucherMbTag * KIB;
        if (z.besucherMbTag > 0 && kib > maxKib) return 'voll';
        if (z.besucherAbrufeTag <= 0 && z.besucherMbTag <= 0) return 'gezaehlt';
        const unveraendert = { userId: z.userId, besucherAbrufeTag: z.besucherAbrufeTag, besucherMbTag: z.besucherMbTag };
        const bedingungen = {
            ...(z.besucherAbrufeTag > 0 && abrufe > 0 ? { abrufeHeute: { lt: z.besucherAbrufeTag } } : {}),
            ...(z.besucherMbTag > 0 ? { abrufKibHeute: { lte: maxKib - kib } } : {}),
        };
        const gleicherTag = await prisma.dateiGrenze.updateMany({
            where: { ...unveraendert, abrufTag: heute, ...bedingungen },
            data: { abrufeHeute: { increment: abrufe }, abrufKibHeute: { increment: kib } },
        });
        if (gleicherTag.count > 0) return 'gezaehlt';
        const neuerTag = await prisma.dateiGrenze.updateMany({
            where: { ...unveraendert, OR: [{ abrufTag: null }, { abrufTag: { not: heute } }] },
            data: { abrufeHeute: abrufe, abrufKibHeute: kib, abrufTag: heute },
        });
        if (neuerTag.count > 0) return 'gezaehlt';
        // Beide Updates griffen nicht: entweder ist heute wirklich voll, oder ein paralleler Abruf hat gerade den Tag
        // begonnen bzw. die Grenzen geaendert. Nur „voll“, wenn die frische Zeile heute die Bedingung wirklich verletzt.
        const frisch = await this.zeile(z.userId);
        if (
            !frisch ||
            frisch.besucherAbrufeTag !== z.besucherAbrufeTag ||
            frisch.besucherMbTag !== z.besucherMbTag ||
            frisch.abrufTag !== heute
        ) {
            return 'nochmal';
        }
        const anzahlVoll = z.besucherAbrufeTag > 0 && abrufe > 0 && frisch.abrufeHeute >= z.besucherAbrufeTag;
        const bytesVoll = z.besucherMbTag > 0 && frisch.abrufKibHeute > maxKib - kib;
        if (anzahlVoll || bytesVoll) return 'voll';
        return 'nochmal';
    }

    /** Der Zaehler eines reservierten Abrufs: Bytes im Speicher, am Ende einmal die Differenz am selben Tag. */
    private zaehler(besitzerId: string, tag: string, reserviertKib: number): AbrufZaehler {
        let bytes = 0;
        let geschlossen = false;
        return {
            zaehle: (n: number) => {
                if (Number.isFinite(n) && n > 0) bytes += n;
            },
            schliesse: async () => {
                if (geschlossen) return;
                geschlossen = true;
                const differenz = DateiGrenzen.kib(bytes) - reserviertKib;
                if (differenz === 0) return;
                try {
                    // Nur am Tag der Reservierung: ein Abruf ueber Mitternacht belastet den neuen Tag nicht.
                    await this.prisma!.dateiGrenze.updateMany({
                        where: { userId: besitzerId, abrufTag: tag },
                        data: { abrufKibHeute: { increment: differenz } },
                    });
                } catch (err) {
                    console.warn(`[datei-grenzen] Abgleich gescheitert: ${(err as Error)?.message ?? err}`);
                }
            },
        };
    }

    private async zeile(userId: string): Promise<GrenzenZeile | null> {
        if (!this.prisma || typeof userId !== 'string' || !userId) return null;
        return (await this.prisma.dateiGrenze.findUnique({ where: { userId } })) as GrenzenZeile | null;
    }

    private static sichtVon(z: GrenzenZeile): DateiGrenzenSicht {
        return {
            maxDateiMb: DateiGrenzen.inGrenzen(z.maxDateiMb, 1, DateiGrenzen.MAX_DATEI_MB, DateiGrenzen.STANDARD.maxDateiMb),
            besucherAbrufeTag: DateiGrenzen.inGrenzen(z.besucherAbrufeTag, 0, DateiGrenzen.MAX_ABRUFE_TAG, 0),
            besucherMbTag: DateiGrenzen.inGrenzen(z.besucherMbTag, 0, DateiGrenzen.MAX_MB_TAG, 0),
        };
    }

    private static inGrenzen(n: unknown, min: number, max: number, sonst: number): number {
        return typeof n === 'number' && Number.isSafeInteger(n) && n >= min && n <= max ? n : sonst;
    }

    /** Prueft eine Eingabe; fehlende Felder aus `bisher`. Nur ganze Zahlen (auch als Text "12"), sonst 400. */
    static pruefe(eingabe: unknown, bisher: DateiGrenzenSicht): DateiGrenzenSicht {
        if (!eingabe || typeof eingabe !== 'object' || Array.isArray(eingabe))
            throw new DateiGrenzenFehler('ungueltig', 'Erwartet ein Objekt { maxDateiMb?, besucherAbrufeTag?, besucherMbTag? }.', 400);
        const e = eingabe as Record<string, unknown>;
        const feld = (name: keyof DateiGrenzenSicht, min: number, max: number): number => {
            const roh = e[name];
            if (roh === undefined) return bisher[name];
            const n = typeof roh === 'string' && /^\d{1,7}$/.test(roh.trim()) ? Number(roh.trim()) : roh;
            if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < min || n > max)
                throw new DateiGrenzenFehler('ungueltig', `${name} muss eine ganze Zahl von ${min} bis ${max} sein.`, 400);
            return n;
        };
        return {
            maxDateiMb: feld('maxDateiMb', 1, DateiGrenzen.MAX_DATEI_MB),
            besucherAbrufeTag: feld('besucherAbrufeTag', 0, DateiGrenzen.MAX_ABRUFE_TAG),
            besucherMbTag: feld('besucherMbTag', 0, DateiGrenzen.MAX_MB_TAG),
        };
    }

    private static kib(bytes: number): number {
        return bytes > 0 ? Math.ceil(bytes / KIB) : 0;
    }
}
