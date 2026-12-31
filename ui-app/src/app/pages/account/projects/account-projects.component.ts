import { ChangeDetectionStrategy, Component, OnInit, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { Observable } from 'rxjs';
import {
  ProjekteService, projektErrorText,
  type IProjektBindungSicht, type IProjektEinstellung, type IProjektListenEintrag, type IProjektSicht, type ProjektBindungsArt, type ProjektRolle,
} from '../../../services/projekte.service';
import { publicKennelPath } from '../../../config/public-paths';
import { ProjectWorkersComponent } from './project-workers.component';
import { SdTrackSkeletonComponent } from '../../../components/sd-track-skeleton/sd-track-skeleton.component';

/** One setting: the field, its label, the roles the server accepts for it (core 0.3.10), the help line. */
interface ISettingRow {
  key: keyof IProjektEinstellung;
  label: string;
  roles?: readonly ProjektRolle[];
  help: string;
}

const SETTINGS: readonly ISettingRow[] = [
  { key: 'einwerfen', label: 'Feed in', roles: ['anonym', 'leser', 'editor', 'besitzer'], help: 'Who may drop items into the inbox (also anonymous, through a feed-in binding).' },
  { key: 'schreiben', label: 'Write', roles: ['leser', 'editor', 'besitzer'], help: 'Create, change, submit, answer, discard and finish nodes.' },
  { key: 'freigeben', label: 'Approve', roles: ['editor', 'besitzer'], help: 'Release a checked task for work.' },
  { key: 'worker', label: 'Worker', roles: ['leser', 'editor', 'besitzer'], help: 'Check a task, take it, report it done.' },
  { key: 'abnahme', label: 'Acceptance', roles: ['editor', 'besitzer'], help: 'Accept or reject finished work.' },
  { key: 'binden', label: 'Bind kennels', roles: ['editor', 'besitzer'], help: 'Add, remove and rebind kennel bindings.' },
  { key: 'besucher', label: 'Visitors may write', help: 'Visitors of a confirmed kennel may write, but never approve or accept.' },
  { key: 'lauscherSchreiben', label: 'Listeners may write', help: 'A listener run may write to the project.' },
];

const ROLE_LABEL: Record<string, string> = { anonym: 'anonymous', leser: 'reader', editor: 'editor', besitzer: 'owner' };
const KIND_LABEL: Record<ProjektBindungsArt, string> = { voll: 'full', lesen: 'read', eingang: 'feed-in', gemini: 'gemini', lauscher: 'listener' };
const DEAD_REASON: Record<string, string> = { kennel_fehlt: 'kennel deleted', neu_angelegt: 'kennel re-created', binder_ohne_recht: 'binder lost rights' };
/** Why a listener rests (codes of the server's listener check). */
const REST_REASON: Record<string, string> = {
  gesperrt: 'paused after failed runs',
  unbekannt: 'unknown (could not check right now)',
  editoren: 'the listener kennel has editors',
  nicht_bestaetigt: 'kennel or its dogs not confirmed by the owner',
  fremde_dogs: 'dogs of someone else in the kennel',
  binder_nicht_besitzer: 'bound by someone who does not own the kennel',
  binder_ohne_rolle: 'the binder has no role in the project any more',
  eingefroren: 'kennel frozen',
  ohne_besitzer: 'kennel without owner',
  besitzer_gewechselt: 'kennel owner changed',
  ohne_dogs: 'kennel without dogs',
  kennel_fehlt: 'kennel deleted',
  nicht_bereit: 'server is starting',
};

/** Event kinds a listener can filter on (stored as the German keys), shown in English; `wartet_mensch` = waits for a human. */
const EVENT_KINDS: readonly { value: string; label: string }[] = [
  { value: 'angelegt', label: 'created' }, { value: 'geaendert', label: 'changed' }, { value: 'beantwortet', label: 'answered' },
  { value: 'vorgelegt', label: 'submitted' }, { value: 'geprueft_bereit', label: 'checked ready' }, { value: 'geprueft_fragen', label: 'checked with questions' },
  { value: 'freigegeben', label: 'approved' }, { value: 'uebernommen', label: 'taken' }, { value: 'gebaut', label: 'built' },
  { value: 'gescheitert', label: 'failed' }, { value: 'rueckfall', label: 'fell back' }, { value: 'verworfen', label: 'discarded' },
  { value: 'eingang', label: 'inbox item' }, { value: 'erledigt', label: 'done' }, { value: 'abgenommen', label: 'accepted' },
  { value: 'zurueckgewiesen', label: 'rejected' }, { value: 'einstellung', label: 'settings changed' }, { value: 'bindung', label: 'binding changed' },
  { value: 'wartet_mensch', label: 'waits for a human' },
];

/** Reiter "Projects" der Kontoseite: Liste, Detail, Einstellung, Bindungen, Loeschen. Die Rechte entscheidet der Server. */
@Component({
  selector: 'sd-account-projects',
  standalone: true,
  imports: [RouterLink, SdTrackSkeletonComponent, ProjectWorkersComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './account-projects.component.html',
  styleUrls: ['./account-projects.component.scss'],
})
export class AccountProjectsComponent implements OnInit {
  private readonly api = inject(ProjekteService);

  readonly settingRows = SETTINGS;
  readonly eventKinds = EVENT_KINDS;
  readonly bindKinds: readonly ProjektBindungsArt[] = ['voll', 'lesen', 'eingang', 'gemini', 'lauscher'];

  readonly state = signal<'loading' | 'ready' | 'error'>('loading');
  readonly list = signal<IProjektListenEintrag[]>([]);
  readonly notice = signal<{ tone: 'ok' | 'error'; text: string } | null>(null);
  readonly busy = signal(false);
  readonly newTitle = signal('');

  /** The open project and the editable copies of its title and settings. */
  readonly open = signal<IProjektSicht | null>(null);
  readonly title = signal('');
  readonly form = signal<IProjektEinstellung | null>(null);

  readonly bindKennel = signal('');
  readonly bindKind = signal<ProjektBindungsArt>('voll');
  readonly bindEvents = signal<string[]>([]);
  readonly deleteOpen = signal(false);
  readonly deleteTitle = signal('');

  readonly dirty = computed(() => {
    const p = this.open();
    const f = this.form();
    if (!p || !f) return false;
    return this.title().trim() !== p.titel || SETTINGS.some((s) => f[s.key] !== p.einstellung[s.key]);
  });
  readonly deleteReady = computed(() => this.deleteTitle() === this.open()?.titel);

  ngOnInit(): void {
    this.load();
  }

  roleLabel(r: string): string {
    return ROLE_LABEL[r] ?? r;
  }
  kindLabel(k: ProjektBindungsArt): string {
    return KIND_LABEL[k] ?? k;
  }
  /** Dead only with a known reason; `unbekannt` (kennel not readable right now) is an open state, not dead. */
  isDead(b: IProjektBindungSicht): boolean {
    return !b.lebt && b.grund !== 'unbekannt';
  }
  stateLabel(b: IProjektBindungSicht): string {
    if (b.lebt) return 'alive';
    if (b.grund === 'unbekannt') return 'unknown (kennel not readable right now)';
    return 'dead: ' + this.reason(b);
  }
  reason(b: IProjektBindungSicht): string {
    return (b.grund && DEAD_REASON[b.grund]) || 'dead';
  }
  eventLabel(v: string): string {
    return EVENT_KINDS.find((e) => e.value === v)?.label ?? v;
  }
  /** One line for a listener binding: runs or rests (why), last run, delivered up to, pause and failures. */
  listenerText(b: IProjektBindungSicht): string {
    const l = b.lauscher;
    if (!l) return 'state unknown';
    const teile: string[] = [];
    if (l.laeuft) teile.push('runs');
    else {
      const grund = l.grund ?? 'unbekannt';
      const tot = grund.startsWith('bindung_tot:') ? DEAD_REASON[grund.slice('bindung_tot:'.length)] : undefined;
      teile.push('rests: ' + (tot ?? REST_REASON[grund] ?? grund));
    }
    teile.push(l.letzterLauf ? 'last run ' + this.time(l.letzterLauf) : 'no run yet');
    teile.push('delivered up to E' + l.gemeldetBis);
    if (l.sperreBis) teile.push('next run not before ' + this.time(l.sperreBis));
    if (l.fehlerFolge > 0) teile.push(l.fehlerFolge + ' failed in a row');
    return teile.join(' · ');
  }
  private time(ms: number): string {
    return new Date(ms).toLocaleString();
  }
  eventsText(arten: readonly string[]): string {
    return arten.map((a) => this.eventLabel(a)).join(', ');
  }
  kennelPath(id: string): string {
    return publicKennelPath(id);
  }
  value(key: keyof IProjektEinstellung): string | boolean {
    return this.form()?.[key] ?? '';
  }

  load(): void {
    this.state.set('loading');
    this.api.list().subscribe({
      next: (l) => {
        this.list.set(l);
        this.state.set('ready');
      },
      error: (e) => {
        this.notice.set({ tone: 'error', text: projektErrorText(e) });
        this.state.set('error');
      },
    });
  }

  create(): void {
    const titel = this.newTitle().trim();
    if (!titel || this.busy()) return;
    this.run(this.api.create(titel), (r) => {
      this.newTitle.set('');
      this.load();
      this.show(r.pid);
    }, 'Project created.');
  }

  show(pid: string): void {
    this.notice.set(null);
    this.api.get(pid).subscribe({
      next: (p) => this.apply(p),
      error: (e) => this.notice.set({ tone: 'error', text: projektErrorText(e) }),
    });
  }

  close(): void {
    this.open.set(null);
    this.form.set(null);
    this.deleteOpen.set(false);
    this.notice.set(null);
    this.load();
  }

  setField(key: keyof IProjektEinstellung, raw: string | boolean): void {
    this.form.update((f) => (f ? { ...f, [key]: raw } : f));
  }

  save(): void {
    const p = this.open();
    const f = this.form();
    if (!p || !f || !p.besitzer || !this.dirty() || !this.title().trim()) return;
    this.run(this.api.update(p.pid, { titel: this.title().trim(), einstellung: f }), (s) => this.apply(s), 'Saved.');
  }

  toggleEvent(value: string, on: boolean): void {
    this.bindEvents.update((l) => (on ? [...l.filter((v) => v !== value), value] : l.filter((v) => v !== value)));
  }

  bind(): void {
    const p = this.open();
    const kennel = this.bindKennel().trim();
    if (!p || !kennel) return;
    const arten = this.bindKind() === 'lauscher' && this.bindEvents().length > 0 ? this.bindEvents() : null;
    this.run(this.api.bind(p.pid, { kennel, art: this.bindKind(), arten }), (s) => {
      this.bindKennel.set('');
      this.bindEvents.set([]);
      this.apply(s);
    }, 'Kennel bound.');
  }

  rebind(b: IProjektBindungSicht): void {
    const p = this.open();
    if (p) this.run(this.api.rebind(p.pid, b.kennel), (s) => this.apply(s), 'Kennel rebound.');
  }

  unbind(b: IProjektBindungSicht): void {
    const p = this.open();
    if (p) this.run(this.api.unbind(p.pid, b.kennel), (s) => this.apply(s), 'Binding removed.');
  }

  remove(): void {
    const p = this.open();
    if (!p || !this.deleteReady()) return;
    this.run(this.api.remove(p.pid, this.deleteTitle()), () => {
      this.deleteTitle.set('');
      this.close();
      this.notice.set({ tone: 'ok', text: 'Project deleted.' });
    }, null);
  }

  private apply(p: IProjektSicht): void {
    this.open.set(p);
    this.title.set(p.titel);
    this.form.set({ ...p.einstellung });
  }

  private show_(tone: 'ok' | 'error', text: string): void {
    this.notice.set({ tone, text });
  }

  /** One call with the busy flag: the notice shows the server's text on failure, `ok` (if any) on success. */
  private run<T>(call: Observable<T>, done: (r: T) => void, ok: string | null): void {
    this.busy.set(true);
    this.notice.set(null);
    call.subscribe({
      next: (r) => {
        this.busy.set(false);
        done(r);
        if (ok) this.show_('ok', ok);
      },
      error: (e) => {
        this.busy.set(false);
        this.show_('error', projektErrorText(e));
      },
    });
  }
}
