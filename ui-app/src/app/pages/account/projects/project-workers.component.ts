import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import type { Observable } from 'rxjs';
import { ProjektWorkerService, type IWorker, type IWorkerKey, type WorkerRolle } from '../../../services/projekt-worker.service';
import { projektErrorText } from '../../../services/projekte.service';

const ROLES: readonly { value: WorkerRolle; label: string; help: string }[] = [
  { value: 'planen', label: 'Plan', help: 'checks whether a task is clear, asks you what is missing' },
  { value: 'bauen', label: 'Build', help: 'does the work you approved' },
  { value: 'pruefen', label: 'Review', help: "checks other workers' results, never its own" },
];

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
  readonly list = signal<IWorker[]>([]);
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
  readonly ready = computed(() => !this.busy() && !!this.name().trim() && this.picked().length > 0);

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
    this.api.list(pid).subscribe({ next: (l) => pid === this.pid() && this.list.set(l), error: (e) => this.error.set(projektErrorText(e)) });
  }

  edit(w: IWorker | null): void {
    this.editing.set(w?.wid ?? '');
    this.name.set(w?.name ?? '');
    this.picked.set(w ? [...w.rollen] : ['planen', 'bauen', 'pruefen']);
    this.briefing.set(w?.einweisung ?? '');
  }

  pick(r: WorkerRolle, on: boolean): void {
    this.picked.update((l) => (on ? [...l.filter((x) => x !== r), r] : l.filter((x) => x !== r)));
  }

  save(): void {
    const wid = this.editing();
    if (wid === null || !this.ready()) return;
    const e = { name: this.name().trim(), rollen: this.picked(), einweisung: this.briefing() };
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
    navigator.clipboard?.writeText(text).then(() => this.copied.set(program), () => this.copied.set(''));
  }

  rolesText(w: IWorker): string {
    return ROLES.filter((r) => w.rollen.includes(r.value)).map((r) => r.label).join(', ');
  }

  stateText(w: IWorker): string {
    if (w.stueck) return `works on K${w.stueck.knoten} until ${this.time(w.stueck.bis)}`;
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
