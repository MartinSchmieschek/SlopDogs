import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';
import type { IUserKey } from '../../models/user-key.model';
import { besucherLabel, grantsLabel, limitLabel, nutzungLabel, usedLabel } from '../../utils/user-keys';

/**
 * One key as a tracklist row (6.4 S9, 6.5 `sd-key-row`): `01 ••••3f2c api.openweathermap.org`,
 * then use, visitor limit and usage, `Remove` asks first. The value itself is never on the page — only its last four.
 */
@Component({
  selector: 'sd-key-row',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="row" role="listitem" [class.busy]="busy()">
      <span class="n">{{ number() }}</span>
      <span class="main">
        <span class="l1"><span class="sd-data mask">••••{{ key().last4 }}</span>
          <span class="sd-data dom">{{ key().allowedDomains.join(', ') }}</span></span>
        <span class="sd-small sd-muted l2" [title]="key().besucherLimit ?? ''">{{ use() }}@if (limit()) { · <span [class.warn]="key().tageslimitBesucher === 0">{{ limit() }}</span> }</span>
        <span class="sd-small sd-muted l2">@if (visitors()) { {{ visitors() }} · }{{ used() }}@if (key().kennelGrants.length) { · {{ grants() }} }</span>
      </span>
      <span class="acts">
        <button type="button" class="sd-btn sd-btn--sm" [attr.aria-label]="'Edit key ' + key().alias + ' ••••' + key().last4"
          [disabled]="busy()" (click)="edit.emit(key())">Edit</button>
        <button type="button" class="sd-btn sd-btn--sm sd-btn--bare" [attr.aria-label]="'Remove key ' + key().alias + ' ••••' + key().last4"
          [disabled]="busy()" (click)="asking.set(true)">Remove</button>
      </span>
      @if (asking()) {
        <p class="ask sd-small" role="alertdialog" [attr.aria-label]="'Remove ' + key().alias">
          <span>Remove ••••{{ key().last4 }} from {{ key().alias }}? Dogs using {{ ref() }} may fail if no other key fits.</span>
          <button type="button" class="sd-btn sd-btn--sm sd-btn--danger" [disabled]="busy()" (click)="asking.set(false); remove.emit(key())">Remove</button>
          <button type="button" class="sd-btn sd-btn--sm sd-btn--bare" (click)="asking.set(false)">Keep</button>
        </p>
      }
    </div>
  `,
  styles: [`
    .row { display: grid; grid-template-columns: 44px minmax(0, 1fr) auto; align-items: center; min-height: 56px;
      padding: var(--s1) 0; border-bottom: 1px solid var(--line); }
    .row.busy { opacity: .6; }
    .n { font: 400 20px/1 var(--font-display); color: var(--ink-3); }
    .main { min-width: 0; }
    .l1, .l2 { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .acts { display: flex; gap: var(--s1); }
    .warn { color: var(--warn-ink); font-weight: 700; }
    .mask { font-weight: 700; }
    .dom { color: var(--ink-2); margin-left: var(--s2); }
    .ask { grid-column: 2 / -1; display: flex; align-items: center; flex-wrap: wrap; gap: var(--s2); margin: var(--s1) 0; }
  `],
})
export class SdKeyRowComponent {
  readonly key = input.required<IUserKey>();
  readonly index = input(0);
  readonly busy = input(false);
  readonly remove = output<IUserKey>();
  readonly edit = output<IUserKey>();

  readonly asking = signal(false);
  readonly number = computed(() => String(this.index() + 1).padStart(2, '0'));
  readonly used = computed(() => usedLabel(this.key().lastUsedAt));
  readonly use = computed(() => nutzungLabel(this.key().nutzung));
  readonly limit = computed(() => limitLabel(this.key()));
  readonly visitors = computed(() => besucherLabel(this.key()));
  readonly grants = computed(() => grantsLabel(this.key()));
  readonly ref = computed(() => `{{key:${this.key().alias}}}`);
}
