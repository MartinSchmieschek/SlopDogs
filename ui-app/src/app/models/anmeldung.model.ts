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
