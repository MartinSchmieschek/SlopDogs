import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import type { HttpErrorResponse } from '@angular/common/http';
import { UserKeyService } from '../../services/user-key.service';
import type { IUserKey, KeyNutzung } from '../../models/user-key.model';
import {
  aliasProblem,
  grantProblem,
  keyErrorText,
  keyFormInput,
  normalizeDomain,
  secretProblem,
  type KeyField,
} from '../../utils/user-keys';
import { SdDrawerComponent } from '../sd-drawer/sd-drawer.component';
import { SdBannerComponent } from '../sd-banner/sd-banner.component';

/** How the sheet opens: a new alias, another key under a fixed alias, or editing one key. */
export interface KeyFormPreset {
  mode: 'new' | 'add' | 'edit';
  alias?: string;
  domains?: string[];
  key?: IUserKey;
  /** The alias already has keys: a "new" key under it is sent with `neu: true`. */
  knownAliases?: string[];
}

/**
 * The add-key sheet (6.4 S9, 6.5 `sd-key-form`): alias with the rule live, the value in a password
 * field (`Shown once. Never again.` — after the save it is dropped from memory and never shown),
 * allowed domains as chips, and folded away `Grant to kennels` with the daily quota it requires (8.8).
 * An existing alias is replaced (the server upserts per alias).
 */
@Component({
  selector: 'sd-key-form',
  standalone: true,
  imports: [SdDrawerComponent, SdBannerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './sd-key-form.component.html',
  styleUrls: ['./sd-key-form.component.scss'],
})
export class SdKeyFormComponent {
  private readonly keys = inject(UserKeyService);

  readonly open = input(false);
  readonly preset = input<KeyFormPreset | null>(null);
  readonly closed = output<void>();
  readonly saved = output<IUserKey>();

  readonly alias = signal('');
  readonly secret = signal('');
  readonly domainDraft = signal('');
  readonly domains = signal<string[]>([]);
  readonly grantsOpen = signal(false);
  readonly grantDraft = signal('');
  readonly grants = signal<string[]>([]);
  readonly quota = signal('');
  readonly nutzung = signal<KeyNutzung>('nur_ich');
  readonly limit = signal('500');
  readonly unlimited = signal(false);
  readonly mode = signal<'new' | 'add' | 'edit'>('new');
  readonly editId = signal<string | null>(null);
  readonly knownAliases = signal<string[]>([]);
  readonly saving = signal(false);
  readonly errors = signal<Partial<Record<KeyField, string>>>({});

  readonly aliasHint = computed(() => aliasProblem(this.alias().trim()));
  readonly secretHint = computed(() => secretProblem(this.secret()));
  /** How a dog names the key: `{{key:<alias>}}` inside `keys.fetch`. */
  readonly aliasLocked = computed(() => this.mode() !== 'new');
  readonly title = computed(() => (this.mode() === 'edit' ? 'Edit key' : this.mode() === 'add' ? 'Add another key' : 'Add a key'));
  readonly aliasRef = computed(() => `{{key:${this.alias().trim()}}}`);

  constructor() {
    effect(() => {
      if (this.open()) untracked(() => this.reset());
    }, { allowSignalWrites: true });
  }

  private reset(): void {
    this.alias.set('');
    this.secret.set('');
    this.domainDraft.set('');
    this.domains.set([]);
    this.grantsOpen.set(false);
    this.grantDraft.set('');
    this.grants.set([]);
    this.quota.set('');
    this.nutzung.set('nur_ich');
    this.limit.set('500');
    this.unlimited.set(false);
    this.mode.set('new');
    this.editId.set(null);
    this.knownAliases.set([]);
    this.errors.set({});
    const p = this.preset();
    if (!p) return;
    this.mode.set(p.mode);
    this.knownAliases.set(p.knownAliases ?? []);
    if (p.alias) this.alias.set(p.alias);
    if (p.domains) this.domains.set([...p.domains]);
    const k = p.key;
    if (p.mode === 'edit' && k) {
      this.alias.set(k.alias);
      this.editId.set(k.id);
      this.domains.set([...k.allowedDomains]);
      this.nutzung.set(k.nutzung ?? 'nur_ich');
      this.unlimited.set(k.nutzung === 'besucher' && k.tageslimitBesucher === 0);
      this.limit.set(k.tageslimitBesucher ? String(k.tageslimitBesucher) : '500');
      if (k.kennelGrants?.length) {
        this.grants.set([...k.kennelGrants]);
        this.quota.set(k.quotaPerDay ? String(k.quotaPerDay) : '');
        this.grantsOpen.set(true);
      }
    }
  }

  /** Enter, comma or blur turns the draft into a chip — or says why it can't. */
  commitDomain(): boolean {
    const parts = this.domainDraft().split(/[\s,]+/).filter(Boolean);
    if (!parts.length) return true;
    const bad = parts.find((p) => !normalizeDomain(p));
    if (bad) {
      this.errors.update((e) => ({ ...e, domains: `"${bad}" is not a hostname. Use api.example.com or *.example.com.` }));
      return false;
    }
    const next = new Set(this.domains());
    for (const p of parts) next.add(normalizeDomain(p)!);
    this.domains.set([...next]);
    this.domainDraft.set('');
    this.errors.update((e) => ({ ...e, domains: undefined }));
    return true;
  }

  removeDomain(d: string): void {
    this.domains.update((list) => list.filter((x) => x !== d));
  }

  commitGrant(): boolean {
    const parts = this.grantDraft().split(/[\s,]+/).filter(Boolean);
    if (!parts.length) return true;
    const bad = parts.find((p) => grantProblem(p));
    if (bad) {
      this.errors.update((e) => ({ ...e, quota: `"${bad}": ${grantProblem(bad)}` }));
      return false;
    }
    this.grants.set([...new Set([...this.grants(), ...parts])]);
    this.grantDraft.set('');
    this.errors.update((e) => ({ ...e, quota: undefined }));
    return true;
  }

  removeGrant(g: string): void {
    this.grants.update((list) => list.filter((x) => x !== g));
  }

  onChipKey(event: KeyboardEvent, which: 'domain' | 'grant'): void {
    if (event.key !== 'Enter' && event.key !== ',') return;
    event.preventDefault();
    if (which === 'domain') this.commitDomain();
    else this.commitGrant();
  }

  submit(): void {
    if (this.saving() || !this.commitDomain() || !this.commitGrant()) return;
    const result = keyFormInput({
      alias: this.alias(),
      secret: this.secret(),
      domains: this.domains(),
      grants: this.grants(),
      quota: this.quota(),
      nutzung: this.nutzung(),
      limit: this.limit(),
      unlimited: this.unlimited(),
      editId: this.editId(),
      neu: this.mode() === 'add' || (this.mode() === 'new' && this.knownAliases().includes(this.alias().trim())),
    });
    if (!result.ok) {
      this.errors.set({ [result.field]: result.error });
      return;
    }
    this.saving.set(true);
    this.errors.set({});
    this.keys.set(result.input).subscribe({
      next: (res) => {
        this.saving.set(false);
        // The value leaves the page with the request: never shown again, not even kept in the form.
        this.secret.set('');
        this.saved.emit(res.key);
      },
      error: (err: HttpErrorResponse) => {
        this.saving.set(false);
        const e = keyErrorText(err.status, err.error?.error);
        this.errors.set({ [e.field]: e.text });
      },
    });
  }
}
