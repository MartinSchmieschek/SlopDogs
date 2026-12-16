// safeReturnTo — wohin `/login?returnTo=` zurueckschicken darf: ein Pfad auf dieser Seite, nie ein anderer Host.
//
// Abgelehnt wird alles, was ein Browser als anderes Ziel liest: `//host` und `/\host` (der Browser macht aus `\` ein `/`),
// Pfade mit Steuerzeichen (Tabulator, Zeilenumbruch und Nul entfernt der URL-Parser des Browsers: `/<TAB>/host` wird `//host`),
// und alles ueber 2048 Zeichen (der Wert reist in der anonym anlegbaren Session mit).
export function safeReturnTo(raw: unknown): string | undefined {
    if (typeof raw !== 'string') return undefined;
    if (raw.length > 2048) return undefined;
    if (!raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return undefined;
    // Backslash und Steuerzeichen irgendwo: nie ein sicherer Pfad.
    if (/[\\\u0000-\u001f\u007f]/.test(raw)) return undefined;
    return raw;
}
