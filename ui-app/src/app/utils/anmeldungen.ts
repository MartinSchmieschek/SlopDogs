/** Texts and links of the "Required by dogs" section on the keys tab. */

/** Where Google sends you back after connecting. */
export const CONNECT_RETURN_TO = '/account?tab=keys';

/** Path (relative to the API base) that starts the connect flow. */
export function connectGooglePath(serverPath?: string | null, returnTo: string = CONNECT_RETURN_TO): string {
  const base = serverPath && serverPath.startsWith('/') && !serverPath.startsWith('//') ? serverPath : '/auth/verbinden/google';
  return `${base}?returnTo=${encodeURIComponent(returnTo)}`;
}

/** `?verbindungsfehler=<code>` to a sentence. */
export function connectErrorText(code: string): string {
  switch (code) {
    case 'state_ungueltig':
    case 'sitzung_abgelaufen':
      return 'The sign-in took too long or came from elsewhere. Try again.';
    case 'zugriff_verweigert':
      return 'You declined at Google.';
    case 'kein_refresh_token':
      return 'Google gave no lasting access. Nothing was saved. Try again and confirm all permissions.';
    case 'rechte_fehlen':
      return 'Not all permissions were granted. Nothing was saved. Tick all boxes.';
    case 'google_nicht_konfiguriert':
    case 'verbindungen_aus':
      return "This server can't connect to Google right now.";
    case 'google_token_fehler':
    case 'google_nicht_erreichbar':
    case 'nutzerinfo_fehlgeschlagen':
      return "Google didn't answer properly. Try again later.";
    case 'nicht_angemeldet':
    case 'falscher_nutzer':
      return 'Sign in first, with the same account that started the connection.';
    default:
      return `Connecting failed (${code}).`;
  }
}

export const REVOKE_UNCONFIRMED =
  'Disconnected here; Google did not confirm the revoke — remove SlopDogs under myaccount.google.com/permissions if it still shows.';

export const NO_REQUIREMENTS = 'No dog on this server needs a sign-in.';
