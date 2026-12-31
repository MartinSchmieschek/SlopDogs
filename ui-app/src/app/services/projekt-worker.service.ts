import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';

export type WorkerRolle = 'recherchieren' | 'planen' | 'bauen' | 'pruefen';

export type WorkerKann = 'web' | 'code' | 'bilder';

export interface IWorker extends IWorkerEingabe {
  wid: string;
  gesehenAm: number | null;
  stuecke: { knoten: number; zweck: WorkerRolle; bis: number }[];
}

/** The workers, approved tasks none of them can build, and model names to pick from with their usual level. */
export interface IWorkerListe {
  worker: IWorker[];
  ohneWorker: { knoten: number; titel: string; stufe: number | null; braucht: WorkerKann[]; still: boolean; recherche: boolean }[];
  modelle: { name: string; stufe: number }[];
}

export interface IWorkerEingabe {
  name: string;
  rollen: WorkerRolle[];
  einweisung: string;
  modell: string;
  /** 1 light, 2 medium, 3 strong */
  stufe: number;
  kann: WorkerKann[];
  /** How many tasks it may hold at the same time. */
  gleichzeitig: number;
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

  list(pid: string): Observable<IWorkerListe> {
    return this.http.get<IWorkerListe>(this.url(pid), { withCredentials: true });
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
