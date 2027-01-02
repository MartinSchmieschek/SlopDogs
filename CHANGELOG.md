# Changelog

## Unreleased

### Changed
- Pins `@martinschmieschek/slopdogs-dogs-hue` 0.4.0: page `/api/hue` with animated light layers, color and motion sensors over the floor plan. Only with `HUE_BRIDGE_HOST` and `HUE_BRIDGE_USER` set; without them nothing changes.

### Removed
- The old project tables `ProjektKopf`, `ProjektKnoten`, `ProjektEreignis` and `ProjektZugang`, and the move out of them. Coming from 0.17.0 or older with projects: start 0.18.0 once first, then drop these tables. `prisma db push` stops as long as they contain rows.

## 0.18.0 (2027-01-01)

### Added
- Plugins can keep everything themselves (needs dogs-projekt 0.5.0). Every plugin with storage gets `host.transaktionsSpeicher()`: many keys at once, and transactions with locks. Packages named in the app config under `pluginRechte` also get `host.kennels`: what a user may do with a kennel, birth stamps, and a run of a kennel as its owner (always without super-user rights, only for an unshared kennel whose dogs are in the owner's hand). `pluginAltbestand` gives a package read access to data it used to keep in server tables.
- Workers for projects, all in the plugin `projekt`: any MCP program with any model fetches and hands in work at `/api/projekt/worker` with its own key. Workers belong to the account; each project picks from that pool. Tasks can be given to one worker, or to two to six whose variants are compared. Projects and workers are managed at `/api/projekt/verwaltung`; the account tab "Projects" links there.
- The app config decides where data lives: `jsonAblage` for `jsonStore` and plugin data, `pluginAblage` for a storage of its own per plugin package. Both take any class that implements `IJsonAblage`. By default projects and workers live in their own new table `ProjektEintrag`, everything else in `JsonEntry` as before.

### Changed
- The project system moved from the server into the package `@martinschmieschek/slopdogs-dogs-projekt`. At the first start the plugin copies every project from the tables `ProjektKopf`, `ProjektKnoten`, `ProjektEreignis` and `ProjektZugang` into its storage, the table `ProjektEintrag`. The tables stay as they are and are no longer written: nobody should work on projects while the old and the new server run side by side, and going back to an older server shows the state before the move. `KennelGeburt` stays in use.
- Pins `@martinschmieschek/slopdogs-dogs-projekt` 0.5.0.
- `jsonStore.list()` and `.snapshot()` load only the caller's own keys from the database, not the whole store.

### Fixed
- SQLite (local mode, e.g. a Raspberry Pi): several project or plugin writes at the same time could block each other on machines with few cores until they failed after 5 seconds. They now queue inside the server.

## 0.17.0 (2026-12-27)

### Added
- Tools for projects (MCP and Actions, dogs-projekt 0.3.0): `projekt_liste`, `projekt_anlegen`, `projekt_umbenennen`, `projekt_binden`, `projekt_loesen`. Your AI creates a project and binds kennels without a visit to the account page. Same roles, kennel rights and limits as there; settings and deleting stay on the website; answers carry no user ids. `projekt_binden` accepts only a private kennel that the user owns and has shared with nobody, and no listeners: any other binding would share the project and stays on the account page.

### Changed
- `detail` of a built or accepted task carries the whole result of the last build under the text (`Ergebnis:`, continued with `ab`), for editors and owners. Before, only the first 280 characters were readable.
- Pins `@martinschmieschek/slopdogs-dogs-projekt` 0.3.0.

### Fixed
- Removing a binding: whoever may not bind is refused before the lookup and no longer learns whether a kennel is bound.

## 0.16.0 (2026-12-26)

### Added
- Example project: when `ProjektDog` and `ProjektBeispiel` (dogs-projekt 0.2.0) are in the config, the server creates the system kennel `projekt-beispiel` at start (public, no owner). `/k/projekt-beispiel` shows a fixed sample project, the text an AI reads from a project kennel, and how to start your own. No login, no database rows of a project, nothing is written. The id is reserved like `datei`; an existing kennel of that id with an owner stays untouched and is reported in `/api/health`.

### Changed
- Pins `@martinschmieschek/slopdogs-dogs-projekt` 0.2.0.

## 0.15.0 (2026-12-21)

### Added
- Base dogs pass `{ antwort: 'bytes', maxBytes? }` to `schluessel.fetch` (`maxBytes` 1..8 MB, default 5 MB; text stays the default) and get the bytes themselves as the Response body, marked `x-slopdogs-antwort: bytes`. Binary answers are for base dogs only: sandbox `keys.fetch` stays text as before and refuses the options `antwort` and `maxBytes` with a fixed error — foreign dog code gets no bytes in which a mirrored key could hide packed. Key values inside the bytes are replaced by `[redacted:key]` — as UTF-8, latin1, UTF-16LE and UTF-16BE, in one pass into one buffer; more than 1000 matches fail with `too_many_key_matches`, and `maxBytes` holds after the replacement. Unknown values or `maxBytes` without a binary answer are refused before any call.
- At most 4 `keys.fetch`/`schluessel.fetch` per run at the same time — further ones wait their turn. The end of a kennel run aborts its running and waiting calls (`aborted`) instead of letting downloads continue.
- Base dog `TelegramDatei` (dogs-telegram 0.2.0, global `TelegramDatei`, pact `TelegramDateiPact`): downloads a photo, voice message, document or video from an open entry of the runner's own Telegram inbox — body `{ fileId, art?: 'inhalt' | 'meta' }` through `base:BodyRetriever`, answer `{ ok: true, fileId, art, name?, mime, groesse, base64, text? }`. Only in the runner's own run, only fileIds from his own open inbox (others `unbekannte_datei` without asking Telegram), at most 8 MB (`zu_gross` with metadata), 30 downloads per 10 minutes per user, cache class `live`, nothing stored. `getFile` and the download go through `schluessel.fetch` (bytes with `antwort: 'bytes'`) — the dog never sees the token. One download per user at a time (`beschaeftigt`).

### Changed
- `keys.fetch` and `schluessel.fetch` send `accept-encoding: gzip, deflate, br` themselves; a value from the dog (and `te`) is dropped. A response with any other `content-encoding` (`zstd`, `x-gzip`, chains) or a `transfer-encoding` other than `chunked` fails with `unsupported_encoding` in text and binary mode — packed bytes would pass the key scrub unseen.

### Fixed
- A response body that breaks off or stalls no longer leaves the call hanging: the body is read through `stream.pipeline` / `stream.finished` (a closed socket inside a gzip body ended in no promise settlement before), and every call has an absolute deadline of 30 s for the whole body on top of the idle timeout (a trickle of single bytes no longer keeps it open).
- Pins `@martinschmieschek/slopdogs-dogs-telegram` 0.2.0.

## 0.14.0 (2026-12-20)

### Added
- Shell capability `standort_verfolgen` (dogs-shell 0.4.0): a kennel page records a GPS track. The shell streams `shell:standort` points (at most one per second, high accuracy), keeps the screen awake while recording, shows the red ring and "Standort wird aufgezeichnet", and every start needs a tap, also when remembered. Allowed in `shellFaehigkeiten` (`create_kennel`, `update_kennel`, REST, export/import).

### Changed
- Pins `@martinschmieschek/slopdogs-dogs-shell` 0.4.0.

## 0.13.0 (2026-12-19)

### Added
- Projects as their own unit: a project (12-character id, owner, settings, a tree of entries with an event log) lives in four new tables, apart from any kennel; a fifth table keeps a birth stamp per kennel lineage (additive `prisma db push`, SQLite and Postgres). Kennels reach it through bindings — `voll`, `lesen`, `eingang`, `gemini`, `lauscher` (with an event filter, see below); several kennels per project (at most 20 bindings plus 5 listeners), at most one exclusive binding per kennel. Whoever may change a kennel and has the project role the setting `binden` asks for may bind it. A binding counts only while its kennel exists under the same birth and its binder keeps that right; deleting a kennel or a version leaves the project as it is. Project data goes only with "Delete project".
- `ProjektDog` (`@martinschmieschek/slopdogs-dogs-projekt`): as the lead of a bound kennel it reads the project and changes it (create, ask and answer, review, release, take over, finish, accept, reject, drop in feedback). A write needs the head version, a body sent by the caller, a run through MCP, a bearer token or the shell of an own kennel (`kennel_lauf`; not a plain browser session), the right to edit the bound kennel (visitors who cannot edit it: the setting `besucher` and the kennel owner's visitor approval), and the project role the settings ask for; where a write comes from is only noted (`vonArt`: `agent` or `seite`), never a right — `voll` and `gemini` (an old name for `voll`) write alike, and decisions (release, discard, accept, reject, reset) follow the caller's project role against the settings on every way; readers never release or accept; anonymous callers only drop into an `eingang` binding when the project allows it. A kennel with the `ProjektDog` refuses a result-cache TTL.
- Run options `weg` (how a run came in: `mcp`, `bearer`, `sitzung`, `anonym`, `shell`) and `anfrageBody` (whether the caller sent the body) on every run entry; runs without them only read.
- Shell capability `kennel_lauf` and kennel field `shellLaufZiele` (at most 10 own kennels, owner only; `create_kennel`, `update_kennel`, REST, export/import): `POST /api/shell/lauf` (plugin `shell`, session only) runs a listed kennel with the visitor's session when the visitor runs the shell kennel as their own and may run the target; the run counts as `shell-lauf`, answers the lead result (at most 64 KB) and writes into a project like an MCP run (binding `voll` or `gemini`, the visitor's project role against the settings, event `vonArt: seite`). Refusals never use 401. The permission key of the shell includes the targets once `kennel_lauf` is registered.
- Plugin `projekt` under `/api/projekt` (session only): list, create, settings, bind, rebind, unbind and delete projects; errors `{ fehler, text }` with 400, 403, 404 or 409.
- Change listener: after each change of a project the server waits until it has been quiet for 30 s (at most 120 s after the first change) and then runs every `lauscher` kennel of that project once with the new events as body — only short lines (number, entry, kind, status, waiting for, entry title, short text, origin), at most 20 plus a count of the rest, never long text or user ids. The run counts as `projekt-lauscher`, goes through the same run queue as MCP and always runs as the **owner of the listener kennel** (never an editor), only if that owner set the binding himself, only while the binding lives, the kennel is not frozen, the owner runs it as their own (no dogs of others, confirmed) and the binder still has at least the project role `leser`. At most one run per minute and listener; a failed run waits 1, 5, then 15 minutes and skips the batch after the third failure; events written by a listener never start a run. A listener run writes into its project only with the project setting `lauscherSchreiben` (event `vonArt: lauscher`). Two server instances never deliver the same batch twice; what was left over is delivered after a restart.
- Account page: tab Projects.
- Listener state in the project view (`lauscher` on each listener binding: runs, or rests with a reason such as `editoren`, `nicht_bestaetigt` or `gesperrt` after failed runs; delivered up to, next run not before, failures in a row, last run) and on the Projects tab. New nullable column `ProjektZugang.letzterLaufAm`, set by every listener run that started (additive `prisma db push`, SQLite and Postgres).

### Changed
- Pins `@martinschmieschek/slopdogs-core` 0.3.10 and `@martinschmieschek/slopdogs-dogs-shell` 0.3.0, adds `@martinschmieschek/slopdogs-dogs-projekt` 0.1.0.
- Binding a kennel whose only exclusive binding sits dead in another project (its binder lost the right, or the kennel id was created anew) removes that dead binding (event "Dead binding removed" there, naming nobody) and binds; a living binding still refuses. The removal is conditional: if that binding changed in the meantime (rebound by its project), it stays and binding refuses with 409; a failed read of the kennel never counts as dead — binding stops and nothing is removed.
- The project list comes only from the project tables (head, bindings, birth stamps) and the kennel rights index, never from reading or running a kennel: a deleted, broken or unreadable kennel never fails or slows it. The project view states each binding on its own; a kennel that cannot be read shows that binding as `unbekannt` ("unknown"), never an error of the whole view. `tot` in the list also counts bindings whose kennel was deleted (from the kennel index table `KennelKopf`, without reading a kennel; if that lookup fails, only the birth stamps count).
- Views follow the reader's role: anonymous callers and readers never see inbox items (`eingang`) — not in overview, waiting list or tree (only their number), `detail`, `knoten` or `verlauf` of one answers `nicht_gefunden`, and their history also leaves out project-level events (binding, settings). Closes a leak where a public `lesen` binding showed any view, inbox text included, through the query.
- Binding a kennel (except as listener) needs `base:ProjektDog` in its dogs (400 `ungueltig`, "Add base:ProjektDog to this kennel first …"). Put the ProjektDog first (lead) or behind your own page dog, `base:BodyRetriever` after it — a BodyRetriever as lead only echoes the body.
- `wartet` rows carry the entry's short text; `n` is honoured (at most 50) and the view continues with `vor` and `am`. Versions handed over with `fertig` show in `detail` of a task and in `wartet` rows of tasks awaiting acceptance, for editors and owners only. An `op` only in the query is never run: the ProjektDog answers `kein_anfrage_body` (dogs-projekt).
- Rebind works only on a dead binding; a living one answers 409 `konflikt` ("This binding is alive.").
- Role through a binding: the project owner is `besitzer` only through a binding he set himself on a kennel he owns; otherwise everyone, the owner included, gets min(kennel ACL role, binder's project role).
- Entry limit counts only entries that are not discarded; a worker's questions, a reported failure and a rejection may use a reserve of 50 above it. The setting `freigebenGemini` is gone: the shell decides by project role and settings like MCP, and a stored value is ignored.
- A listener kennel with editors never runs (reason `editoren`). Listeners and `kennel_lauf` act only on a head version the kennel owner saved or confirmed himself: besides an editor's save, deleting the head version by anyone but the owner (`DELETE /api/kennels/<versionId>`, also for dogs with `DELETE /api/nodes/<versionId>` and MCP `delete_node`) now clears the owner's confirmation on the new head until the owner confirms again; the owner deleting his own head version keeps it.
- Writing into a project no longer depends on who wrote the dogs in the bound kennel or whether the kennel is confirmed: only granted rights protect against foreign code — the project role (through the binding), the binding, the settings per action and `shellLaufZiele`. Owners and editors of a kennel write through it even with dogs of others in it (refusal otherwise `lauf_nicht_eigen` with grund `nicht_in_der_hand`); an `eingang` binding takes items by the setting `einwerfen` alone. Head version and a body sent by the caller stay required, a frozen kennel stays closed; listener runs and `kennel_lauf` still check the own hand of the listener or shell kennel.
- Binding events in a project's history no longer name the kennel ("Kennel bound / rebound / unbound (<kind>)").
- Unbinding, rebinding and deleting a project drop the result cache and the landing copy of the kennels concerned.
- `host.projekte` goes only to the plugin `projekt` from the package `@martinschmieschek/slopdogs-dogs-projekt`; a plugin of that name from another package gets nothing.

## 0.12.0 (2026-12-19)

### Added
- Version tree without content: `GET /api/kennels/:id/versions?inhalt=0` and `GET /api/nodes/:id/versions?inhalt=0` (also `inhalt=false`) answer `{ ok, data: [{ id, lineageId, parentId, createdAt, version, name }] }`, newest first, in the same order as the full history. MCP `get_node_versions { id, inhalt: false }` gives the same entries. Read from the store with only these columns (`findVersionTree`, SQLite and Postgres): `version` and the dog name come out of the config as single values, never `task`, `nodes`, `dogIds` or the whole config. Without the parameter the answer stays the full history.
- Brief per version: `GET /api/kennels/:id/brief[?version=<GUID>]` and MCP `get_kennel_brief { id, version? }` → `{ versionId, lineageId, createdAt, parentId, task, notizen: [{ dogId, comment }] }` — `notizen` are the `nodes[]` entries with a non-empty `comment`, in node order. Without `version` the head, found through `KennelKopf` with exactly one row read (no entry: the head rule on slim headers); with `version` exactly that version, which must belong to the lineage of `:id`. `:id` may be the kennel id or any version GUID. Not in the heavy-request pot.
- Docs (`mcp/skill.md`): how a worker reads the plan — notice a change with `GET /api/kennels?projekt=<p>&sort=updatedAt&dir=desc&limit=1`, read the brief, compare `versionId`, write back with `basisVersion` (409 `version_conflict` → read again).

### Changed
- `get_kennel_versions` reads the slim tree instead of every version with its content; the output is unchanged (`id`, `parentId`, `createdAt`, `displayName`).
- The read check of `GET /api/:subpath/:id/versions`, `get_kennel_versions` and `get_node_versions` looks at the lineage head without loading the lineage (kennels: `KennelKopf` and one slim row; dogs: slim refs and one row). Unknown, another lineage and no read right still give the same 404 / `not found`.
- Tree and brief follow the 0.11.2 head rule: the dog head is chosen across SerializedDog and MimicDog, the tree lists exactly the lineage of the checked head and only rows of its kind (dogs: both dog types, kennels: `KennelConfig`), and a brief `version` must be a kennel row.
- Postgres: the slim tree and the version lookup of the kennel routes read a config that SQL cannot parse in JS instead of failing.

## 0.11.2 (2026-12-19)

### Fixed

- Saving, deleting and reading of dog and kennel lineages follow one head rule consistently (SerializedDog and MimicDog); new kennels and dogs get server-assigned lineage ids.
- Postgres: lookups stay readable when a single stored config cannot be parsed in SQL; ties on the version timestamp resolve in the same id order as in the server.
- `POST /save` validates its input types and answers failures with a code (`save_failed`).

## 0.11.1 (2026-12-18)

### Fixed

- /kennels: Schreibvorgaenge des Dauer-Eintrags laufen jetzt in Aufrufreihenfolge. Vorher konnte nach schnell aufeinanderfolgenden Aenderungen eine aeltere Ausgabe die neuere ueberschreiben (DB vor RAM in TieredCacheStore), und die veraltete Seite blieb gespeichert.

## 0.11.0 (2026-12-18)

### Added
- Projects: optional kennel field `projekt`, a lowercase slug (`[a-z0-9][a-z0-9-]{0,59}`, empty or `null` = none), stored as a column on the kennel row and on `KennelKopf` (additive `prisma db push`, SQLite and Postgres). Set by `create_kennel`, `update_kennel`, `build_kennel`, `POST`/`PUT /api/kennels` and the kennel settings (owners and editors); an invalid value gives 400 `invalid_projekt` or an MCP error. Shown by `get_kennel`, `list_kennels`, `GET /api/kennels(/:id)` (run-only entries included), kept by export/import, part of the search text.
- Filter `projekt=` on `GET /api/kennels` and MCP `list_kennels`: combines with every other filter and `mine`, shows only what the caller may see anyway.
- Optional `basisVersion` on `save_node`, `update_kennel`, `PUT /api/nodes/:id`, `PUT /api/kennels/:id` and `POST /save`: if it is not the current head version, nothing is saved — REST `409 version_conflict` with `aktuelleVersion`, MCP error `version_conflict`. Atomic within one server process only (a lock per lineage); two instances can still both write. `create_kennel`/`update_kennel` answers carry `versionId`.
- Kennel list page (`slopdogs-kennels`, needs a reseed or new dog versions live): a row shows its project as a label; a tap filters by it (`?projekt=`, shareable, also from the remembered first page); the project chip in the toolbar removes the filter.
- Spuren guidance: optional `## Stand` (one line: `läuft`, `in Arbeit`, `kaputt` or `veraltet` plus a date) and `## Offen` blocks in `task`; kennels of a project carry `projekt`, the plan kennel is named like the project.

## 0.10.0 (2026-12-17)

### Changed
- HTTP caching of kennel outputs follows the kennel's own cache setting, with one rule for every standard output of `GET`/`POST /k/:id` (html, markdown, json, lobby, result-cache hit or run) and for `/kennels` (`KennelHttpCache`). Before, `/k/:id` sent no `Cache-Control` (the browser revalidated with the ETag every time) and `/kennels` had `private, max-age=60, stale-while-revalidate=86400` hard-wired.
  - A `rein` kennel with `resultCacheTtl` that runs in a shared scope (anonymous, or signed in without foreign dogs), with its default input (no own query except `version`, no POST) and without `jsonStore` or keys in the run: `private, max-age=<ttl, at most 300>, stale-while-revalidate=<same>`; `unendlich` gives `max-age=300, stale-while-revalidate=86400`. Always `private`: only the browser keeps an output, never a proxy or CDN, so a security fix never hangs in a shared cache. Whoever may edit the kennel (owner, editor) gets `private, no-cache` and sees a saved change at once. The 300 s cap is hard, because the address carries no fingerprint: `max-age` is the remaining freshness of the server entry, at most 300 s; after that `stale-while-revalidate` may show the old version once more while the browser reloads. A result-cache hit with `max-age` sends its age only as `X-SlopDogs-Cache-Age` (exposed via CORS), not as `Age`, which the browser would subtract; an entry of unknown age gets `private, no-cache`. A `500` after the header was set goes out with `private, no-store`. Every output under this rule sends `Vary: Cookie, Authorization` (whether a run is shared depends on the caller).
  - TTL 0, `fluechtig`, `live`, an own query or body and a lobby: `private, no-cache` (stored only by the browser, revalidated with the ETag every time). No header of this rule goes out without `private` or `no-store`.
  - Runs that depend on the user — a private or `persoenlich` kennel, foreign dogs for a signed-in caller, a run that used `jsonStore` or keys: `private, no-store`, like the files of such a run (nothing on disk, nothing in the back/forward cache after sign-out). Without a result-cache decision: `private, no-store` signed in, `private, no-cache` anonymous.
  - Unchanged: the owner's `Cache-Control: no-cache` still forces a fresh run; HEAD, errors, files (`/k/datei`) and `/api/kennels/:id/execute` keep their headers. Shell pages keep `no-store`, now set after the plugin's headers so no plugin can replace it; raw HTML when the shell fails: `private, no-cache`.
  - `/kennels` takes the header from the same rule for an anonymous run of `slopdogs-kennels` (`rein`, `unendlich`): `private, max-age=300, stale-while-revalidate=86400` instead of `private, max-age=60`; signed-in visitors on the waiting path still get `private, no-cache`. Restored from the back/forward cache (`pageshow` with `persisted`), the page loads again, so Back after sign-out shows no list filled for the previous account.
- User-dependent API answers of the kennel list (`GET /api/kennels`, `GET /api/kennels/:id`, `GET /api/kennels/:id/rating`, `PUT`/`DELETE /api/kennels/:id/favorite`, `GET /auth/me`, `GET /api/kennel-list`) carry `Vary: Cookie, Authorization` and, signed in (session, bearer or local user), `private, no-cache` — never `public`, never reused for another session after sign-out or an account switch. Anonymous `200` answers of list, kennel and rating: `private, max-age=30`; errors, `/auth/me` and `/api/kennel-list`: `private, no-cache`; a handler's `no-store` stays; paths match without regard to case, like Express routing (`UserApiCache`).
- `GET /api/kennels` says who asks: the envelope carries `ich` (`null` anonymous, `{ id, name }` signed in — no mail and no picture —, `{ lokal: true }` in local mode) and `ichListe` (the own list from the account page, or `null`). `/auth/me` and `/api/kennel-list` stay for other pages.
- Kennel list page (`slopdogs-kennels`, needs a reseed or new dog versions live): one request instead of three. The head script starts only the first page — with `mine=1`/`favorites=1` at once instead of waiting for `/auth/me` —, and its answer fills the sign-in state, the account menu (name instead of mail) and the move to the own list; `/auth/me` is asked only when the list fails. Without a session a filtered first page comes back empty and the page asks once more without the filter. `ich` is never remembered; the remembered first page stays anonymous.

### Fixed
- `/kennels` rebuilds as soon as a dog of `slopdogs-kennels` gets a new version, whatever path saved it (MCP `save_node`, REST, `update_kennel`): before, a dog change only marked the page, the next request still got the old shell and a request after it the new one; live, the old shell stayed up to the memo window (`LANDING_HTML_MEMO_MS`). Changes during a rebuild (several dogs saved in a row) lead to exactly one more rebuild. The reference index reports a saved version even when writing its references fails, and the page listens to both lineage keys of a dog (column and config).

## 0.9.0 (2026-12-17)

### Changed
- Pins `@martinschmieschek/slopdogs-dogs-gemini` 0.3.0 and `@martinschmieschek/slopdogs-dogs-shell` 0.2.1.
  - Gemini tokens: the owner using their own key in their own, safe kennel no longer hits the fixed SlopDogs day limit. An adjustable emergency brake (Notbremse) takes its place: default 500 units a day (1 unit = 5 min token time), self-release after 60 min at most once in 24 h, otherwise released only on the account page. A 12-per-minute window stays in front. Foreign kennels count in the old per-user bucket.
  - Every 429 of the token route names the brake (`bremse`: `slopdogs_minute`, `slopdogs_tag`, `besitzer_limit`, `notbremse`, `google`); the shell passes it on to the kennel page (limit and wait only in the own, safe kennel).

### Added
- Account page, Keys & connections: Gemini emergency brake settings (limit, self-release minutes, explanation of the values), a "Release brake" button and a banner while the brake is on. The writing routes require the session, a same-origin `Origin` and `sec-fetch-site: same-origin`.

## 0.8.0 (2026-12-17)

### Changed
- `/kennels` answers at once, signed in or not, cold or warm, also right after a dog change: the first byte never waits for the kennel run, the database or the session.
  - The last HTML output of `slopdogs-kennels` is kept in the cache store (key `kennel-list-page:<kennel>:v1`, 30 days) with the fingerprint of the kennel's code and the server version (name, version, commit, slopdogs-core). A start fills the page from it before the port opens, without a run; a restart runs nothing, a deploy or a reseed serves the kept page and runs the kennel in the background. A start removes the kennel's kept pages of every other `EPOCH`, so a rollback never brings back an old one. Only without a kept output (fresh database) does the start wait for the run, at most 10 s.
  - With a page in memory `/kennels` is served before session and sign-in, from memory, without I/O. Fingerprint and rebuild run afterwards in the background, one at a time per process (stale-while-revalidate): after a dog change the first request, and any other before the run is done (1-2 s), still gets the previous page.
  - The fingerprint is the kennel's code (kennel version and rights, running dog versions with their rights, base packages) in a few `IN` queries instead of one query per dog, and it is only computed when a dog of this kennel changed (or after `LANDING_HTML_MEMO_MS`). Changes to other dogs and kennels no longer touch the page.
  - Nothing is kept when a dog of the kennel has an owner (it lives only in the memory of the process). When the run yields nothing (kennel private or closed to anonymous visitors, empty lead) or throws after a code change, the page and the kept output are dropped and `/kennels` falls back until a run succeeds; a throwing run keeps the previous page only for unchanged code. A run gets 30 s; a fingerprint that fails three checks in a row drops the page as well.
  - A new version of the kennel itself rebuilds at once in the background, without waiting for a request. Deleting the kennel or a new `KennelListPage.EPOCH` in the code (for a security fix in the shell) drop the kept output; the start or the next request then waits for the run.
  - `Cache-Control: private, max-age=60, stale-while-revalidate=86400` with ETag instead of `no-cache`: only the browser keeps it, no shared cache. The page is the same for everybody (no personal data, no CSRF value, never a `Set-Cookie`), so a repeat visit within 60 s comes from the browser cache; later ones revalidate with a 304 (Chrome does not apply stale-while-revalidate to navigations). No more `Vary: Cookie` on this path.
  - The own list (account page) now redirects in the browser: signed in, the page asks `/api/kennel-list` and moves to `/k/<id>` with the same query (only from `/kennels`, never from an own list built from these dogs). The server-side 302 remains only for the fallback without a kennel page.
- Kennel list page (`slopdogs-kennels`, needs a reseed or new dog versions live): a loading line and a pulsing skeleton in the first paint; the remembered first page is kept per sort (at most 3 sorts, 30 000 characters each, key `slopdogs.kennelList.first.v2`, still only the anonymous view, forgotten on sign-out), so a saved sort other than name ascending shows its rows at once too; rows are drawn for the first screen first and the rest in idle slots, rows below the screen skip layout (`content-visibility:auto`).
- Kennel list: the sign-in hint for visitors floats at the bottom (fixed, above the phone bar and left of the + button, fades in) instead of pushing the list down after `/auth/me`; while it shows, the page gets room below its last row. Repeat visits no longer shift the remembered rows (CLS 0.101 → 0.001).
- Fonts under `/static/landing/*.woff2` (landing and kennel list): `Cache-Control: public, max-age=604800` with ETag instead of `max-age=0`.

## 0.7.0 (2026-12-17)

### Added
- Kennel output kind `ausgabe`: the server remembers, as a hint, which kind of output a kennel's lead delivered on its last observed successful run with its default input — `html` (web page), `lobby` (live HTML for browsers, JSON snapshot for API clients), `markdown` or `json` — the same decision `/k/:id` uses to deliver it. `GET /api/kennels` (every entry), `GET /api/kennels/:id`, MCP `list_kennels` and `get_kennel` (both forms) carry it; `null` means no such run has been observed yet. Filter with `?ausgabe=html|lobby|markdown|json` (MCP `ausgabe`), in SQL after the rights filter.
- Recorded from runs and result-cache hits of `/k/:id`, `/api/kennels/:id/execute`, `/api/kennels/:id/run`, MCP `execute_kennel` and `run_kennel` under the lineage id with the kennel's default input only (no own query except `version` and, for a lobby, `format`/`data`; no POST, no MCP `query`/`body`) — never for `?version=`, a version GUID, an empty or failed lead or a file (also not a file lead over `/execute`). A run writes only when the kind changes and at most once a minute per kennel (memo in the process, checked against the database every 10 minutes; 30 s rest after a database error); responses, MCP included, never wait for it.

### Changed
- Result cache: `contentKind` of a stored result uses the same detection as delivery and `ausgabe` — `{ live }` without `snapshot` is `json`, as `/k/:id` delivers it.
- Columns `KennelKopf.ausgabe` and `KennelKopf.ausgabeSeit` (time of detection) — additive, `prisma db push` without data loss. New versions and a corrected head (sync) keep them; a head the sync has to create anew (missing row, empty table) starts with `null` and is filled by the next run (at the latest 10 minutes after the last memo of a running process). Existing kennels start with `null` until their next run.

## 0.6.0 (2026-12-17)

### Changed
- Kennel shell with plugin `dogs-shell` 0.2.0 and `dogs-gemini` 0.2.1: a small handle in a top corner with a menu replaces the shell bar; permissions are asked in a card (always for this kennel / once / no). A remembered permission is bound to the signed-in account and the kennel's editors; a start without card is checked again by the server (`POST /api/shell/pruefe`, `409 karte_noetig` or `409 konto_gewechselt`). Recording stays visible (also in fullscreen), a stop button is always reachable. Links in the kennel page open in the browser tab (`<base target="_top">`), title, og tags and `data:` icons come from the kennel page.
- The shell wraps only kennels with registered capabilities; never on `?version=`, GUID addresses or trusted kennels. Shell page and server agree on a protocol version (2); on a mismatch the kennel is served raw in a sandbox.
- Gemini tokens lock only the model (`fieldMask: model`), so the kennel page's setup applies. Lifetime 30 minutes for the own key in an own kennel whose dogs are all the owner's, otherwise 10 minutes; daily limits count in 5-minute units (cap 100 per day for owner keys used by visitors). A token from the own key for somebody else's kennel always needs the card.
- Signing out (app, kennel list, shell) clears all shell and kennel-list memory in the browser.

### Added
- Shell capabilities `bewertbar` (average stars for everybody, stars and favourite for signed-in visitors in the menu) and `anmeldung` (sign-in in the menu; the page may ask whether somebody is signed in, never who).
- Kennel list (`slopdogs-kennels`): shows its frame at once and the remembered first public page right after the first paint, then the fresh list. Only the anonymous view is remembered.
- Favicon (`favicon.ico`, `favicon.svg`, `apple-touch-icon.png`) with the SlopDogs mark instead of the Angular default.

## 0.5.0 (2026-12-16)

### Changed
- In a kennel run the Google connection only reads (`GET`, `HEAD`); other methods fail with `nur_lesen` before Google is called. Writes go through the signed-in server paths only.
- MCP token usage (`recentCalls`) no longer stores the upload token of `/api/dateien/hochladen/<token>`.
- A kennel run gets the runner's Google connection only when **every** own (non-base) dog in the kennel is the runner's own. A dog by an editor or another hand, or a frozen community dog, now means no connection for anyone in that run (before: dogs of the kennel's hands and frozen community dogs counted). Base dogs never exclude it.
- No more community editing: a kennel or dog without owner (seeds, legacy rows, released entities) belongs to the system. Everyone signed in still reads and runs it, but only a maintainer (`SLOPDOGS_MAINTAINER_EMAILS`; in local mode the local user) or the dev super-user changes, renames, deletes, freezes or hands it on. Everyone else gets `403 system_owned` (REST) or `system_owned: …` (MCP `update_kennel`, `delete_kennel`, `save_node`, `delete_node`); `freeze_entity` and `grant_access role=owner` (claiming) are refused as well. Before, any signed-in user could rewrite a community dog and with it every kennel using it. Seeds and the reseed write as the server and are unaffected.
- `release_ownership` hands the entity to the system: afterwards only a maintainer changes it — the former owner and its editors no longer can. Tool description, UI confirmation, README, AISkill.md and `skill.md` say so.
- Auto-mimics: a kennel without owner gets mimics without owner (no longer owned by whoever triggered the run), and a kennel adopts only mimics held by its owner, its editors or the system, never a stranger's public mimic.
- Login: after a successful Google login the session gets a new id (`session.regenerate`); the id from before the login is no longer valid (session fixation).
- `scripts/rotateKeystore.cjs` also re-encrypts `UserVerbindung` (refresh tokens of Google connections), same rules as for `UserKey`.
- Kennel list from the database: `GET /api/kennels`, MCP `list_kennels` and `/api/landing` query the new tables `KennelKopf` (one head per kennel lineage, set on every write) and `KennelKopfZugang` (editors, viewers, runners) — rights, search, filters, sort, `limit`/`offset` and `total` run in SQL instead of loading every kennel. Entries are slim: no `task`, `nodes`, `edges` or `defaultBody` (use `GET /api/kennels/:id` or the `get_kennel_*` tools). Text sorts by bytes instead of locale rules; call filters and call sorts see flushed counts (up to 30 s behind). The tables are new only (`prisma db push` without data loss); the server fills them at start (batched backfill) and checks them again 5 minutes later. The kennel picker and the account page now page through the list.
- `prisma db push` no longer runs with `--accept-data-loss` by default (build, `prisma:sync*`, the cache, JSON-storage and auth helpers). A schema change that would drop columns or tables now stops the sync loudly instead of deleting production data; `PRISMA_ACCEPT_DATA_LOSS=1` allows it on purpose.

### Added
- Kennel shell (plugin `dogs-shell` 0.1.0, `dogs-gemini` 0.2.0).
  - **When:** a kennel declares `shellFaehigkeiten` (MCP `create_kennel`/`update_kennel`/`build_kennel`, checked against a fixed list). A GET of `/k/<id>` whose run returns HTML is then wrapped server-side into a shell page: one run, one response. The kennel HTML sits escaped in a sandboxed `srcdoc` frame (opaque origin). The frame gets `<base href>` and `window.slopdogs = {kennel, pfad, query}`.
  - **Capabilities:** microphone, camera and screen go to the frame through a local WebRTC loop. Also file, clipboard, notification, wake lock, fullscreen, location and `token:gemini`. Each one only after a click in the shell bar, and only those the kennel declared.
  - **Binding:** a server script marks the real document; the shell binds its port only to that document and tears everything down on leave or a second document.
  - **Unchanged:** JSON, POST, HEAD, errors and kennels without capabilities. A code fetch of a shell kennel's HTML now gets the shell page.
  - Only the owner sets `token:gemini`, editors cannot.
- Gemini tokens for visitors: the visitor's own key first. Otherwise the kennel owner's key, only if shared for visitors (key use `besucher`), within its daily limit and a hard cap of 200 per day, counted atomically.
- App pages, `/auth`, `/api` and OAuth send `frame-ancestors 'none'` and `X-Frame-Options: DENY`. Kennel output and files stay embeddable as before.

### Fixed
- `safeReturnTo` (server and UI) rejects backslashes and control characters.

### Added (plugins)
- Plugins `dogs-telegram` 0.1.0 and `dogs-gemini` 0.1.0 (core 0.3.9).
  - Both declare their own key entry with title, description, notice and a "get a key" link. Their aliases `telegram-bot` and `gemini` are reserved for their package: `keys.fetch` from other dog code gets `key_reserved`, and `keys.list` hides them.
  - Telegram has a setup page under `/api/telegram/einrichten` (browser session only). It sets the webhook with a secret and binds a private chat with a one-time code; only messages from bound private chats are accepted. `TelegramNachricht` sends only in the runner's own run, as plain text, with links only to this instance. `TelegramEingang` reads incoming messages, which expire after 7 days.
  - Gemini mints short-lived Live tokens from the user's own key (`POST /api/gemini/token`, browser session only).
- Plugin host: its own storage per plugin (`user:<id>:plugin:<name>:`, `plugin:<name>:`), out of reach of dog code in every spelling. `host.schluessel` returns only the plugin's own declared alias. `PluginRoute.nurSitzung` rejects bearer and personal tokens with 403. Throttles use `PluginAnfrage.quelle`. A startup line `[plugins] registriert: … | Schluessel nur fuer ihr Paket: … | ausgefallen: …` is logged, and `/api/health` reports `stoerungen.pluginAusgefallen`.
- Sign-ins as building blocks, declared by the base dogs: a base dog states on its class what it needs from the user (`static anmeldung`, core 0.3.4) — a Google connection with rights (`drive.file`) or a key-store alias with domains. `GET /api/anmeldungen` lists what the loaded base dogs require, who requires it (dog, package) and, signed in, whether it is met; MCP `list_keys` shows `verlangtVon` per key, the open requirements and the Google connection with its connect link. The account tab `keys` is now "Keys & connections".
- Google connection, separate from login: `GET /auth/verbinden/google` and its callback ask for the union of the declared rights plus `openid email` (offline, consent, `include_granted_scopes`, PKCE, state bound to the session, 10 minutes, one use). Without a refresh token or a requested right nothing is stored. New table `UserVerbindung` (additive): the refresh token AES-256-GCM encrypted with the key store's master key; access tokens only in memory, renewed on demand, concurrent renewals for one user merged. `DELETE`/`POST /api/verbindungen/google` revokes at Google and deletes the row (deleted even if the revoke fails). No new env variable: client ID, secret and redirect base are the login's `GOOGLE_OAUTH_*`; Google needs the redirect URI `<GOOGLE_OAUTH_REDIRECT_BASE>/auth/verbinden/google/callback`.
- Kennel runs give base dogs that declare a Google sign-in the runner's own connection — never the kennel owner's, never for anonymous runs, and only in kennels with an owner that the runner owns or edits, where every own (non-base) dog is the runner's own (see Changed). The dog gets a connection object, never a token: `fetch` only to `https://www.googleapis.com`, bearer set on the server, no redirects. Such a base dog makes the kennel's cache class at least `persoenlich` (results cached per user, not for anonymous callers), a run that got a connection is never stored in a shared scope, and the dog's own cache is keyed per user only in runs that may use the connection (otherwise it caches like an anonymous run).
- Files in your own Google Drive (folder "SlopDogs", scope `drive.file`, at most 25 MB per file): `GET /api/dateien`, `POST /api/dateien/hochladen-adresse` + `PUT /api/dateien/hochladen/:token` (one-time token, 10 minutes, raw body streamed to Drive resumable, `413` above 25 MB without a rest in Drive), `POST`/`DELETE /api/dateien/:id/freigabe`, `DELETE /api/dateien/:id` (Drive trash). Every call uses the signed-in user's own connection, no fallback. The account tab "Files" lists, uploads (with progress), shares, copies the link and deletes.
- Public files: `GET`/`HEAD /f/:publicId` (no login) streams a shared file with its owner's connection — random 128-bit id, `ETag`/`304`, `Range`/`206`, `max-age=60`, CORS `*`; images, audio, video and text inline, PDF and everything else (HTML, SVG, XML, JS, unknown) as attachment, all under `CSP: sandbox`. Files up to 1 MB come from a 16 MB memory cache (shared loads, at most 32 MB loading at once, no copy per hit); larger ones are streamed (at most 64 at once, 60 s idle cut-off, lengths from Drive). New table `DateiFreigabe` (additive, all schemas).
- MCP tools `dateien_liste`, `dateien_ablegen` (base64 up to 3 MB, replace, share at once), `dateien_hochladen_adresse`, `dateien_freigeben` (on/off), `dateien_loeschen` — as the signed-in user, without a connection a clear error with the connect link.
- Base dog `DriveDateienRetriever` (package `@martinschmieschek/slopdogs-dogs-drive` 0.1.0) in deploy and all dogs: reads the runner's files in kennel runs (list with public address, metadata, text up to 1 MB); never writes, deletes or shares.
- A Google connection that Google no longer accepts is marked (`UserVerbindung.ungueltigSeit`, additive) and not tried again until reconnecting: `/api/anmeldungen` (`ungueltig`, requirement not met), MCP `list_keys` (`status: verbindung_ungueltig`, connect link) and the account page show it.
- `GoogleVerbindungen.vergissNutzer(userId)` for deleting an account: revokes the Google connection (best effort) and deletes every `UserVerbindung` row of the user. No route deletes users yet.
- `PRISMA_SYNC_SKIP_PUSH=1`: the sync only generates the four Prisma clients and skips `db push`, so a build passes while the database refuses schema changes (push separately before a deploy that changes the schema).

### Changed (part 8, 15.12.)
- Without a connection a Drive dog now gets the real reason (core 0.3.8 `verbindungsLuecke`/`ablageLuecke`): the run's rules first (`anonym`, `fremder_kennel`, `fremde_dogs`, `nicht_bestaetigt` with `bestaetigenPfad` `/kennels/<id>/edit`), the state of the connection (`nicht_verbunden`, `verbindung_ungueltig`, `rechte_fehlen`, `schreiben_aus`) only when the rules allow it — a foreign kennel learns nothing about anyone's connection.
- MCP and Actions convert exactly `"true"`/`"false"` to booleans for boolean schema fields before a tool runs; every boolean switch is plain `type: boolean`. `update_kennel` takes `besitzVorschau: true` for the preview (`besitzBestaetigen: "preview"` still works).
- Files are never buffered whole for delivery (OOM 14.12.): the old-share path of dogs-drive 0.4.0 streams, the secret check searches bytes in windows instead of copying the file into strings, the bytes budget is 32 MiB, Kennel storage copies no fixed buffer, MCP snapshots keep a file only as its view (no content), base64 input is decoded without string copies.
- Kennel-scoped personal cache namespace for base dogs (`kennel:<id>:<owner>:`): a personal result of one kennel (e.g. its kennel folder) is never served in another kennel or after a transfer.
- Review hardening (Nira): a download without a known length reserves the owner's largest file (at most what is left today) and is booked back to the real bytes at the end — parallel downloads without a length no longer pass the MB limit together; the kennel folder asks Drive for uncompressed content (`accept-encoding: identity`). `kennelOrdnerVon` is part of the result-cache fingerprint, and switching it drops the lineage's cached results. `?link=` counts against the owner when the Drive file is one of his shares (core 0.3.8 `driveDateiMelden`). Folder lookups (kennel folder connection, dogs-drive) only over folders the owner owns (`'me' in owners`, `ownedByMe`). Kennel-folder-only runs cache under their own namespace `ordner:<id>:` (core 0.3.8 `nurOrdner`). For an editor, "no folder found" answers like an unusable connection (`503 kennel_ordner_nicht_lesbar`). README, MCP and the account page say the visitor limits hold for all visitors together.
- Review hardening: a range counts as a download when it starts at byte 0, carries at least half the file or has no readable total (a single `Range: bytes=1-` no longer bypasses `besucherAbrufeTag`; several small ranges still count as none — only `besucherMbTag` is a hard cap, said in README, MCP and the account page); a visitor writing into someone else's Drive gets only `ablage_nicht_verfuegbar` (503), never the state of that connection; an editor always gets the kennel-folder connection and an unusable owner connection fails uniformly with `503 kennel_ordner_nicht_lesbar`.

### Added (part 8 / part 5)
- File limits per owner (table `DateiGrenze`, survives disconnecting): largest file 1–25 MB (uploads, kennel storage, delivery), visitor downloads per day (count, MB; 0 = unlimited) — `GET`/`PUT /api/verbindungen/google/grenzen`, MCP `set_verbindung_einstellungen`, `list_keys` (`dateiGrenzen`), account page "Keys & connections". Downloads of the owner's shares via `/k/datei?datei=` or `?link=` (when the Drive file is in the share table) by others (never the owner) and reads of his kennel folder by editors count atomically per Berlin day; over the limit `429 tageslimit_besitzer`. A share run with two owners answers `409 besitzer_unklar`.
- Kennel folders (part 5): the owner stores files in `SlopDogs/<kennel>` (`dateien_ablegen`/`dateien_hochladen_adresse` with `kennel`, kennel settings "Kennel folder"); `dateien_liste`/`GET /api/dateien` filter by `kennel`. With the owner's switch `kennelOrdnerLesen` (`kennelOrdnerVon`, kept on editor saves, cleared by a transfer) the kennel's hands read that folder in their own runs through a read-only connection of the owner restricted by the server (it builds every Drive request itself: list only the folder by parent, metadata/content only of files in it, no owners/permissions fields, only GET/HEAD) — also in mixed kennels whose dogs are all held by the kennel's hands. The full connection keeps the strict rule. Pinned old versions never reopen the folder.

### Removed
- `/f/:publicId` (308 to `/k/datei?datei=<id>`) — answers like any unknown path now; plugin short paths are no longer supported.

### Security (dependencies, 15.12.)
- `npm audit` cleaned up: server root 13 → 0 (`ws` 8.23, `concurrently` 9.2.5, `shell-quote`, `cross-spawn`; `eslint` 10.17.0 and `typescript-eslint` 8.76.0, still pinned exactly). ui-app 99 → 21, none critical.
- ui-app on Angular 21 (from 18, via `ng update` 19 → 20 → 21, cdk 21): builder `@angular/build` instead of `@angular-devkit/build-angular` (output path unchanged, `dist/ui-app/browser`), so the webpack dev-server chain is gone; `standalone: true` removed where the migration did; tsconfig without the old `lib`. Zone change detection stays (`provideZoneChangeDetection`). TypeScript 5.9, zone.js 0.15, monaco-editor 0.58 (AMD loader under `/assets/monaco` unchanged). The Angular 21 CLI needs Node `^20.19 || ^22.12 || >=24` (`.nvmrc` 22.16.0 fits).

## 0.4.0 (2026-11-24)

Result cache for whole kennel runs (#21): a kennel can keep its lead result and answer repeated calls without a run.
App config as code: the data access, the cache store and the loaded base dogs are described in `config/`, and another config is one env variable away.

### Added
- Code the dog only hands to the browser does not count for the cache class: a function used only as text (`String(f)`, `f.toString()`, `'(' + f + ')()'`, `${f}`) and never called on the server is skipped, so a page with client-side `fetch`, `Date` or `Math.random` can still be `rein`. Any other use of the function keeps it in.
- Cache class per kennel: `rein` < `fluechtig` < `persoenlich` < `live`, the strictest dog decides. Own dogs are classified from their code (syntax tree, per version), base dogs by a static `cacheClass` or a fallback table; unknown counts as `fluechtig`. `get_kennel`, `create_kennel`, `update_kennel` and `build_kennel` show `cacheClass {klasse, gruende, erlaubt, ruht?}`.
- Kennel property `resultCacheTtl`: `0` (off, default), seconds (up to `KENNEL_RESULT_CACHE_MAX_TTL_SEC`, default 7 days) or `"unendlich"` (until a dog, the kennel or the server changes; `rein` only). Only the owner sets it (MCP, REST `POST`/`PUT /api/kennels`, bundle export/import); a value the class does not allow is refused with the reasons. Changing only the TTL makes a new version.
- Cached answers on `GET`/`POST /k/:id`, `/api/kennels/:id/execute` and MCP `execute_kennel`, with the headers `X-SlopDogs-Cache: hit|miss|bypass` and `Age`. The owner forces a fresh run with `Cache-Control: no-cache` (MCP: `bypassCache`). Not cached: `/api/kennels/:id/run`, `run_kennel`, `refresh_kennel_snapshot`, the first run of `build_kennel`, `/k/:id/openapi.json` and `/k/:id/docs`.
- Personal and private kennels are cached per user, never shared; a run that turns out to use personal data is not stored. Only the cleaned lead result is stored, at most 2 MB (`KENNEL_RESULT_CACHE_MAX_ENTRY_BYTES`) and 500 entries per kennel; `"unendlich"` entries leave after 30 days without a hit.
- MCP guide (`skill.md`, server instructions) and README explain the result cache: when to set a TTL, what a hit costs, what the cache class allows.
- Landing (`slopdogs-landing`) and kennel list (`slopdogs-kennels`) are seeded with `resultCacheTtl: "unendlich"`: their pages change only with their dogs (the browser loads the data itself), so `/`, `/kennels` and their `/k/` links stay cached until a dog, the kennel or the server changes. An existing database gets it with a new `SLOPDOGS_RESEED` mark, or a maintainer sets it with `update_kennel`.
- `GET /api/kennels/:id/result-cache` (read right): class, reasons, allowed TTLs; the owner also gets why the last run was not cached and a hint from the call statistics. The kennel settings show it, with the TTL field for the owner.
- App config (`config/default.config.ts` for production and integration, `config/local.config.ts` for development and the local mode): `database` (how the server gets its data — Prisma today; credentials stay in the env), `cache` (the cache store), `tiles` (the OSM tile feature cache), `dogs` and `pacts` (which base dogs are loaded; the lists moved from `server-registries/` to `config/dogs/deployDogs.ts` and `allDogs.ts`) and `requireKennelCoverage`. `SLOPDOGS_CONFIG=<path>` loads another config; a malformed one stops the start with exit 78 and a clear message.
- One interface for every cache store, `ICacheStore` (`config/cache/ICacheStore.ts`): get, set, touch, delete, deleteByPrefix, groups (delete, count, trim) and prune. Base dogs (`getOrFetch`) and the result cache both store through it; anyone can plug in another store through their own config.
- Two-level cache in the default config: the last calls in memory (`RamCacheStore`: 500 entries, 8 MB, at most 30 s; holds text, not objects; empties itself when RSS passes the memory guard's soft limit), behind it the cache database (`DbCacheStore`). Hits from the database move into memory, writes and deletes go to both, `touch` writes through at most once per 30 s. Measured locally (SQLite, 20 KB result, 90 sequential hits): median 3.6 ms instead of 4.7 ms per hit.
- Cache database: table `CacheEntry` gains `groupKey`, `meta`, `sizeBytes`, `lastHitAt` (indexes on `groupKey` and `expiresAt`); the result cache uses it with the kennel lineage as group. Columns `resultCacheTtlSec`/`resultCacheInfinite` on `KennelConfig`, `cached` on `KennelCallDaily` — schema push needed (all additions, nothing dropped).

### Changed
- `PrismaCacheHandler` is now `StoreCacheHandler`: the same logic (bundling of running fetches, 60 s negative cache, prune timer) on any `ICacheStore`. Base dogs are unchanged.
- Cache hits are answered before the run queue and the per-source run limit: they cost no run slot and no run token, only their own budget `CACHE_HITS_PER_SOURCE_PER_MINUTE` (default 600). A miss is admitted as before, now inside the handler after the access check — an unknown or forbidden kennel answers 404/403 before a 429.
- Landing and kennel list render through the result cache (scope `landing`, the kennel's TTL or `LANDING_HTML_MEMO_MS`): after a restart or on a second instance they show without a run.
- Statistics: a cache hit counts as a call of its source and in `stats.calls.cached30d`, never as a dog run. Runs for `/k/:id/openapi.json` no longer count as calls or dog runs.

### Fixed
- CORS: `Access-Control-Expose-Headers: Retry-After, X-SlopDogs-Cache, Age`, so browser code on another origin can read how long to wait after a 429/503 and whether an answer came from the cache (#24, item 18).
- Kennel pages may lock the screen orientation: the sandbox now includes `allow-orientation-lock`, so `screen.orientation.lock('landscape')` works in fullscreen on phones instead of being refused.
- Kennel pages may capture the mouse: the sandbox now includes `allow-pointer-lock`. Before, `requestPointerLock()` failed with `pointerlockerror` (Chrome names the missing flag), so games had to run without mouse look. It needs a user gesture and the browser offers Esc to leave; the page still gets no origin, cookies or storage.

## 0.3.3 (2026-11-23)

### Added
- `RainRadarRetriever` (dogs-rain-radar 0.4.0): DWD precipitation radar (RV composite via Bright Sky) as a 1 km grid around a point, analysis to +120 min in 5-min steps, mm/h. Fixed tiles are fetched once per radar run and shared by all callers. Registered in both registries.
- MCP instructions and skill: a cost section. Base dogs are cheap and cache for everyone, own dogs cost a sandbox per wave, every kennel run counts against the caller's quota, so bundle what a consumer needs into one kennel of base dogs, mimics and a lean lead.

### Changed
- `slopdogs-openmeteo` 0.4.1: the budget weight follows the Open-Meteo server formula (`max(1, …)` applies to the product, per location).

## 0.3.2 (2026-11-23)

### Changed
- Open-Meteo dogs 0.4.0 on the shared cell store (`slopdogs-openmeteo` 0.4.0): one cache entry per 1 km cell and API holds every variable fetched there, each with its own freshness; concurrent requests of one wave are batched into a single upstream call; forecasts always span 7 days and dogs slice. Measured with a mocked upstream: the energy forecast (solar, humidity, snow) costs 1.6 weighted calls instead of 3.0, all ten forecast dogs at one cell 5.7 instead of 10.2.
- Forecast dogs accept `days` 1–7 (was up to 16); larger values are clamped.
- A per-process budget guard stays below the free Open-Meteo quota and serves stored values with `stale: true` when the budget is spent or the upstream returns 429/5xx.

## 0.3.1 (2026-11-23)

### Added
- `HumidityRetriever` (dogs-humidity 0.3.0): hourly temperature, relative humidity, dew point, wet-bulb temperature and vapour pressure deficit with daily means; Open-Meteo, cached 30 min per 1 km cell. Registered in both registries.

## 0.3.0 (2026-11-23)

Server cut: core and the base dogs live in their own repos (slopdogs-core, slopdogs-base-dogs) and are installed from their GitHub releases.

### Breaking
- `create_kennel` / `build_kennel` / import with an ID that already exists answer 409 `id_taken`; new versions go through `update_kennel`.
- Landing and maintained kennels (`slopdogs-landing`, `slopdogs-kennels`) and their ownerless dogs can only be changed by `SLOPDOGS_MAINTAINER_EMAILS`, and only they create a kennel under one of these ids; without the variable nobody can.
- No `packages/` workspace any more: core (`@martinschmieschek/slopdogs-core`, entries `.`, `/runtime`, `/swaggrid`), typedefs and the 58 dog packages come as release tarballs.

### Added
- `GET /api/health`: version, commit, core/typedefs/dog versions, mode; same block in the MCP `health_check`. Landing, kennel list and Angular list show a version line.
- Kennel list as its own kennel `slopdogs-kennels` (served on `/kennels`, ETag, Angular list as fallback).
- Seed kennels are created only when missing; reseed via `--reseed`, `npm run start:local:reseed` / `dev:reseed` or `SLOPDOGS_RESEED=<mark>` (once per mark).
- Deleting a seed kennel checks dog usage: unused dogs go with it, used ones stay; preview `GET /api/kennels/:id/delete-preview`, `delete_kennel` with `dryRun`.
- `npm run update:dogs` lifts pinned core/dog releases to the newest.
- Favorites per user; row click opens `/k/`, edit only via the row menu.
- Auth-free local mode for a home network (`build:local`, `start:local`, systemd example).
- Lobby ticket for WebSocket channels in dev/local.
- CI: GitHub Actions with `npm ci`, `npm test`, `test:startup`; ESLint and Prettier.
- Own pages per user: signed in, any kennel you can see becomes your landing (`/`) and your kennel list (`/kennels`) — in `/account` (profile), via `GET`/`PUT /api/my-pages` or the MCP tools `get_my_pages`/`set_my_pages`. `/` and `/kennels` redirect you to `/k/<id>`; `GET /api/kennel-list` says `source: user|default`. New store table `UserPage` (needs the schema push; without the table the feature stays off and everything else runs).
- Open-Meteo dogs from slopdogs-base-dogs 0.3.0: `SolarRadiationRetriever`, `SolarRadiationHistoryRetriever`, `SatelliteRadiationRetriever` (dogs-solar), `WindProfileRetriever` (dogs-wind), `SoilRetriever`, `EvapotranspirationRetriever` (dogs-soil), `SnowRetriever` (dogs-snow), `ThunderstormRetriever` (dogs-storm), each with its query pact. They share the helper package `openmeteo`, cache per 1 km cell and name their source "Open-Meteo.com (CC BY 4.0)".

### Changed
- `/` and `/kennels` send `Vary: Cookie`; answers to signed-in visitors go out with `Cache-Control: private, no-cache`.
- Kennel pages under `/k/` run sandboxed with stricter headers.
- Base dogs sun, weather, water and air-quality 0.3.1: sun caches its Open-Meteo request (1 h); weather, water and air-quality share cache cells of 1 km instead of 200 m.
- One Prisma client when the parts share the store database.
- StartupTests reduced to a minimal set; dog packages test themselves.
- express 5.3.0, dependencies updated (`npm audit --omit=dev`: 0), `@xmldom/xmldom` pinned to 0.8.15 via overrides.

## 0.2.0-beta.0 (2026-05-16)

Major refactor: MCP snapshot cache, sandboxed SerializedDog VM, jsonStore as VM capability.

### Added
- MCP snapshot cache (in-memory, LRU, per-kennelLineageId) and 28 granular inspection tools (refresh, wait, get summary, per-dog drill, dataflow, graph, lead-dependency-path, find).
- `list_nodes`: pagination + search + type filter.
- `list_kennels` / `get_kennel`: lean projection (no payload bloat).
- 5 new kennel detail tools: get_kennel_default_body / _default_query / _task / _layout / _versions.
- 2 new node tools: get_node / get_node_schema.
- SerializedDog code is TypeScript -- transpiled at runtime via sucrase.
- SerializedDog execution is sandboxed in a worker_threads.Worker with timeout (default 10s, override via env or per kennel).
- VM-global capabilities registry: `jsonStore.get/set/delete/has/list/snapshot` always-on (tenant-scoped per user.id).
- RPC bridge for parent contributions and globals -- methods round-trip via postMessage with whitelist.
- Stale-snapshot detection: tools return {stale:true, ...} when kennelVersion drifted.
- MCP rate limit: 120 req/min per identity (env DATADOGS_MCP_RATE_LIMIT).
- mcp/skill.md served as MCP resource.

### Changed
- VM normalizes displayName -> JS identifier with PascalCase preserved.
- hasContentChanged() now normalizes null/undefined/empty -- no more phantom versions.
- create_node / create_kennel / update_kennel return lean shape (no input echo).
- run_kennel description warns about payload size.
- SerializedDog errors propagate as real dog.error (not result string).

### Removed
- JsonStorageRetriever class -- replaced by `jsonStore` VM-global capability. No backwards compat -- list it as parent no longer works.
- 462 stale .js build artifacts in packages/*/src/ (ts-node module-cache fix).

### Fixed
- Phantom version on no-op save (W3-2).
- Console spam in harverster + parseEntity (gated behind isRuntimeLogVerbose).

## 0.1.0-alpha.3 (prior)
Initial alpha release.
