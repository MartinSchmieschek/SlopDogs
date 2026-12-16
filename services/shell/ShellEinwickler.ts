// ShellEinwickler — das HTML des Kennels, bevor die Shell es als srcdoc einwickelt.
//
// Ein srcdoc-Dokument hat die Adresse `about:srcdoc`: relative Adressen und `location` zeigen dort ins Leere. Damit der Kennel
// so laeuft wie unter `/k/<id>`, setzt der Server ganz vorne ein `<base href="<origin>/k/<id>">` (hat der Kennel selbst eines,
// bleibt seins) und ein kleines Skript, das `window.slopdogs = { kennel, pfad, query }` bereitstellt (fuer Code, der heute
// `location` liest) und Sprungmarken (`href="#teil"`) im Dokument haelt (mit `<base>` waeren sie sonst eine Navigation).
// Dazu das Skript der Bindung (D1): es meldet sich beim Parsen mit der Marke dieser Antwort bei der Shell (`shell:dokument`) und beim
// Verlassen des Dokuments (`shell:weg`, pagehide). Die Shell gibt den Port nur an ein Dokument, das seine Marke gezeigt hat; ein
// Dokument, das nach einer Navigation folgt, kennt sie nicht (sie steht nur im srcdoc, nach dem Senden loescht das Skript seinen Text).
// Gibt der Kennel seine Marke selbst preis, betrifft das nur sein eigenes Dokument, das die Faehigkeiten ohnehin hat.
// Fremder Inhalt wird hier nie verarbeitet, nur durchgereicht; das Maskieren fuer das Attribut macht allein das Plugin.

export interface ShellEinwickelnDaten {
    /** Origin der Kennel-Seiten (`http://host:port`); null = ohne `<base>` (relative Adressen bleiben unaufgeloest). */
    readonly origin: string | null;
    readonly kennelId: string;
    /** Die Query der Anfrage samt fuehrendem `?` (oder leer). */
    readonly query: string;
    /** Die Marke dieser Antwort (zufaellig; steht nur im Skript des srcdoc und in der Shell-Seite). */
    readonly marke: string;
}

export class ShellEinwickler {
    /** Ein JSON-Wert, der sicher in ein Skript passt (kein `</script>`, keine Zeilenumbrueche U+2028/2029). */
    private static json(wert: unknown): string {
        return JSON.stringify(wert)
            .replace(/</g, '\\u003c')
            .replace(/>/g, '\\u003e')
            .replace(/&/g, '\\u0026')
            .replace(/\u2028/g, '\\u2028')
            .replace(/\u2029/g, '\\u2029');
    }

    /** Das Bindungs-Skript: erstes Skript des Dokuments, Marke nur als Literal im Aufruf, danach ist sein Text geleert. */
    private static bindung(marke: string): string {
        return (
            `<script>(function(m){var p=window.parent;function s(t){try{p.postMessage({typ:t,marke:m},"*")}catch(e){}}` +
            `s("shell:dokument");addEventListener("pagehide",function(){s("shell:weg")});` +
            `var c=document.currentScript;if(c)c.textContent="";})(${ShellEinwickler.json(marke)});</script>`
        );
    }

    /** Das Skript vor dem Kennel-Code: `window.slopdogs` und Sprungmarken. */
    private static skript(d: ShellEinwickelnDaten): string {
        const daten = ShellEinwickler.json({ kennel: d.kennelId, pfad: `/k/${d.kennelId}`, query: d.query });
        return (
            `<script>window.slopdogs=Object.freeze(${daten});` +
            // Sprungmarken: mit <base> wuerde href="#x" nach <origin>/k/<id>#x navigieren; hier wird es zum Scrollen im Dokument.
            `document.addEventListener("click",function(e){if(e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;` +
            `var a=e.target&&e.target.closest&&e.target.closest("a[href]");if(!a)return;var h=a.getAttribute("href");` +
            `if(!h||h.charAt(0)!=="#")return;e.preventDefault();var id=decodeURIComponent(h.slice(1));` +
            `var z=id?(document.getElementById(id)||document.getElementsByName(id)[0]):document.documentElement;if(z&&z.scrollIntoView)z.scrollIntoView();});</script>`
        );
    }

    /** Das HTML mit `<base>` und Skript am Anfang des Kopfs. */
    static vorbereiten(html: string, d: ShellEinwickelnDaten): string {
        const hatBase = ShellEinwickler.hatBase(html);
        const base = !hatBase && d.origin ? `<base href="${ShellEinwickler.attr(`${d.origin}/k/${d.kennelId}`)}">` : '';
        const einsatz = ShellEinwickler.bindung(d.marke) + base + ShellEinwickler.skript(d);
        // Gesucht wird im maskierten Text (gleiche Laenge, Kommentare und Rohtext ausgeblendet): das erste ECHTE <head>, sonst <html>,
        // sonst nach dem doctype, sonst ganz vorn. Eingefuegt wird im Original an derselben Stelle.
        const roh = ShellEinwickler.maskiere(html);
        const kopf = ShellEinwickler.tag(roh, 'head');
        if (kopf) return html.slice(0, kopf.ende) + einsatz + html.slice(kopf.ende);
        const wurzel = ShellEinwickler.tag(roh, 'html');
        if (wurzel) return html.slice(0, wurzel.ende) + '<head>' + einsatz + '</head>' + html.slice(wurzel.ende);
        const doctype = /^\s*<!doctype[^>]*>/i.exec(roh);
        if (doctype) return html.slice(0, doctype[0].length) + '<head>' + einsatz + '</head>' + html.slice(doctype[0].length);
        return einsatz + html;
    }

    /** Kommentare und Rohtext-Elemente (Skript, Stil, Textfeld, Titel, noscript, ...) durch Leerzeichen gleicher Laenge ersetzen. */
    private static maskiere(html: string): string {
        const leer = (t: string): string => ' '.repeat(t.length);
        return html
            .replace(/<!--[\s\S]*?(?:-->|$)/g, leer)
            .replace(/<(script|style|textarea|title|xmp|noscript|iframe|noembed|noframes)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, leer);
    }

    /** Das erste echte Tag mit diesem Namen im maskierten Text: Ende des Tags und seine Attribute (Anfuehrungszeichen werden beachtet). */
    private static tag(maskiert: string, name: string): { ende: number; attribute: string } | null {
        const tag = /<([A-Za-z][^\s/>]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
        for (let m = tag.exec(maskiert); m; m = tag.exec(maskiert)) {
            if (m[1].toLowerCase() === name) return { ende: m.index + m[0].length, attribute: m[2] };
        }
        return null;
    }

    /**
     * Hat der Kennel selbst ein `<base href>`? Gezaehlt wird nur ein echtes Tag: nicht in Kommentaren, nicht in Skript, Stil,
     * Textfeldern, Titel, noscript und aehnlichen Rohtext-Elementen, nicht in Attributwerten.
     */
    static hatBase(html: string): boolean {
        const roh = ShellEinwickler.maskiere(html);
        const tag = /<([A-Za-z][^\s/>]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
        for (let m = tag.exec(roh); m; m = tag.exec(roh)) {
            if (m[1].toLowerCase() === 'base' && /(?:^|[\s"'/])href\s*=/i.test(m[2])) return true;
        }
        return false;
    }

    private static attr(wert: string): string {
        return wert.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
    }
}
