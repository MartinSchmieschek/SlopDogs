/** The tabs of `/account` (6.4 S9); `beta` only for beta admins. */
export type AccountTab = 'profile' | 'tokens' | 'keys' | 'files' | 'projects' | 'beta';

export const ACCOUNT_TABS: readonly AccountTab[] = ['profile', 'tokens', 'keys', 'files', 'projects'];

/** `?tab=` to a tab; anything else is the profile. */
export function accountTabOf(raw: string | null | undefined): AccountTab {
  return ([...ACCOUNT_TABS, 'beta'] as readonly string[]).includes(raw ?? '') ? (raw as AccountTab) : 'profile';
}

/**
 * The tabs someone sees: signed in, the three plus `beta` for admins; signed out, only `beta` — for the local
 * super-user, who manages beta keys without an account of its own — or nothing (then: to the login).
 * In the server's local mode there are no personal tokens (/auth/tokens isn't there) and no Google Drive,
 * so no `tokens` and no `files` tab. Without the Drive base dog in the server's app config (`files` false) there is
 * no `files` tab either; the `projects` tab only where the projekt plugin answers (`projects` true).
 */
export function visibleAccountTabs(signedIn: boolean, betaAdmin: boolean, localMode = false, files = true, projects = false): AccountTab[] {
  if (!signedIn) return betaAdmin ? ['beta'] : [];
  const tabs = ACCOUNT_TABS.filter((t) => !(localMode && t === 'tokens') && !((localMode || !files) && t === 'files') && !(!projects && t === 'projects'));
  return betaAdmin ? [...tabs, 'beta'] : tabs;
}

/**
 * Where `/login?returnTo=` may send someone back: a path on this site, never another host
 * (`//evil.example`, `https://…`). Everything else goes to the kennels.
 */
export function safeReturnTo(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\') || /[\\\u0000-\u001f\u007f]/.test(raw)) return '/kennels';
  if (raw === '/login' || raw.startsWith('/login?') || raw.startsWith('/login/')) return '/kennels';
  return raw;
}
