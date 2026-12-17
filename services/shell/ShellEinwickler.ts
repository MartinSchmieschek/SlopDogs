// ShellEinwickler — das HTML des Kennels, bevor die Shell es als srcdoc einwickelt.
//
// Ein srcdoc-Dokument hat die Adresse `about:srcdoc`: relative Adressen und `location` zeigen dort ins Leere. Damit der Kennel
// so laeuft wie unter `/k/<id>`, setzt der Server ganz vorne ein `<base href="<origin>/k/<id>">` (hat der Kennel selbst eines,
// bleibt seins) und ein kleines Skript, das `window.slopdogs = { kennel, pfad, query }` bereitstellt (fuer Code, der heute
// `location` liest) und Sprungmarken (`href="#teil"`) im Dokument haelt (mit `<base>` waeren sie sonst eine Navigation).
// Links und Formulare ohne eigenes Ziel fuehren den Tab fort, nicht den Rahmen (`target="_top"` am `<base>`; die Shell erlaubt im
// Rahmen `allow-top-navigation-by-user-activation`) — wie unter /k/ heute, wo ein Link die Seite verlaesst. Hat der Kennel selbst ein
// `<base target>`, gilt seins.
// Dazu das Skript der Bindung (D1): es meldet sich beim Parsen mit der Marke dieser Antwort bei der Shell (`shell:dokument`) und beim
// Verlassen des Dokuments (`shell:weg`, pagehide), meldet sein load (`shell:geladen`, nur das des Dokuments, Capture-Hoerer vor jedem Kennel-Code: die Shell
// prueft damit, dass das erste load des Rahmens diesem Dokument gehoert und nicht einem Folgedokument), und es spiegelt den Titel des
// Dokuments (`shell:titel`), damit der Tab so heisst wie der Kennel. Die Shell gibt den Port nur an ein Dokument, das seine Marke gezeigt hat; ein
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

/** Der gesuchte Anfang des HTML (wie `kopf.ts` im Plugin). */
interface ShellKopfFenster {
    /** Die ersten SUCHE_MAX Zeichen, maskiert (gleiche Laenge wie im Original). */
    readonly roh: string;
    /** Ist das HTML laenger als das Fenster? Dann ist ein Treffer, der genau am Rand endet, kein Tag (er kann mitten im Attribut enden). */
    readonly abgeschnitten: boolean;
}

export class ShellEinwickler {
    /**
     * C7 (Nira 5): gesucht wird nur in den ersten 512 KB (wie `kopf.ts` im Plugin) — dort stehen doctype, `<html>`, `<head>` und
     * `<base>` eines echten Dokuments. Ueber das ganze HTML liefen die Muster bei vielen offenen Tags in einen RangeError (ab ~8 MB);
     * dann kam der Kennel nur roh. Ein `<base>` des Kennels hinter dem Fenster zaehlt nicht: dann setzt die Shell ihres davor.
     */
    static readonly SUCHE_MAX = 512 * 1024;

    /** Ein JSON-Wert, der sicher in ein Skript passt (kein `</script>`, keine Zeilenumbrueche U+2028/2029). */
    private static json(wert: unknown): string {
        return JSON.stringify(wert)
            .replace(/</g, '\\u003c')
            .replace(/>/g, '\\u003e')
            .replace(/&/g, '\\u0026')
            .replace(/\u2028/g, '\\u2028')
            .replace(/\u2029/g, '\\u2029');
    }

    /** Laengster Titel, den das Bindungs-Skript an die Shell spiegelt. */
    static readonly TITEL_MAX = 200;

    /**
     * Das Bindungs-Skript: erstes Skript des Dokuments, Marke nur als Literal im Aufruf, danach ist sein Text geleert.
     * Der Titel-Spiegel beobachtet nur den Kopf (dort steht `<title>`; `document.title = ...` legt es dort an) — ein Beobachter
     * auf dem ganzen Dokument liefe bei jedem Bild eines Spiels mit. Gesendet wird nur, wenn sich der Text geaendert hat.
     */
    private static bindung(marke: string): string {
        return (
            `<script>(function(m){var p=window.parent;function s(t){try{p.postMessage({typ:t,marke:m},"*")}catch(e){}}` +
            `s("shell:dokument");addEventListener("pagehide",function(){s("shell:weg")});addEventListener("load",function(e){if(e.target===document)s("shell:geladen")},true);` +
            `var v=null;function ti(){try{var x=String(document.title).slice(0,${ShellEinwickler.TITEL_MAX});if(x===v)return;v=x;` +
            `p.postMessage({typ:"shell:titel",marke:m,titel:x},"*")}catch(e){}}` +
            `try{document.addEventListener("DOMContentLoaded",function(){ti();try{new MutationObserver(ti).observe(document.head||document.documentElement,` +
            `{subtree:true,childList:true,characterData:true})}catch(e){}})}catch(e){}` +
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
        const einsatz = ShellEinwickler.bindung(d.marke) + ShellEinwickler.base(html, d) + ShellEinwickler.skript(d);
        // Gesucht wird im maskierten Fenster am Anfang (SUCHE_MAX, gleiche Laenge, Kommentare und Rohtext ausgeblendet): das erste
        // ECHTE <head>, sonst <html>, sonst nach dem doctype, sonst ganz vorn. Eingefuegt wird im Original an derselben Stelle.
        const fenster = ShellEinwickler.fenster(html);
        const kopf = ShellEinwickler.tag(fenster, 'head');
        if (kopf) return html.slice(0, kopf.ende) + einsatz + html.slice(kopf.ende);
        const wurzel = ShellEinwickler.tag(fenster, 'html');
        if (wurzel) return html.slice(0, wurzel.ende) + '<head>' + einsatz + '</head>' + html.slice(wurzel.ende);
        const doctype = /^\s*<!doctype[^>]*>/i.exec(fenster.roh);
        if (doctype) return html.slice(0, doctype[0].length) + '<head>' + einsatz + '</head>' + html.slice(doctype[0].length);
        return einsatz + html;
    }

    /**
     * Kommentare und Rohtext-Elemente (Skript, Stil, Textfeld, Titel, noscript, ...) durch Leerzeichen gleicher Laenge ersetzen.
     * Jedes Muster darf bis zum Textende laufen (`|$`): ein Fehlschlag am Ende liesse die Suche an jedem `<` neu bis ans Ende laufen
     * (quadratisch, ein Kennel ohne `>` haelt sonst den Server an).
     */
    private static maskiere(html: string): string {
        const leer = (t: string): string => ' '.repeat(t.length);
        return html
            .replace(/<!--[\s\S]*?(?:-->|$)/g, leer)
            .replace(/<(script|style|textarea|title|xmp|noscript|iframe|noembed|noframes)\b[^>]*(?:>|$)[\s\S]*?(?:<\/\1\s*>|$)/gi, leer);
    }

    /** Das Fenster am Anfang des HTML, maskiert (C7). */
    private static fenster(html: string): ShellKopfFenster {
        return {
            roh: ShellEinwickler.maskiere(html.slice(0, ShellEinwickler.SUCHE_MAX)),
            abgeschnitten: html.length > ShellEinwickler.SUCHE_MAX,
        };
    }

    /** Ist dieser Treffer des Tag-Musters ein vollstaendiges Tag (mit `>`, nicht am Rand eines abgeschnittenen Fensters)? */
    private static ganzesTag(m: RegExpExecArray, f: ShellKopfFenster): boolean {
        return m[0].endsWith('>') && !(f.abgeschnitten && m.index + m[0].length === f.roh.length);
    }

    /** Das erste echte Tag mit diesem Namen im Fenster: Ende des Tags und seine Attribute (Anfuehrungszeichen werden beachtet). */
    private static tag(f: ShellKopfFenster, name: string): { ende: number; attribute: string } | null {
        const tag = ShellEinwickler.tagMuster();
        for (let m = tag.exec(f.roh); m; m = tag.exec(f.roh)) {
            if (ShellEinwickler.ganzesTag(m, f) && m[1].toLowerCase() === name) return { ende: m.index + m[0].length, attribute: m[2] };
        }
        return null;
    }

    /**
     * Unser `<base>`: ohne eigenes `<base href>` des Kennels (und mit Origin) eines mit href; ohne eigenes `<base target>` traegt es
     * `target="_top"` — sonst ein eigenes `<base target="_top">` ohne href. Der Browser nimmt je Attribut das erste `<base>`, das es
     * hat: ein href des Kennels bleibt damit gueltig, ebenso sein target.
     */
    private static base(html: string, d: ShellEinwickelnDaten): string {
        const ziel = ShellEinwickler.hatBaseTarget(html) ? '' : ' target="_top"';
        if (!ShellEinwickler.hatBase(html) && d.origin)
            return `<base href="${ShellEinwickler.attr(`${d.origin}/k/${d.kennelId}`)}"${ziel}>`;
        return ziel ? `<base${ziel}>` : '';
    }

    /**
     * Hat der Kennel selbst ein `<base href>`? Gezaehlt wird nur ein echtes Tag: nicht in Kommentaren, nicht in Skript, Stil,
     * Textfeldern, Titel, noscript und aehnlichen Rohtext-Elementen, nicht in Attributwerten, nur in den ersten SUCHE_MAX Zeichen.
     */
    static hatBase(html: string): boolean {
        return ShellEinwickler.baseMit(html, 'href');
    }

    /** Hat der Kennel selbst ein `<base target>`? Gezaehlt wird wie bei hatBase nur ein echtes Tag. */
    static hatBaseTarget(html: string): boolean {
        return ShellEinwickler.baseMit(html, 'target');
    }

    private static baseMit(html: string, attribut: 'href' | 'target'): boolean {
        const f = ShellEinwickler.fenster(html);
        const tag = ShellEinwickler.tagMuster();
        const hat = new RegExp(`(?:^|[\\s"'/])${attribut}\\s*=`, 'i');
        for (let m = tag.exec(f.roh); m; m = tag.exec(f.roh)) {
            if (ShellEinwickler.ganzesTag(m, f) && m[1].toLowerCase() === 'base' && hat.test(m[2])) return true;
        }
        return false;
    }

    /**
     * Ein Tag mit Attributen; Anfuehrungszeichen werden beachtet. Jede Stelle nach `<Buchstabe` passt (bis `>` oder bis zum Textende,
     * auch ein offenes Anfuehrungszeichen laeuft bis zum Ende): die Suche ist damit linear. Ein Treffer ohne `>` am Ende ist kein Tag.
     */
    private static tagMuster(): RegExp {
        return /<([A-Za-z][^\s/>]*)((?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^>"'])*)(?:>|$)/g;
    }

    private static attr(wert: string): string {
        return wert.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
    }
}
