import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams, type HttpEvent } from '@angular/common/http';
import { Observable } from 'rxjs';
import type {
  IDateienListe, IFreigabeAntwort, IHochladeAdresse, IHochladeOptionen, IUploadAntwort,
} from '../models/datei.model';

/** The user's files in their own Google Drive folder — /api/dateien, cookie session. */
@Injectable({ providedIn: 'root' })
export class DateienService {
  private http = inject(HttpClient);

  list(seite?: string | null): Observable<IDateienListe> {
    const params = seite ? new HttpParams().set('seite', seite) : undefined;
    return this.http.get<IDateienListe>('/api/dateien', { params });
  }

  hochladeAdresse(name: string, opts: IHochladeOptionen = {}): Observable<IHochladeAdresse> {
    return this.http.post<IHochladeAdresse>('/api/dateien/hochladen-adresse', { name, ...opts });
  }

  /** PUT of the raw file to the one-time path; emits progress events. */
  upload(pfad: string, file: File): Observable<HttpEvent<IUploadAntwort>> {
    return this.http.request<IUploadAntwort>('PUT', pfad, {
      body: file,
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
      reportProgress: true,
      observe: 'events',
    });
  }

  freigeben(id: string): Observable<IFreigabeAntwort> {
    return this.http.post<IFreigabeAntwort>(`/api/dateien/${encodeURIComponent(id)}/freigabe`, {});
  }

  entziehen(id: string): Observable<{ ok: true; entzogen: boolean }> {
    return this.http.delete<{ ok: true; entzogen: boolean }>(`/api/dateien/${encodeURIComponent(id)}/freigabe`);
  }

  loeschen(id: string): Observable<{ ok: true }> {
    return this.http.delete<{ ok: true }>(`/api/dateien/${encodeURIComponent(id)}`);
  }
}
