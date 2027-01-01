import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';

/** Is the plugin `projekt` there? Without it the list answers 404. Everything else is on the plugin's own page. */
@Injectable({ providedIn: 'root' })
export class ProjekteService {
  private http = inject(HttpClient);

  list(): Observable<unknown[]> {
    return this.http.get<unknown[]>('/api/projekt', { withCredentials: true });
  }
}
