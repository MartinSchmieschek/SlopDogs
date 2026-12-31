import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import type { Observable } from 'rxjs';
import { ProjektWorkerService, type IWorker, type IWorkerKey, type IWorkerListe, type WorkerKann, type WorkerRolle } from '../../../services/projekt-worker.service';
import { projektErrorText } from '../../../services/projekte.service';

const ROLES: readonly { value: WorkerRolle; label: string; help: string }[] = [
  { value: 'recherchieren', label: 'Research', help: 'looks up facts for the planner, with sources' },
  { value: 'planen', label: 'Plan', help: 'checks whether a task is clear, asks you what is missing, says which level it needs' },
  { value: 'bauen', label: 'Build', help: 'does the work you approved' },
  { value: 'pruefen', label: 'Review', help: "checks other workers' results, never its own" },
];
const LEVELS: readonly { value: number; label: string; help: string }[] = [
  { value: 1, label: 'Light', help: 'small, clear tasks' },
  { value: 2, label: 'Medium', help: 'normal tasks' },
  { value: 3, label: 'Strong', help: 'everything, the hard tasks first' },
];
const ABILITIES: readonly { value: WorkerKann; label: string }[] = [
  { value: 'web', label: 'Web' },
  { value: 'code', label: 'Run code' },
  { value: 'bilder', label: 'Images' },
];
/** What a new worker does by default: planning is where a weak model costs the most. */
const ROLES_BY_LEVEL: Readonly<Record<number, readonly WorkerRolle[]>> = {
  1: ['recherchieren', 'bauen'],
  2: ['recherchieren', 'bauen', 'pruefen'],
  3: ['recherchieren', 'planen', 'bauen', 'pruefen'],
};

/** Workers of a project: enter one, connect it with its key, change role and briefing, kick it out. */
@Component({
  selector: 'sd-project-workers',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './project-workers.component.html',
  styleUrls: ['./account-projects.component.scss', './project-workers.component.scss'],
})
export class ProjectWorkersComponent {
  private readonly api = inject(ProjektWorkerService);
  readonly pid = input.required<string>();

  readonly roles = ROLES;
  readonly levels = LEVELS;
  readonly abilities = ABILITIES;
  readonly list = signal<IWorker[]>([]);
  /** Approved tasks that no worker here can build. */
  readonly stuck = signal<IWorkerListe['ohneWorker']>([]);
  readonly models = signal<IWorkerListe['modelle']>([]);
  readonly busy = signal(false);
  readonly error = signal('');
  /** The key just made: shown once, gone after "Done" or a page change. */
  readonly key = signal<(IWorkerKey & { name: string }) | null>(null);
  readonly copied = signal('');

  /** The form: null = closed, '' = a new worker, else the worker being changed. */
  readonly editing = signal<string | null>(null);
  readonly name = signal('');
  readonly picked = signal<WorkerRolle[]>([]);
  readonly briefing = signal('');
  readonly model = signal('');
  readonly level = signal(2);
  readonly can = signal<WorkerKann[]>([]);
  readonly parallel = signal(1);
  readonly ready = computed(
    () => !this.busy() && !!this.name().trim() && !!this.model().trim() && this.picked().length > 0 && this.parallel() >= 1 && this.parallel() <= 10,
  );

  constructor() {
    effect(() => {
      this.pid();
      untracked(() => {
        this.key.set(null);
        this.editing.set(null);
        this.load();
      });
    });
  }

  load(): void {
    const pid = this.pid();
    this.api.list(pid).subscribe({ 
      next: (l) => {
        if (pid !== this.pid()) return;
        this.list.set(l.worker);
        this.stuck.set(l.ohneWorker);
        this.models.set(l.modelle);
      },
      error: (e) => this.error.set(projektErrorText(e)) });
  }

  edit(w: IWorker | null): void {
    this.editing.set(w?.wid ?? '');
    this.name.set(w?.name ?? '');
    this.picked.set([...(w?.rollen ?? ROLES_BY_LEVEL[2])]);
    this.model.set(w?.modell ?? '');
    this.level.set(w?.stufe ?? 2);
    this.can.set([...(w?.kann ?? ['code'])] as WorkerKann[]);
    this.parallel.set(w?.gleichzeitig ?? 1);
    this.briefing.set(w?.einweisung ?? '');
  }

  pick(r: WorkerRolle, on: boolean): void {
    this.picked.update((l) => (on ? [...l.filter((x) => x !== r), r] : l.filter((x) => x !== r)));
  }

  /** A known model brings its usual level, longest name first ("GPT mini" is not "GPT"). */
  setModel(name: string): void {
    this.model.set(name);
    const known = [...this.models()].sort((a, b) => b.name.length - a.name.length).find((m) => name.toLowerCase().includes(m.name.toLowerCase()));
    if (known) this.setLevel(known.stufe);
  }

  /** A new worker gets the roles that fit its level; an existing one keeps what the owner chose. */
  setLevel(level: number): void {
    this.level.set(level);
    if (this.editing() === '') this.picked.set([...ROLES_BY_LEVEL[level]]);
  }

  setCan(a: WorkerKann, on: boolean): void {
    this.can.update((l) => (on ? [...l.filter((x) => x !== a), a] : l.filter((x) => x !== a)));
  }

  save(): void {
    const wid = this.editing();
    if (wid === null || !this.ready()) return;
    const e = { name: this.name().trim(), rollen: this.picked(), einweisung: this.briefing(), modell: this.model().trim(), stufe: this.level(), kann: this.can(), gleichzeitig: this.parallel() };
    if (wid) this.run(this.api.change(this.pid(), wid, e), () => this.editing.set(null));
    else
      this.run(this.api.add(this.pid(), e), (r) => {
        this.editing.set(null);
        this.showKey(e.name, r);
      });
  }

  newKey(w: IWorker): void {
    this.run(this.api.newKey(this.pid(), w.wid), (r) => this.showKey(w.name, r));
  }

  remove(w: IWorker): void {
    this.run(this.api.remove(this.pid(), w.wid), () => undefined);
  }

  copy(program: string, text: string): void {
    // Without https (a server in the home network) browsers have no clipboard: say so instead of doing nothing.
    const done = navigator.clipboard?.writeText(text) ?? Promise.reject(new Error('no clipboard'));
    done.then(() => this.copied.set(program), () => this.error.set('The browser does not allow copying here. Select the text and copy it by hand.'));
  }

  profileText(w: IWorker): string {
    const can = ABILITIES.filter((a) => w.kann.includes(a.value)).map((a) => a.label.toLowerCase());
    return [w.modell, this.levelText(w.stufe), ...can, ...(w.gleichzeitig > 1 ? [`${w.gleichzeitig} tasks at once`] : [])].join(' · ');
  }

  needsText(t: IWorkerListe['ohneWorker'][number]): string {
    if (t.recherche) return 'research; the research worker has not called for 24 hours';
    const needs = [this.levelText(t.stufe ?? 1), ...ABILITIES.filter((a) => t.braucht.includes(a.value)).map((a) => a.label.toLowerCase())].join(', ');
    return t.still ? `needs ${needs}; the workers for it have not called for 24 hours` : `needs ${needs}`;
  }

  private levelText(level: number): string {
    return (LEVELS.find((l) => l.value === level)?.label ?? String(level)).toLowerCase();
  }

  rolesText(w: IWorker): string {
    return ROLES.filter((r) => w.rollen.includes(r.value)).map((r) => r.label).join(', ');
  }

  stateText(w: IWorker): string {
    if (w.stuecke.length) return `works on ${w.stuecke.map((s) => `K${s.knoten}`).join(', ')} until ${this.time(Math.max(...w.stuecke.map((s) => s.bis)))}`;
    return w.gesehenAm ? `last seen ${this.time(w.gesehenAm)}` : 'not connected yet';
  }

  private showKey(name: string, key: IWorkerKey): void {
    this.copied.set('');
    this.key.set({ name, ...key });
  }

  private time(ms: number): string {
    return new Date(ms).toLocaleString([], { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  private run<T>(call: Observable<T>, done: (r: T) => void): void {
    this.busy.set(true);
    this.error.set('');
    call.subscribe({
      next: (r) => {
        this.busy.set(false);
        done(r);
        this.load();
      },
      error: (e) => {
        this.busy.set(false);
        this.error.set(projektErrorText(e));
      },
    });
  }
}
