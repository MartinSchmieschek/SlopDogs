import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams, HttpResponse } from '@angular/common/http';
import { EMPTY, Observable } from 'rxjs';
import { expand, map, reduce } from 'rxjs/operators';
import { IKennelConfig, KennelVersionEntry, type KennelResultCacheInfo, type KennelVisibility } from '../models/kennel-config.model';
import { Waves } from '../models/dog-entry.model';
import { apiAbsoluteUrl } from '../config/api-base';
import { publicKennelPath } from '../config/public-paths';
import type { SeededKennelDeleteReport } from '../data/seeded-kennels';
import type { OwnershipDogs } from '../utils/ownership-preview';

export interface ApiResponse<T = any> {
  ok: boolean;
  data?: T;
  error?: string;
  id?: string;
}

/**
 * Antwort der seitenweisen Listung. `total`/`limit`/`offset` liefert der Server nur,
 * wenn `limit` mitgeschickt wurde — ältere Stände antworten weiter wie `ApiResponse`.
 */
export interface PagedApiResponse<T> extends ApiResponse<T[]> {
  total?: number;
  limit?: number;
  offset?: number;
}

/** calls/calls30d = Aufrufe (ranked), rating = Bayes-Score (P4). */
export type KennelSortKey = 'name' | 'createdAt' | 'updatedAt' | 'calls' | 'calls30d' | 'rating' | 'failures30d';
export type KennelSortDir = 'asc' | 'desc';
/**
 * Aufruf-Filter (`usage=`, api/routes/ListQuery.ts USAGE_FILTER_HELP): top = gerufen, meiste zuerst;
 * never_used = 0 Aufrufe; never_worked = gerufen, jeder Lauf gescheitert; failing = gescheiterter Lauf in
 * 30 Tagen; dormant = gerufen, aber 0 in 30 Tagen. Nur ueber dem, was der Aufrufer ausfuehren darf.
 */
export type UsageFilter = 'top' | 'never_used' | 'never_worked' | 'failing' | 'dormant';

export interface KennelPageQuery {
  /** Seitengröße, serverseitig auf 200 gedeckelt. */
  limit: number;
  offset?: number;
  /** Teilstring-Suche über name, displayName, description. */
  q?: string;
  /** Nur eigene Einträge; ohne Anmeldung leer. */
  mine?: boolean;
  /** Nur Favoriten des angemeldeten Nutzers; ohne Anmeldung leer. */
  favorites?: boolean;
  sort?: KennelSortKey;
  dir?: KennelSortDir;
  /** Nur Kennels mit Rohschnitt >= minStars (1..5). */
  minStars?: number;
  /** Nur Kennels mit mindestens so vielen gezaehlten Aufrufen. */
  minCalls?: number;
  /** Aufruf-Filter, kombinierbar mit q und sort. */
  usage?: UsageFilter;
}

/** Antwort von GET/PUT/DELETE /api/kennels/:id/rating (P4). `mine` ist null anonym oder unbewertet. */
export interface IRatingView {
  ok: boolean;
  lineageId: string;
  avg: number | null;
  count: number;
  score: number;
  histogram: { 1: number; 2: number; 3: number; 4: number; 5: number };
  mine: number | null;
}

/** Antwort von PUT/DELETE /api/kennels/:id/favorite — beide idempotent, `favorite` ist der neue Stand. */
export interface IFavoriteView {
  ok: boolean;
  lineageId: string;
  favorite: boolean;
}

export interface RunResponse {
  ok: boolean;
  waves: Waves;
  kennelConfig: IKennelConfig;
  error?: string;
}

/**
 * What a caller with RUN but without READ gets from /run (P3.5 W17 stage 1, services/wavesRedaction.ts
 * `kennelRunView`): the shape of the run, the lead result, the duration — no names, no config.
 */
export interface KennelRunView {
  ok: true;
  waves: Array<{ dogCount: number }>;
  leadResult: unknown;
  durationMs: number;
  dogs: Array<{ status: 'ok' | 'failed' }>;
}

export function isKennelRunView(res: RunResponse | KennelRunView | null | undefined): res is KennelRunView {
  return !!res && !('kennelConfig' in res) && Array.isArray((res as KennelRunView).dogs);
}

@Injectable({ providedIn: 'root' })
export class KennelService {
  private http = inject(HttpClient);
  private baseUrl = '/api/kennels';

  getAll(): Observable<ApiResponse<IKennelConfig[]>> {
    return this.http.get<ApiResponse<IKennelConfig[]>>(this.baseUrl);
  }

  /**
   * Seitenweise Listung — Suche, Sortierung und „nur meine" laufen auf dem Server.
   * Nur gesetzte Parameter werden gesendet; ohne `limit` verhielte sich die API wie `getAll()`.
   */
  getPage(query: KennelPageQuery): Observable<PagedApiResponse<IKennelConfig>> {
    let params = new HttpParams().set('limit', String(query.limit));
    if (query.offset) params = params.set('offset', String(query.offset));
    const q = query.q?.trim();
    if (q) params = params.set('q', q);
    if (query.mine) params = params.set('mine', '1');
    if (query.favorites) params = params.set('favorites', '1');
    if (query.sort) params = params.set('sort', query.sort);
    if (query.dir) params = params.set('dir', query.dir);
    if (query.minStars !== undefined) params = params.set('minStars', String(query.minStars));
    if (query.minCalls !== undefined) params = params.set('minCalls', String(query.minCalls));
    if (query.usage) params = params.set('usage', query.usage);
    return this.http.get<PagedApiResponse<IKennelConfig>>(this.baseUrl, { params });
  }

  /**
   * Alle Einträge einer Abfrage: blättert Seite für Seite, weil der Server `limit` auf 200 deckelt und
   * ein einzelner Abruf sonst abschneidet. Ende bei leerer Seite, bei `offset + Seite >= total`
   * (fehlt `total`, war die erste Seite die ganze Liste) oder bei `maxItems` (Schutz gegen Endlosschleifen).
   * Dubletten fallen nach `id` raus, weil sich die Liste zwischen zwei Seiten verschieben kann.
   */
  getAllPages(query: Omit<KennelPageQuery, 'limit' | 'offset'>, pageSize = 100, maxItems = 5000): Observable<IKennelConfig[]> {
    const fetchPage = (offset: number) =>
      this.getPage({ ...query, limit: pageSize, offset }).pipe(
        map((res) => ({ offset, items: res.data ?? [], total: res.total })),
      );
    return fetchPage(0).pipe(
      expand((page) => {
        const next = page.offset + page.items.length;
        const done = page.items.length === 0 || page.total === undefined || next >= page.total || next >= maxItems;
        return done ? EMPTY : fetchPage(next);
      }),
      reduce((all, page) => all.concat(page.items), [] as IKennelConfig[]),
      map((all) => {
        const seen = new Set<string>();
        return all.filter((k) => !seen.has(k.id) && !!seen.add(k.id));
      }),
    );
  }

  getById(id: string): Observable<ApiResponse<IKennelConfig>> {
    return this.http.get<ApiResponse<IKennelConfig>>(`${this.baseUrl}/${encodeURIComponent(id)}`);
  }

  /**
   * The list entry of one kennel — for run-only kennels, whose single fetch answers 404 without READ
   * (P3.5): the list carries their RUN view (name, emoji, description, visibility, frozen, myRights, stats).
   * `q` also matches the lineageId; only an exact id match counts.
   */
  findListed(id: string): Observable<IKennelConfig | null> {
    return this.getPage({ limit: 200, q: id }).pipe(
      map((res) => (res.data ?? []).find((k) => k.lineageId === id || k.id === id) ?? null),
    );
  }

  /** Freeze (8.16/8.25): no edit for anyone until the owner unfreezes; runs, ratings and copies keep working. */
  freeze(id: string): Observable<unknown> {
    return this.http.post(`${this.baseUrl}/${encodeURIComponent(id)}/freeze`, {});
  }

  unfreeze(id: string): Observable<unknown> {
    return this.http.post(`${this.baseUrl}/${encodeURIComponent(id)}/unfreeze`, {});
  }

  create(data: {
    id: string;
    name?: string;
    description?: string;
    emoji?: string;
    dogIds?: string[];
    visibility?: KennelVisibility;
  }): Observable<ApiResponse<IKennelConfig>> {
    return this.http.post<ApiResponse<IKennelConfig>>(this.baseUrl, data);
  }

  /** Owner only: allow the owner's visitor keys in this kennel (`PUT` with `{ besucherSchluessel: true }`). */
  confirmVisitorKeys(id: string): Observable<ApiResponse<IKennelConfig>> {
    return this.http.put<ApiResponse<IKennelConfig>>(`${this.baseUrl}/${encodeURIComponent(id)}`, { besucherSchluessel: true });
  }

  /**
   * Owner only: accept this kennel and the owner's own dogs in it as theirs (`PUT` with `{ besitzBestaetigen: true }`).
   * The answer lists those dogs in `eigeneDogs` (accepted, frozen, pinned) — see utils/ownership-preview.ts.
   */
  confirmOwnership(id: string): Observable<ApiResponse<IKennelConfig> & { eigeneDogs?: OwnershipDogs }> {
    return this.http.put<ApiResponse<IKennelConfig> & { eigeneDogs?: OwnershipDogs }>(`${this.baseUrl}/${encodeURIComponent(id)}`, {
      besitzBestaetigen: true,
    });
  }

  /** Owner only: allow (true) or stop (false) visitors writing into the owner's Drive in this kennel. */
  setVisitorsWrite(id: string, allow: boolean): Observable<ApiResponse<IKennelConfig>> {
    return this.http.put<ApiResponse<IKennelConfig>>(`${this.baseUrl}/${encodeURIComponent(id)}`, { besucherSchreiben: allow });
  }

  /** Owner only: allow (true) or stop (false) editors reading the kennel folder (SlopDogs/<kennel>) in the owner's Drive. */
  setKennelFolderRead(id: string, allow: boolean): Observable<ApiResponse<IKennelConfig>> {
    return this.http.put<ApiResponse<IKennelConfig>>(`${this.baseUrl}/${encodeURIComponent(id)}`, { kennelOrdnerLesen: allow });
  }

  update(id: string, data: Partial<IKennelConfig>): Observable<ApiResponse<IKennelConfig>> {
    return this.http.put<ApiResponse<IKennelConfig>>(`${this.baseUrl}/${encodeURIComponent(id)}`, data);
  }

  delete(id: string): Observable<ApiResponse & SeededKennelDeleteReport> {
    return this.http.delete<ApiResponse & SeededKennelDeleteReport>(`${this.baseUrl}/${encodeURIComponent(id)}`);
  }

  /** Result cache (0.4.0): class, reasons, allowed TTLs — readers; owner notes for the owner. */
  getResultCache(id: string): Observable<KennelResultCacheInfo> {
    return this.http.get<KennelResultCacheInfo>(`${this.baseUrl}/${encodeURIComponent(id)}/result-cache`);
  }

  /** Seeded kennels only (Spur K): which dogs a delete takes along and which stay, without deleting. */
  deletePreview(id: string): Observable<SeededKennelDeleteReport> {
    return this.http.get<SeededKennelDeleteReport>(`${this.baseUrl}/${encodeURIComponent(id)}/delete-preview`);
  }

  /**
   * A new name across every version, in place (`PATCH /api/kennels/:id/rename`). The ID (lineageId) stays:
   * the server renames no lineage — `/k/<id>`, versions, calls, stars and pins are keyed on it.
   */
  rename(id: string, name: string): Observable<{ ok: boolean }> {
    return this.http.patch<{ ok: boolean }>(`${this.baseUrl}/${encodeURIComponent(id)}/rename`, { displayName: name });
  }

  /** Sterne (P4): Aggregat, Verteilung, eigene Bewertung. Relativ — laeuft ueber den Dev-Proxy. */
  getRating(id: string): Observable<IRatingView> {
    return this.http.get<IRatingView>(`${this.baseUrl}/${encodeURIComponent(id)}/rating`);
  }

  setRating(id: string, stars: number): Observable<IRatingView> {
    return this.http.put<IRatingView>(`${this.baseUrl}/${encodeURIComponent(id)}/rating`, { stars });
  }

  deleteRating(id: string): Observable<IRatingView> {
    return this.http.delete<IRatingView>(`${this.baseUrl}/${encodeURIComponent(id)}/rating`);
  }

  /** Favoriten: zaehlt das Run-Recht (auch eigene, frozen und Landing-Kennels). 401 anonym, 403 no_identity im Super-User-Modus. */
  setFavorite(id: string): Observable<IFavoriteView> {
    return this.http.put<IFavoriteView>(`${this.baseUrl}/${encodeURIComponent(id)}/favorite`, null);
  }

  clearFavorite(id: string): Observable<IFavoriteView> {
    return this.http.delete<IFavoriteView>(`${this.baseUrl}/${encodeURIComponent(id)}/favorite`);
  }

  getVersions(id: string): Observable<ApiResponse<KennelVersionEntry[]>> {
    return this.http.get<ApiResponse<KennelVersionEntry[]>>(`${this.baseUrl}/${encodeURIComponent(id)}/versions`);
  }

  run(id: string, body?: any, query?: Record<string, string>, version?: string): Observable<RunResponse | KennelRunView> {
    let params = new HttpParams();
    if (query) {
      Object.entries(query).forEach(([key, value]) => {
        params = params.set(key, value);
      });
    }
    if (version) {
      params = params.set('version', version);
    }
    // Auch {} ist ein gültiger Body (z. B. BodyRetriever); nicht nur "keys.length > 0".
    const hasBody = body !== undefined && body !== null;
    if (hasBody) {
      return this.http.post<RunResponse | KennelRunView>(`${this.baseUrl}/${encodeURIComponent(id)}/run`, body, { params });
    }
    return this.http.get<RunResponse | KennelRunView>(`${this.baseUrl}/${encodeURIComponent(id)}/run`, { params });
  }

  exportBundle(id: string): Observable<any> {
    return this.http.get(`${this.baseUrl}/${encodeURIComponent(id)}/export`);
  }

  importBundle(bundle: any): Observable<ApiResponse> {
    return this.http.post<ApiResponse>(`${this.baseUrl}/import`, bundle);
  }

  /**
   * Lead-Yield: JSON-Objekt oder String (HTML / Markdown / sonstiger Text).
   * Content-Type steuert die Auswertung (application/json vs. text/*).
   *
   * Kennel-Ausführung geht immer über den öffentlichen Endpoint `/k/:kennelId` auf Express —
   * nicht über `/api/kennels/.../run|execute`. Deshalb absolute URL (apiAbsoluteUrl),
   * damit der Request am Angular-Dev-Proxy (`/api`, `/save`) vorbei direkt ans Backend geht.
   */
  execute(id: string, body?: any, query?: Record<string, string>): Observable<string | unknown> {
    let params = new HttpParams();
    if (query) {
      Object.entries(query).forEach(([key, value]) => {
        params = params.set(key, value);
      });
    }
    const hasBody = body !== undefined && body !== null;
    const url = apiAbsoluteUrl(publicKennelPath(id));
    const opts = {
      params,
      observe: 'response' as const,
      responseType: 'text' as const,
    };
    const mapBody = map((resp: HttpResponse<string>) => {
      const raw = resp.body ?? '';
      const ct = resp.headers.get('Content-Type') ?? '';
      if (ct.includes('application/json')) {
        try {
          return JSON.parse(raw) as unknown;
        } catch {
          return raw;
        }
      }
      return raw;
    });
    if (hasBody) {
      return this.http.post(url, body, opts).pipe(mapBody);
    }
    return this.http.get(url, opts).pipe(mapBody);
  }
}
