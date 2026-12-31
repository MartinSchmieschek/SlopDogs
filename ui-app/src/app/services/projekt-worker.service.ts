import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, map } from 'rxjs';

export type WorkerRolle = 'planen' | 'bauen' | 'pruefen';

export interface IWorker {
  wid: string;
  name: string;
  rollen: WorkerRolle[];
  einweisung: string;
  angemeldet: boolean;
  codeBis: number | null;
  gesehenAm: number | null;
  stueck: { knoten: number; zweck: WorkerRolle; bis: number } | null;
}

export interface IWorkerEingabe {
  name: string;
  rollen: WorkerRolle[];
  einweisung: string;
}

/** Workers of a project (`/api/projekt-worker/verwaltung`, browser session, owner only). A code is shown once, in the answer that made it. */
@Injectable({ providedIn: 'root' })
export class ProjektWorkerService {
  private http = inject(HttpClient);

  list(pid: string): Observable<IWorker[]> {
    return this.http.get<{ daten: IWorker[] }>(this.url(pid), { withCredentials: true }).pipe(map((r) => r.daten));
  }

  add(pid: string, e: IWorkerEingabe): Observable<{ wid: string; code: string }> {
    return this.http.post<{ daten: { wid: string; code: string } }>(this.url(pid), e, { withCredentials: true }).pipe(map((r) => r.daten));
  }

  change(pid: string, wid: string, e: IWorkerEingabe): Observable<unknown> {
    return this.http.put(this.url(pid, wid), e, { withCredentials: true });
  }

  newCode(pid: string, wid: string): Observable<{ code: string }> {
    return this.http.post<{ daten: { code: string } }>(this.url(pid, wid) + '/code', {}, { withCredentials: true }).pipe(map((r) => r.daten));
  }

  remove(pid: string, wid: string): Observable<unknown> {
    return this.http.delete(this.url(pid, wid), { withCredentials: true });
  }

  private url(pid: string, wid?: string): string {
    return '/api/projekt-worker/verwaltung/' + encodeURIComponent(pid) + (wid ? '/' + encodeURIComponent(wid) : '');
  }
}
