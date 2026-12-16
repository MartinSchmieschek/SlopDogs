import type { IUserKey } from './user-key.model';

/** What one dog wants from a sign-in or key (GET /api/anmeldungen). */
export interface IAnmeldungVerlangtVon {
  dog: string;
  paket: string | null;
  version: string | null;
  wozu: string;
  rechte?: string[];
  domains?: string[];
}

interface IAnmeldungBasis {
  verlangtVon: IAnmeldungVerlangtVon[];
  /** Only when signed in. */
  erfuellt?: boolean;
}

export interface IAnmeldungGoogle extends IAnmeldungBasis {
  art: 'google';
  rechte: string[];
  fehlendeRechte?: string[];
  kontoMail?: string | null;
}

export interface IAnmeldungApiKey extends IAnmeldungBasis {
  art: 'apiKey';
  alias: string;
  domains: string[];
  fehlendeDomains?: string[];
  /** The signed-in user's own keys under this alias. */
  schluessel?: IUserKey[];
  /** Human-readable name from the declaring base dog, e.g. "Telegram bot". */
  titel?: string;
  /** What the key is used for. */
  beschreibung?: string;
  /** Provider conditions, e.g. "Paid tier required in the EEA". */
  hinweis?: string;
  /** https link where the user can get the key. */
  bezugUrl?: string;
  /** Relative setup page path, always /api/<plugin>/... */
  einrichtenPfad?: string;
}

export type IAnmeldungAnforderung = IAnmeldungGoogle | IAnmeldungApiKey;

export interface IGoogleVerbindung {
  verbunden: boolean;
  kontoMail: string | null;
  rechte: string[];
  createdAt: string | null;
  lastUsedAt: string | null;
  /** Google refused the stored grant (expired or revoked). */
  ungueltig?: boolean;
  ungueltigSeit?: string | null;
  /** ISO time of the last (re)connect. */
  verbundenSeit?: string | null;
  /** Estimated expiry (Google test mode: 7 days after connecting); null = none known. */
  laeuftVoraussichtlichAb?: string | null;
  /** True from 24 h before the estimated expiry on: warn and offer to reconnect. */
  ablaufHinweis?: boolean;
}

export interface IAnmeldungenAntwort {
  ok: true;
  angemeldet: boolean;
  anforderungen: IAnmeldungAnforderung[];
  google: {
    verfuegbar: boolean;
    verbindenPfad: string;
    verbindung?: IGoogleVerbindung;
  };
}

export interface IVerbindungGetrennt {
  ok: true;
  geloescht: boolean;
  widerrufen: boolean;
}

/** May kennel runs write into your Drive (Teil 7.9)? Off by default. */
export type SchreibStufe = 'aus' | 'nur_ich' | 'auch_andere';

/** GET/PUT /api/verbindungen/google: your connection's write level, daily limit for visitors and today's use. */
export interface ISchreibStand {
  ok: true;
  verbunden: boolean;
  schreibStufe?: SchreibStufe;
  schreibLimitDateien?: number;
  schreibLimitMb?: number;
  /** Written by visitors today (midnight Europe/Berlin). */
  schreibHeuteDateien?: number;
  schreibHeuteMb?: number;
  schreibTag?: string;
  /** What the level means, in words. */
  schreibFolge?: string;
}

export interface ISchreibEingabe {
  schreibStufe?: SchreibStufe;
  schreibLimitDateien?: number;
  schreibLimitMb?: number;
}
