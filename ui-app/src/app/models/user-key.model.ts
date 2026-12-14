/**
 * Ein Schluessel im Key-Store (P4c), so wie die API ihn zeigt: maskiert. Den Wert gibt es nach dem
 * Speichern nie wieder — Dogs nutzen ihn ueber `keys.fetch` mit `{{key:<alias>}}`.
 * Die Flaeche dafuer entsteht in P6 (U7, `/account?tab=keys`).
 */
/** Wer den Schluessel nutzen darf: nur der Besitzer, oder auch Besucher seiner Kennels. */
export type KeyNutzung = 'nur_ich' | 'besucher';

export interface IUserKey {
  id: string;
  alias: string;
  last4: string;
  allowedDomains: string[];
  /** Kennel-Lineages, die den Key in fremden Laeufen nutzen duerfen (8.8); leer = nur der Besitzer. */
  kennelGrants: string[];
  quotaPerDay: number | null;
  createdAt: string;
  lastUsedAt: string | null;
  nutzung: KeyNutzung;
  /** Aufrufe je Tag durch Besucher; null = kein Limit. */
  /** Aufrufe je Tag durch Besucher: 0 = ausdruecklich unbegrenzt; bei besucher-Schluesseln immer gesetzt. */
  tageslimitBesucher: number | null;
  /** Klartext des Servers, z. B. "500 per day (Europe/Berlin)"; null bei nur_ich. */
  besucherLimit?: string | null;
  besucherHeute: number;
}

/** POST /api/keys — Upsert je Alias. */
export interface IUserKeyInput {
  /** Mit id: genau diesen Schluessel aendern (alle Felder ausser alias optional). */
  id?: string;
  /** true: weiteren Schluessel unter dem Alias anlegen. */
  neu?: boolean;
  alias: string;
  secret?: string;
  allowedDomains?: string[];
  nutzung?: KeyNutzung;
  /** 0 = unbegrenzt (ausdruecklich), null = zurueck auf den Standard (500), 1..1000000 = Limit. */
  tageslimitBesucher?: number | null;
  /** Opt-in (8.8): nur zusammen mit quotaPerDay. */
  kennelGrants?: string[];
  quotaPerDay?: number;
}

/** Fehlercodes der Key-Store-API (400/403/404/503). */
export type UserKeyErrorCode =
  | 'invalid_alias'
  | 'invalid_secret'
  | 'invalid_domains'
  | 'invalid_quota'
  | 'invalid_grants'
  | 'invalid_nutzung'
  | 'invalid_tageslimit'
  | 'invalid_id'
  | 'invalid_neu'
  | 'mehrere_schluessel'
  | 'zu_viele_schluessel'
  | 'alias_unveraenderlich'
  | 'quota_required'
  | 'no_identity'
  | 'not_found'
  | 'keystore_disabled';
