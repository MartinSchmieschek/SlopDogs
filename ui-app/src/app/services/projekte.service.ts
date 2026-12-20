import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Observable } from 'rxjs';

/**
 * Projects (plugin `projekt`, `/api/projekt`, cookie session of this origin). The server decides every right; the page only shows or
 * hides. Without the plugin the list answers 404. Types mirror core 0.3.10 (`ProjektSicht` and friends).
 */
@Injectable({ providedIn: 'root' })
export class ProjekteService {
  private http = inject(HttpClient);
  private readonly base = '/api/projekt';

  list(): Observable<IProjektListenEintrag[]> {
    return this.http.get<IProjektListenEintrag[]>(this.base, { withCredentials: true });
  }

  create(titel: string): Observable<{ pid: string }> {
    return this.http.post<{ pid: string }>(this.base, { titel }, { withCredentials: true });
  }

  get(pid: string): Observable<IProjektSicht> {
    return this.http.get<IProjektSicht>(this.url(pid), { withCredentials: true });
  }

  update(pid: string, input: { titel?: string; einstellung?: IProjektEinstellung }): Observable<IProjektSicht> {
    return this.http.put<IProjektSicht>(this.url(pid), input, { withCredentials: true });
  }

  bind(pid: string, input: { kennel: string; art: ProjektBindungsArt; arten?: string[] | null }): Observable<IProjektSicht> {
    return this.http.post<IProjektSicht>(`${this.url(pid)}/bindungen`, input, { withCredentials: true });
  }

  rebind(pid: string, kennel: string): Observable<IProjektSicht> {
    return this.http.post<IProjektSicht>(`${this.url(pid)}/bindungen/${encodeURIComponent(kennel)}/neu`, {}, { withCredentials: true });
  }

  unbind(pid: string, kennel: string): Observable<IProjektSicht> {
    return this.http.delete<IProjektSicht>(`${this.url(pid)}/bindungen/${encodeURIComponent(kennel)}`, { withCredentials: true });
  }

  remove(pid: string, titel: string): Observable<{ geloescht: true }> {
    return this.http.delete<{ geloescht: true }>(this.url(pid), { body: { titel }, withCredentials: true });
  }

  private url(pid: string): string {
    return `${this.base}/${encodeURIComponent(pid)}`;
  }
}

/** The readable text of a failed call: the server's `{ fehler, text }`, else a generic line. */
export function projektErrorText(e: unknown): string {
  const body = e instanceof HttpErrorResponse ? e.error : null;
  const text = body && typeof body === 'object' ? (body as { text?: unknown }).text : null;
  return typeof text === 'string' && text ? text : 'The request failed. Try again.';
}

export type ProjektRolle = 'besitzer' | 'editor' | 'leser' | 'anonym';
export type ProjektBindungsArt = 'voll' | 'lesen' | 'eingang' | 'gemini' | 'lauscher';

export interface IProjektListenEintrag {
  pid: string;
  titel: string;
  rolle: ProjektRolle;
  bindungen: number;
  tot: number;
}

export interface IProjektEinstellung {
  einwerfen: ProjektRolle;
  schreiben: ProjektRolle;
  freigeben: ProjektRolle;
  worker: ProjektRolle;
  abnahme: ProjektRolle;
  binden: ProjektRolle;
  besucher: boolean;
  lauscherSchreiben: boolean;
}

export interface IProjektBindungSicht {
  kennel: string;
  kennelName: string | null;
  art: ProjektBindungsArt;
  arten: string[] | null;
  gebundenVon: string;
  gebundenAls: string;
  lebt: boolean;
  /** `unbekannt`: the kennel could not be read just now — the state is open, not dead. */
  grund: 'kennel_fehlt' | 'neu_angelegt' | 'binder_ohne_recht' | 'unbekannt' | null;
  /** Listener bindings only: does it run, or why it rests; delivery markers (ms since epoch). */
  lauscher?: IProjektLauscherZustand | null;
}

export interface IProjektLauscherZustand {
  laeuft: boolean;
  /** Why it rests (editoren, nicht_bestaetigt, fremde_dogs, binder_nicht_besitzer, gesperrt, unbekannt, ...); null when it runs. */
  grund: string | null;
  /** Delivered up to this event number. */
  gemeldetBis: number;
  /** No run before this time (minimum gap or back-off after failures). */
  sperreBis: number | null;
  fehlerFolge: number;
  letzterLauf: number | null;
}

export interface IProjektSicht {
  pid: string;
  titel: string;
  besitzer: boolean;
  rolle: ProjektRolle;
  einstellung: IProjektEinstellung;
  bindungen: IProjektBindungSicht[];
}
