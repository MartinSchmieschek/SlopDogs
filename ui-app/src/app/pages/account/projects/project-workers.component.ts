import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import type { Observable } from 'rxjs';
import { ProjektWorkerService, type IWorker, type WorkerRolle } from '../../../services/projekt-worker.service';
import { projektErrorText } from '../../../services/projekte.service';

const ROLES: readonly { value: WorkerRolle; label: string; help: string }[] = [
  { value: 'planen', label: 'Plan', help: 'checks whether a task is clear, asks you what is missing' },
  { value: 'bauen', label: 'Build', help: 'does the work you approved' },
  { value: 'pruefen', label: 'Review', help: "checks other workers' results, never its own" },
];

/** Workers of a project: enter one, hand over its code, change role and briefing, remove. */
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
  /** The code just made: shown once, gone after "Done" or a page change. */
  readonly code = signal<{ name: string; code: string } | null>(null);
  readonly copied = signal(false);

  /** The form: null = closed, '' = a new worker, else the worker being changed. */
  readonly editing = signal<string | null>(null);
  readonly name = signal('');
  readonly picked = signal<WorkerRolle[]>([]);
  readonly briefing = signal('');
  readonly ready = computed(() => !this.busy() && !!this.name().trim() && this.picked().length > 0);

  readonly command = computed(() => {
    const server = location.origin;
    const code = this.code()?.code ?? '';
    return [
      // node, not curl: the same line works in PowerShell, cmd and any Linux or Mac shell, and node is needed anyway.
      `node -e "fetch('${server}/api/projekt-worker/programm.mjs').then(r=>r.text()).then(t=>require('fs').writeFileSync('slopdogs-worker.mjs',t))"`,
      `node slopdogs-worker.mjs eintragen ${code} --server ${server}`,
      'node slopdogs-worker.mjs laufen --ordner .',
    ].join('\n');
  });

  constructor() {
    effect(() => {
      this.pid();
      untracked(() => {
        this.code.set(null);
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
        this.showCode(e.name, r.code);
      });
  }

  newCode(w: IWorker): void {
    this.run(this.api.newCode(this.pid(), w.wid), (r) => this.showCode(w.name, r.code));
  }

  remove(w: IWorker): void {
    this.run(this.api.remove(this.pid(), w.wid), () => undefined);
  }

  copy(): void {
    navigator.clipboard?.writeText(this.command()).then(() => this.copied.set(true), () => this.copied.set(false));
  }

  rolesText(w: IWorker): string {
    return ROLES.filter((r) => w.rollen.includes(r.value)).map((r) => r.label).join(', ');
  }

  stateText(w: IWorker): string {
    if (w.stueck) return `works on K${w.stueck.knoten} until ${this.time(w.stueck.bis)}`;
    if (w.codeBis) return w.codeBis > Date.now() ? `code not used yet, valid until ${this.time(w.codeBis)}` : 'code expired, make a new one';
    return w.gesehenAm ? `last seen ${this.time(w.gesehenAm)}` : 'registered';
  }

  private showCode(name: string, code: string): void {
    this.copied.set(false);
    this.code.set({ name, code });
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
