import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { HttpEventType, type HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom, switchMap } from 'rxjs';
import { KennelService } from '../../services/kennel.service';
import { DogService } from '../../services/dog.service';
import { AclService } from '../../services/acl.service';
import { AnmeldungenService } from '../../services/anmeldungen.service';
import { DateienService } from '../../services/dateien.service';
import { ServerVersionService } from '../../services/server-version.service';
import { apiAbsoluteUrl } from '../../config/api-base';
import { connectGooglePath } from '../../utils/anmeldungen';
import type { IDatei, IDateiFehler } from '../../models/datei.model';
import type { SchreibStufe } from '../../models/anmeldung.model';
import { KENNEL_EMOJI_PRESETS } from '../../data/kennel-emoji-presets';
import { publicKennelPath } from '../../config/public-paths';
import type { IKennelConfig, KennelResultCacheInfo, KennelVisibility } from '../../models/kennel-config.model';
import type { DogEntry } from '../../models/dog-entry.model';
import { graphNodeIdMatchesKennelDogId } from '../../utils/kennel-dog-id-match';
import {
  ownershipPreviewMessage,
  ownershipPreviewOf,
  ownershipRefs,
  type OwnershipDogRow,
  type OwnershipDogs,
} from '../../utils/ownership-preview';
import {
  bodyProblem,
  cacheTtlOf,
  reorderDogIds,
  settingsFormOf,
  settingsDirty,
  settingsPayload,
  projektProblem,
  settingsView,
  type CacheTtlMode,
  type QueryRow,
  type SettingsForm,
  type SettingsRights,
} from '../../utils/kennel-settings';
import { ConfirmService, LEAVE_UNSAVED } from '../../services/confirm.service';
import { LANDING_LOCK_TITLE } from '../sd-kennel-head/sd-kennel-head.component';
import { SdDrawerComponent } from '../sd-drawer/sd-drawer.component';
import { SdBannerComponent } from '../sd-banner/sd-banner.component';
import { SdAccessPanelComponent } from '../sd-access-panel/sd-access-panel.component';

/** One dog of the order list: label from the last run, ink row for a pinned foreign run-only dog. */
interface DogOrderRow {
  ref: string;
  label: string;
  icon: string;
  pinned: number | null;
}

/**
 * The settings drawer (6.4 S3, 560 over the kennel page, sheet on a phone; `kennel-config` is gone as a
 * page): name, ID, description, emoji (popover), the access panel (visibility, people, freeze),
 * dogs in order with the lead on top, defaults (query rows, body JSON), a pointer to the versions, then
 * `[SAVE] Cancel Delete kennel`. Readers see it read-only; frozen shows the unfreeze banner and locks
 * every field (8.25). The deep link `/kennels/:id/edit` opens it (the page decides who may).
 */
@Component({
  selector: 'sd-kennel-settings',
  imports: [SdDrawerComponent, SdBannerComponent, SdAccessPanelComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './sd-kennel-settings.component.html',
  styleUrls: ['./sd-kennel-settings.component.scss'],
})
export class SdKennelSettingsComponent {
  private readonly kennels = inject(KennelService);
  private readonly dogService = inject(DogService);
  private readonly acl = inject(AclService);
  private readonly confirm = inject(ConfirmService);
  private readonly anmeldungen = inject(AnmeldungenService);
  private readonly dateien = inject(DateienService);
  private readonly serverVersion = inject(ServerVersionService);

  readonly open = input(false);
  readonly kennel = input<IKennelConfig | null>(null);
  readonly kennelId = input.required<string>();
  readonly rights = input<SettingsRights | null>(null);
  readonly frozen = input(false);
  /** Landing lock (P5, LANDING_KENNEL_IDS): read-only like frozen, but no unfreeze offer in this drawer. */
  readonly landingLocked = input(false);
  /** The dogs of the last run — names and icons for the order list. */
  readonly dogs = input<DogEntry[]>([]);
  /** `v12 · 2026-09-20` of the newest version, `null` without versions. */
  readonly latestVersion = input<string | null>(null);
  readonly versionCount = input(0);

  readonly closed = output<void>();
  readonly saved = output<void>();
  readonly frozenChange = output<boolean>();
  readonly ownershipChanged = output<void>();
  readonly visibilityChange = output<KennelVisibility>();
  readonly openVersions = output<void>();
  readonly deleteRequested = output<void>();

  readonly presets = KENNEL_EMOJI_PRESETS;
  readonly landingLockTitle = LANDING_LOCK_TITLE;

  readonly name = signal('');
  readonly description = signal('');
  readonly emoji = signal('');
  readonly projekt = signal('');
  readonly emojiOpen = signal(false);
  readonly dogIds = signal<string[]>([]);
  readonly query = signal<QueryRow[]>([]);
  readonly body = signal('');
  readonly saving = signal(false);
  readonly error = signal<string | null>(null);
  readonly unfreezing = signal(false);
  /** Result cache (0.4.0): TTL as typed, and what the server says about the crew. */
  readonly ttlMode = signal<CacheTtlMode>('off');
  readonly ttlSeconds = signal('');
  readonly cacheInfo = signal<KennelResultCacheInfo | null>(null);

  readonly view = computed(() => settingsView(this.rights(), this.frozen(), this.landingLocked()));
  readonly editable = computed(() => this.view() === 'edit');
  readonly own = computed(() => !!this.rights()?.own);
  readonly confirmingKeys = signal(false);
  /** The owner's visitor keys count here only once the owner confirmed (`besucherSchluesselVon === ownerId`). */
  readonly keysConfirmed = computed(() => {
    const k = this.kennel();
    return !!k?.ownerId && k.besucherSchluesselVon === k.ownerId;
  });
  readonly keysNeedConfirm = computed(() => {
    const k = this.kennel();
    return this.own() && !!k?.ownerId && k.besucherSchluesselVon !== k.ownerId;
  });
  /** Visitors may write into the owner's Drive here (`besucherSchreibenVon === ownerId`); a transfer clears it. */
  readonly writeAllowed = computed(() => {
    const k = this.kennel();
    return !!k?.ownerId && k.besucherSchreibenVon === k.ownerId;
  });
  readonly switchingWrite = signal(false);
  /** Editors may read the kennel folder in the owner's Drive here (`kennelOrdnerVon === ownerId`); a transfer clears it. */
  readonly folderReadAllowed = computed(() => {
    const k = this.kennel();
    return !!k?.ownerId && k.kennelOrdnerVon === k.ownerId;
  });
  readonly switchingFolderRead = signal(false);
  /** The kennel folder (SlopDogs/<kennel>) of the owner: list, upload, delete. `filesFeature` false = server without files. */
  readonly filesFeature = signal(true);
  readonly folderFiles = signal<IDatei[]>([]);
  readonly folderState = signal<'loading' | 'ready' | 'error'>('loading');
  readonly folderError = signal<string | null>(null);
  readonly folderConnect = signal<{ reconnect: boolean; text: string; pfad: string } | null>(null);
  readonly folderMax = signal(0);
  readonly folderPercent = signal<number | null>(null);
  readonly folderBusy = signal<string | null>(null);
  readonly confirmingOwnership = signal(false);
  /**
   * Not yet accepted by its owner (`besitzBestaetigtVon !== ownerId`): after a transfer, after an editor saved it, or an
   * older kennel. Until the owner accepts it, runs here get none of the owner's connections and visitors write nothing.
   */
  readonly ownershipNeedsConfirm = computed(() => {
    const k = this.kennel();
    return this.own() && !!k?.ownerId && k.besitzBestaetigtVon !== k.ownerId;
  });
  /** The owner's own write level (null: not loaded, or no Google connection). */
  readonly ownWriteLevel = signal<SchreibStufe | null>(null);
  readonly ownConnected = signal(false);
  readonly ownWriteLoaded = signal(false);
  readonly lineage = computed(() => this.kennel()?.lineageId || this.kennelId());
  readonly publicPath = computed(() => publicKennelPath(this.lineage()));
  readonly bodyError = computed(() => bodyProblem(this.body()));
  readonly projektError = computed(() => projektProblem(this.projekt()));
  readonly ttlError = computed(() => {
    const ttl = cacheTtlOf({ ttlMode: this.ttlMode(), ttlSeconds: this.ttlSeconds() });
    return ttl.ok ? null : ttl.error;
  });
  /** Only the owner changes the TTL; the server says so (`canChange`), the drawer must be editable too. */
  readonly ttlEditable = computed(() => this.editable() && !!this.cacheInfo()?.canChange);
  readonly infiniteAllowed = computed(() => !!this.cacheInfo()?.cacheClass.erlaubt.includes('unendlich'));
  readonly secondsAllowed = computed(() => (this.cacheInfo()?.cacheClass.erlaubt.length ?? 0) > 1);
  readonly dogRows = computed<DogOrderRow[]>(() => this.dogIds().map((ref) => this.dogRow(ref)));
  /** Typed but not saved (U8): closing asks first. */
  readonly dirty = computed(() => this.open() && this.editable() && settingsDirty(this.kennel(), this.form()));

  constructor() {
    // The owner's write level decides whether the switch has any effect — loaded when the owner opens the drawer.
    effect(() => {
      if (!this.open() || !this.own() || !this.kennel()?.ownerId) return;
      untracked(() => this.loadOwnWriteLevel());
    });
    // The kennel folder is the owner's: listed when the owner opens the drawer.
    effect(() => {
      if (!this.open() || !this.own() || !this.kennel()?.ownerId) return;
      untracked(() => this.loadFolder());
    });
    void this.serverVersion.files().then((on) => this.filesFeature.set(on));
    // A fresh open (or a new config while closed) resets the form; typing never gets overwritten.
    effect(() => {
      if (!this.open()) return;
      const cfg = this.kennel();
      untracked(() => {
        this.reset(cfg);
        this.loadCacheInfo();
      });
    }, { allowSignalWrites: true });
  }

  /** The result cache section: class, reasons, allowed TTLs. A server before 0.4.0 has none — the section stays away. */
  private loadCacheInfo(): void {
    this.cacheInfo.set(null);
    if (this.view() === 'none') return;
    this.kennels.getResultCache(this.lineage()).subscribe({
      next: (info) => this.cacheInfo.set(info?.ok ? info : null),
      error: () => this.cacheInfo.set(null),
    });
  }

  setTtlMode(mode: string): void {
    if (mode === 'off' || mode === 'seconds' || mode === 'unendlich') this.ttlMode.set(mode);
  }

  private form(): SettingsForm {
    return {
      name: this.name(),
      description: this.description(),
      emoji: this.emoji(),
      projekt: this.projekt(),
      dogIds: this.dogIds(),
      query: this.query(),
      body: this.body(),
      ttlMode: this.ttlMode(),
      ttlSeconds: this.ttlSeconds(),
    };
  }

  private reset(cfg: IKennelConfig | null): void {
    const f = settingsFormOf(cfg);
    this.name.set(f.name);
    this.description.set(f.description);
    this.emoji.set(f.emoji);
    this.projekt.set(f.projekt);
    this.dogIds.set(f.dogIds);
    this.query.set(f.query);
    this.body.set(f.body);
    this.ttlMode.set(f.ttlMode);
    this.ttlSeconds.set(f.ttlSeconds);
    this.error.set(null);
    this.emojiOpen.set(false);
  }

  private dogRow(ref: string): DogOrderRow {
    const dog = this.dogs().find((d) => graphNodeIdMatchesKennelDogId(d.id, ref, d.lineageId));
    const pinned = dog?.redacted && dog.access === 'run' ? dog.version ?? 0 : null;
    return {
      ref,
      label: dog?.displayName || dog?.name || (ref.startsWith('base:') ? ref.slice(5) : ref),
      icon: dog?.icon || (pinned !== null ? '◼' : '◇'),
      pinned,
    };
  }

  pickEmoji(e: string): void {
    this.emoji.set(e);
    this.emojiOpen.set(false);
  }

  move(index: number, how: 'lead' | 'up' | 'down' | 'remove'): void {
    if (!this.editable()) return;
    this.dogIds.update((ids) => reorderDogIds(ids, index, how));
  }

  setQuery(index: number, field: keyof QueryRow, value: string): void {
    this.query.update((rows) => rows.map((r, i) => (i === index ? { ...r, [field]: value } : r)));
  }

  addQuery(): void {
    this.query.update((rows) => [...rows, { key: '', value: '' }]);
  }

  removeQuery(index: number): void {
    this.query.update((rows) => rows.filter((_, i) => i !== index));
  }

  /** Back, Cancel, the scrim, `×` and Esc: with unsaved changes the dialog asks "Leave anyway?" first. */
  async requestClose(): Promise<void> {
    if (this.saving()) return;
    if (this.dirty() && !(await this.confirm.ask(LEAVE_UNSAVED))) return;
    this.discard();
    this.closed.emit();
  }

  /** "Leave" answered: the typed changes go; the form shows the stored config again. */
  discard(): void {
    this.reset(this.kennel());
  }

  save(): void {
    if (!this.editable() || this.saving()) return;
    const payload = settingsPayload(this.kennel(), this.form());
    if (!payload.ok) return;
    this.saving.set(true);
    this.error.set(null);
    this.kennels.update(this.kennelId(), payload.patch).subscribe({
      next: (res) => {
        this.saving.set(false);
        if (res && res.ok === false) {
          this.error.set(res.error ?? "Couldn't save the settings.");
          return;
        }
        this.saved.emit();
        this.closed.emit();
      },
      error: (err: HttpErrorResponse) => {
        this.saving.set(false);
        this.error.set(`Couldn't save the settings: ${err.error?.error_description ?? err.error?.error ?? err.status}.`);
      },
    });
  }

  /** Owner confirms: their visitor keys may be used in this kennel. The header reloads, the form stays. */
  confirmVisitorKeys(): void {
    if (!this.own() || this.confirmingKeys()) return;
    this.confirmingKeys.set(true);
    this.error.set(null);
    this.kennels.confirmVisitorKeys(this.lineage()).subscribe({
      next: (res) => {
        this.confirmingKeys.set(false);
        if (res && res.ok === false) {
          this.error.set(res.error ?? "Couldn't confirm.");
          return;
        }
        this.ownershipChanged.emit();
      },
      error: (err: HttpErrorResponse) => {
        this.confirmingKeys.set(false);
        this.error.set(`Couldn't confirm: ${err.error?.error_description ?? err.error?.error ?? err.status}.`);
      },
    });
  }

  /** Owner accepts the kennel (and their own dogs in it) as theirs. The header reloads, the form stays. */
  /**
   * Owner: accept the kennel and their own dogs in it (B1). First the preview — which of the owner's dogs come along,
   * which stay foreign (pinned old version) or unaccepted (frozen) — and the owner's explicit yes; then the PUT.
   */
  async confirmOwnership(): Promise<void> {
    const owner = this.kennel()?.ownerId;
    if (!this.own() || !owner || this.confirmingOwnership()) return;
    this.confirmingOwnership.set(true);
    this.error.set(null);
    let preview: OwnershipDogs;
    try {
      preview = await this.ownershipPreview(owner);
    } catch (err) {
      this.confirmingOwnership.set(false);
      const e = err as HttpErrorResponse;
      this.error.set(`Couldn't list the dogs of this kennel: ${e?.error?.error ?? e?.status ?? 'network'}.`);
      return;
    }
    const ok = await this.confirm.ask({
      title: 'Accept this kennel as yours?',
      message: ownershipPreviewMessage(preview),
      confirmLabel: preview.bestaetigt.length > 0 ? 'Accept kennel and these dogs' : 'Accept kennel',
      cancelLabel: 'Cancel',
      variant: 'primary',
    });
    if (!ok) {
      this.confirmingOwnership.set(false);
      return;
    }
    this.kennels.confirmOwnership(this.lineage()).subscribe({
      next: (res) => {
        this.confirmingOwnership.set(false);
        if (res && res.ok === false) {
          this.error.set(res.error ?? "Couldn't confirm.");
          return;
        }
        this.ownershipChanged.emit();
      },
      error: (err: HttpErrorResponse) => {
        this.confirmingOwnership.set(false);
        this.error.set(`Couldn't confirm: ${err.error?.error_description ?? err.error?.error ?? err.status}.`);
      },
    });
  }

  /** The owner's dogs in the kennel's saved dogIds (not the form's), looked up one by one; a missing one is skipped. */
  private async ownershipPreview(owner: string): Promise<OwnershipDogs> {
    const refs = ownershipRefs(this.kennel()?.dogIds);
    const rows = await Promise.all(
      refs.map(async (ref) => {
        try {
          const res = await firstValueFrom(this.dogService.getById(ref));
          return { ref, row: (res?.ok ? (res.data as OwnershipDogRow) : null) ?? null };
        } catch (err) {
          // 404: not a stored dog the owner can read (a mimic, someone else's private dog) — the server skips it too.
          if ((err as HttpErrorResponse)?.status === 404) return { ref, row: null };
          throw err;
        }
      }),
    );
    return ownershipPreviewOf(rows, owner);
  }

  /** Owner: allow or stop visitors writing into their Drive in this kennel. The header reloads, the form stays. */
  setVisitorsWrite(allow: boolean): void {
    if (!this.own() || this.switchingWrite()) return;
    this.switchingWrite.set(true);
    this.error.set(null);
    this.kennels.setVisitorsWrite(this.lineage(), allow).subscribe({
      next: (res) => {
        this.switchingWrite.set(false);
        if (res && res.ok === false) {
          this.error.set(res.error ?? "Couldn't change it.");
          return;
        }
        this.ownershipChanged.emit();
      },
      error: (err: HttpErrorResponse) => {
        this.switchingWrite.set(false);
        this.error.set(`Couldn't change it: ${err.error?.error_description ?? err.error?.error ?? err.status}.`);
      },
    });
  }

  /** Owner: allow or stop editors reading the kennel folder in their Drive. The header reloads, the form stays. */
  setFolderRead(allow: boolean): void {
    if (!this.own() || this.switchingFolderRead()) return;
    this.switchingFolderRead.set(true);
    this.error.set(null);
    this.kennels.setKennelFolderRead(this.lineage(), allow).subscribe({
      next: (res) => {
        this.switchingFolderRead.set(false);
        if (res && res.ok === false) {
          this.error.set(res.error ?? "Couldn't change it.");
          return;
        }
        this.ownershipChanged.emit();
      },
      error: (err: HttpErrorResponse) => {
        this.switchingFolderRead.set(false);
        this.error.set(`Couldn't change it: ${err.error?.error_description ?? err.error?.error ?? err.status}.`);
      },
    });
  }

  // === Kennel folder (SlopDogs/<kennel> in the owner's Drive) ===

  readonly folderMaxMb = computed(() => Math.round(this.folderMax() / (1024 * 1024)));

  loadFolder(): void {
    this.folderState.set('loading');
    this.folderConnect.set(null);
    this.folderError.set(null);
    this.dateien.listKennel(this.lineage()).subscribe({
      next: (r) => {
        this.folderFiles.set(r.dateien);
        this.folderMax.set(r.maxBytes);
        this.folderState.set('ready');
      },
      error: (err: HttpErrorResponse) => this.folderFailed(err),
    });
  }

  /** 409 without (or with an expired) Google connection asks to connect; 403 and the rest are a message. */
  private folderFailed(err: HttpErrorResponse): void {
    const body: IDateiFehler | null = err.error;
    if (err.status === 409) {
      this.folderConnect.set({
        reconnect: body?.error === 'verbindung_ungueltig',
        text:
          body?.error === 'verbindung_ungueltig'
            ? 'Your Google connection has expired or was revoked. Reconnect to use the kennel folder.'
            : (body?.error_description ?? 'Connect Google to use the kennel folder in your Drive.'),
        pfad: body?.verbindenPfad ?? '',
      });
      this.folderState.set('ready');
      return;
    }
    this.folderError.set(this.folderErrorText(err, "Couldn't load the kennel folder"));
    this.folderState.set('error');
  }

  private folderErrorText(err: HttpErrorResponse, fallback: string): string {
    if (err.status === 403) return 'Only the owner of this kennel may use its folder.';
    if (err.status === 413) return `File is larger than ${this.folderMaxMb()} MB.`;
    return err.error?.error_description ?? `${fallback} (${err.status || 'network'}).`;
  }

  /** Full-page navigation to Google; Google sends you back to these settings. */
  connectGoogleForFolder(): void {
    const back = `/kennels/${encodeURIComponent(this.lineage())}/edit`;
    window.location.href = apiAbsoluteUrl(connectGooglePath(this.folderConnect()?.pfad, back));
  }

  onFolderFilePicked(input: HTMLInputElement): void {
    const file = input.files?.[0];
    input.value = '';
    if (!file || this.folderPercent() !== null) return;
    this.folderError.set(null);
    if (this.folderMax() > 0 && file.size > this.folderMax()) {
      this.folderError.set(`File is larger than ${this.folderMaxMb()} MB.`);
      return;
    }
    this.folderPercent.set(0);
    this.dateien
      .hochladeAdresseKennel(file.name, this.lineage())
      .pipe(switchMap((a) => this.dateien.upload(a.uploadPfad, file)))
      .subscribe({
        next: (event) => {
          if (event.type === HttpEventType.UploadProgress && event.total) {
            this.folderPercent.set(Math.round((event.loaded / event.total) * 100));
          } else if (event.type === HttpEventType.Response) {
            this.folderPercent.set(null);
            this.loadFolder();
          }
        },
        error: (err: HttpErrorResponse) => {
          this.folderPercent.set(null);
          if (err.status === 409) this.folderFailed(err);
          else this.folderError.set(this.folderErrorText(err, "Couldn't upload"));
        },
      });
  }

  async removeFolderFile(file: IDatei): Promise<void> {
    if (this.folderBusy()) return;
    const ok = await this.confirm.ask({
      title: 'Remove file?',
      message: `Move “${file.name}” to the Drive trash? Runs of this kennel stop seeing it.`,
      confirmLabel: 'Remove',
      variant: 'danger',
    });
    if (!ok) return;
    this.folderBusy.set(file.id);
    this.folderError.set(null);
    this.dateien.loeschen(file.id).subscribe({
      next: () => {
        this.folderBusy.set(null);
        this.folderFiles.update((list) => list.filter((f) => f.id !== file.id));
      },
      error: (err: HttpErrorResponse) => {
        this.folderBusy.set(null);
        if (err.status === 409) this.folderFailed(err);
        else this.folderError.set(this.folderErrorText(err, "Couldn't remove"));
      },
    });
  }

  folderSize(bytes: number | null): string {
    if (bytes === null) return '';
    if (bytes < 1024) return `${bytes} B`;
    return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  private loadOwnWriteLevel(): void {
    this.anmeldungen.writeLevel().subscribe({
      next: (w) => {
        this.ownConnected.set(w.verbunden);
        this.ownWriteLevel.set(w.verbunden ? (w.schreibStufe ?? 'aus') : null);
        this.ownWriteLoaded.set(true);
      },
      // Unknown (server without the route, network): no hint rather than a wrong one.
      error: () => this.ownWriteLoaded.set(false),
    });
  }

  unfreeze(): void {
    if (!this.own() || this.unfreezing()) return;
    this.unfreezing.set(true);
    this.acl.unfreeze('kennel', this.lineage()).subscribe({
      next: () => {
        this.unfreezing.set(false);
        this.frozenChange.emit(false);
      },
      error: (err: HttpErrorResponse) => {
        this.unfreezing.set(false);
        this.error.set(`Couldn't unfreeze: ${err.error?.error_description ?? err.error?.error ?? err.status}.`);
      },
    });
  }
}
