// Wie /k/datei?datei= eine Datei ausliefert, je Typklasse (Same-Origin-Schutz).
//
// Die Dateien liegen auf derselben Domain wie SlopDogs. Alles, was ein Browser als Dokument mit Skript deuten koennte
// (HTML, SVG, XML, JS, CSS) und alles Unbekannte geht nur als Download: `Content-Disposition: attachment`,
// `Content-Security-Policy: sandbox` und als Typ `application/octet-stream` — mit `nosniff` laedt es so auch kein
// <script>/<link> einer Seite. Inline nur eine Allowlist: Raster-Bilder, Audio, Video und Text (als
// text/plain; charset=utf-8), alle unter `sandbox`.
//
// PDF: als Download (mit eigenem Typ, unter `sandbox`). Inline liefe der PDF-Betrachter des Browsers im Ursprung von
// SlopDogs — und unter `sandbox` zeigt Chrome ein PDF gar nicht. Eine Luecke im Betrachter (z. B. pdf.js
// CVE-2024-4367) waere dann Skript mit Zugriff auf die Sitzung. Inline erst mit einer eigenen Datei-Domain ohne Cookies.

import { bereinigeDateiname } from '@martinschmieschek/slopdogs-core';

export type DateiKlasse = 'bild' | 'audio' | 'video' | 'pdf' | 'text' | 'download';

export interface AuslieferKoepfe {
    klasse: DateiKlasse;
    contentType: string;
    disposition: string;
    /** CSP fuer die Antwort: immer `sandbox`. */
    csp: string;
}

export class DateiTypRegel {
    private static readonly BILDER = new Set([
        'image/png',
        'image/jpeg',
        'image/gif',
        'image/webp',
        'image/avif',
        'image/bmp',
        'image/x-icon',
        'image/vnd.microsoft.icon',
    ]);
    private static readonly TEXT = new Set([
        'text/plain',
        'text/csv',
        'text/markdown',
        'text/tab-separated-values',
        'application/json',
        'application/x-ndjson',
        'application/geo+json',
        'text/x-yaml',
        'application/x-yaml',
        'application/yaml',
    ]);
    private static readonly AUDIO_RX = /^audio\/[a-z0-9.+-]{1,64}$/;
    private static readonly VIDEO_RX = /^video\/[a-z0-9.+-]{1,64}$/;

    static klasseVon(mimeType: string): DateiKlasse {
        const typ = (mimeType || '').split(';')[0].trim().toLowerCase();
        if (DateiTypRegel.BILDER.has(typ)) return 'bild';
        if (DateiTypRegel.AUDIO_RX.test(typ)) return 'audio';
        if (DateiTypRegel.VIDEO_RX.test(typ)) return 'video';
        if (typ === 'application/pdf') return 'pdf';
        if (DateiTypRegel.TEXT.has(typ)) return 'text';
        return 'download';
    }

    static koepfe(mimeType: string, name: string): AuslieferKoepfe {
        const klasse = DateiTypRegel.klasseVon(mimeType);
        const typ = (mimeType || '').split(';')[0].trim().toLowerCase();
        switch (klasse) {
            case 'bild':
            case 'audio':
            case 'video':
                return { klasse, contentType: typ, disposition: DateiTypRegel.disposition('inline', name), csp: 'sandbox' };
            case 'pdf':
                return {
                    klasse,
                    contentType: 'application/pdf',
                    disposition: DateiTypRegel.disposition('attachment', name),
                    csp: "sandbox; default-src 'none'",
                };
            case 'text':
                return {
                    klasse,
                    contentType: 'text/plain; charset=utf-8',
                    disposition: DateiTypRegel.disposition('inline', name),
                    csp: 'sandbox',
                };
            default:
                return {
                    klasse,
                    contentType: 'application/octet-stream',
                    disposition: DateiTypRegel.disposition('attachment', name),
                    csp: "sandbox; default-src 'none'",
                };
        }
    }

    /**
     * `inline|attachment; filename="<ASCII>"; filename*=UTF-8''<percent>` (RFC 6266/5987). Der Name geht zuerst durch core
     * `bereinigeDateiname` (B5): wohlgeformt (einsame Surrogate → U+FFFD), ohne Steuer- und Format-Zeichen (Cc/Cf, also auch
     * Bidi-Overrides wie U+202E und Zero-Width), an Codepoint-Grenzen auf 255 gekuerzt — ein Emoji an der Grenze wird nie
     * halbiert (sonst wirft encodeURIComponent). Der ASCII-Teil ersetzt dann jeden Codepoint ausser druckbarem ASCII (ohne
     * `"` und `\`) durch genau ein `_`. Gilt fuer jeden Namen: Dog-Ausgaben, Uploads, Plugin-Antworten.
     */
    static disposition(art: 'inline' | 'attachment', name: string): string {
        const sauber = bereinigeDateiname(name);
        const ascii = sauber.replace(/[^\x20-\x7e]|["\\]/gu, '_');
        const utf8 = encodeURIComponent(sauber).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
        return `${art}; filename="${ascii}"; filename*=UTF-8''${utf8}`;
    }
}
