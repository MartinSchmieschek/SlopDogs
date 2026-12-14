import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';

/** The fields of `GET /api/health` the footer line and the feature switches need. */
interface HealthVersion {
  version?: string | null;
  core?: string | null;
  commit?: string | null;
  /** What the server's app config built: `dateien` only when it loads the Drive base dog. */
  funktionen?: { dateien?: boolean } | null;
}

/**
 * The running version as one footer line (`v0.3.0 · core 0.3.3 · a1b2c3d`), the same line the landing and the
 * kennel list kennel show. Asked once per page load; an empty string when the request fails.
 */
@Injectable({ providedIn: 'root' })
export class ServerVersionService {
  private readonly http = inject(HttpClient);
  private pending: Promise<HealthVersion | null> | null = null;

  /** `GET /api/health` once per page load; null when it fails. */
  private health(): Promise<HealthVersion | null> {
    this.pending ??= firstValueFrom(this.http.get<HealthVersion>('/api/health')).catch(() => null);
    return this.pending;
  }

  async line(): Promise<string> {
    const h = await this.health();
    return h?.version ? [`v${h.version}`, h.core ? `core ${h.core}` : '', h.commit ?? ''].filter(Boolean).join(' · ') : '';
  }

  /**
   * Does this server have files (`/api/dateien`, `/f/`)? Only when its app config loads the Drive base dog. An older
   * server without the field, or a failed request, counts as yes — then the tab shows what the API answers.
   */
  async files(): Promise<boolean> {
    const h = await this.health();
    return h?.funktionen?.dateien !== false;
  }
}
