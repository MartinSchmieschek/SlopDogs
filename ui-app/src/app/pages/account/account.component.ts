import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, signal, untracked, viewChild, type WritableSignal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { HttpEventType, type HttpErrorResponse } from '@angular/common/http';
import { switchMap } from 'rxjs';
import { AuthService } from '../../services/auth.service';
import { TokenService, type INewPersonalToken, type IPersonalToken } from '../../services/token.service';
import { UserKeyService } from '../../services/user-key.service';
import { AnmeldungenService, type IDateiGrenzenStand } from '../../services/anmeldungen.service';
import { ConfirmService } from '../../services/confirm.service';
import { DateienService } from '../../services/dateien.service';
import type { IDatei, IDateiFehler } from '../../models/datei.model';
import type { IAnmeldungApiKey, IAnmeldungenAntwort, ISchreibStand, SchreibStufe } from '../../models/anmeldung.model';
import { WRITE_LEVELS, WRITE_LIMIT, wholeIn, writeLimitProblem } from '../../utils/schreiben';
import { NO_REQUIREMENTS, REVOKE_UNCONFIRMED, connectErrorText, connectGooglePath } from '../../utils/anmeldungen';
import type { IUserKey } from '../../models/user-key.model';
import { accountTabOf, visibleAccountTabs, type AccountTab } from '../../utils/account';
import { BetaService, type IBetaKey } from '../../services/beta.service';
import { MyPagesService, type IMyPages, type MyPageKind } from '../../services/my-pages.service';
import { KennelListPageService } from '../../services/kennel-list-page.service';
import { KennelService } from '../../services/kennel.service';
import { apiAbsoluteUrl } from '../../config/api-base';
import { publicKennelPath } from '../../config/public-paths';
import { KEYS_NOTICE, KEYSTORE_OFF, keyErrorText } from '../../utils/user-keys';
import { SdTopBarComponent } from '../../components/sd-top-bar/sd-top-bar.component';
import { SdChapterCardComponent } from '../../components/sd-chapter-card/sd-chapter-card.component';
import { SdBannerComponent } from '../../components/sd-banner/sd-banner.component';
import { SdUrlChipComponent } from '../../components/sd-url-chip/sd-url-chip.component';
import { SdTokenRowComponent } from '../../components/sd-token-row/sd-token-row.component';
import { SdKeyRowComponent } from '../../components/sd-key-row/sd-key-row.component';
import { SdKeyFormComponent, type KeyFormPreset } from '../../components/sd-key-form/sd-key-form.component';
import { SdTrackSkeletonComponent } from '../../components/sd-track-skeleton/sd-track-skeleton.component';
import { ServerVersionService } from '../../services/server-version.service';
import { ProjekteService } from '../../services/projekte.service';
import { AccountProjectsComponent } from './projects/account-projects.component';
import { GeminiNotbremseService, NOTBREMSE, type INotbremseStand } from '../../services/gemini-notbremse.service';

type ListState = 'idle' | 'loading' | 'ready' | 'error' | 'disabled';

const FILES_RETURN_TO = '/account?tab=files';
const MB = 1024 * 1024;

/** File limits of your account (Teil 8) — the same ranges the server checks. 0 = unlimited for the visitor limits. */
const FILE_LIMIT = { maxMb: { min: 1, max: 25 }, downloads: { min: 0, max: 100_000 }, downloadMb: { min: 0, max: 102_400 } } as const;

/** Google link needed for the files tab: first connection or a dead one. */
interface FilesConnect {
  reconnect: boolean;
  text: string;
  pfad: string;
}

/** One row of "Your pages": the kind, its label and the path it takes over. */
interface PageRow {
  kind: MyPageKind;
  label: string;
  path: string;
}

/**
 * S9 Account (P6 U7, 6.4): chapter card `ACCOUNT`, tabs profile · tokens · keys (`?tab=`), max 720.
 * profile: who you are, sign out, the `claude mcp add` box, your pages (your own `/` and `/kennels`: a kennel
 * id each, suggestions from your kennels, save and reset; in local mode they apply to every device).
 * keys also shows "Required by dogs" (/api/anmeldungen): per requirement who needs it, whether it is met, and a button
 * (connect/disconnect Google, set a key). tokens: personal access tokens over the JSON face of `/auth/tokens` — a new one shows its value once in an ink box. keys: the key store
 * (P4c) — masked rows, the add sheet, delete with a question, the notice that a database reset takes
 * them, and `The key store is off on this server.` without a master key. beta (admins only): closed-beta keys —
 * one key unlocks one Google account, once, no expiry; a new key shows its value once. Signed out: `/login?returnTo=`, except the local
 * super-user, who sees only the beta tab. Server in local mode: no sign out, no tokens tab.
 */
@Component({
  selector: 'app-account',
  imports: [
    SdTopBarComponent, SdChapterCardComponent, SdBannerComponent, SdUrlChipComponent,
    SdTokenRowComponent, SdKeyRowComponent, SdKeyFormComponent, SdTrackSkeletonComponent, AccountProjectsComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './account.component.html',
  styleUrls: ['./account.component.scss'],
})
export class AccountComponent {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly tokensApi = inject(TokenService);
  private readonly keysApi = inject(UserKeyService);
  private readonly anmeldungenApi = inject(AnmeldungenService);
  private readonly brakeApi = inject(GeminiNotbremseService);
  private readonly confirm = inject(ConfirmService);
  private readonly filesApi = inject(DateienService);
  private readonly keyForm = viewChild(SdKeyFormComponent);
  readonly auth = inject(AuthService);
  private readonly betaApi = inject(BetaService);
  private readonly pagesApi = inject(MyPagesService);
  private readonly kennelsApi = inject(KennelService);
  private readonly kennelListPage = inject(KennelListPageService);
  private readonly serverVersion = inject(ServerVersionService);

  readonly beta = this.betaApi.status;
  /** Server in local mode: no sign-out, no personal tokens. */
  readonly localMode = this.auth.localMode;
  /** Files exist only when the server's app config loads the Drive base dog (`/api/health` → `funktionen.dateien`). */
  readonly filesFeature = signal<boolean | null>(null);
  /** The projekt plugin is there (GET /api/projekt answered); 404 or a failure hides the tab, like the brake. */
  readonly projectsFeature = signal<boolean | null>(null);
  private readonly projekteApi = inject(ProjekteService);
  private projectsProbedFor: string | null = null;
  readonly tabs = computed(() => visibleAccountTabs(!!this.user(), !!this.beta()?.admin, this.localMode(), this.filesFeature() !== false, this.projectsFeature() === true));
  readonly keysNotice = KEYS_NOTICE;
  readonly keystoreOff = KEYSTORE_OFF;
  readonly tab = signal<AccountTab>('profile');
  readonly user = this.auth.user;
  readonly initial = computed(() => {
    const u = this.user();
    return ((u?.name?.trim() || u?.email || '?').charAt(0) || '?').toUpperCase();
  });
  readonly mcpCommand = `claude mcp add --transport http slopdogs ${typeof window !== 'undefined' ? window.location.origin : ''}/mcp`;

  readonly tokens = signal<IPersonalToken[]>([]);
  readonly tokensState = signal<ListState>('idle');
  readonly freshToken = signal<INewPersonalToken | null>(null);
  readonly tokenName = signal('');
  readonly tokenBusy = signal<string | null>(null);
  readonly tokenError = signal<string | null>(null);

  readonly keys = signal<IUserKey[]>([]);
  readonly keysState = signal<ListState>('idle');
  readonly keyBusy = signal<string | null>(null);
  readonly keyError = signal<string | null>(null);
  readonly keyFormOpen = signal(false);
  readonly keyPreset = signal<KeyFormPreset | null>(null);
  /** Keys grouped by alias; inside an alias the order is the order a run picks them in. */
  readonly keyGroups = computed(() => {
    const map = new Map<string, IUserKey[]>();
    for (const k of this.keys()) map.set(k.alias, [...(map.get(k.alias) ?? []), k]);
    return [...map.entries()].map(([alias, list]) => ({ alias, keys: list }));
  });
  readonly status = signal<string | null>(null);

  readonly noRequirements = NO_REQUIREMENTS;
  readonly req = signal<IAnmeldungenAntwort | null>(null);
  readonly reqState = signal<ListState>('idle');
  readonly reqError = signal<string | null>(null);
  readonly reqBusy = signal(false);
  /** Result of the Google round trip (`?verbunden=` / `?verbindungsfehler=`) or of disconnecting. */
  readonly reqNotice = signal<{ tone: 'ok' | 'error'; text: string } | null>(null);

  /** May kennel runs write into your Drive (GET/PUT /api/verbindungen/google): stored state and the form. */
  readonly writeLevels = WRITE_LEVELS;
  readonly writeLimit = WRITE_LIMIT;
  readonly write = signal<ISchreibStand | null>(null);
  readonly writeLevel = signal<SchreibStufe>('aus');
  readonly writeFiles = signal('50');
  readonly writeMb = signal('50');
  readonly writeBusy = signal(false);
  readonly writeNotice = signal<{ tone: 'ok' | 'error'; text: string } | null>(null);
  readonly writeLimitError = computed(() => (this.writeLevel() === 'auch_andere' ? writeLimitProblem(this.writeFiles(), this.writeMb()) : null));
  readonly writeDirty = computed(() => {
    const w = this.write();
    if (!w?.verbunden) return false;
    if (this.writeLevel() !== (w.schreibStufe ?? 'aus')) return true;
    if (this.writeLevel() !== 'auch_andere') return false;
    return this.writeFiles().trim() !== String(w.schreibLimitDateien ?? '') || this.writeMb().trim() !== String(w.schreibLimitMb ?? '');
  });

  /** File limits (GET/PUT /api/verbindungen/google/grenzen, independent of the connection): stored state and the form. */
  readonly fileLimit = FILE_LIMIT;
  readonly limits = signal<IDateiGrenzenStand | null>(null);
  readonly limMaxMb = signal('25');
  readonly limDownloads = signal('0');
  readonly limDownloadMb = signal('0');
  readonly limBusy = signal(false);
  readonly limNotice = signal<{ tone: 'ok' | 'error'; text: string } | null>(null);
  readonly limProblem = computed(() => {
    if (wholeIn(this.limMaxMb(), FILE_LIMIT.maxMb) === null) return `Max. file size: a whole number from ${FILE_LIMIT.maxMb.min} to ${FILE_LIMIT.maxMb.max} MB.`;
    if (wholeIn(this.limDownloads(), FILE_LIMIT.downloads) === null) return `Downloads per day: a whole number from 0 to ${FILE_LIMIT.downloads.max} (0 = unlimited).`;
    if (wholeIn(this.limDownloadMb(), FILE_LIMIT.downloadMb) === null) return `MB per day: a whole number from 0 to ${FILE_LIMIT.downloadMb.max} (0 = unlimited).`;
    return null;
  });
  readonly limDirty = computed(() => {
    const l = this.limits();
    if (!l) return false;
    return this.limMaxMb().trim() !== String(l.maxDateiMb) || this.limDownloads().trim() !== String(l.besucherAbrufeTag) || this.limDownloadMb().trim() !== String(l.besucherMbTag);
  });

  /**
   * Gemini emergency brake (dogs-gemini): stored state and the form. null = not loaded or the server has no gemini plugin (hidden).
   * Engaged, a banner at the top of every tab says until when, with the release button; only this page releases it.
   */
  readonly brakeRange = NOTBREMSE;
  readonly brake = signal<INotbremseStand | null>(null);
  /** For whom the state was loaded and which tab was open last: it reloads for another account and on every entry to Keys (C6). */
  private brakeFor: string | null = null;
  private brakeTab: AccountTab | null = null;
  readonly brakeLimit = signal(String(NOTBREMSE.limitDefault));
  readonly brakeOff = signal(false);
  readonly brakeRelease = signal(String(NOTBREMSE.releaseDefault));
  readonly brakeBusy = signal(false);
  readonly brakeNotice = signal<{ tone: 'ok' | 'error'; text: string } | null>(null);
  readonly brakeProblem = computed(() => {
    if (!this.brakeOff() && wholeIn(this.brakeLimit(), NOTBREMSE.limit) === null) {
      return `Daily limit: a whole number from ${NOTBREMSE.limit.min} to ${NOTBREMSE.limit.max} units, or switch the brake off.`;
    }
    if (wholeIn(this.brakeRelease(), NOTBREMSE.release) === null) return `Release after: a whole number of minutes from 0 to ${NOTBREMSE.release.max} (0 = only by the button).`;
    return null;
  });
  readonly brakeDirty = computed(() => {
    const b = this.brake();
    if (!b) return false;
    const e = b.einstellung;
    if (this.brakeOff() !== (e.grenze === null)) return true;
    if (!this.brakeOff() && this.brakeLimit().trim() !== String(e.grenze)) return true;
    return this.brakeRelease().trim() !== String(e.entriegelnNachMinuten);
  });
  /** About how many conversation starts the limit in the form allows (a 30-minute token = 6 units). */
  readonly brakeStarts = computed(() => {
    const n = wholeIn(this.brakeLimit(), NOTBREMSE.limit);
    return n === null ? null : Math.floor(n / 6);
  });
  /** "until 14:05" / "until 18 Dec, 09:30", or null when it releases only by the button. */
  readonly brakeUntil = computed(() => {
    const um = this.brake()?.entriegeltUm;
    return um ? clockOf(um) : null;
  });

  readonly files = signal<IDatei[]>([]);
  readonly filesState = signal<ListState>('idle');
  readonly filesError = signal<string | null>(null);
  readonly filesConnect = signal<FilesConnect | null>(null);
  readonly filesNext = signal<string | null>(null);
  readonly filesMoreBusy = signal(false);
  readonly filesMax = signal(25 * MB);
  readonly fileBusy = signal<string | null>(null);
  readonly fileCopied = signal<string | null>(null);
  readonly shareAfterUpload = signal(false);
  /** Upload progress in percent; null when nothing is uploading. */
  readonly uploadPercent = signal<number | null>(null);
  readonly uploadError = signal<string | null>(null);
  readonly filesMaxMb = computed(() => Math.round(this.filesMax() / MB));

  readonly betaKeys = signal<IBetaKey[]>([]);
  readonly betaState = signal<ListState>('idle');
  readonly betaBusy = signal<string | null>(null);
  readonly betaError = signal<string | null>(null);
  readonly freshBetaKey = signal<string | null>(null);
  readonly betaNote = signal('');

  readonly pageRows: readonly PageRow[] = [
    { kind: 'landing', label: 'Landing', path: '/' },
    { kind: 'list', label: 'List', path: '/kennels' },
  ];
  readonly myPages = signal<IMyPages | null>(null);
  readonly pagesState = signal<ListState>('idle');
  readonly pagesError = signal<string | null>(null);
  readonly pageDraft = signal<Record<MyPageKind, string>>({ landing: '', list: '' });
  readonly pageBusy = signal<MyPageKind | null>(null);
  readonly pageError = signal<Partial<Record<MyPageKind, string>>>({});
  readonly pageSuggestions = signal<Array<{ id: string; name: string }>>([]);

  constructor() {
    this.route.queryParamMap.pipe(takeUntilDestroyed(inject(DestroyRef))).subscribe((q) => {
      this.tab.set(accountTabOf(q.get('tab')));
      const connected = q.get('verbunden');
      const failure = q.get('verbindungsfehler');
      if (connected || failure) {
        this.reqNotice.set(failure
          ? { tone: 'error', text: connectErrorText(failure) }
          : { tone: 'ok', text: 'Connected to Google.' });
        // Back to a clean address; the notice stays.
        void this.router.navigate([], { relativeTo: this.route, queryParams: { tab: accountTabOf(q.get('tab')), verbunden: null, verbindungsfehler: null }, replaceUrl: true });
      }
    });
    void this.betaApi.load();
    void this.serverVersion.files().then((on) => this.filesFeature.set(on));
    // Signed out: to the login with the way back — unless a beta admin without an account (local super-user):
    // then only the beta tab. Signed in: load what the open tab shows, once. A tab you may not see is the first.
    effect(() => {
      if (!this.auth.isReady() || !this.beta() || this.filesFeature() === null) return;
      const user = this.user();
      const tabs = this.tabs();
      const tab = this.tab();
      const projects = this.projectsFeature();
      untracked(() => {
        if (tabs.length === 0) {
          void this.router.navigate(['/login'], { queryParams: { returnTo: `/account?tab=${tab}` }, replaceUrl: true });
          return;
        }
        if (user && this.projectsProbedFor !== user.id) {
          this.projectsProbedFor = user.id;
          this.projectsFeature.set(null);
          this.projekteApi.list().subscribe({ next: () => this.projectsFeature.set(true), error: () => this.projectsFeature.set(false) });
        }
        // A deep link to the projects tab waits for the probe before it may fall back to the first tab.
        if (user && tab === 'projects' && projects === null) return;
        if (!tabs.includes(tab)) {
          this.tab.set(tabs[0]);
          return;
        }
        if (user && tab === 'profile' && this.pagesState() === 'idle') this.loadPages();
        if (user && tab === 'tokens' && this.tokensState() === 'idle') this.loadTokens();
        if (user && tab === 'keys' && this.keysState() === 'idle') this.loadKeys();
        if (user && tab === 'keys' && this.reqState() === 'idle') this.loadRequirements();
        // The brake banner shows on every tab, so its state loads with the user; again for another account and on every entry to
        // Keys (it may have engaged meanwhile, or been released elsewhere; a failed load gets another chance there).
        const brakeAgain = !!user && (this.brakeFor !== user.id || (tab === 'keys' && this.brakeTab !== 'keys'));
        this.brakeTab = tab;
        if (user && brakeAgain) {
          if (this.brakeFor !== user.id) this.brake.set(null);
          this.brakeFor = user.id;
          this.loadBrake();
        }
        if (user && tab === 'files' && this.filesState() === 'idle') this.loadFiles();
        if (tab === 'beta' && this.betaState() === 'idle') this.loadBetaKeys();
      });
    }, { allowSignalWrites: true });
  }

  tabLabel(tab: AccountTab): string {
    if (tab === 'keys') return 'Keys & connections';
    if (tab === 'projects') return 'Projects';
    return tab === 'files' ? 'Files' : tab;
  }

  select(tab: AccountTab): void {
    this.status.set(null);
    void this.router.navigate([], { relativeTo: this.route, queryParams: { tab }, replaceUrl: true });
  }

  async signOut(): Promise<void> {
    await this.auth.logout();
    // Signed out, /kennels is the default again — the cached answer may still say "your list".
    this.kennelListPage.reset();
    void this.router.navigate(['/kennels']);
  }

  // === Your pages ===

  loadPages(): void {
    this.pagesState.set('loading');
    this.pagesError.set(null);
    this.pagesApi.get().subscribe({
      next: (r) => {
        this.myPages.set({ landing: r.landing, list: r.list });
        this.pagesState.set('ready');
      },
      error: (err: HttpErrorResponse) => {
        if (err.status === 401) {
          void this.router.navigate(['/login'], { queryParams: { returnTo: '/account?tab=profile' } });
          return;
        }
        this.pagesError.set(err.error?.error_description ?? `Couldn't load your pages (${err.status || 'network'}).`);
        this.pagesState.set('error');
      },
    });
    // Suggestions are your own kennels; without them the field still takes any id you can see.
    this.kennelsApi.getAllPages({ mine: true }, 100).subscribe({
      next: (list) => this.pageSuggestions.set(list.map((k) => ({ id: k.lineageId ?? k.id, name: k.name ?? '' }))),
      error: () => this.pageSuggestions.set([]),
    });
  }

  /** The kennel's public page, absolute like every link that leaves the app. */
  pageLink(id: string): string {
    return apiAbsoluteUrl(publicKennelPath(id));
  }

  setPageDraft(kind: MyPageKind, value: string): void {
    this.pageDraft.update((draft) => ({ ...draft, [kind]: value }));
  }

  savePage(kind: MyPageKind): void {
    const id = this.pageDraft()[kind].trim();
    if (id) this.writePage(kind, id);
  }

  resetPage(kind: MyPageKind): void {
    this.writePage(kind, null);
  }

  private writePage(kind: MyPageKind, id: string | null): void {
    if (this.pageBusy()) return;
    this.pageBusy.set(kind);
    this.pageError.update((errors) => ({ ...errors, [kind]: undefined }));
    const changes: Partial<IMyPages> = kind === 'landing' ? { landing: id } : { list: id };
    const path = this.pageRows.find((row) => row.kind === kind)?.path ?? '/';
    this.pagesApi.set(changes).subscribe({
      next: (r) => {
        this.pageBusy.set(null);
        this.myPages.set({ landing: r.landing, list: r.list });
        this.pageDraft.update((draft) => ({ ...draft, [kind]: '' }));
        // /kennels may now be yours (or the default again): the next link asks the server.
        this.kennelListPage.reset();
        const now = r[kind];
        this.status.set(now ? `Saved. Signed in, ${path} takes you to /k/${now}.` : `${path} shows the default again.`);
      },
      error: (err: HttpErrorResponse) => {
        this.pageBusy.set(null);
        if (err.status === 401) {
          void this.router.navigate(['/login'], { queryParams: { returnTo: '/account?tab=profile' } });
          return;
        }
        const message: string = err.error?.error_description ?? `Couldn't save (${err.status || 'network'}).`;
        this.pageError.update((errors) => ({ ...errors, [kind]: message }));
      },
    });
  }

  // === Tokens ===

  loadTokens(): void {
    this.tokensState.set('loading');
    this.tokensApi.list().subscribe({
      next: (r) => {
        this.tokens.set(r.tokens ?? []);
        this.tokensState.set('ready');
      },
      error: (err: HttpErrorResponse) => this.failed(err, this.tokensState, this.tokenError, 'tokens'),
    });
  }

  newToken(): void {
    if (this.tokenBusy()) return;
    this.tokenBusy.set('new');
    this.tokenError.set(null);
    this.tokensApi.create(this.tokenName().trim()).subscribe({
      next: (r) => {
        this.tokenBusy.set(null);
        this.freshToken.set(r.token);
        this.tokenName.set('');
        const { jwt: _value, ...listed } = r.token;
        this.tokens.update((list) => [listed, ...list]);
      },
      error: (err: HttpErrorResponse) => {
        this.tokenBusy.set(null);
        this.tokenError.set(`Couldn't make a token (${err.status || 'network'}).`);
      },
    });
  }

  /** The value leaves the page for good. */
  dismissFresh(): void {
    this.freshToken.set(null);
  }

  revokeToken(t: IPersonalToken): void {
    this.tokenBusy.set(t.jti);
    this.tokenError.set(null);
    this.tokensApi.revoke(t.jti).subscribe({
      next: () => {
        this.tokenBusy.set(null);
        this.tokens.update((list) => list.map((x) => (x.jti === t.jti ? { ...x, status: 'revoked', revokedAt: new Date().toISOString() } : x)));
        if (this.freshToken()?.jti === t.jti) this.freshToken.set(null);
      },
      error: (err: HttpErrorResponse) => {
        this.tokenBusy.set(null);
        this.tokenError.set(`Couldn't revoke ${t.jti.slice(0, 8)} (${err.status || 'network'}).`);
      },
    });
  }

  // === Keys ===

  loadKeys(): void {
    this.keysState.set('loading');
    this.keysApi.list().subscribe({
      next: (r) => {
        this.keys.set(r.keys ?? []);
        this.keysState.set('ready');
      },
      error: (err: HttpErrorResponse) => this.failed(err, this.keysState, this.keyError, 'keys'),
    });
  }

  private knownAliases(): string[] {
    return [...new Set(this.keys().map((k) => k.alias))];
  }

  /** New alias (an existing alias is sent as an additional key). */
  openKeyForm(): void {
    this.keyPreset.set({ mode: 'new', knownAliases: this.knownAliases() });
    this.keyFormOpen.set(true);
  }

  addKeyTo(alias: string, domains?: string[]): void {
    this.keyPreset.set({ mode: 'add', alias, domains, knownAliases: this.knownAliases() });
    this.keyFormOpen.set(true);
  }

  editKey(key: IUserKey): void {
    this.keyPreset.set({ mode: 'edit', key, knownAliases: this.knownAliases() });
    this.keyFormOpen.set(true);
  }

  onKeySaved(key: IUserKey): void {
    this.keyFormOpen.set(false);
    this.status.set(`Saved ${key.alias} ••••${key.last4}. Its value is not shown again.`);
    this.loadKeys();
    this.loadRequirements();
  }

  deleteKey(key: IUserKey): void {
    this.keyBusy.set(key.id);
    this.keyError.set(null);
    this.keysApi.remove(key.alias, key.id).subscribe({
      next: () => {
        this.keyBusy.set(null);
        this.status.set(`Removed ${key.alias} ••••${key.last4}.`);
        this.loadKeys();
        this.loadRequirements();
      },
      error: (err: HttpErrorResponse) => {
        this.keyBusy.set(null);
        this.keyError.set(`Couldn't remove ${key.alias} ••••${key.last4} (${err.status || 'network'}).`);
      },
    });
  }

  // === Required by dogs ===

  loadRequirements(): void {
    this.reqState.set('loading');
    this.reqError.set(null);
    this.anmeldungenApi.list().subscribe({
      next: (r) => {
        this.req.set(r);
        this.reqState.set('ready');
        if (r.google.verbindung?.verbunden) this.loadWriteLevel();
        else this.write.set(null);
        this.loadFileLimits();
      },
      error: (err: HttpErrorResponse) => {
        if (err.status === 401) {
          void this.router.navigate(['/login'], { queryParams: { returnTo: '/account?tab=keys' } });
          return;
        }
        this.reqError.set(err.error?.error_description ?? `Couldn't load what dogs require (${err.status || 'network'}).`);
        this.reqState.set('error');
      },
    });
  }

  /** Full-page navigation to Google, same base logic as the login link. */
  connectGoogle(): void {
    window.location.href = apiAbsoluteUrl(connectGooglePath(this.req()?.google.verbindenPfad));
  }

  async disconnectGoogle(): Promise<void> {
    if (this.reqBusy()) return;
    const ok = await this.confirm.ask({
      title: 'Disconnect Google?',
      message: 'Dogs that need Google stop working for you until you connect again.',
      confirmLabel: 'Disconnect',
      variant: 'danger',
    });
    if (!ok) return;
    this.reqBusy.set(true);
    this.reqNotice.set(null);
    this.anmeldungenApi.disconnectGoogle().subscribe({
      next: (r) => {
        this.reqBusy.set(false);
        this.reqNotice.set(r.widerrufen ? { tone: 'ok', text: 'Disconnected from Google.' } : { tone: 'error', text: REVOKE_UNCONFIRMED });
        this.loadRequirements();
      },
      error: (err: HttpErrorResponse) => {
        this.reqBusy.set(false);
        if (err.status === 401) {
          void this.router.navigate(['/login'], { queryParams: { returnTo: '/account?tab=keys' } });
          return;
        }
        this.reqNotice.set({ tone: 'error', text: err.error?.error_description ?? `Couldn't disconnect (${err.status || 'network'}).` });
      },
    });
  }

  /** The write level of your Google connection; a failure only hides the section. */
  loadWriteLevel(): void {
    this.anmeldungenApi.writeLevel().subscribe({
      next: (w) => this.applyWriteLevel(w),
      error: () => this.write.set(null),
    });
  }

  saveWriteLevel(): void {
    if (this.writeBusy() || !this.writeDirty() || this.writeLimitError()) return;
    const level = this.writeLevel();
    const input =
      level === 'auch_andere'
        ? {
            schreibStufe: level,
            schreibLimitDateien: wholeIn(this.writeFiles(), WRITE_LIMIT.files) ?? undefined,
            schreibLimitMb: wholeIn(this.writeMb(), WRITE_LIMIT.mb) ?? undefined,
          }
        : { schreibStufe: level };
    this.writeBusy.set(true);
    this.writeNotice.set(null);
    this.anmeldungenApi.setWriteLevel(input).subscribe({
      next: (w) => {
        this.writeBusy.set(false);
        this.applyWriteLevel(w);
        this.writeNotice.set({ tone: 'ok', text: 'Saved.' });
      },
      error: (err: HttpErrorResponse) => {
        this.writeBusy.set(false);
        if (err.status === 401) {
          void this.router.navigate(['/login'], { queryParams: { returnTo: '/account?tab=keys' } });
          return;
        }
        this.writeNotice.set({ tone: 'error', text: err.error?.error_description ?? `Couldn't save (${err.status || 'network'}).` });
      },
    });
  }

  /**
   * The Gemini emergency brake; 404 (no gemini plugin) or a failure on the first load hides it. A failed reload keeps the last state
   * (and any error notice). Unsaved edits in the form stay.
   */
  loadBrake(): void {
    this.brakeApi.state().subscribe({
      next: (b) => (this.brake() && this.brakeDirty() ? this.brake.set(b) : this.applyBrake(b)),
      error: () => undefined,
    });
  }

  saveBrake(): void {
    if (this.brakeBusy() || !this.brakeDirty() || this.brakeProblem()) return;
    this.brakeBusy.set(true);
    this.brakeNotice.set(null);
    this.brakeApi
      .save({
        grenze: this.brakeOff() ? null : (wholeIn(this.brakeLimit(), NOTBREMSE.limit) ?? NOTBREMSE.limitDefault),
        entriegelnNachMinuten: wholeIn(this.brakeRelease(), NOTBREMSE.release) ?? NOTBREMSE.releaseDefault,
      })
      .subscribe({
        next: (b) => {
          this.brakeBusy.set(false);
          this.applyBrake(b);
          this.brakeNotice.set({ tone: 'ok', text: 'Saved.' });
        },
        error: (err: HttpErrorResponse) => this.brakeFailed(err, `Couldn't save`),
      });
  }

  /** Releases the brake and empties its bucket (your own only). */
  releaseBrake(): void {
    if (this.brakeBusy()) return;
    this.brakeBusy.set(true);
    this.brakeNotice.set(null);
    this.brakeApi.release().subscribe({
      next: (b) => {
        this.brakeBusy.set(false);
        this.applyBrake(b);
        this.brakeNotice.set({ tone: 'ok', text: b.entriegelt ? 'Released. Your pages can fetch Gemini tokens again.' : 'It was not engaged; the count starts at 0 again.' });
      },
      error: (err: HttpErrorResponse) => this.brakeFailed(err, `Couldn't release`),
    });
  }

  private brakeFailed(err: HttpErrorResponse, was: string): void {
    this.brakeBusy.set(false);
    if (err.status === 401) {
      void this.router.navigate(['/login'], { queryParams: { returnTo: '/account?tab=keys' } });
      return;
    }
    const code = typeof err.error?.fehler === 'string' ? ` — ${err.error.fehler}` : '';
    this.brakeNotice.set({ tone: 'error', text: `${was} (${err.status || 'network'}${code}).` });
    // The state may have changed meanwhile (engaged, released elsewhere): show the current one.
    this.loadBrake();
  }

  private applyBrake(b: INotbremseStand): void {
    this.brake.set(b);
    this.brakeOff.set(b.einstellung.grenze === null);
    this.brakeLimit.set(String(b.einstellung.grenze ?? NOTBREMSE.limitDefault));
    this.brakeRelease.set(String(b.einstellung.entriegelnNachMinuten));
  }

  /** The file limits of your account; a failure only hides the section. */
  loadFileLimits(): void {
    this.anmeldungenApi.fileLimits().subscribe({
      next: (l) => this.applyFileLimits(l),
      error: () => this.limits.set(null),
    });
  }

  saveFileLimits(): void {
    if (this.limBusy() || !this.limDirty() || this.limProblem()) return;
    this.limBusy.set(true);
    this.limNotice.set(null);
    this.anmeldungenApi
      .setFileLimits({
        maxDateiMb: wholeIn(this.limMaxMb(), FILE_LIMIT.maxMb) ?? undefined,
        besucherAbrufeTag: wholeIn(this.limDownloads(), FILE_LIMIT.downloads) ?? undefined,
        besucherMbTag: wholeIn(this.limDownloadMb(), FILE_LIMIT.downloadMb) ?? undefined,
      })
      .subscribe({
        next: (l) => {
          this.limBusy.set(false);
          this.applyFileLimits(l);
          this.limNotice.set({ tone: 'ok', text: 'Saved.' });
        },
        error: (err: HttpErrorResponse) => {
          this.limBusy.set(false);
          if (err.status === 401) {
            void this.router.navigate(['/login'], { queryParams: { returnTo: '/account?tab=keys' } });
            return;
          }
          this.limNotice.set({ tone: 'error', text: err.error?.error_description ?? `Couldn't save (${err.status || 'network'}).` });
        },
      });
  }

  private applyFileLimits(l: IDateiGrenzenStand): void {
    this.limits.set(l);
    this.limMaxMb.set(String(l.maxDateiMb));
    this.limDownloads.set(String(l.besucherAbrufeTag));
    this.limDownloadMb.set(String(l.besucherMbTag));
  }

  private applyWriteLevel(w: ISchreibStand): void {
    this.write.set(w.verbunden ? w : null);
    this.writeLevel.set(w.schreibStufe ?? 'aus');
    this.writeFiles.set(String(w.schreibLimitDateien ?? 50));
    this.writeMb.set(String(w.schreibLimitMb ?? 50));
  }

  /** Opens the key form for a requirement: another key when some exist, else the first one. */
  setKeyFor(r: IAnmeldungApiKey): void {
    const own = r.schluessel ?? [];
    this.keyPreset.set({
      mode: own.length ? 'add' : 'new',
      alias: r.alias,
      domains: [...r.domains],
      knownAliases: this.knownAliases(),
    });
    this.keyFormOpen.set(true);
  }

  /** Only https: URLs pass (defense in depth; the server validates too). */
  safeBezugUrl(r: IAnmeldungApiKey): string | null {
    const u = r.bezugUrl;
    if (!u) return null;
    try {
      return new URL(u).protocol === 'https:' ? u : null;
    } catch {
      return null;
    }
  }

  /** Only same-origin /api/ paths without "//" pass. */
  safeEinrichtenPfad(r: IAnmeldungApiKey): string | null {
    const p = r.einrichtenPfad;
    if (!p || !p.startsWith('/api/') || p.includes('//') || p.includes('\\')) return null;
    return p;
  }

  sharedWithVisitors(r: IAnmeldungApiKey): boolean {
    return (r.schluessel ?? []).some((k) => k.nutzung === 'besucher');
  }

  // === Files (Google Drive folder) ===

  /** First page, or the next one appended to the list. */
  loadFiles(seite?: string): void {
    if (seite) this.filesMoreBusy.set(true);
    else {
      this.filesState.set('loading');
      this.filesConnect.set(null);
      this.filesError.set(null);
    }
    this.filesApi.list(seite).subscribe({
      next: (r) => {
        this.files.update((list) => (seite ? [...list, ...r.dateien] : r.dateien));
        this.filesNext.set(r.naechsteSeite);
        this.filesMax.set(r.maxBytes);
        this.filesMoreBusy.set(false);
        this.filesState.set('ready');
      },
      error: (err: HttpErrorResponse) => {
        this.filesMoreBusy.set(false);
        if (seite) this.uploadError.set(this.fileErrorText(err, "Couldn't load more files"));
        else this.filesFailed(err);
      },
    });
  }

  /** The list could not load: 401 to the login, 409 asks for Google, anything else is a message. */
  private filesFailed(err: HttpErrorResponse): void {
    if (this.toLoginOn401(err)) return;
    const body: IDateiFehler | null = err.error;
    if (err.status === 409 && body?.error === 'verbindung_ungueltig') {
      this.filesConnect.set({
        reconnect: true,
        text: 'Your Google connection has expired or was revoked. Reconnect to use your files.',
        pfad: body.verbindenPfad ?? '',
      });
    } else if (err.status === 409) {
      this.filesConnect.set({
        reconnect: false,
        text: body?.error_description ?? 'Connect Google to store files in your Drive.',
        pfad: body?.verbindenPfad ?? '',
      });
    } else {
      this.filesError.set(this.fileErrorText(err, "Couldn't load your files"));
      this.filesState.set('error');
      return;
    }
    this.filesState.set('ready');
  }

  private toLoginOn401(err: HttpErrorResponse): boolean {
    if (err.status !== 401) return false;
    void this.router.navigate(['/login'], { queryParams: { returnTo: FILES_RETURN_TO } });
    return true;
  }

  private fileErrorText(err: HttpErrorResponse, fallback: string): string {
    if (err.status === 413) return `File is larger than ${this.filesMaxMb()} MB.`;
    return err.error?.error_description ?? `${fallback} (${err.status || 'network'}).`;
  }

  /** Full-page navigation to Google; Google sends you back to the files tab. */
  connectGoogleForFiles(): void {
    window.location.href = apiAbsoluteUrl(connectGooglePath(this.filesConnect()?.pfad, FILES_RETURN_TO));
  }

  onFilePicked(input: HTMLInputElement): void {
    const file = input.files?.[0];
    input.value = '';
    if (!file || this.uploadPercent() !== null) return;
    this.uploadError.set(null);
    if (file.size > this.filesMax()) {
      this.uploadError.set(`File is larger than ${this.filesMaxMb()} MB.`);
      return;
    }
    this.uploadPercent.set(0);
    this.filesApi.hochladeAdresse(file.name, { freigeben: this.shareAfterUpload() })
      .pipe(switchMap((a) => this.filesApi.upload(a.uploadPfad, file)))
      .subscribe({
        next: (event) => {
          if (event.type === HttpEventType.UploadProgress && event.total) {
            this.uploadPercent.set(Math.round((event.loaded / event.total) * 100));
          } else if (event.type === HttpEventType.Response) {
            this.uploadPercent.set(null);
            this.status.set(`Uploaded ${file.name}.`);
            this.loadFiles();
          }
        },
        error: (err: HttpErrorResponse) => {
          this.uploadPercent.set(null);
          if (this.toLoginOn401(err)) return;
          if (err.status === 409) this.filesFailed(err);
          else this.uploadError.set(this.fileErrorText(err, "Couldn't upload"));
        },
      });
  }

  toggleShare(file: IDatei): void {
    if (this.fileBusy()) return;
    this.fileBusy.set(file.id);
    this.uploadError.set(null);
    const done = (oeffentlich: string | null) => {
      this.fileBusy.set(null);
      this.files.update((list) => list.map((f) => (f.id === file.id ? { ...f, oeffentlich } : f)));
    };
    if (file.oeffentlich) {
      this.filesApi.entziehen(file.id).subscribe({ next: () => done(null), error: (e: HttpErrorResponse) => this.fileActionFailed(e, 'unshare') });
    } else {
      this.filesApi.freigeben(file.id).subscribe({ next: (r) => done(r.oeffentlich), error: (e: HttpErrorResponse) => this.fileActionFailed(e, 'share') });
    }
  }

  async deleteFile(file: IDatei): Promise<void> {
    if (this.fileBusy()) return;
    const ok = await this.confirm.ask({
      title: 'Delete file?',
      message: `Move “${file.name}” to the Drive trash? Its public link stops working.`,
      confirmLabel: 'Delete',
      variant: 'danger',
    });
    if (!ok) return;
    this.fileBusy.set(file.id);
    this.uploadError.set(null);
    this.filesApi.loeschen(file.id).subscribe({
      next: () => {
        this.fileBusy.set(null);
        this.files.update((list) => list.filter((f) => f.id !== file.id));
      },
      error: (err: HttpErrorResponse) => this.fileActionFailed(err, 'delete'),
    });
  }

  private fileActionFailed(err: HttpErrorResponse, what: string): void {
    this.fileBusy.set(null);
    if (this.toLoginOn401(err)) return;
    if (err.status === 409) this.filesFailed(err);
    else this.uploadError.set(this.fileErrorText(err, `Couldn't ${what}`));
  }

  async copyLink(file: IDatei): Promise<void> {
    if (!file.oeffentlich) return;
    try {
      await navigator.clipboard.writeText(file.oeffentlich);
    } catch {
      this.uploadError.set("Couldn't copy. Select the link and copy it by hand.");
      return;
    }
    this.fileCopied.set(file.id);
    setTimeout(() => this.fileCopied.update((id) => (id === file.id ? null : id)), 2000);
  }

  fileSize(bytes: number | null): string {
    if (bytes === null) return '';
    if (bytes < 1024) return `${bytes} B`;
    return bytes < MB ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / MB).toFixed(1)} MB`;
  }

  /** ISO time as local `YYYY-MM-DD HH:MM`. */
  fileDate(iso: string | null): string {
    const d = iso ? new Date(iso) : null;
    if (!d || Number.isNaN(d.getTime())) return '';
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  // === Beta keys (admins) ===

  loadBetaKeys(): void {
    this.betaState.set('loading');
    this.betaApi.list().subscribe({
      next: (r) => {
        this.betaKeys.set(r.keys ?? []);
        this.betaState.set('ready');
      },
      error: (err: HttpErrorResponse) => {
        this.betaError.set(err.error?.error_description ?? `Couldn't load the beta keys (${err.status || 'network'}).`);
        this.betaState.set('error');
      },
    });
  }

  newBetaKey(): void {
    if (this.betaBusy()) return;
    this.betaBusy.set('new');
    this.betaError.set(null);
    this.betaApi.create(this.betaNote().trim() ? { note: this.betaNote().trim() } : {}).subscribe({
      next: (r) => {
        this.betaBusy.set(null);
        this.freshBetaKey.set(r.code);
        this.betaNote.set('');
        this.betaKeys.update((list) => [r.key, ...list]);
      },
      error: (err: HttpErrorResponse) => {
        this.betaBusy.set(null);
        this.betaError.set(err.error?.error_description ?? `Couldn't make a beta key (${err.status || 'network'}).`);
      },
    });
  }

  revokeBetaKey(key: IBetaKey): void {
    this.betaBusy.set(key.id);
    this.betaError.set(null);
    this.betaApi.revoke(key.id).subscribe({
      next: (r) => {
        this.betaBusy.set(null);
        this.betaKeys.update((list) => list.map((k) => (k.id === key.id ? r.key : k)));
      },
      error: (err: HttpErrorResponse) => {
        this.betaBusy.set(null);
        this.betaError.set(`Couldn't revoke …${key.last4} (${err.status || 'network'}).`);
      },
    });
  }

  /** 401 means the session ended: back to the login. 503 on keys: the store is off. */
  private failed(
    err: HttpErrorResponse,
    state: WritableSignal<ListState>,
    message: WritableSignal<string | null>,
    what: 'tokens' | 'keys',
  ): void {
    if (err.status === 401) {
      void this.router.navigate(['/login'], { queryParams: { returnTo: `/account?tab=${what}` } });
      return;
    }
    if (what === 'keys' && (err.status === 503 || err.error?.error === 'keystore_disabled')) {
      state.set('disabled');
      return;
    }
    // no_identity: the dev super-user has no user of its own — say so instead of a bare 403.
    message.set(what === 'keys' && err.error?.error === 'no_identity'
      ? keyErrorText(err.status, 'no_identity').text
      : `Couldn't load your ${what} (${err.status || 'network'}).`);
    state.set('error');
  }
}

/** Local clock time of an ISO date: "14:05" today, else "18 Dec, 14:05". */
function clockOf(iso: string): string {
  const d = new Date(iso);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${time}`;
}
