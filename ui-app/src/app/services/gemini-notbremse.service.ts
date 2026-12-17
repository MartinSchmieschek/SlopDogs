import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';

/**
 * The Gemini emergency brake of your account (dogs-gemini, `/api/gemini/notbremse`, cookie session). Reading works with any sign-in;
 * saving and releasing only from this page: the server checks `Origin` and `Sec-Fetch-Site: same-origin`, which the browser sets on
 * these same-origin calls. A kennel page can never release it. Without the gemini plugin on the server the GET answers 404.
 */
@Injectable({ providedIn: 'root' })
export class GeminiNotbremseService {
  private http = inject(HttpClient);

  state(): Observable<INotbremseStand> {
    return this.http.get<INotbremseStand>('/api/gemini/notbremse');
  }

  save(input: INotbremseEinstellung): Observable<INotbremseStand> {
    return this.http.put<INotbremseStand>('/api/gemini/notbremse', input);
  }

  release(): Observable<INotbremseStand & { entriegelt: boolean }> {
    return this.http.post<INotbremseStand & { entriegelt: boolean }>('/api/gemini/notbremse/entriegeln', {});
  }
}

/** The ranges the server checks (dogs-gemini `GEMINI_NOTBREMSE`). 1 unit = 5 minutes of token lifetime, a 30-minute token = 6. */
export const NOTBREMSE = { limit: { min: 30, max: 5000 }, limitDefault: 500, release: { min: 0, max: 1440 }, releaseDefault: 60 } as const;

export interface INotbremseEinstellung {
  /** Units per 24 hours; null = off (only the minute window of 12 requests stays). */
  grenze: number | null;
  /** Releases itself after so many minutes; 0 = only by the button on this page. */
  entriegelnNachMinuten: number;
}

export interface INotbremseStand {
  einstellung: INotbremseEinstellung;
  /** Units in the last 24 hours. */
  verbraucht: number;
  gesperrt: boolean;
  gesperrtSeit: string | null;
  /** When it releases itself; null when not engaged or only by the button. */
  entriegeltUm: string | null;
  /** Engaged again within 24 hours of releasing itself: now only the button releases it (dogs-gemini 0.3.0; absent before). */
  erneutGezogen?: boolean;
  /** false: the server cannot store settings (the defaults hold). */
  speicherbar: boolean;
}
