// Kindprozess fuer OhneDriveTests: bootet den Server mit der Config aus SLOPDOGS_CONFIG (ohne dogs-drive), fragt
// die Dateiwege ab und meldet in einer Zeile `OHNE_DRIVE <json>`, was er sah — auch, welche Base-Dog-Pakete
// im require.cache stehen. Kein listen() nach aussen: ein Port auf 127.0.0.1, nur fuer diese Abfragen.
import http from 'http';
import type { AddressInfo } from 'net';
import { bootApplication } from '../../../main';

type Antwort = { status: number; text: string };

async function frage(port: number, methode: string, pfad: string, body?: unknown): Promise<Antwort> {
    const res = await fetch(`http://127.0.0.1:${port}${pfad}`, {
        method: methode,
        // MCP (streamable HTTP, zustandslos) verlangt beide Formen im Accept.
        headers: body === undefined ? {} : { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, text: await res.text() };
}

async function freierPort(): Promise<number> {
    const probe = http.createServer();
    await new Promise<void>((ok) => probe.listen(0, '127.0.0.1', ok));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((ok) => probe.close(() => ok()));
    return port;
}

async function main(): Promise<void> {
    // Die Netzgrenze (development) laesst nur den eigenen Port im Host-Kopf zu: erst einen freien Port, dann booten.
    const port = await freierPort();
    process.env.PORT = String(port);
    const bootBeginn = Date.now();
    const booted = await bootApplication();
    const server = http.createServer(booted.app);
    await new Promise<void>((ok) => server.listen(port, '127.0.0.1', ok));
    try {
        const health = await frage(port, 'GET', '/api/health');
        const liste = await frage(port, 'GET', '/api/dateien');
        const hochladen = await frage(port, 'PUT', '/api/dateien/hochladen/abc');
        const f = await frage(port, 'GET', '/f/AbCdEfGhIjKlMnOpQrStUv');
        const kDatei = await frage(port, 'GET', '/k/datei?datei=AbCdEfGhIjKlMnOpQrStUv');
        // Der Kennel `datei` gehoert dem Plugin: ohne Plugin legt der Start ihn nicht an. Die Test-DB teilt sich der Kindprozess
        // mit dem Elternprozess (mit Plugin) — ein Kennel von dort ist aelter als dieser Start.
        const dateiZeilen = await booted.store.findByLineageId('datei').catch(() => []);
        const stack = ((booted.app as unknown as { router?: { stack?: Array<{ route?: { path?: unknown } }> } }).router?.stack ?? [])
            .map((l) => l.route?.path)
            .filter((p): p is string => typeof p === 'string');
        const openapi = await frage(port, 'GET', '/actions/openapi.json');
        const readme = await frage(port, 'GET', '/api/readme');
        const kennels = await frage(port, 'GET', '/api/kennels');
        const tools = await frage(port, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
        // Jedes Base-Dog-Paket mit irgendeinem Modul im Cache; `paketeCode` ohne die reinen Env-Kataloge (dist/env.js),
        // die der Start-Check (startupEnvCheck) aus jedem installierten Paket liest.
        const geladen = Object.keys(require.cache)
            .map((k) => /[\\/]@martinschmieschek[\\/](slopdogs-dogs-[a-z0-9-]+)[\\/](.*)$/.exec(k))
            .filter((m): m is RegExpExecArray => !!m);
        const pakete = [...new Set(geladen.map((m) => m[1]))].sort();
        const paketeCode = [...new Set(geladen.filter((m) => !/^dist[\\/]env\.js$/.test(m[2])).map((m) => m[1]))].sort();
        const ergebnis = {
            funktionen: (JSON.parse(health.text) as { funktionen?: unknown }).funktionen ?? null,
            dateien: liste.status,
            hochladen: hochladen.status,
            // Die Datei-Handler antworten mit eigenem Text (`upload_token_ungueltig`, `Nicht gefunden.`): steht er da,
            // war der Handler montiert, auch wenn der Status ebenfalls 404 ist.
            hochladenHandler: /upload_token_ungueltig/.test(hochladen.text),
            // /f/ gibt es auch mit Plugin nicht mehr: unbekannte Adresse, nie ein Handler des Plugins.
            f: f.status,
            fHandler: f.text === 'Nicht gefunden.',
            kDatei: kDatei.status,
            kDateiText: kDatei.text.slice(0, 300),
            kDateiKennelDa: dateiZeilen.length > 0,
            kDateiKennelVomKind: dateiZeilen.some((z) => (z.createdAt ? new Date(z.createdAt).getTime() : 0) >= bootBeginn),
            pluginRouten: stack.some((p) => p.startsWith('/api/dateien') || p.startsWith('/f/')),
            openapi: openapi.status,
            openapiDateien: /dateien_/.test(openapi.text),
            readme: readme.status,
            readmeDateien: /Files \(your own Google Drive\)|\/api\/dateien/.test(readme.text),
            kennels: kennels.status,
            tools: tools.status,
            toolsDateien: /dateien_/.test(tools.text),
            toolsListe: /list_kennels/.test(tools.text),
            pakete,
            paketeCode,
        };
        process.stdout.write(`OHNE_DRIVE ${JSON.stringify(ergebnis)}\n`);
    } finally {
        server.close();
        await booted.disconnectHttpApplication().catch(() => undefined);
        await booted.disconnectData().catch(() => undefined);
    }
}

main().then(
    () => process.exit(0),
    (err) => {
        process.stdout.write(`OHNE_DRIVE_FEHLER ${String((err as Error)?.stack ?? err).slice(0, 2000)}\n`);
        process.exit(1);
    },
);
