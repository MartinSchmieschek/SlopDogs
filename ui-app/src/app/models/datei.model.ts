/** One file in the user's Drive folder (GET /api/dateien). */
export interface IDatei {
  id: string;
  name: string;
  mimeType: string;
  groesse: number | null;
  /** ISO time. */
  geaendert: string | null;
  /** Absolute public link, only while shared. */
  oeffentlich: string | null;
}

export interface IDateienListe {
  ok: true;
  ordner: string;
  dateien: IDatei[];
  naechsteSeite: string | null;
  maxBytes: number;
}

export interface IHochladeAdresse {
  ok: true;
  uploadUrl: string;
  /** Path to PUT the raw file to. */
  uploadPfad: string;
  method: 'PUT';
  expiresAt: string;
  maxBytes: number;
}

export interface IHochladeOptionen {
  ersetzeId?: string;
  freigeben?: boolean;
}

export interface IFreigabeAntwort {
  ok: true;
  oeffentlich: string;
}

export interface IUploadAntwort {
  ok: true;
  datei: IDatei;
}

/** Error body of /api/dateien; `verbindenPfad` comes with the 409 answers. */
export interface IDateiFehler {
  error: string;
  error_description?: string;
  verbindenPfad?: string;
}
