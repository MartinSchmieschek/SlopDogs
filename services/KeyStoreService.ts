// Nutzergebundener Key-Store (P4c) — Schluessel unter einem Alias, AES-256-GCM im Auth-Client.
//
// Teil 6 (Schluessel je Nutzer): mehrere Schluessel je Alias, jeder mit eigener Nutzung — `nur_ich` (Standard, auch fuer
// alle Zeilen von vor Teil 6) oder `besucher` (auch Besucher der eigenen Kennels, nur ueber Base-Dogs) — und optional
// einem Tageslimit fuer Besucher (Zaehler je Zeile in der DB, Tageswechsel um Mitternacht Europe/Berlin).
//
// Was hier NIE passiert: ein Klartext verlaesst diesen Dienst ueber eine Lese-API. `list` liefert
// die maskierte Sicht (last4), `decrypt` nutzt nur die Host-Capability `keys.fetch`
// (services/keysCapability.ts), die den Wert hinter der Worker-Membran einsetzt. Der VM-Code
// hat keinen Bridge-Zugang zum Auth-Client.
//
// Master-Keys aus der Env: KEYSTORE_MASTER_KEY_V1 (hex, 64 Zeichen = 32 Byte), fuer die Rotation
// KEYSTORE_MASTER_KEY_V2, … — die Spalte keyVersion waehlt beim Entschluesseln. Fehlt V1, ist der
// Key-Store aus (REST 503 keystore_disabled, keys.fetch -> keys_unavailable); alles andere laeuft.
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'crypto';
import { isIP } from 'net';
import type { PrismaClient } from '../store/generated/prisma-auth-client';

/** Aliase sind lowercase-only: ein Platzhalter in `defaultQuery` ueberlebt `mergeQueryParams`. */
export const KEY_ALIAS_RX = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** Unter 8 Zeichen wuerde der Scrub zu viele Falsch-Treffer erzeugen — solche Keys nehmen wir nicht. */
export const KEY_SECRET_MIN = 8;
export const KEY_SECRET_MAX = 4096;
const MAX_DOMAINS = 20;
const MAX_GRANTS = 50;
/** Eine Kennel-Lineage (Kennel-ID oder GUID) — ohne Komma, sie steht in einer CSV-Spalte. */
const KENNEL_GRANT_RX = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const HOST_LABEL_RX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MASTER_KEY_ENV_RX = /^KEYSTORE_MASTER_KEY_V([1-9][0-9]*)$/;
const CIPHER = 'aes-256-gcm';
/** Wie viele Schluessel ein Nutzer unter einem Alias haben darf. */
export const MAX_KEYS_PER_ALIAS = 10;
/** Eine Zeilen-ID (uuid aus Prisma) — nur fuer die Pruefung der Eingabe. */
const KEY_ID_RX = /^[A-Za-z0-9-]{1,64}$/;
const TAGESLIMIT_MAX = 1_000_000;
/**
 * Teil 6 (M3): Ein Schluessel fuer Besucher hat ohne Angabe dieses Tageslimit (Aufrufe je Berliner Tag). Unbegrenzt
 * nur ausdruecklich: `tageslimitBesucher: 0`. `null` heisst "Standard" (500 bei besucher, kein Limit bei nur_ich).
 */
export const BESUCHER_TAGESLIMIT_STANDARD = 500;
export const BESUCHER_UNBEGRENZT = 0;

/** Wer einen Schluessel nutzen darf: nur der Besitzer selbst, oder auch Besucher seiner eigenen Kennels (nur Base-Dogs). */
export type KeyNutzung = 'nur_ich' | 'besucher';
export const KEY_NUTZUNGEN: readonly KeyNutzung[] = ['nur_ich', 'besucher'];

/** Der Kalendertag in Europe/Berlin (YYYY-MM-DD) — Reset-Marke des Besucher-Zaehlers (Mitternacht Ortszeit). */
const BERLIN_TAG = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit' });
export function besucherTagVon(d: Date): string {
    return BERLIN_TAG.format(d);
}

/** Ein Fehler des Key-Stores — die Tuer (REST oder MCP) uebersetzt ihn in ihre Sprache. */
export class KeyStoreError extends Error {
    constructor(
        readonly status: number,
        readonly code: string,
        message: string,
    ) {
        super(message);
    }
}

/** Die Zeile, wie der Auth-Client sie liefert. */
export interface UserKeyRow {
    id: string;
    ownerId: string;
    alias: string;
    last4: string;
    ciphertext: string;
    iv: string;
    authTag: string;
    keyVersion: number;
    allowedDomains: string;
    kennelGrants: string | null;
    quotaPerDay: number | null;
    usedToday: number;
    usedDayStamp: string | null;
    createdAt: Date;
    lastUsedAt: Date | null;
    /** Teil 6; Zeilen von vorher tragen den Default `nur_ich`. */
    nutzung: string;
    tageslimitBesucher: number | null;
    besucherHeute: number;
    besucherTag: string | null;
}

/** Was eine Lese-API zeigen darf — nie mehr. */
export interface KeyView {
    /** Die Zeile — damit man einen von mehreren Schluesseln unter einem Alias aendern oder loeschen kann. Kein Geheimnis. */
    id: string;
    alias: string;
    last4: string;
    allowedDomains: string[];
    kennelGrants: string[];
    quotaPerDay: number | null;
    createdAt: string;
    lastUsedAt: string | null;
    nutzung: KeyNutzung;
    /** Aufrufe je Berliner Tag durch Besucher: Zahl, 0 = ausdruecklich unbegrenzt, null (nur bei nur_ich) = keins. */
    tageslimitBesucher: number | null;
    /** Klartext dazu, fuer Menschen: "500 per day (Europe/Berlin)", "unlimited (explicit)" oder null bei nur_ich. */
    besucherLimit: string | null;
    /** Aufrufe durch Besucher heute (Europe/Berlin). */
    besucherHeute: number;
}

/**
 * Eingabe fuer set (REST POST /api/keys, MCP set_key).
 *   - mit `id`: genau diesen eigenen Schluessel aendern; jedes fehlende Feld bleibt, `null` leert `kennelGrants`,
 *     `quotaPerDay` und `tageslimitBesucher`. `secret` und `allowedDomains` sind dann optional, `alias` muss passen.
 *   - mit `neu: true`: einen weiteren Schluessel unter dem Alias anlegen.
 *   - sonst (wie vor Teil 6): anlegen, oder den einen vorhandenen ersetzen; gibt es mehrere, 409 mehrere_schluessel.
 */
export interface UserKeyInput {
    alias?: unknown;
    secret?: unknown;
    allowedDomains?: unknown;
    /** Kennel-Lineages, in deren Laeufen dieser Key auch fuer fremde Runner gilt (8.8) — nur mit quotaPerDay. */
    kennelGrants?: unknown;
    quotaPerDay?: unknown;
    id?: unknown;
    neu?: unknown;
    nutzung?: unknown;
    tageslimitBesucher?: unknown;
}

/** Nur die Tabelle, die der Key-Store braucht — Tests reichen denselben Client. */
export type KeyStorePrisma = Pick<PrismaClient, 'userKey'>;

/** Wer verwaltet — die AuthCtx-Form von REST und MCP. */
export interface KeyStoreIdentityCtx {
    user?: { id: string } | null;
    isSuperUser?: boolean;
}

/** Tag im UTC-Kalender (wie KennelCallDaily) — Reset-Marke der Quota. */
export function keyQuotaDay(d: Date): string {
    return d.toISOString().slice(0, 10);
}

/**
 * Die Master-Keys aus der Env. Verschluesselt wird mit der hoechsten Version, entschluesselt mit
 * der Version der Zeile. Validierung wie `mcp/auth/jwt.ts`: hex, genau 64 Zeichen.
 */
export class MasterKeyring {
    private constructor(private readonly byVersion: Map<number, Buffer>) {}

    /** null, wenn KEYSTORE_MASTER_KEY_V1 fehlt; wirft mit Erklaerung bei falschem Format. */
    static fromEnv(env: NodeJS.ProcessEnv): MasterKeyring | null {
        if (!(env.KEYSTORE_MASTER_KEY_V1 || '').trim()) return null;
        const keys = new Map<number, Buffer>();
        for (const [name, raw] of Object.entries(env)) {
            const m = MASTER_KEY_ENV_RX.exec(name);
            const hex = (raw || '').trim();
            if (!m || !hex) continue;
            keys.set(Number(m[1]), MasterKeyring.parseHex(name, hex));
        }
        return new MasterKeyring(keys);
    }

    /** Fuer Tests und das Rotations-Skript: Versionen direkt aus Byte-Puffern. */
    static fromKeys(keys: Record<number, Buffer>): MasterKeyring {
        const map = new Map<number, Buffer>();
        for (const [version, key] of Object.entries(keys)) {
            if (key.length !== 32) throw new Error(`master key V${version}: 32 bytes required`);
            map.set(Number(version), key);
        }
        return new MasterKeyring(map);
    }

    private static parseHex(name: string, hex: string): Buffer {
        if (!/^[0-9a-fA-F]+$/.test(hex)) {
            throw new Error(`${name} must be a hex string (only 0-9, a-f).`);
        }
        if (hex.length !== 64) {
            throw new Error(
                `${name} must be 64 hex chars (32 bytes for AES-256-GCM), got ${hex.length}. Generate one with:\n` +
                    "  node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\"",
            );
        }
        return Buffer.from(hex, 'hex');
    }

    get currentVersion(): number {
        return Math.max(...this.byVersion.keys());
    }

    keyFor(version: number): Buffer | undefined {
        return this.byVersion.get(version);
    }

    /**
     * Verschluesseln mit der aktuellen Version. Die Zeilen-Identitaet (owner, alias) ist AAD:
     * ein Chiffrat, das in eine fremde Zeile kopiert wird, entschluesselt dort nicht.
     */
    seal(ownerId: string, alias: string, secret: string): Pick<UserKeyRow, 'ciphertext' | 'iv' | 'authTag' | 'keyVersion'> {
        const keyVersion = this.currentVersion;
        const iv = randomBytes(12);
        const cipher = createCipheriv(CIPHER, this.keyFor(keyVersion)!, iv);
        cipher.setAAD(MasterKeyring.aadOf(ownerId, alias));
        const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
        return {
            ciphertext: ciphertext.toString('base64'),
            iv: iv.toString('base64'),
            authTag: cipher.getAuthTag().toString('base64'),
            keyVersion,
        };
    }

    /** Entschluesseln; wirft bei unbekannter Version oder falschem Tag (falscher Master-Key). */
    open(row: Pick<UserKeyRow, 'ownerId' | 'alias' | 'ciphertext' | 'iv' | 'authTag' | 'keyVersion'>): string {
        const key = this.keyFor(row.keyVersion);
        if (!key) throw new Error(`unknown keyVersion ${row.keyVersion}`);
        const decipher = createDecipheriv(CIPHER, key, Buffer.from(row.iv, 'base64'));
        decipher.setAAD(MasterKeyring.aadOf(row.ownerId, row.alias));
        decipher.setAuthTag(Buffer.from(row.authTag, 'base64'));
        return Buffer.concat([decipher.update(Buffer.from(row.ciphertext, 'base64')), decipher.final()]).toString('utf8');
    }

    /**
     * Ein Fingerabdruck des Werts fuer Cache-Schluessel (Teil 6): HMAC-SHA256 mit einem aus dem aktuellen Master-Key
     * abgeleiteten Schluessel, 16 Hex-Zeichen. Stabil fuer denselben Wert, ohne Master-Key weder umkehrbar noch
     * nachrechenbar; eine Rotation aendert ihn (dann nur Cache-Fehlschlaege).
     */
    fingerabdruck(secret: string): string {
        const abgeleitet = createHmac('sha256', this.keyFor(this.currentVersion)!).update('slopdogs:schluessel-fingerabdruck:v1').digest();
        return createHmac('sha256', abgeleitet).update(secret, 'utf8').digest('hex').slice(0, 16);
    }

    private static aadOf(ownerId: string, alias: string): Buffer {
        return Buffer.from(`${ownerId}\u0000${alias}`, 'utf8');
    }
}

/** Ein Hostname wie `api.example.com` oder eine Wildcard `*.example.com` — nie eine IP, nie ein Einzel-Label. */
function normalizeDomain(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    const d = raw.trim().toLowerCase().replace(/\.$/, '');
    const wildcard = d.startsWith('*.');
    const host = wildcard ? d.slice(2) : d;
    if (!host || host.length > 253 || isIP(host)) return null;
    const labels = host.split('.');
    if (labels.length < 2 || !labels.every((l) => HOST_LABEL_RX.test(l))) return null;
    return wildcard ? `*.${host}` : host;
}

/** Die Allowlist aus der Eingabe: mindestens eine gueltige Domain, sonst invalid_domains. */
export function normalizeAllowedDomains(input: unknown): string[] {
    const list = Array.isArray(input) ? input : [];
    const out = [...new Set(list.map(normalizeDomain))];
    if (out.length === 0 || out.length > MAX_DOMAINS || out.some((d) => d === null)) {
        throw new KeyStoreError(
            400,
            'invalid_domains',
            `allowedDomains: 1-${MAX_DOMAINS} hostnames required (api.example.com or *.example.com; no IPs, no single labels).`,
        );
    }
    return out as string[];
}

/** Ist der Host erlaubt? Exakt, oder `*.suffix` fuer echte Subdomains (nicht die Domain selbst). */
export function hostAllowedBy(host: string, allowedDomains: readonly string[]): boolean {
    const h = host.trim().toLowerCase().replace(/\.$/, '');
    return allowedDomains.some((d) => (d.startsWith('*.') ? h.endsWith(d.slice(1)) : h === d));
}

/**
 * Deckt die Allowlist eines Schluessels diese (von einem Dog verlangte) Domain? Eine Wildcard nur durch dieselbe
 * Wildcard; ein Host exakt oder durch eine passende Wildcard.
 */
export function domainGedeckt(erlaubt: readonly string[], domain: string): boolean {
    if (erlaubt.includes(domain)) return true;
    return !domain.startsWith('*.') && hostAllowedBy(domain, erlaubt);
}

function parseCsv(csv: string | null | undefined): string[] {
    return (csv || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
}

/**
 * Der Key-Store. Verwaltung (set/list/delete) je Besitzer; Aufloesung und Entschluesselung nur fuer
 * die Host-Capability. Ein Fehler beim Entschluesseln (falscher Master-Key, unbekannte keyVersion)
 * wird einmal je Prozess geloggt und als `key_undecryptable:<alias>` gemeldet — ohne Absturz.
 */
export class KeyStoreService {
    private undecryptableLogged = false;

    constructor(
        private readonly prisma: KeyStorePrisma,
        private readonly keyring: MasterKeyring | null,
        private readonly options: { superuserOwner?: string | null } = {},
    ) {}

    /**
     * Aus der Env: Master-Keys und — nur lokal (development) — KEYSTORE_SUPERUSER_OWNER. Ein falsch
     * geformter Master-Key schaltet den Store aus (laut, einmal), statt den Dienst zu stoppen.
     */
    static fromEnv(prisma: KeyStorePrisma, env: NodeJS.ProcessEnv = process.env): KeyStoreService {
        let keyring: MasterKeyring | null = null;
        try {
            keyring = MasterKeyring.fromEnv(env);
        } catch (err) {
            console.error(`[KeyStore] aus — ${(err as Error).message}`);
        }
        if (!keyring) console.log('[KeyStore] aus (KEYSTORE_MASTER_KEY_V1 fehlt) — POST /api/keys antwortet 503 keystore_disabled.');
        const nodeEnv = (env.NODE_ENV || 'development').trim();
        const rawOwner = (env.KEYSTORE_SUPERUSER_OWNER || '').trim();
        const superuserOwner = rawOwner && nodeEnv === 'development' ? rawOwner : null;
        if (rawOwner && !superuserOwner) console.warn(`[KeyStore] KEYSTORE_SUPERUSER_OWNER ignoriert (NODE_ENV=${nodeEnv}; nur lokal).`);
        if (superuserOwner)
            console.log('[KeyStore] KEYSTORE_SUPERUSER_OWNER gesetzt — Super-User-Laeufe nutzen die Keys dieses Nutzers (nur lokal).');
        return new KeyStoreService(prisma, keyring, { superuserOwner });
    }

    get enabled(): boolean {
        return this.keyring !== null;
    }

    /**
     * Der Master-Keyring fuer andere verschluesselte Geheimnisse derselben Art (UserVerbindung: Refresh-Tokens).
     * null, wenn der Key-Store aus ist. Gibt keinen Klartext heraus — nur seal/open mit eigener AAD.
     */
    get masterKeyring(): MasterKeyring | null {
        return this.keyring;
    }

    /**
     * Wem gehoeren die Keys dieses Aufrufers? Die echte user.id; der Super-User ohne user nur, wenn
     * lokal KEYSTORE_SUPERUSER_OWNER gesetzt ist — sonst niemand (fail-closed).
     */
    identityOf(ctx: KeyStoreIdentityCtx | null | undefined): string | null {
        const userId = ctx?.user?.id;
        if (typeof userId === 'string' && userId.length > 0) return userId;
        if (ctx?.isSuperUser) return this.options.superuserOwner ?? null;
        return null;
    }

    /** Wie identityOf, aber als Fehler: 403 no_identity (Super-User ohne user), 503 wenn der Store aus ist. */
    requireOwner(ctx: KeyStoreIdentityCtx | null | undefined): string {
        const owner = this.identityOf(ctx);
        if (!owner) throw new KeyStoreError(403, 'no_identity', 'Keys belong to a real user — log in (the super-user has no identity).');
        if (!this.enabled) throw new KeyStoreError(503, 'keystore_disabled', 'The key store is off on this server.');
        return owner;
    }

    /**
     * Anlegen, aendern oder ersetzen (Regeln an `UserKeyInput`). Antwort: die maskierte Sicht der betroffenen Zeile.
     * Fehler: 400 (Eingabe), 404 not_found (fremde oder unbekannte id), 409 mehrere_schluessel / zu_viele_schluessel.
     */
    async set(ownerId: string, input: UserKeyInput, now: Date = new Date()): Promise<KeyView> {
        this.requireKeyring();
        if (input.id !== undefined && input.id !== null) return this.aendere(ownerId, input, now);
        const alias = KeyStoreService.validAlias(input.alias);
        if (input.neu !== undefined && typeof input.neu !== 'boolean') {
            throw new KeyStoreError(400, 'invalid_neu', 'neu: true adds another key under the alias; leave it out to create or replace.');
        }
        const vorhandene = await this.findRows(ownerId, alias);
        if (input.neu === true || vorhandene.length === 0) {
            if (vorhandene.length >= MAX_KEYS_PER_ALIAS) {
                throw new KeyStoreError(409, 'zu_viele_schluessel', `At most ${MAX_KEYS_PER_ALIAS} keys per alias.`);
            }
            return this.lege(ownerId, alias, input, now);
        }
        if (vorhandene.length > 1) throw KeyStoreService.mehrdeutig(alias, vorhandene.length);
        return this.ersetze(vorhandene[0], input, now);
    }

    /** Nur die eigenen, maskiert; je Alias in der Reihenfolge, in der die Aufloesung sie nimmt (aelteste zuerst). */
    async list(ownerId: string, now: Date = new Date()): Promise<KeyView[]> {
        const rows = await this.prisma.userKey.findMany({
            where: { ownerId },
            orderBy: [{ alias: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
        });
        return (rows as UserKeyRow[]).map((r) => KeyStoreService.viewOf(r, now));
    }

    /**
     * Loeschen: mit `id` genau diese eigene Zeile (passt `alias` nicht, bleibt sie); ohne `id` der eine Schluessel unter
     * dem Alias — gibt es mehrere, 409 mehrere_schluessel. true, wenn eine eigene Zeile fiel; fremd und unbekannt sind
     * gleich (false).
     */
    async delete(ownerId: string, alias: string, id?: string | null): Promise<boolean> {
        if (typeof alias !== 'string' || !KEY_ALIAS_RX.test(alias)) return false;
        if (id !== undefined && id !== null && id !== '') {
            if (typeof id !== 'string' || !KEY_ID_RX.test(id)) return false;
            const { count } = await this.prisma.userKey.deleteMany({ where: { id, ownerId, alias } });
            return count > 0;
        }
        const rows = await this.findRows(ownerId, alias);
        if (rows.length === 0) return false;
        if (rows.length > 1) throw KeyStoreService.mehrdeutig(alias, rows.length);
        const { count } = await this.prisma.userKey.deleteMany({ where: { id: rows[0].id, ownerId } });
        return count > 0;
    }

    /** Alle Zeilen des Besitzers unter dem Alias, aelteste zuerst — fuer die Aufloesung, nie fuer eine Antwort. */
    async findRows(ownerId: string, alias: string): Promise<UserKeyRow[]> {
        return (await this.prisma.userKey.findMany({
            where: { ownerId, alias },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        })) as UserKeyRow[];
    }

    /**
     * Sandbox `keys.fetch` (Regel seit Teil 6): unter mehreren Schluesseln des Runners der aelteste, dessen Allowlist den
     * Ziel-Host erlaubt; erlaubt ihn keiner, der aelteste (der Aufruf scheitert dann an domain_not_allowed, wie vorher).
     * Nutzung und Besucher-Limit spielen hier keine Rolle — es sind die eigenen Schluessel des Runners.
     */
    async findRow(ownerId: string, alias: string, host?: string): Promise<UserKeyRow | null> {
        const rows = await this.findRows(ownerId, alias);
        if (host) {
            const passend = rows.find((r) => hostAllowedBy(host, KeyStoreService.allowedDomainsOf(r)));
            if (passend) return passend;
        }
        return rows[0] ?? null;
    }

    /**
     * Ein Key des Kennel-Owners, den er diesem Kennel freigegeben hat (8.8) — fuer Laeufe fremder
     * Runner. Nur mit Eintrag in kennelGrants; die Pflicht-Quota deckelt, was das kostet. Bei mehreren der aelteste
     * passende (Host erlaubt, sonst der aelteste mit Freigabe).
     */
    async findGrantedRow(ownerId: string, alias: string, kennelLineageId: string, host?: string): Promise<UserKeyRow | null> {
        const rows = (await this.findRows(ownerId, alias)).filter(
            (row) => row.quotaPerDay !== null && row.quotaPerDay !== undefined && parseCsv(row.kennelGrants).includes(kennelLineageId),
        );
        if (host) {
            const passend = rows.find((r) => hostAllowedBy(host, KeyStoreService.allowedDomainsOf(r)));
            if (passend) return passend;
        }
        return rows[0] ?? null;
    }

    /**
     * Base-Dog im Lauf, Schritt 1 (Teil 6): der aelteste eigene Schluessel unter dem Alias, dessen Allowlist jede vom
     * Dog verlangte Domain deckt — gleich welche Nutzung.
     */
    async eigenerFuerDog(ownerId: string, alias: string, domains: readonly string[]): Promise<UserKeyRow | null> {
        const rows = await this.findRows(ownerId, alias);
        return rows.find((r) => KeyStoreService.decktAlle(r, domains)) ?? null;
    }

    /**
     * Base-Dog im Lauf, Schritt 2 (Teil 6): der aelteste Schluessel des Kennel-Besitzers mit Nutzung `besucher`, der jede
     * verlangte Domain deckt und dessen Tageslimit fuer Besucher heute (Europe/Berlin) noch nicht erreicht ist.
     */
    async besucherSchluesselFuerDog(
        ownerId: string,
        alias: string,
        domains: readonly string[],
        now: Date = new Date(),
    ): Promise<UserKeyRow | null> {
        const heute = besucherTagVon(now);
        const rows = await this.findRows(ownerId, alias);
        return (
            rows.find((r) => r.nutzung === 'besucher' && KeyStoreService.decktAlle(r, domains) && KeyStoreService.besucherFrei(r, heute)) ??
            null
        );
    }

    /**
     * Wie viel Besucher-Nutzung heute noch frei ist (Anzeige, z. B. Knopf der Shell): null = der Besitzer hat unter dem Alias keinen
     * Besucher-Schluessel fuer diese Domains; 'erreicht' = Tageslimit heute aufgebraucht; sonst { rest: null } (unbegrenzt) oder
     * die Zahl der verbleibenden Nutzungen. Zaehlt nichts.
     */
    async besucherRest(
        ownerId: string,
        alias: string,
        domains: readonly string[],
        now: Date = new Date(),
        /** Ein zusaetzlicher Tagesdeckel des Aufrufers (z. B. die Shell): gilt auch bei "unbegrenzt" und gegen die Summe des Tages. */
        deckel?: number,
    ): Promise<{ rest: number | null } | 'erreicht' | null> {
        const heute = besucherTagVon(now);
        const rows = (await this.findRows(ownerId, alias)).filter((r) => r.nutzung === 'besucher' && KeyStoreService.decktAlle(r, domains));
        if (rows.length === 0) return null;
        const benutzt = (r: Pick<UserKeyRow, 'besucherTag' | 'besucherHeute'>): number => (r.besucherTag === heute ? r.besucherHeute : 0);
        const frei = rows.find((r) => KeyStoreService.besucherFrei(r, heute) && (deckel === undefined || benutzt(r) < deckel));
        if (!frei) return 'erreicht';
        const limit = frei.tageslimitBesucher;
        const ausLimit = limit === null || limit === undefined || limit === BESUCHER_UNBEGRENZT ? null : Math.max(0, limit - benutzt(frei));
        const ausDeckel = deckel === undefined ? null : Math.max(0, deckel - benutzt(frei));
        if (ausLimit === null) return { rest: ausDeckel };
        return { rest: ausDeckel === null ? ausLimit : Math.min(ausLimit, ausDeckel) };
    }

    /**
     * Ein Aufruf durch einen Besucher (Teil 6), atomar in der Datenbank: am selben Tag (Europe/Berlin) nur hoch, solange
     * das Limit nicht erreicht ist; an einem neuen Tag zaehlt der Aufruf als erster. Nur solange die Zeile noch auf
     * `besucher` steht — nimmt der Besitzer die Freigabe mitten im Lauf zurueck, gilt der Schluessel nicht mehr.
     * Ohne Limit wird nur gezaehlt (Anzeige). false = Limit erreicht oder Freigabe weg. Das Limit kommt aus der Zeile
     * in der Datenbank (Feldvergleich), nicht aus dem Stand beim Aufloesen: setzt oder senkt der Besitzer es mitten in
     * einem Lauf, gilt es ab dem naechsten Aufruf.
     */
    async zaehleBesucher(row: Pick<UserKeyRow, 'id'>, now: Date = new Date(), deckel?: number): Promise<boolean> {
        const heute = besucherTagVon(now);
        // N8: ein Deckel des Aufrufers (z. B. die Shell) steckt in derselben atomaren Bedingung wie das Limit — gilt auch bei "unbegrenzt".
        const unterDeckel = deckel === undefined ? [] : [{ besucherHeute: { lt: deckel } }];
        if (deckel !== undefined && deckel < 1) return false;
        // 0 = ausdruecklich unbegrenzt; ohne Limit (null) zaehlt nichts (fail-closed, eine besucher-Zeile hat immer eines).
        const unterLimit = [
            { tageslimitBesucher: BESUCHER_UNBEGRENZT },
            { besucherHeute: { lt: this.prisma.userKey.fields.tageslimitBesucher } },
        ];
        // Zwei Durchlaeufe: setzt ein gleichzeitiger erster Aufruf des Tages gerade den Tag, zaehlt der zweite hoch.
        for (let versuch = 0; versuch < 2; versuch++) {
            const gleicherTag = await this.prisma.userKey.updateMany({
                where: { id: row.id, nutzung: 'besucher', besucherTag: heute, OR: unterLimit, AND: unterDeckel },
                data: { besucherHeute: { increment: 1 } },
            });
            if (gleicherTag.count > 0) return true;
            const neuerTag = await this.prisma.userKey.updateMany({
                where: {
                    id: row.id,
                    nutzung: 'besucher',
                    tageslimitBesucher: { not: null },
                    OR: [{ besucherTag: null }, { besucherTag: { not: heute } }],
                },
                data: { besucherHeute: 1, besucherTag: heute },
            });
            if (neuerTag.count > 0) return true;
        }
        return false;
    }

    /** Fingerabdruck eines Werts fuer Cache-Schluessel (MasterKeyring.fingerabdruck). */
    fingerabdruck(secret: string): string {
        return this.requireKeyring().fingerabdruck(secret);
    }

    /**
     * Darf ein Besucher-Aufruf heute noch (Vorauswahl; gezaehlt wird atomar in zaehleBesucher)? 0 = ausdruecklich
     * unbegrenzt; ohne Limit (null) nie — eine besucher-Zeile hat immer eines (fail-closed).
     */
    private static besucherFrei(r: Pick<UserKeyRow, 'tageslimitBesucher' | 'besucherTag' | 'besucherHeute'>, heute: string): boolean {
        const limit = r.tageslimitBesucher;
        if (limit === null || limit === undefined) return false;
        if (limit === BESUCHER_UNBEGRENZT) return true;
        return r.besucherTag !== heute || r.besucherHeute < limit;
    }

    /**
     * Das Limit, das gespeichert wird: bei nur_ich keins (ein frueheres 0 ueberlebt den Wechsel nicht), bei besucher ohne
     * Angabe der Standard.
     */
    private static limitFuer(nutzung: string, limit: number | null | undefined): number | null {
        if (nutzung !== 'besucher') return null;
        return limit === null || limit === undefined ? BESUCHER_TAGESLIMIT_STANDARD : limit;
    }

    private async lege(ownerId: string, alias: string, input: UserKeyInput, now: Date): Promise<KeyView> {
        const secret = KeyStoreService.validSecret(input.secret);
        const allowedDomains = normalizeAllowedDomains(input.allowedDomains);
        const quotaPerDay = KeyStoreService.validQuota(input.quotaPerDay);
        const kennelGrants = KeyStoreService.validGrants(input.kennelGrants);
        KeyStoreService.pruefeGrants(kennelGrants, quotaPerDay);
        const row = await this.prisma.userKey.create({
            data: {
                ownerId,
                alias,
                last4: secret.slice(-4),
                ...this.requireKeyring().seal(ownerId, alias, secret),
                allowedDomains: allowedDomains.join(','),
                kennelGrants: kennelGrants.length > 0 ? kennelGrants.join(',') : null,
                quotaPerDay,
                nutzung: KeyStoreService.validNutzung(input.nutzung) ?? 'nur_ich',
                tageslimitBesucher: KeyStoreService.limitFuer(
                    KeyStoreService.validNutzung(input.nutzung) ?? 'nur_ich',
                    KeyStoreService.validTageslimit(input.tageslimitBesucher),
                ),
            },
        });
        return KeyStoreService.viewOf(row as UserKeyRow, now);
    }

    /** Wie vor Teil 6 (Upsert): Wert und Domains Pflicht, Freigaben und Quota werden ersetzt; Nutzung und Limit bleiben, wenn nicht genannt. */
    private async ersetze(row: UserKeyRow, input: UserKeyInput, now: Date): Promise<KeyView> {
        const secret = KeyStoreService.validSecret(input.secret);
        const allowedDomains = normalizeAllowedDomains(input.allowedDomains);
        const quotaPerDay = KeyStoreService.validQuota(input.quotaPerDay);
        const kennelGrants = KeyStoreService.validGrants(input.kennelGrants);
        KeyStoreService.pruefeGrants(kennelGrants, quotaPerDay);
        const nutzung = KeyStoreService.validNutzung(input.nutzung);
        const tageslimit = KeyStoreService.validTageslimit(input.tageslimitBesucher);
        return this.schreibe(
            row,
            {
                last4: secret.slice(-4),
                ...this.requireKeyring().seal(row.ownerId, row.alias, secret),
                allowedDomains: allowedDomains.join(','),
                kennelGrants: kennelGrants.length > 0 ? kennelGrants.join(',') : null,
                quotaPerDay,
                ...(nutzung !== undefined ? { nutzung } : {}),
                tageslimitBesucher: KeyStoreService.limitFuer(
                    nutzung ?? row.nutzung,
                    tageslimit !== undefined ? tageslimit : row.tageslimitBesucher,
                ),
            },
            now,
        );
    }

    /** Genau eine eigene Zeile aendern; nur genannte Felder. */
    private async aendere(ownerId: string, input: UserKeyInput, now: Date): Promise<KeyView> {
        if (typeof input.id !== 'string' || !KEY_ID_RX.test(input.id))
            throw new KeyStoreError(400, 'invalid_id', 'id: the id from list_keys.');
        const row = (await this.prisma.userKey.findFirst({ where: { id: input.id, ownerId } })) as UserKeyRow | null;
        if (!row) throw new KeyStoreError(404, 'not_found', 'Key not found');
        if (input.alias !== undefined && input.alias !== row.alias) {
            throw new KeyStoreError(
                400,
                'alias_unveraenderlich',
                'The alias of a key cannot change — add a new key under the other alias.',
            );
        }
        if (input.neu === true) throw new KeyStoreError(400, 'invalid_neu', 'neu and id exclude each other.');
        const data: Record<string, unknown> = {};
        if (input.secret !== undefined) {
            const secret = KeyStoreService.validSecret(input.secret);
            Object.assign(data, { last4: secret.slice(-4), ...this.requireKeyring().seal(row.ownerId, row.alias, secret) });
        }
        if (input.allowedDomains !== undefined) data.allowedDomains = normalizeAllowedDomains(input.allowedDomains).join(',');
        const quotaPerDay = input.quotaPerDay !== undefined ? KeyStoreService.validQuota(input.quotaPerDay) : (row.quotaPerDay ?? null);
        const kennelGrants =
            input.kennelGrants !== undefined ? KeyStoreService.validGrants(input.kennelGrants) : parseCsv(row.kennelGrants);
        KeyStoreService.pruefeGrants(kennelGrants, quotaPerDay);
        if (input.quotaPerDay !== undefined) data.quotaPerDay = quotaPerDay;
        if (input.kennelGrants !== undefined) data.kennelGrants = kennelGrants.length > 0 ? kennelGrants.join(',') : null;
        const nutzung = KeyStoreService.validNutzung(input.nutzung);
        if (nutzung !== undefined) data.nutzung = nutzung;
        const tageslimit = KeyStoreService.validTageslimit(input.tageslimitBesucher);
        data.tageslimitBesucher = KeyStoreService.limitFuer(
            nutzung ?? row.nutzung,
            tageslimit !== undefined ? tageslimit : row.tageslimitBesucher,
        );
        return this.schreibe(row, data, now);
    }

    private async schreibe(row: UserKeyRow, data: Record<string, unknown>, now: Date): Promise<KeyView> {
        const { count } = await this.prisma.userKey.updateMany({ where: { id: row.id, ownerId: row.ownerId }, data });
        if (count === 0) throw new KeyStoreError(404, 'not_found', 'Key not found');
        const neu = (await this.prisma.userKey.findFirst({ where: { id: row.id, ownerId: row.ownerId } })) as UserKeyRow | null;
        if (!neu) throw new KeyStoreError(404, 'not_found', 'Key not found');
        return KeyStoreService.viewOf(neu, now);
    }

    private static mehrdeutig(alias: string, anzahl: number): KeyStoreError {
        return new KeyStoreError(
            409,
            'mehrere_schluessel',
            `There are ${anzahl} keys under "${alias}" — pass the id from list_keys to change or delete one, or neu: true to add another.`,
        );
    }

    private static decktAlle(row: UserKeyRow, domains: readonly string[]): boolean {
        const erlaubt = KeyStoreService.allowedDomainsOf(row);
        return domains.length > 0 && domains.every((d) => domainGedeckt(erlaubt, d));
    }

    private static pruefeGrants(kennelGrants: string[], quotaPerDay: number | null): void {
        if (kennelGrants.length > 0 && quotaPerDay === null) {
            throw new KeyStoreError(
                400,
                'quota_required',
                'kennelGrants need quotaPerDay — a granted key is used by other people, so it gets a daily cap.',
            );
        }
    }

    /** Der Klartext — nur im Speicher der Capability. Wirft key_undecryptable:<alias>. */
    decrypt(row: UserKeyRow): string {
        const keyring = this.keyring;
        try {
            if (!keyring) throw new Error('key store off');
            return keyring.open(row);
        } catch (err) {
            if (!this.undecryptableLogged) {
                this.undecryptableLogged = true;
                console.error(
                    `[KeyStore] Schluessel nicht entschluesselbar (keyVersion ${row.keyVersion}: ${(err as Error).message}) — falscher Master-Key oder Rotation unvollstaendig. Einmal je Prozess gemeldet.`,
                );
            }
            throw new KeyStoreError(500, `key_undecryptable:${row.alias}`, `key_undecryptable:${row.alias}`);
        }
    }

    /**
     * Quota je Key (4c.4 Schritt 4), atomar in der Datenbank: am selben Tag nur hoch, solange
     * usedToday < quotaPerDay; an einem neuen Tag zaehlt der Aufruf als erster. false = erschoepft.
     */
    async consumeQuota(row: UserKeyRow, now: Date = new Date()): Promise<boolean> {
        if (row.quotaPerDay === null || row.quotaPerDay === undefined) return true;
        const today = keyQuotaDay(now);
        const sameDay = await this.prisma.userKey.updateMany({
            where: { id: row.id, usedDayStamp: today, usedToday: { lt: row.quotaPerDay } },
            data: { usedToday: { increment: 1 } },
        });
        if (sameDay.count > 0) return true;
        if (row.quotaPerDay < 1) return false;
        const newDay = await this.prisma.userKey.updateMany({
            where: { id: row.id, OR: [{ usedDayStamp: null }, { usedDayStamp: { not: today } }] },
            data: { usedToday: 1, usedDayStamp: today },
        });
        return newDay.count > 0;
    }

    /** lastUsedAt nach einem Aufruf — best effort, ein Fehler kostet nur die Anzeige. */
    async touch(rowId: string, now: Date = new Date()): Promise<void> {
        try {
            await this.prisma.userKey.update({ where: { id: rowId }, data: { lastUsedAt: now } });
        } catch {
            /* Zeile inzwischen geloescht — nichts zu tun */
        }
    }

    /**
     * Umschluesseln auf die aktuelle Master-Key-Version (scripts/rotateKeystore.cjs). Batchweise,
     * ohne Ausgabe eines Werts; Zeilen, die nicht entschluesseln, bleiben unangetastet (failed).
     */
    async rotate(options: { ownerId?: string; batchSize?: number } = {}): Promise<{ target: number; rotated: number; failed: number }> {
        const keyring = this.requireKeyring();
        const target = keyring.currentVersion;
        const take = Math.max(1, options.batchSize ?? 100);
        let rotated = 0;
        let failed = 0;
        let cursor: string | undefined;
        for (;;) {
            const rows = (await this.prisma.userKey.findMany({
                where: { keyVersion: { not: target }, ...(options.ownerId ? { ownerId: options.ownerId } : {}) },
                orderBy: { id: 'asc' },
                take,
                ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            })) as UserKeyRow[];
            if (rows.length === 0) break;
            for (const row of rows) {
                let secret: string;
                try {
                    secret = keyring.open(row);
                } catch {
                    failed++;
                    continue;
                }
                const sealed = keyring.seal(row.ownerId, row.alias, secret);
                await this.prisma.userKey.updateMany({
                    where: { id: row.id, keyVersion: row.keyVersion },
                    data: sealed,
                });
                rotated++;
            }
            cursor = rows[rows.length - 1].id;
        }
        return { target, rotated, failed };
    }

    static viewOf(row: UserKeyRow, now: Date = new Date()): KeyView {
        return {
            id: row.id,
            alias: row.alias,
            last4: row.last4,
            allowedDomains: parseCsv(row.allowedDomains),
            kennelGrants: parseCsv(row.kennelGrants),
            quotaPerDay: row.quotaPerDay ?? null,
            createdAt: new Date(row.createdAt).toISOString(),
            lastUsedAt: row.lastUsedAt ? new Date(row.lastUsedAt).toISOString() : null,
            nutzung: row.nutzung === 'besucher' ? 'besucher' : 'nur_ich',
            tageslimitBesucher: row.tageslimitBesucher ?? null,
            besucherLimit: KeyStoreService.limitText(row),
            besucherHeute: row.besucherTag === besucherTagVon(now) ? (row.besucherHeute ?? 0) : 0,
        };
    }

    private static limitText(row: Pick<UserKeyRow, 'nutzung' | 'tageslimitBesucher'>): string | null {
        if (row.nutzung !== 'besucher') return null;
        const limit = row.tageslimitBesucher;
        if (limit === BESUCHER_UNBEGRENZT) return 'unlimited (explicit)';
        if (limit === null || limit === undefined) return 'none — visitors cannot use it until a limit is set';
        return `${limit} per day (Europe/Berlin)`;
    }

    static allowedDomainsOf(row: Pick<UserKeyRow, 'allowedDomains'>): string[] {
        return parseCsv(row.allowedDomains);
    }

    private requireKeyring(): MasterKeyring {
        if (!this.keyring) throw new KeyStoreError(503, 'keystore_disabled', 'The key store is off on this server.');
        return this.keyring;
    }

    private static validAlias(raw: unknown): string {
        if (typeof raw !== 'string' || !KEY_ALIAS_RX.test(raw)) {
            throw new KeyStoreError(
                400,
                'invalid_alias',
                'alias: 1-32 chars, lowercase a-z, 0-9, _ and -, starting with a letter or digit.',
            );
        }
        return raw;
    }

    private static validSecret(raw: unknown): string {
        if (typeof raw !== 'string' || raw.length < KEY_SECRET_MIN || raw.length > KEY_SECRET_MAX || /[\r\n\0]/.test(raw)) {
            throw new KeyStoreError(400, 'invalid_secret', `secret: ${KEY_SECRET_MIN}-${KEY_SECRET_MAX} chars, one line.`);
        }
        return raw;
    }

    private static validGrants(raw: unknown): string[] {
        if (raw === undefined || raw === null) return [];
        const list = Array.isArray(raw) ? raw : null;
        if (!list || list.length > MAX_GRANTS || list.some((g) => typeof g !== 'string' || !KENNEL_GRANT_RX.test(g))) {
            throw new KeyStoreError(400, 'invalid_grants', `kennelGrants: up to ${MAX_GRANTS} kennel lineage ids.`);
        }
        return [...new Set(list as string[])];
    }

    /** undefined = nicht genannt. */
    private static validNutzung(raw: unknown): KeyNutzung | undefined {
        if (raw === undefined) return undefined;
        if (typeof raw !== 'string' || !(KEY_NUTZUNGEN as readonly string[]).includes(raw)) {
            throw new KeyStoreError(
                400,
                'invalid_nutzung',
                "nutzung: 'nur_ich' (only you) or 'besucher' (also visitors of your own kennels).",
            );
        }
        return raw as KeyNutzung;
    }

    /** undefined = nicht genannt, null = Standard (500 bei besucher), 0 = ausdruecklich unbegrenzt. */
    private static validTageslimit(raw: unknown): number | null | undefined {
        if (raw === undefined) return undefined;
        if (raw === null) return null;
        if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > TAGESLIMIT_MAX) {
            throw new KeyStoreError(
                400,
                'invalid_tageslimit',
                `tageslimitBesucher: calls per day by visitors, an integer from 1 to ${TAGESLIMIT_MAX}; 0 = explicitly unlimited; ` +
                    `null = the default (${BESUCHER_TAGESLIMIT_STANDARD} for nutzung 'besucher').`,
            );
        }
        return raw;
    }

    private static validQuota(raw: unknown): number | null {
        if (raw === undefined || raw === null) return null;
        if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 1_000_000) {
            throw new KeyStoreError(400, 'invalid_quota', 'quotaPerDay: an integer from 1 to 1000000.');
        }
        return raw;
    }
}
