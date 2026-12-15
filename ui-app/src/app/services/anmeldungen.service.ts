import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import type { IAnmeldungenAntwort, ISchreibEingabe, ISchreibStand, IVerbindungGetrennt } from '../models/anmeldung.model';

/**
 * What the loaded dogs require (sign-ins and keys) and whether it is met for you — /api/anmeldungen,
 * cookie session. Disconnecting Google: DELETE /api/verbindungen/google; its write level: GET/PUT the same path; file limits: GET/PUT .../grenzen. Connecting is a full-page
 * navigation (see utils/anmeldungen.ts), not an HTTP call.
 */
@Injectable({ providedIn: 'root' })
export class AnmeldungenService {
  private http = inject(HttpClient);

  list(): Observable<IAnmeldungenAntwort> {
    return this.http.get<IAnmeldungenAntwort>('/api/anmeldungen');
  }

  disconnectGoogle(): Observable<IVerbindungGetrennt> {
    return this.http.delete<IVerbindungGetrennt>('/api/verbindungen/google');
  }

  /** May kennel runs write into your Drive: level, daily limit for visitors, today's use. */
  writeLevel(): Observable<ISchreibStand> {
    return this.http.get<ISchreibStand>('/api/verbindungen/google');
  }

  setWriteLevel(input: ISchreibEingabe): Observable<ISchreibStand> {
    return this.http.put<ISchreibStand>('/api/verbindungen/google', input);
  }
  // --- File limits (Teil 8): largest file and downloads by others per day. Independent of a Google connection. ---
  fileLimits(): Observable<IDateiGrenzenStand> {
    return this.http.get<IDateiGrenzenStand>('/api/verbindungen/google/grenzen');
  }

  setFileLimits(input: IDateiGrenzenEingabe): Observable<IDateiGrenzenStand> {
    return this.http.put<IDateiGrenzenStand>('/api/verbindungen/google/grenzen', input);
  }
}

/** GET/PUT /api/verbindungen/google/grenzen: the limits and today's count (midnight Europe/Berlin). 0 = unlimited for visitor limits. */
export interface IDateiGrenzenStand {
  ok: true;
  maxDateiMb: number;
  besucherAbrufeTag: number;
  besucherMbTag: number;
  heute: { tag: string; abrufe: number; mb: number };
}

export interface IDateiGrenzenEingabe {
  maxDateiMb?: number;
  besucherAbrufeTag?: number;
  besucherMbTag?: number;
}
