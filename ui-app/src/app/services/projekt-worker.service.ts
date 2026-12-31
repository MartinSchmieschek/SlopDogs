import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';

export type WorkerRolle = 'planen' | 'bauen' | 'pruefen';

export interface IWorker {
  wid: string;
  name: string;
  rollen: WorkerRolle[];
  einweisung: string;
  gesehenAm: number | null;
  stueck: { knoten: number; zweck: WorkerRolle; bis: number } | null;
}

export interface IWorkerEingabe {
  name: string;
  rollen: WorkerRolle[];
  einweisung: string;
}

/** A new key and how to connect with it, per program: shown once, in the answer that made it. */
export interface IWorkerKey {
  schluessel: string;
  einrichtung: { programm: string; hinweis: string; text: string }[];
}

/** Workers of a project (plugin `projekt`, `/api/projekt/:pid/worker`, browser session, owner only). */
@Injectable({ providedIn: 'root' })
export class ProjektWorkerService {
  private http = inject(HttpClient);

  list(pid: string): Observable<IWorker[]> {
    return this.http.get<IWorker[]>(this.url(pid), { withCredentials: true });
  }

  add(pid: string, e: IWorkerEingabe): Observable<IWorkerKey> {
    return this.http.post<IWorkerKey>(this.url(pid), e, { withCredentials: true });
  }

  change(pid: string, wid: string, e: IWorkerEingabe): Observable<unknown> {
    return this.http.put(this.url(pid, wid), e, { withCredentials: true });
  }

  newKey(pid: string, wid: string): Observable<IWorkerKey> {
    return this.http.post<IWorkerKey>(this.url(pid, wid) + '/schluessel', {}, { withCredentials: true });
  }

  remove(pid: string, wid: string): Observable<unknown> {
    return this.http.delete(this.url(pid, wid), { withCredentials: true });
  }

  private url(pid: string, wid?: string): string {
    return '/api/projekt/' + encodeURIComponent(pid) + '/worker' + (wid ? '/' + encodeURIComponent(wid) : '');
  }
}
