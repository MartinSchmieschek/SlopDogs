import { ChangeDetectionStrategy, Component } from '@angular/core';

/** Tab "Projects" of the account page. Projects and workers are managed on the page of the plugin `projekt`. */
@Component({
  selector: 'sd-account-projects',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './account-projects.component.html',
})
export class AccountProjectsComponent {}
