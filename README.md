**Your AI writes the code. SlopDogs runs it live at a public URL.**
SlopDogs is an MCP runtime. Your AI (Claude, Cursor, ChatGPT, any MCP client) builds a small app and hands it over. SlopDogs runs it on the server and answers with a link. No deploy, no server, no build step.
    claude mcp add --transport http slopdogs https://slopdogs.onrender.com/mcp (currently restricted by Beta keys)
Then ask your AI for what you want: a map, a multiplayer lobby, a live dashboard, a report. It comes back with an address anyone can open, on a phone or a TV.
## In one minute
- **Dog**: a small block of TypeScript that does one job: fetch, transform or render. It runs sandboxed on the server, async, and reads its parent dogs' output as globals.
- **Base dogs**: tested dogs that ship with the platform: lobby (phones join by link, no socket server), URL params, cache, maps, weather, geocoding, per-user storage, API keys. Your AI plugs them in instead of writing them.
- **Kennel**: a set of dogs that together form one app. Every kennel lives at `/k/<id>`.
- **Lead dog**: the first dog in a kennel. Its output is the response.
- **Waves**: dogs run in waves, ordered by their dependencies. SlopDogs works out the order.
- **Pacts and Mimics**: a dog can ask for a data shape instead of a specific dog. A Mimic is a small adapter that delivers that shape. If one is missing, SlopDogs puts in a placeholder that says exactly what it needs.
## See it running
Every link below is a kennel: Wiched by user, written by an AI, run by SlopDogs, live after minutes.
**Phones as controllers, the TV as the screen**
- [Gun Deck](https://slopdogs.onrender.com/k/gundeck): a pirate cannon crew. Each phone does one drill step with its own gesture.
- [Geschichtenbühne](https://slopdogs.onrender.com/k/geschichten-buehne): animated places for storytelling. The TV shows the stage, the phone triggers scenes.
**Reports**
- [Testbericht: Antwortzeiten](https://slopdogs.onrender.com/k/testbericht-antwortzeiten?channelId=wvbr3kbn1c): a measured report with chart, method and limits, written and published as a kennel.
**Live together**
- [Pizza-Ofen Scope](https://slopdogs.onrender.com/k/pizza-ofen-scope): a shared oven timer with an oscilloscope and sound.
- [Void Storm Vote](https://slopdogs.onrender.com/k/voidStorms-vote): a group vote with a live ranking, fed by live game data.
**Maps and live data**
- [Rennkarte](https://slopdogs.onrender.com/k/rennkarte): a multiplayer hiking map with rain radar, wind field and spoken distance to the other runners.
- [Puls der Erde](https://slopdogs.onrender.com/k/earth-pulse?q=Berlin): everything about one place, including weather, sun, air, species, landmarks, news and transit, on one map. Change `?q=` to any city.
**The same kennel as an API**
- [Address Lookup](https://slopdogs.onrender.com/k/address-lookup?address=Brandenburger+Tor%2C+Berlin): an address in, then coordinates, weather, air, sun, transit and Wikipedia out, as JSON.
- [Void Storms JSON](https://slopdogs.onrender.com/k/voidStormsJson) and its generated [Swagger](https://slopdogs.onrender.com/k/voidStormsJson/docs).
**Just for show**
- [David vs. Goliath](https://slopdogs.onrender.com/k/david-vs-goliath-kampf): an animated 3D battle.
## What you get
**One URL, three faces.** Depending on what the lead dog returns, `/k/<id>` answers as:
- a **page** (`text/html`)
- a **document** (`text/markdown`)
- an **API** (JSON), with Swagger at `/k/<id>/docs` generated from the real output
And around it:
- **Everything is versioned.** Every save of a dog or kennel is a new version. Nothing is overwritten.
- **Access per kennel and dog**: private, run-only or public; share with editors, readers or runners.
- **Keys stay on the server.** API keys are stored encrypted and inserted at request time, never in code.
- **Caching** built in, so heavy calls run once.
- **Export/import**: copy a whole kennel as JSON between instances.
## Run it locally
    npm install
    npm run dev
API on `:3000`, UI on `:4300`. On a Raspberry Pi in your home network, without login: [SlopDogs auf dem Pi](#slopdogs-auf-dem-pi).
---
*What follows is the lore, then the full reference.*

# SlopDogs

> From brooding gulfs the pack descends,
> through tangled endpoints, severed threads.
> They drag back what the void intends --
> you sort the living from the dead.

A data aggregation platform. Dogs hunt data. You breed them, chain them in Kennels, and send them out in Waves. They tear through APIs, gnaw on request bodies, stalk the forgotten corners of the web, and haul everything back -- raw, bleeding, yours.

---

## The Pack

### Dogs

Every dog is a hunter. Two breeds walk these grounds:

**BaseDogs** -- Ancient breeds. They ship with the platform and know their purpose without instruction. Fetch recipes, parse query params, extract request bodies, raid random APIs. New breeds manifest as classes. No configuration. No ceremony. They simply are.

**SerializedDogs** -- Your creations. TypeScript inscribed into the database, awakened at runtime in a VM sandbox. Full `async/await`, access to parent dogs' yields as globals, automatic IntelliSense whispering what data lies in reach. Every save breeds a new version. No ancestor is ever erased. The tree keeps branching.

### Kennels

A Kennel is a covenant. It binds:
- Which dogs to unleash (`dogIds` -- both BaseDogs and SerializedDogs). **The first entry is the [lead dog](#lead-dog)** -- public URLs return that dog's yield. Wave scheduling obeys the dependency graph alone -- see [Waves](#waves) and [Pacts](#pacts).
- Default query parameters -- scent markers for the hunt
- Default body data -- provisions, fed to BodyRetriever
- Name and description
- Optionally a result cache TTL (`resultCacheTtl`) -- see [Result cache](#result-cache)

#### Result cache

A kennel can keep its lead result and answer repeated calls without a run. The owner sets `resultCacheTtl`: `0` (off, default), seconds (up to `KENNEL_RESULT_CACHE_MAX_TTL_SEC`, default 7 days) or `"unendlich"` (until a dog, the kennel or the server changes).

- **What is allowed** follows the kennel's cache class, decided by its strictest dog: `rein` (pure) allows every TTL; `fluechtig` (fetch, clock) and `persoenlich` (jsonStore, keys) only seconds -- personal and private kennels are cached per user, never shared; `live` (random, lobby) none. `get_kennel` and `GET /api/kennels/:id/result-cache` show the class, the reasons and the allowed values.
- **A hit** is answered before the run queue: no run, no run token, only its own budget (`CACHE_HITS_PER_SOURCE_PER_MINUTE`, default 600). Headers `X-SlopDogs-Cache: hit|miss|bypass`, `X-SlopDogs-Cache-Age` and `Age` (not when the answer carries `max-age`, see below), readable cross-origin.
- **Cached:** `GET`/`POST /k/:id`, `/api/kennels/:id/execute`, MCP `execute_kennel`. **Never cached:** `/api/kennels/:id/run`, `run_kennel`, `refresh_kennel_snapshot`, `/k/:id/openapi.json`, `/k/:id/docs`.
- **Fresh on demand:** the owner sends `Cache-Control: no-cache` (MCP: `bypassCache: true`). Saving a dog of the kennel or the kennel itself invalidates its entries.
- **In the browser:** `GET`/`POST /k/:id` and `/kennels` derive `Cache-Control` from the same setting, with one rule. A `rein` kennel with a TTL, called with its default input (no own query except `version`, no POST) in a shared scope and a run without `jsonStore` or keys, is sent `private, max-age=<ttl, at most 300>, stale-while-revalidate=<same>` (`unendlich`: `max-age=300, stale-while-revalidate=86400`); `max-age` is the remaining freshness of the server entry, hard at most 300 s, so a saved change reaches a browser at its second visit after that at the latest; owner and editors always get `private, no-cache`. Only the browser keeps an output, never a shared cache. TTL 0, `fluechtig`, `live`, own input and lobbies get `private, no-cache` (revalidated with the ETag); runs that depend on the user (private or `persoenlich` kennel, foreign dogs, `jsonStore` or keys used) get `private, no-store`. HEAD, files, shell pages (always `no-store`) and `/api/kennels/:id/execute` are not touched; a `500` gets `private, no-store`. The page is the same for everybody; what depends on the user comes from the API: `GET /api/kennels`, `GET /api/kennels/:id`, its `/rating`, `/favorite`, `GET /auth/me` and the own-list check of `/kennels` send `Vary: Cookie, Authorization`, signed in `private, no-cache`, anonymous `200` answers of list, kennel and rating `private, max-age=30`, everything else `private, no-cache`.

### Lead Dog

The **first** entry in `dogIds` is the **lead**. When the hunt is over and the pack returns, only one voice speaks: the lead's yield is what `GET /k/:id` and `GET /api/kennels/:id/execute` return.

#### Projects

A kennel may carry `projekt`: a lowercase slug (`[a-z0-9][a-z0-9-]{0,59}`, stored lowercased; empty or `null` means none). Set it with `create_kennel`, `update_kennel`, `build_kennel`, `POST`/`PUT /api/kennels` or the kennel settings; owners and editors may set it, like any field. An invalid value gives 400 `invalid_projekt` (MCP: an error with the rule). `?projekt=<name>` on `GET /api/kennels` (MCP `list_kennels` `projekt`) lists the kennels of a project and combines with every other filter, `mine` included. A project is a **label, not a right**: anybody may tag their own kennels with the same name, and the filter shows only what the caller may see anyway (run-only entries carry `projekt`, like their name). The search text includes it. Export and import keep it. Convention: the plan kennel of a project has the project name as id.

#### Project dog

Apart from the `projekt` label, a **project** is its own unit with a 12-character id (`pid`, `[a-z0-9]`), an owner, settings and a tree of entries (areas, tasks, questions) with an event log. It lives in the storage of the plugin `projekt` (JSON storage; only the birth stamp per kennel lineage is a table of the server), not in a kennel. The whole project system is in the package `@martinschmieschek/slopdogs-dogs-projekt`; the app config turns it on by listing `ProjektDog` in `baseDogs` and the package under `pluginRechte`. Kennels reach a project through **bindings**: `voll` (read and write), `lesen` (read only), `eingang` (drop in feedback), `gemini` (an old name that acts like `voll`) and `lauscher` (a listener with an event filter, see below); a project has at most 20 bindings plus 5 listener bindings, a kennel at most one exclusive binding. Whoever may change a kennel (owner or editor) may bind it, if the project setting `binden` allows their project role. A binding lives as long as its kennel exists under the same birth and its binder still has that right; only a dead binding can be rebound (a living one answers 409 `konflikt`), and a kennel read that fails never makes a binding count as dead — the project view shows it as `unbekannt`. The project list is built from that storage alone and never depends on a kennel being readable or runnable. Deleting a kennel or one of its versions never deletes project data — only **Delete project** (on `/api/projekt/verwaltung`, after typing the title) does.

The `ProjektDog` (package `@martinschmieschek/slopdogs-dogs-projekt`) is the lead of such a kennel: its body (`op`, entry, `ver`, …) reads or changes the bound project; a `pid` in the body never counts. Writes need the head version, a body sent by the caller (not the `defaultBody`), a run through MCP, a bearer token or the shell of an own kennel (see below; never a plain browser session; anonymous callers only drop into an `eingang` binding when `einwerfen` allows it), the right to edit the bound kennel (owner or editor; a visitor who cannot edit it writes only with the setting `besucher` and the kennel owner's visitor approval), and the project role the settings ask for — who wrote the dogs in the kennel does not count, only granted rights (role, binding, settings, `shellLaufZiele`) protect against foreign code; answers are `{ projekt, ok, text, fehler?, grund? }`. The way a write comes in is only noted as its origin (`vonArt`: `agent` for MCP and bearer, `seite` for the shell), never a right: `voll` and `gemini` write alike, and every operation, the decisions `freigeben`, `verwerfen`, `abnehmen`, `zurueckweisen` and `zuruecksetzen` included, needs only the caller's project role against the settings — a reader never releases or accepts (those settings know only `editor` and `besitzer`). The role in a run comes from the binding of the running kennel: the project owner is `besitzer` only through a binding he set himself on a kennel he owns (on someone else's kennel at most `editor`); through a binding someone else set, everyone — the owner included — gets at most the binder's project role. A project holds at most 2000 entries that are not discarded (discarded entries do not count; a worker's questions, a reported failure and a rejection may use a reserve of 50 above that), at most 200 open feed-in items and a depth of 50. A kennel with the `ProjektDog` refuses a result-cache TTL. The plugin `projekt` serves the account page under `/api/projekt` (session only): list and create, `GET`/`PUT`/`DELETE /api/projekt/:pid`, bind with `POST /api/projekt/:pid/bindungen`, `POST /api/projekt/:pid/bindungen/:kennel/neu` and `DELETE /api/projekt/:pid/bindungen/:kennel`; errors are `{ fehler, text }` with 400, 403, 404 or 409.

**Workers.** A worker is any MCP program with any model (Claude Code, OpenCode, …) on any computer. Its owner enters it under `/api/projekt/verwaltung` (linked from the account tab Projects; name, model, level, abilities, how many tasks at the same time, roles, briefing) and gets a key plus ready lines per program; the key is shown once, stored only as a hash and works until the owner removes the worker or makes a new key. The worker's MCP endpoint is `/api/projekt/worker` (plugin `projekt`, dogs-projekt 0.5.0; streamable HTTP, `Authorization: Bearer <key>`) with five tools: `fetch_work`, `deliver_work`, `extend_work`, `return_work`, `read_project`. A worker belongs to the account, and each project picks from that pool: one key, one connection, several projects, served in turn. `fetch_work` names the project, and a worker in several projects names it as `project` when it hands work in, so a result never lands in another project. The key opens only the projects its owner put it in: it is not the owner's login, does not work at `/mcp`, reaches no kennels, keys or files, and never approves or accepts. Roles: research (answers a planner's questions with sources), plan (is the task clear, and which worker can build it?), build (approved tasks), review (results of other workers, never its own). A piece of work is held for two hours; after that the next worker gets it, and after three times without a result it comes to the owner as a question. Workers fetch their work, the server never calls them; `fetch_work` can wait up to 45 s for work, so a worker can stay on duty. **Who gets what:** a task can carry a level (light, medium, strong) and needs (web, run code, images), set by the planner and changeable by the person who approves; it goes only to a worker that has them, the hardest first, and the owner sees what no worker can take. Only a worker that called in the last 24 hours counts as a replacement (another builder, a stronger one, a reviewer with another model, research); otherwise the decision goes to a person at once. A review goes to another model than the builder's as long as one is entered. A failed build goes to another worker with the report, after two failures or two objections to one build to a stronger one, and to the owner when none is left; the approval stays tied to the approved version throughout. A research answer is always marked as such, never as a person's; without a result, or without a research worker, the question goes to the owner; after three rounds of questions without a person all further ones do too. Before approving, `detail` shows editors the whole plan and the whole research answers, because the builder reads them as well. Events written by a worker carry `worker: true`. **Assign and compare:** `freigeben` with `worker: [names]` gives the task to one worker, or makes a variant for each of two to six; level and needs then do not count, the person has chosen. The task waits in status `vergleich`, the variants below it take the normal way (build, review, questions). While it runs no worker can read another's variant, and nobody reviews a rival's. `abnehmen` of one variant finishes the task and discards the rest, `zuruecksetzen` on the task stops the comparison; when a worker is removed, its unfinished variant is discarded and a task assigned only to it is open to all again. The views `vergleich {knoten}` and `worker` are for editors and owners, never for workers. Results are text of up to 20,000 characters; anything larger goes where others can reach it, with its address. A worker can leave at most ten open questions on a task, and a review handed in after the task was rebuilt does not count. Give a worker a folder of its own without secrets: project texts steer it, and what it may do there is up to its program. Entering workers needs the browser session, not a token (the page `/api/projekt/verwaltung`).

**Tools.** The user's AI sets projects up itself (MCP and Actions, plugin `projekt`): `projekt_liste`, `projekt_anlegen`, `projekt_umbenennen`, `projekt_binden` (`erneuern` for a dead binding), `projekt_loesen`. They run the same checks as the page `/api/projekt/verwaltung`, and `projekt_binden` accepts only a private kennel that the user owns and has shared with nobody, and no listeners; settings, deleting and every binding that shares a project stay there. The `detail` view of a built task shows editors and owners the whole result under the text, not only the first 280 characters.

**Example.** `/k/projekt-beispiel` (system kennel of the plugin `projekt`, lead `ProjektBeispiel`) shows what a project looks like, with fixed sample data and without login. It appears by itself when both dogs are in the config.

**Views and roles.** Views need no body: `ansicht` = `ueberblick` (default), `wartet` (`auf`, `n` up to 50, continue with `vor` and `am`; rows carry the entry's short text), `knoten`, `detail`, `verlauf`. Anonymous callers and readers (for example through a public `lesen` binding) never see inbox items (`eingang`): they appear only as a number, `detail`/`knoten`/`verlauf` of one answers `nicht_gefunden`, and their history leaves out project-level events (binding, settings). Editors and owners see everything, including the versions a worker handed over with `fertig` (`detail` of a task, `wartet` rows awaiting acceptance). An `op` only in the query is never run (`kein_anfrage_body`). Binding a kennel (except as listener) needs `base:ProjektDog` in its dogs; put it first (lead) or behind your own page dog, and `base:BodyRetriever` after it — a BodyRetriever as lead only echoes the body.

**Listeners.** After a change the server waits until the project has been quiet for 30 s (at most 120 s after the first change) and runs each `lauscher` kennel of the project once, with the new events as body: `{ projekt, titel, bis, ereignisse: [{ nr, knoten, art, status, wartetAuf, titel, kurz, vonArt }], weitere }` — at most 20 short lines, never long text or user ids, filtered by the binding's event kinds (`wartet_mensch` matches events that leave an entry waiting for a person). The run counts as source `projekt-lauscher`, takes the same run queue as MCP and always runs as the **owner of the listener kennel** — never as an editor — and only if that owner made the binding himself (an editor may bind someone else's kennel as a listener, but it never runs), while the binding lives, the kennel is not frozen and has no editors, the owner runs it as their own (no dogs of others, head version saved or confirmed by the owner — an editor's save, or anyone but the owner deleting the head version, clears that until the owner confirms again) and the binder still has at least the project role `leser`. The `ProjektDog` in it reads the project; it writes only with the project setting `lauscherSchreiben` (event `vonArt: lauscher`). At most one run per minute and listener, retries after 1, 5 and 15 minutes (the third failure skips the batch), events written by a listener never start a run, two instances never deliver the same batch twice, and a restart delivers what was left over. The project view and the Projects tab show each listener's state: runs, or rests with a reason (for example `editoren`, `nicht_bestaetigt`, `gesperrt` after failed runs), last run, delivered up to, next run not before and failures in a row.

**Pages write through the shell.** A kennel page runs in the sandboxed shell frame without cookies, so on its own it only reaches kennels anonymously. With the shell capability `kennel_lauf` (dogs-shell 0.3.0) the page asks the shell to run one of the kennels named in the kennel field `shellLaufZiele` — at most 10 kennel ids, stored as lineage ids, each one a kennel of the shell kennel's owner; only the owner sets or changes the list and adds `kennel_lauf` (an editor sending a different list gets REST `403 shell_lauf_ziele_owner_only`, MCP an error; a foreign or unknown target gives `400 invalid_shell_lauf_ziele`; a transfer clears the list; export carries it, import keeps only targets the importer owns). Set it with `create_kennel`, `update_kennel` or `POST`/`PUT /api/kennels`; `get_kennel` shows it. The shell calls `POST /api/shell/lauf` with `{ kennel, ziel, query?, body? }` (session only, same origin). The server runs the target only if the shell kennel is the head under its lineage id with `kennel_lauf`, the target (resolved to its lineage) is in the list and still belongs to the shell kennel's owner, the visitor runs the shell kennel as their own (owner, or editor of a kennel of base dogs only, head version saved or confirmed by the owner, no dogs of other hands — an editor's save or anyone but the owner deleting the head version clears the confirmation until the owner confirms again) and may run the target, and the run queue admits it (`429` with `retryAfter`, `503`). The run counts as source `shell-lauf`, never uses the result cache and answers the target's lead result (keys scrubbed, at most 64 KB, else `502 zu_gross`; a failed lead `502 lead_fehler`). Refusals are `{ fehler }` with 400, 403, 404, 409, 413, 429 or 503 — never 401. In a project such a run (for example from the Gemini page) writes like an MCP run: through a `voll` or `gemini` binding, with the visitor's project role against the settings (event `vonArt: seite`); the content of a task in `in_arbeit` or `abnahme` stays locked for everyone (`konflikt` with grund `gesperrt`), entries below it stay open to whoever has the role.

#### Version check on save

`save_node`, `update_kennel`, `PUT /api/nodes/:id`, `PUT /api/kennels/:id` and `POST /save` accept an optional `basisVersion`: the version GUID the change is based on. If it is no longer the current head version of the lineage, nothing is saved and the answer is a conflict — REST `409 { error: "version_conflict", error_description, aktuelleVersion }`, MCP an error starting with `version_conflict` and naming the current version. A value that is not a non-empty string gives 400 `invalid_basis_version`. Without the parameter nothing changes (last writer wins). The check and the write are atomic **within one server process** (a lock per lineage around every new version); two instances writing the same lineage at the same moment can still both succeed — that would need a conditional write in the database.

#### Kennel output kind

The lead's yield decides what `GET /k/:id` delivers: `lobby` (`{ snapshot, live }` — browsers get the `live` HTML, API clients the JSON `snapshot`), `html` (a string starting like HTML, `text/html` — a web page), `markdown` (a string with a heading or front matter first, `text/markdown`) or `json` (anything else). The server remembers the kind of the **last observed** successful run with the kennel's **default input** per kennel lineage as `ausgabe` on the `KennelKopf` row (with the time it was detected, `ausgabeSeit`) and shows it on every entry of `GET /api/kennels`, on `GET /api/kennels/:id` and in MCP `list_kennels` / `get_kennel`; `?ausgabe=` (MCP `ausgabe`) filters by it. It is a **hint, not a promise**: another query or body may yield another kind. `null` means no such run has been observed yet. Counted are runs and result-cache hits of `GET /k/:id`, `GET /api/kennels/:id/execute`, `GET /api/kennels/:id/run` and MCP `execute_kennel` / `run_kennel` under the kennel's lineage id, without own query parameters (except `version`, and `format`/`data` when the kind is `lobby` — they only pick HTML or snapshot) and without a body (no POST, no MCP `body`/`query`) — not `?version=`, not a version GUID, not an empty or failed lead and not a file. A run writes only when the kind changes and at most once a minute per kennel (an in-process memo, re-checked every 10 minutes; after a database error the kennel rests 30 s); the response never waits for it. `ausgabe` is visible wherever the entry is (run-only entries included), like its name.

**Lead response shape (string yields):** If the lead returns a **string**, the server picks a content type before JSON:

- **HTML** — `text/html` when the string looks like HTML (e.g. starts with `<html`, `<!DOCTYPE`, or tag-like `<`…`</`).
- **Markdown** — `text/markdown` when it is **not** treated as HTML and either the first line is an ATX heading (`#` … `######` plus space) or the document starts with YAML **frontmatter** (`---` … `---`).
- **Anything else** (objects, arrays, numbers, booleans, or strings that match neither rule) — `application/json` (objects and arrays as JSON; primitive strings are JSON-encoded).

Who runs when -- that is decided by the dependency graph. Waves, Pacts, required parents -- the graph commands the order. The lead has no authority there. The lead answers only one question: **whose catch becomes the response.** Every other dog in the Kennel exists to feed the chain that ends at the lead.

### The lead is a compositor

When a Kennel pulls from **two or more sources**, the lead **must be a compositor** — not a worker. Its only job is composition: take pre-processed entity yields, glue them together, return.

```
Wave 1 (Hunters):       WeatherRetriever, SunRetriever, BirdRetriever     ← raw fetch
Wave 2 (Entity dogs):   WeatherData, SunData, BirdData                    ← per-domain normalization
Wave 3 (Compositor):    NaturBundle  (= the lead)                         ← merge + format
```

**Rules — non-negotiable for non-trivial Kennels:**

2. **Hunters fetch, entity dogs normalize, the compositor composes.** No mixing.
4. **A fat lead is a code smell.** If the lead is more than ~30 lines, split it.
5. **Provide the user a detailed info well formated for its need** be playful with the final composition and aware that some dogs can fail.
6. **Split data from ui** good data can lead to bad ui experience, good ui is nothing without data. be playful test whats possible and create ui that combines kennel.

##may be deprecated?
**Why:** Reuse (entity dogs work in many Kennels), debuggability (failures localize per entity), versioning sanity (renderer evolves separately from data logic), multi-consumer (some clients want only weather, not the full bundle), HTML safety (the renderer is the only place that touches `<script>`).
##

If the Kennel has only one source, the lead may be the renderer directly — but the moment a second source enters, refactor to the compositor pattern.

> *Vome — order does not negotiate.*

### Waves

Dogs don't run at once. They go out in waves:
- **Wave 1** -- Dogs with no dependencies. First into the dark.
- **Wave 2** -- Dogs that depend on Wave 1's catch. They follow the trails left behind.
- **Wave N** -- Until every dog has run and nothing stirs.

The engine calculates wave order from the dependency graph. The scheduler decides; there is no separate rulebook.

> *Vome — To cosmic madness laws submit, though stalwart minds entreat.*

### Dependencies

Dogs can depend on other dogs' catches:
- **Required** -- Must run first. The dog won't move without this data.
- **Optional** -- Used if available, ignored if not. The dog adapts to what the void provides.

Referenced by ID: `base:QueryRetriever` for BaseDogs, `my-dog-v1` or `my-dog` (latest version) for SerializedDogs.

### Pacts

A Pact is a sworn agreement between dogs. Instead of requiring a specific Dog class, a Dog can require a Pact -- a pledge that defines *what data shape* is needed, not *who provides it*. The graph may twist; the Pact stays fixed.

```typescript
const LayoutInputPact = createPact<ILayoutInput>('LayoutInputProvider', {
  fromSourceType: 'ILayoutInput',
});
```

Pacts are created with `createPact<T>(name)` or with `{ fromSourceType: 'YourInterfaceOrTypeName' }` so the editor/VM types are derived from TypeScript sources at startup (see `TypeDefBuilder.registerPacts`). They produce a valid Dog class marked with `__isPact: true`. They cannot run on their own -- they exist purely to declare what must be.

> *Jahu — Corporeal laws are unwrit, as suns and love retreat.*

### MimicDog

A MimicDog is a SerializedDog that *imitates* a Pact. It sits between raw data sources and consumers, transforming data into the shape the Pact demands.

- Inherits from SerializedDog -- has `parentsRequired`, `parentsOptional`, custom `theRun` code
- Config field `imitates: string` names the Pact it fulfills
- Property `imitatesClasses` returns the resolved Pact class(es)
- The Wave system treats it as if it *were* that Pact
- Cascadable: one MimicDog can depend on another -- forming chains through the dark

### Auto-Mimic

When a Dog requires a Pact that no one in the Kennel fulfills, the system closes the gap in two passes: first it tries to **adopt** a saved Mimic from the kennel's own memory; only if that fails does it **conjure** a fresh placeholder from the void. Either way, the final Mimic is then **healed back into `dogIds`** so the kennel remembers it forever.

> *From brooding gulfs are we beheld*  
> *By that which bears no name.*

Core rule: **Who requires via a Pact accepts Mimics. Who requires a real class demands the real Dog.**

*(Loader verse **Lohk** — [`ui-app/src/app/data/requiem-loading.ts`](ui-app/src/app/data/requiem-loading.ts).)*

#### The adoption dance — lineage-aware Mimic reuse

Auto-mimicking is no longer a blind "conjure a fresh placeholder on every unmet Pact" — the runner walks a four-step liturgy before anything new is born. See [`api/routes/KennelRunHandler.ts`](api/routes/KennelRunHandler.ts) (`createMimicAdopter`, `persistNewMimics`) and [`packages/core/src/KennelRun.ts`](packages/core/src/KennelRun.ts) (`autoMimic`).

1. **Collect the kennel's memory.** On every run, `createMimicAdopter` fetches **all historical versions** of the kennel and harvests every non-base `dogId` it ever carried into a set of "remembered lineages". Even dogs the UI dropped from a later `PUT` remain in memory — nothing is ever truly forgotten.
2. **Scan the deep for candidates.** For each unmet Pact, the adopter queries `findLatestVersionsByType(MimicDog.name)` and keeps only rows whose `serializedDogConfig.imitates === <PactName>`.
3. **Pick a winner.** Candidates whose `lineageId` lives in the kennel's memory win first; tie-break by newest `createdAt`. If no remembered candidate exists, the newest overall match wins. If no candidate exists at all, adoption fails and we fall through to step 4.
4. **Fresh conjuring as last resort.** Only when adoption returns `null` does `KennelRun.autoMimic` forge a fresh `auto-mimic-<PactName>` placeholder whose `theRun` throws `"MimicDog for '<PactName>' needs user code"`.

After the season runs, **`persistNewMimics`** closes the loop: every Mimic in `exhausted` is either *already* persisted (adopted, has a `lineageId`) or freshly minted (no `lineageId`). Fresh mimics are saved to the store with a new version + lineage GUID; adopted mimics keep their existing lineage. **Both cases** trigger `kennelsController.heal(configId, { dogIds: [...old, ...addedLineageIds] })` — the kennel's own `dogIds` grow to include the mimic's `lineageId`, and the in-memory `config.dogIds` is kept in sync so the `/run` response already reflects the heal.

The net effect: **the first run teaches the kennel what it needs**, and every subsequent run loads those mimics directly from `dogIds` via `createSerializedDogFactory` — no adoption, no conjuring. If a client later PUTs a new kennel version that drops the mimic lineageIds, the adopter resurrects them from history on the next run and heals them back.

#### Placeholder runtime — why the throw doesn't crash the run

The fresh placeholder's `theRun` is literally `throw new Error("MimicDog for '<PactName>' needs user code")`. It **does throw** on every run -- this is intentional, not a sleeping clause. Two things keep the rest of the pack alive:

1. **The SeasonRunner brands, it does not abort.** [`harverster.ts → letOut`](https://github.com/MartinSchmieschek/slopdogs-core/blob/main/src/harverster.ts) wraps every dog in a `try/catch`. On throw, the dog is marked with `__error`, pushed into `season.exhausted` like any other returnee, and `dog.collected` stays `undefined`. The pack carries on.
2. **The downstream BaseDog still sees the Pact as "fulfilled".** `matchesParent` checks `imitatesClasses` -- and the placeholder Mimic carries the Pact class regardless of whether `theRun` threw or returned. So `areRequiredParentsReady` flips `true`, the BaseDog runs in the next wave, calls `season.exhausted.find(d => matchesParent(<Pact>, d))`, reads `queryDog?.collected` -- gets `undefined` -- and falls back to whatever default its `yieldCollectorFactory` defines (typically `?? ({} as <PactType>)`).

What happens after that fallback is the BaseDog's own contract. Some BaseDogs survive cleanly on an empty query (e.g. they have sensible defaults); others throw immediately ("Missing required query params"). Either way, the **placeholder Mimic itself shows up in snapshots as `hasError: true`** with the placeholder error message -- a clear TODO marker, not a runtime catastrophe.

Once you (or a UI user, or an MCP client) overwrites `theRun` via `POST /save`, the Mimic stops throwing, returns a real value, and the BaseDog gets the data shape the Pact promised. The lineage stays stable -- editing only bumps the version.

**Authoring a Mimic from the placeholder:**

The Mimic's job is to read from whatever raw source is in the kennel (usually `QueryRetriever` or `BodyRetriever`) and return the Pact's interface. Inspect the consuming dog's Pact type via `get_snapshot_dog_typedef`, then `POST /save?id=<mimic-versionId>` with the full `serializedDogConfig` (always preserve `imitates`!):

```jsonc
{
  "displayName": "weather-query-transformer",
  "tsCode": "return { lat: QueryRetriever.lat, lng: QueryRetriever.lng, time: QueryRetriever.time };",
  "serializedDogConfig": {
    "imitates": "WeatherQueryProvider",
    "parentsRequired": ["base:QueryRetriever"]
  }
}
```

Drop `imitates` and the Mimic loses its Pact binding -- the BaseDog will conjure a fresh placeholder again on the next run. Drop `parentsRequired` and your `theRun` has no globals to read from. Keep both.

#### Factory dedup — MimicDog wins on type upgrade

`createSerializedDogFactory` in [`api/routes/KennelRunHandler.ts`](api/routes/KennelRunHandler.ts) now fetches both `SerializedDog` and `MimicDog` rows for the requested IDs in parallel, then **deduplicates by `lineageId`**. When the same logical dog exists as both types (because someone saved an `imitates` field onto a formerly-serialized dog), the most recent `createdAt` wins — MimicDog upgrades survive, older SerializedDog incarnations are dropped silently. The factory also sniffs `config.imitates` on construction: if the field is a non-empty string, a `MimicDog` is instantiated; otherwise a `SerializedDog`.

#### What Mimics reveal during a run

When you run a Kennel (`/api/kennels/:id/run`), Mimics appear in the Waves response and tell you exactly **what a dog really needs**:

| Field | What it tells you |
|-------|-------------------|
| `mimic: true` | This node is a shapeshifter, not a real dog. |
| `name` | The Pact it imitates — the **data contract** the consuming dog requires (e.g. `NearbyLandmarksPact`). |
| `displayName` | Fresh placeholders are prefixed `auto-mimic-` (e.g. `auto-mimic-NearbyLandmarksPact`). Adopted mimics keep whatever `displayName` they were saved with. |
| `error` | Fresh placeholders return `"MimicDog for '<PactName>' needs user code"` — the placeholder code throws on purpose. Adopted mimics with productive `theRun` return real data instead. |
| `serializedDogConfig.theRun` | The TypeScript code the mimic will run — either the throwing placeholder or the adopted working code. Replace it (or save a new version) to teach the mimic its voice. |
| `serializedDogConfig.imitates` | The Pact name this mimic is bound to. **Never drop this field on save** — it's the mimic's shape. |
| `serializedDogConfig.lineageId` | Set for adopted mimics and for fresh mimics after the first run (via `persistNewMimics`). The stable identity across all versions. |
| `editable: true` | You can open the Mimic in the editor and write the code that fulfills the Pact. |
| `deletable: false` | Auto-mimics cannot be deleted — remove the consuming dog or add a real dog that fulfills the Pact instead. |

> *Oull — From endless faces, countless forms, a multitude unfolds.*

**Reading Mimics as a blueprint:** Every unfilled mimic is a gap in the pipeline. Its `name` tells you which Pact is unfulfilled, and the Pact's TypeScript type (visible in the editor's IntelliSense) tells you the exact data shape the consuming dog expects. Write `theRun` code that returns that shape, `POST /save?id=<mimic-versionId>` with the full `serializedDogConfig` (keep `imitates`!), and the mimic becomes a real transformer on the next run.

**Persistence (summary):**
- **First run of a new kennel** — fresh mimics are conjured, saved to the store with brand-new `lineageId`s, and healed into `config.dogIds`. The in-memory config is mutated on the spot so the response already shows the healed `dogIds`.
- **Subsequent runs** — the factory loads the mimics directly by `lineageId`; no adoption, no heal.
- **Kennel version drop** — if a later PUT removes mimic lineages from `dogIds`, the adopter pulls them back from kennel-version history and heals them in again.
- **Manual mimic edit** — editing a mimic's `theRun` via `POST /save` bumps its version but keeps the `lineageId`. The next run loads the new version through normal lineage resolution. The `imitates` binding must be preserved in the saved config.

### Status Tracking — Mission, Notes, Flow Annotations

A Kennel is rarely built in one breath. Pacts fall short, Mimics need voice, parents need to be re-wired, the lead is half-finished. To track what state a Kennel is in — what it's supposed to do, where it sticks, what still needs work — every Kennel carries three optional **status fields**. These are NOT runtime configuration; they don't change how the pack hunts. They are the kennel master's notebook, persisted with the Kennel.

| Field | Type | Purpose |
|-------|------|---------|
| `task` | string | The Kennel's mission. What should this pack accomplish? Free-form, Markdown-friendly — a paragraph, a bullet list, a TODO. The big picture. |
| `nodes[]` | `Array<{ id, x?, y?, comment? }>` | Per-dog annotations. `id` is the kennel-`dogIds` entry (lineageId, version-id, or `base:Name`). `x/y` are Wave-View layout coordinates (optional). `comment` is a note: "running clean", "needs Mimic code", "TODO renderer". |
| `edges[]` | `Array<{ fromId, toId, comment? }>` | Per-transition annotations. `fromId → toId` are kennel-`dogIds` entries. `comment` describes the data flow: "passes lat/lng", "stuck — Mimic returns wrong shape", "raw OSM features". |

**What this is for:**
- **Mission briefing** — `task` tells the next person (or the next session) what the Kennel is supposed to do. Survives kennel re-loads, version branches, hand-overs.
- **Workflow status** — `nodes[].comment` and `edges[].comment` are status markers: where the pipeline runs cleanly, where it's stuck, what's still TODO. Update them as you build.
- **Layout memory** — `nodes[].x/y` persist where dogs sit on the Wave-View canvas; drag a node, save, and it stays where you put it on the next visit.

**Persistence rules:**
- All three fields are optional. Old Kennels without them keep working unchanged.
- `PUT /api/kennels/:id` with `{task}`, `{nodes}`, or `{edges}` merges into the existing Kennel — passing one field doesn't wipe the others.
- The Kennel bundle export (`/api/kennels/:id/export`) carries the three fields; import round-trips them (dogId references in `nodes[].id` and `edges[].fromId/toId` are remapped along with `dogIds`).
- These behaviours are pinned by the startup test suite — see [Startup tests](#startup-tests). Six tests cover persistence, partial-update merge semantics, text mutation (add/change/remove), per-dog comment mutations across multi-node arrays, per-edge comment mutations, and versioning (incl. no-op-detection). Every backend boot re-verifies them.

**Fully versioned — every text-note has a history:**

The status fields ride the same versioning rail as `dogIds`. Every `PUT` that changes `task`, a `nodes[].comment`, a `nodes[].x/y`, or an `edges[].comment` forges a **new Kennel version** with a fresh `id` and a `parentId` pointing back. The previous version stays in the deep — nothing is overwritten, nothing is lost.

| Endpoint | Returns |
|----------|---------|
| `GET /api/kennels/:id/versions` | Full version list. Each entry's `config` carries the **complete `task`, `nodes`, `edges` snapshot** as it was at that save — not just a diff. |
| `GET /api/kennels/:id/versions?inhalt=0` | Only the tree: `[{ id, lineageId, parentId, createdAt, version, name }]`, newest first — no `task`, `nodes`, `edges` (also `inhalt=false`; the same for `/api/nodes/:id/versions`). |
| `GET /api/kennels/:id/brief?version=<guid>` | The brief of one version: `{ versionId, lineageId, createdAt, parentId, task, notizen: [{ dogId, comment }] }` — `notizen` are the `nodes[]` entries with a non-empty `comment`. Without `version` the head (one row read). |
| `GET /api/kennels/<version-guid>` | The exact historical Kennel config — `task`, `nodes`, `edges` frozen at that incarnation. |
| `GET /api/kennels/:id/run?version=<guid>` | Re-runs the Kennel under the historical config — see what the pack was supposed to do *back then*. |

Reading history needs the read right of the lineage **head**: an old version of a kennel that is private today stays hidden from others, even if it was public back then. Unknown ids, a version of another lineage and a missing read right all answer the same 404. MCP: `get_kennel_versions`, `get_kennel_brief { id, version? }`, `get_node_versions { id, inhalt: false }`.

Editing notes therefore costs nothing — wrong comment, stale TODO, mis-spelled mission? Just `PUT` the corrected version; the old text lives on in the version timeline and the Wave-Viewer lets you click any past incarnation to inspect it.

> *Khra — To cosmic forms from tangent planes, we end as we began.* The pack's memory is the Kennel's memory; every note ever written is one branch back.

**Where they show up:**
- `GET /api/kennels/:id` — full Kennel config including `task`, `nodes`, `edges`.
- `GET /api/kennels/:id/run` — same fields, embedded in `kennelConfig` alongside the Waves.
- `GET /k/:id` (the **public** Lead-Yield endpoint) — does **NOT** include them. The public endpoint stays content-type-honest (HTML stays HTML, JSON stays JSON). Status tracking is for the kennel master, not for downstream consumers.

> *Ris — In luminous space blackened stars, they gaze, accuse, deny.* The comments are the gaze; they accuse the broken edges and bless the working ones.

### Data Pipelines

Mimics act as transformers between raw-data Dogs and consumers:

```
Wave 1: [RandomRecipesRetriever, RandomEverythingRetriever]  →  raw data
Wave 2: [MimicDog (honors: LayoutInputProvider)]              →  normalized ILayoutInput
Wave 3: [TalkingDog (trusts: LayoutInputProvider)]            →  rendered HTML
```

---

## What It Does

**Custom TypeScript execution** -- Write hunting logic in TypeScript. It runs in a Node.js VM with access to parent results as globals. Sandboxed. Async. Dangerous enough to be useful.

```typescript
const recipes = await fetch('https://api.example.com/recipes');
const filtered = recipes.filter(r => r.rating > 4);
return { topRecipes: filtered, count: filtered.length };
```

**Dog versioning** -- Every SerializedDog carries four identity fields:

| Field | Type | Purpose |
|-------|------|---------|
| `id` | GUID | Unique identifier of **this specific version**. Every save produces a new one. |
| `lineageId` | GUID | Stable identifier binding **all versions** of the same logical dog. Created once when the dog is first bred. Never changes across saves. |
| `parentId` | GUID \| null | Points to the previous version's `id`. Forms a tree -- not a flat list. Branching is possible: two versions can share the same `parentId`. |
| `displayName` | string | Human-readable name. Changeable at any time via `PATCH /api/nodes/:id/rename` -- the rename propagates across all versions sharing the `lineageId`. |

Example lineage:

```
Create "my-parser"   → id: aaa, lineageId: LLL, parentId: null,  displayName: "my-parser"
Save (edit code)     → id: bbb, lineageId: LLL, parentId: aaa,   displayName: "my-parser"
Save again           → id: ccc, lineageId: LLL, parentId: bbb,   displayName: "my-parser"
Branch off bbb       → id: ddd, lineageId: LLL, parentId: bbb,   displayName: "my-parser"
```

> *Khra — To cosmic forms from tangent planes, we end as we began.*

**Resolving a dog reference** -- When a Kennel's `dogIds` entry points to a SerializedDog, the store resolves it in order:
1. **Exact `id` match** -- pinned to a specific version (useful for reproducibility).
2. **`lineageId` match** -- returns the newest version by `createdAt` (the default "latest" behavior).
3. **`displayName` fallback** -- matched by name if neither ID hits.

In `dogIds`, BaseDogs are prefixed (`base:QueryRetriever`), SerializedDogs are referenced by `lineageId` (latest) or by exact `id` (pinned version).

**Kennel versioning** -- Every Kennel carries a stable **lineageId** (the name you chose) and a chain of **versionIds** (GUIDs). Each save creates a new version with a `parentId` pointing back. The full history is navigable -- branch off, revert, compare. The Kennel remembers its past lives.

**Kennel export & import** -- `GET /api/kennels/:id/export` returns a **bundle** (format `bundleVersion: 2`): current Kennel config plus transitively collected SerializedDogs and MimicDogs; `base:` dog IDs stay as references. `POST /api/kennels/import` mints **new** GUIDs for serialized dogs and creates a **single** fresh Kennel version (no version history from the source). **Optional body field** `importTarget: { "kennelId": string, "name": string }` — when both strings are set, the imported Kennel uses that id and display name. If you omit it, the server **suggests** an id and name (collision-safe; see `suggestKennelImportTarget` in `@martinschmieschek/slopdogs-core/runtime`). All `base:` refs in the bundle must exist on the target server or import fails with 400. **In the browser UI** (Kennel list on `:4300`), the same workflow is copy-and-paste: **Export** in a row's `⋯` menu copies that bundle JSON to the clipboard; the **Import** button pastes bundle JSON from the clipboard and imports it. See [Kennel list copy and paste](#kennel-list-copy-and-paste). Copy and paste across instances or between UI, terminal, and other tools.

**Caching** -- Two-tier memory so dogs don't repeat themselves:
- **KV cache** (`CacheHandler`) -- TTL-based key-value store with in-flight request deduplication plus negative-caching for 429/504 to break provider retry storms.
- **Tile feature cache** (`PrismaTileFeatureCache`) -- Atomarer Geo-Feature-Store auf Slippy-Map-Tiles (Multi-Zoom). Features werden per OSM-ID dedupliziert; Coverage ist pro (dog-type, zoom, tile, facet) getrennt. Fehlende Tiles × Facets werden gezielt nachgeladen, bestehende aus der DB bedient. Polygone über Tile-Grenzen werden im Volltext zurückgegeben.

Dogs opt in by implementing `ICacheable` (simple KV) or `ITileCacheable` (geo-aware tile feature cache). The cache is injected at runtime -- dogs that don't implement the interface are unaffected. *Khra* -- what was fetched once defies time.

**Read tracking** -- Every property access between dogs is logged. Which dog read what, from whom, in which wave. Full data-flow traceability across the pack.

**Public endpoints** -- Every Kennel gets a URL. `GET /k/my-kennel` runs the pack and returns the lead dog's result. Pass query params or POST a body -- the dogs pick it up.

**Swagger** -- `/k/:id/docs` runs the Kennel once and builds a live OpenAPI spec from the lead dog's actual yield — not a hand-written schema. `/k/:id/openapi.json` serves the raw spec. Swagger UI lets you try endpoints on the spot. The old `/api/kennels/:id/docs` and `/api/kennels/:id/swagger.json` answer 308 -> `/k/:id/docs` / `/k/:id/openapi.json`.

**Inline Kennel params** -- Edit query parameters and body data directly from the Waves Viewer. Change it, reload, see the result. Save it when it's right.

**HTML and Markdown in the UI** -- When the lead returns HTML, the result view can show a sandboxed iframe preview; toggle between preview and raw source. When the lead returns Markdown (same detection rules as the server), the editor uses Markdown highlighting and an Auto/Raw toggle. JSON and other structured yields still appear as formatted JSON in Monaco.

---

## Authentication & Access Control

SlopDogs ships with optional Google SSO + OAuth 2.1 + an ACL-based permission model.

### Toggle

| `MCP_AUTH_REQUIRED` | Behavior |
|---|---|
| `false` (or unset) | Development only. Every request is super-user, all entities visible, no login required. |
| `true` | Production/integration mode. Anonymous sees public entities and can run run-only ones. Mutations require login + rights. |

Super-user mode exists only in development. In `production`/`integration` (`NODE_ENV`), the server refuses to start unless `MCP_AUTH_REQUIRED=true` — it exits with code 78 and logs `[boot] MCP_AUTH_REQUIRED must be true in production/integration`. Dev logs once, `[boot] superuser mode (MCP_AUTH_REQUIRED unset)`.

### Identity

- **Google SSO** via `GET /auth/google/login` → cookie session for the browser UI.
- **Personal Access Tokens** at `GET /auth/tokens` (HTML page). Long-lived JWTs for MCP clients, Custom GPT API-keys, scripts. The same three routes also answer JSON to `Accept: application/json` (`{ ok, tokens }` / `{ ok, token }`) — the `/account?tab=tokens` screen uses this.
- **Full OAuth 2.1 Authorization Server** at `/auth/authorize`, `/auth/token`, `/auth/register`. Discovery via `GET /.well-known/oauth-authorization-server` — for clients that auto-configure (Cursor, Claude.ai Connectors, Custom GPTs with OAuth).

### Stage and closed beta

One switch, `SLOPDOGS_STAGE`. With `SLOPDOGS_STAGE=beta`:

- **The landing shows the beta sticker.** The server fills the placeholder `‹stage›` in `<html data-stage="…">` with the stage — for the kennel output and for the static fallback alike; the sticker only shows under `data-stage="beta"`.
- **Beta keys become mandatory — only with login on** (`MCP_AUTH_REQUIRED=true`). Every Google account has to be unlocked once: a new one when it signs up, an existing one at its next sign-in, never again after that. One key unlocks exactly one account; keys don't expire, they end by being redeemed or revoked. Only the SHA-256 hash is stored (table `BetaKey` in the auth DB). A key comes in through the field on `/login` or the key page the Google callback shows (`403`, "closed beta") — it rides along as `/auth/google/login?betaKey=…` and is redeemed together with the account, in one transaction: two sign-ins with one key make one account.
- **Locally without login** the sticker shows and nobody needs a key.

`BETA_ADMIN_EMAILS` (comma-separated) manage keys and sign in without one — in production too; locally the super-user does it. In the app: `/account?tab=beta` (create — the key is shown once —, list masked with open / redeemed by whom and when / revoked, revoke). Over REST:

| Method | Path | |
|---|---|---|
| `GET` | `/api/beta` | `{stage, keysRequired, admin}` — for everyone |
| `GET` | `/api/beta/keys` | Masked list (last four characters, state, `usedBy`, `usedAt`) — admins |
| `POST` | `/api/beta/keys` | `{note?}` -> `201 {code, key}`; `code` is the key in plain text, shown this once — admins |
| `DELETE` | `/api/beta/keys/:id` | Revoke an open key; a redeemed one stays redeemed — admins |

### Visibility & Ownership

Rights are a strict ladder: **NONE < RUN < READ < EDIT < OWN**. COPY is not a right of its own — it equals READ; the only real copy protection is keeping something run-only.

- **RUN** — run the kennel / use the dog as a parent; see the lead result or that dog's output. No code, no config/defaults/task/layout, no versions.
- **READ** — + code, config, defaults, task, layout, versions, export, `GET /api/nodes/:id` (and `/versions`), snapshot code/vmContext.
- **EDIT** — + new version, rename, delete, change dog references.
- **OWN** — + manage the ACL, change visibility, transfer ownership, freeze/unfreeze.

Both Kennels and SerializedDogs carry:

- **`visibility`** — `"public"` (anyone reads + runs), `"run-only"` (anyone runs it and sees it listed; reading is restricted to owner/editors/viewers), or `"private"` (owner/editors/viewers read, runners run). New entities always default to `"private"`, even under super-user.
- **`ownerId`** — the creator's `User.id`. OWN.
- **`editors[]`** — EDIT.
- **`viewers[]`** — READ (the UI/MCP call this role "reader"; "viewer" still works as an alias).
- **`runners[]`** — RUN without READ ("run without read").

The highest right any of these grants wins. `myRights: {run, read, edit, own, frozen, locked}` (`locked`: `landing`, `frozen` or null) is attached to `GET /api/kennels/:id`, `GET /api/nodes/:id`, and every entry of `GET /api/nodes` and `GET /api/kennels`.

**Special rules:**
- Entities without owner (`ownerId = null`: seeds, legacy rows, released entities) **belong to the system**. Everyone signed in reads and runs them; only a maintainer (`SLOPDOGS_MAINTAINER_EMAILS`, in local mode the local user) or the super-user changes, deletes, freezes or hands them on — anyone else gets `403 system_owned` (MCP: `system_owned: …`). Nobody else can claim one through `grant_access`. To build on one, copy it. Seeds and the reseed write as the server itself and are not affected.
- Hunters (BaseDogs) are project-wide infrastructure — no per-user ACL.
- **Cascade respects manual visibility:** when a kennel goes public, its own SerializedDogs cascade to public — **but only nodes whose `visibility` is still `NULL`** (never explicitly set). A node you manually set to `run-only`, `public` or `private` is never overwritten by a kennel cascade. Other-user-owned nodes stay where they are.
- **Frozen:** the owner (a maintainer for entities without owner) can freeze an entity. While frozen, no mutation succeeds for anyone, owner included — no edit, rename, delete, new version, or ACL change — until unfrozen. Runs, reads, exports and copies keep working; freezing never creates a new version.
- **Referencing a foreign dog** in a kennel (`create_kennel`/`update_kennel`/`PUT /api/kennels/:id`) requires at least RUN on it. A dog you may run but not read can only be pinned to a version GUID, never referenced by lineage — otherwise the call fails with `pin_required`. That keeps its author from slipping new code under a kennel that depends on it.

### ACL tools

Available via MCP (`POST /mcp`), via the OpenAPI mirror (`POST /actions/<tool>`), or directly via REST — see the API Kennels table below.

- `grant_access(entity_type, id, user, role)` — `role ∈ "editor" | "reader" (alias "viewer") | "runner" | "owner"`. `"owner"` transfers ownership.

  **Own hand (B1).** For the Google connection, Drive writing (`nur_ich`, `auch_andere`) and visitor writing a non-base dog counts as the owner's only when he owns it, nobody else edits it and the **row that runs** is accepted by today's owner (`besitzBestaetigtVon === ownerId`): owner and editors come from the lineage head, the acceptance from the row — a pinned old dog version (version GUID in `dogIds`) or a kennel opened with `?version=` keeps its own, so accepting the head never covers old pinned code. Creating (as the owner yourself) and saving as the owner accept; a save by anyone else, every transfer and `release_ownership` clear it; a super-user creating for another user leaves it unaccepted. A run that heals an adopted (already stored) mimic into `dogIds` clears the kennel's acceptance; only mimics with no owner or of the kennel owner's own hand are adopted. Accepting a kennel (`PUT /api/kennels/:id {besitzBestaetigen: true}`, MCP `update_kennel`, the UI button) also accepts the owner's own, unfrozen dogs **listed in its `dogIds`** (new head version each) and answers with `eigeneDogs: {bestaetigt, gefroren, gepinnt}` — each `{ref, id, lineageId, displayName}`; pinned unaccepted versions stay foreign (`gepinnt`). MCP `update_kennel {besitzVorschau: true}` returns that list without changing anything; the UI shows it before the owner confirms.
- `revoke_access(entity_type, id, user, role)` — remove from `editors[]`, `viewers[]` or `runners[]`.
- `release_ownership(entity_type, id)` — set `ownerId = null`, hand the entity to the system. Irreversible for the owner: afterwards only a maintainer changes it — not the former owner, not its editors (the lists stay stored but grant no edit). Only the current owner (or super-user) can release; refused while frozen.
- `list_collaborators(entity_type, id)` — owner + editors + viewers + runners + `frozen`, resolved with email and name. Only for those who can read the entity; emails are shown only to the owner and editors.
- `freeze_entity(entity_type, id)` / `unfreeze_entity(entity_type, id)` — owner only (a maintainer for entities without owner).

`user` accepts an email or a `User.id` GUID. Only the owner may manage the ACL or change visibility — editors may mutate content but not the ACL.

`grant_access` returns informative `action` codes for redundant requests:
- `already_owner` / `already_editor` / `already_viewer` / `already_runner` — user is already in that role.
- `runner_added` / `viewer_added` / `editor_added` — the role was newly granted.
- `redundant_owner_is_runner` / `redundant_editor_is_runner` / `redundant_viewer_is_runner` — the user's existing role already covers what `runner` would grant.
- On `revoke_access`: `..._removed` / `not_present`.

`"Only the owner may manage access"` and `"Only the owner may change visibility"` are refusals, not bugs; a frozen entity answers `"... is frozen — unfreeze it first"`.

### Endpoint reference

```
GET  /auth/me                         Browser session check
GET  /auth/google/login                Start Google flow (?returnTo=…)
GET  /auth/google/callback             Google OAuth callback (new session id after login)
GET  /auth/verbinden/google            Connect your Google account for base dogs (signed in; ?returnTo=…) — separate from login
GET  /auth/verbinden/google/callback   Connect callback: state + PKCE, back to …&verbunden=google or …&verbindungsfehler=<code>
POST /auth/logout                      Clear session

GET  /auth/tokens                      HTML — manage Personal Access Tokens; JSON with Accept: application/json
POST /auth/tokens                      Create new PAT (returned once); JSON with Accept: application/json
POST /auth/tokens/:jti/revoke          Revoke a PAT; JSON with Accept: application/json

GET  /auth/authorize                   OAuth 2.1 authorization endpoint
POST /auth/authorize                   Consent submit
POST /auth/token                       Token + refresh
POST /auth/revoke                      Token revocation
POST /auth/register                    Dynamic Client Registration (RFC 7591)

GET  /.well-known/oauth-authorization-server   OAuth metadata
GET  /.well-known/oauth-protected-resource     MCP protected-resource metadata
```

### Tone for AI clients

The MCP server returns **Spuren rules + a pointer to the full guide** as the `instructions` field at initialization (`mcp/spuren-brief.ts`); the complete skill lives in resource `slopdogs://skill` (`mcp/skill.md`). For Custom GPTs and Vertex agents, `GET /actions/gpt-template` returns a ready-to-paste config block with the full skill text.

---

## API

### Kennels

| Method | Endpoint | Purpose |
|--------|----------|---------|
| `GET` | `/api/kennels` | Survey all Kennels — every entry carries `stats` {calls, rating}, `favorite` (yours; always false when anonymous) and `ausgabe` (see [Kennel output kind](#kennel-output-kind)); `?q=`, `?mine=1`, `?favorites=1`, `?sort=name|createdAt|updatedAt|calls|calls30d|rating|failures30d&dir=desc`, `?minStars=4`, `?minCalls=20`, `?usage=top|never_used|never_worked|failing|dormant`, `?ausgabe=html|lobby|markdown|json`, `?projekt=<slug>` (see [Projects](#projects)), `?limit=&offset=` (max 200; with `limit` the envelope adds `total`). Queried in SQL on the `KennelKopf` table (rights, filters, sort, page, `total`); entries are slim — no `task`, `nodes`, `edges`, `defaultBody` (`GET /api/kennels/:id` has them). Names sort by bytes; call filters/sorts see flushed counts. The envelope also says who asks — `ich`: `null` anonymous, `{id, name}` signed in (no mail, no picture), `{lokal: true}` in local mode — and `ichListe`, the lineage id of your own list (account page) or `null`; the kennel list page needs neither `/auth/me` nor the own-list check |
| `GET` | `/api/kennels/:id` | Load a Kennel's covenant |
| `POST` | `/api/kennels` | Forge a new Kennel |
| `PUT` | `/api/kennels/:id` | Rewrite the covenant; optional `basisVersion` (see [Version check on save](#version-check-on-save)) |
| `DELETE` | `/api/kennels/:id` | Dissolve the pack — the kennel id (lineage) takes every version, a version GUID exactly that one (deleting the head version as anyone but the owner leaves the new head unconfirmed); answers `{ok, scope, lineageId, deleted}`, errors as codes (`not_found`, `forbidden`, `frozen`, `locked_landing`, `delete_failed`) |
| `GET/POST` | `/api/kennels/:id/run` | Unleash the hunt, return Waves + config |
| `GET/POST` | `/api/kennels/:id/execute` | Unleash the hunt, return the lead's yield |
| `GET` | `/api/kennels/:id/versions` | List all versions of a Kennel's lineage; `?inhalt=0` only the tree `{id, lineageId, parentId, createdAt, version, name}` (read right on the head) |
| `GET` | `/api/kennels/:id/brief` | The brief of one version — `task` and `notizen` (`nodes[]` with a comment); `?version=<guid>` of the same lineage, else the head (read right on the head, 404 otherwise) |
| `GET` | `/api/kennels/:id/result-cache` | [Result cache](#result-cache): class, reasons, allowed TTLs, current `resultCacheTtl`; the owner also gets why the last run was not cached and a hint from the call statistics (read right needed) |
| `GET` | `/api/kennels/:id/rating` | Stars: `{avg, count, score, histogram, mine}` (run right needed; `mine` null when anonymous or unrated) |
| `PUT` | `/api/kennels/:id/rating` | Rate 1-5 (`{ "stars": 4 }`) — logged in, not the owner, not an editor |
| `DELETE` | `/api/kennels/:id/rating` | Take your rating back (idempotent) |
| `PUT` | `/api/kennels/:id/favorite` | Mark the kennel as one of your favourites: `{ok, lineageId, favorite}` — logged in (401), run right needed (404), idempotent; owners and editors may favourite their own, frozen and landing kennels too |
| `DELETE` | `/api/kennels/:id/favorite` | Drop the favourite (idempotent) |
| `GET` | `/api/kennels/:id/acl` | Read visibility, owner, editors/viewers/runners, `myRights` (owner/editor only) |
| `PUT` | `/api/kennels/:id/acl` | Set visibility and editors/viewers/runners (owner only) |
| `POST` | `/api/kennels/:id/acl/transfer` | Transfer ownership (owner only) |
| `POST` | `/api/kennels/:id/freeze` | Freeze — block mutation for everyone, owner included |
| `POST` | `/api/kennels/:id/unfreeze` | Unfreeze |
| `GET` | `/api/kennels/:id/export` | Export Kennel bundle (dogs + history) as JSON |
| `POST` | `/api/kennels/import` | Import a Kennel bundle (auto-renames on collision) |
| `GET` | `/k/:id/openapi.json` | Xata -- the Kennel's truth as OpenAPI spec (was `/api/kennels/:id/swagger.json`, now 308) |
| `GET` | `/k/:id/docs` | Swagger UI — generated from the run (was `/api/kennels/:id/docs`, now 308) |

`PUT /api/kennels/:id` no longer takes `ownerId`/`editors`/`viewers`/`runners`/`frozen` — rights move only through `/acl`, `/acl/transfer`, `/freeze` and `/unfreeze`.

### Dogs (Nodes)

| Method | Endpoint | Purpose |
|--------|----------|---------|
| `GET` | `/api/nodes` | List all dogs (BaseDogs + SerializedDogs) — every entry carries `stats` {calls, reuse, proven}; `?sort=proven|calls30d|reuse|failures30d|name&dir=desc`, `?proven=1` (badge only), `?usage=` (as for kennels), `?minReliability=0.8`, `?q=`, `?limit=&offset=` |
| `GET` | `/api/nodes?kennelId=xxx` | List dogs **not yet** in that Kennel (toolbar: what can be added) |
| `GET` | `/api/nodes/:id` | Load a specific dog or version |
| `GET` | `/api/nodes/:id/versions` | List all versions of a dog's lineage; `?inhalt=0` only the tree `{id, lineageId, parentId, createdAt, version, name}` |
| `GET` | `/api/nodes/:id/usage` | Where the dog runs: kennels (crew or transitive, only those you may run; the rest as `hiddenKennels`), `dependents`, `dependencies`, `byOwner` — `:id` is a lineageId, version GUID or `base:X` |
| `GET` | `/api/nodes/:id/acl` | Read visibility, owner, editors/viewers/runners, `myRights` (owner/editor only) |
| `PUT` | `/api/nodes/:id/acl` | Set visibility and editors/viewers/runners (owner only) |
| `POST` | `/api/nodes/:id/acl/transfer` | Transfer ownership (owner only) |
| `POST` | `/api/nodes/:id/freeze` | Freeze — block mutation for everyone, owner included |
| `POST` | `/api/nodes/:id/unfreeze` | Unfreeze |
| `POST` | `/api/nodes` | Breed a new SerializedDog |
| `POST` | `/save?id=:id` | Save code + parents (breeds new version) |
| `PUT` | `/api/nodes/:id` | Update a dog (creates new version, keeps lineage); optional `basisVersion` |
| `PATCH` | `/api/nodes/:id/rename` | Rename a dog across all versions (`{ "displayName": "new-name" }`) |
| `DELETE` | `/api/nodes/:id` | Put a dog down — lineageId: every version, version GUID: that one (MCP `delete_node`; the head version deleted by anyone but the owner leaves the new head unconfirmed); same answer and codes as for kennels |

`PUT /api/nodes/:id` no longer takes `ownerId`/`editors`/`viewers`/`runners`/`frozen` — rights move only through `/acl`, `/acl/transfer`, `/freeze` and `/unfreeze`.

### Keys (user key store)

| Method | Endpoint | Purpose |
|--------|----------|---------|
| `GET` | `/api/keys` | Your keys, masked, per alias oldest first: `{id, alias, last4, allowedDomains, nutzung, tageslimitBesucher, besucherLimit, besucherHeute, kennelGrants, quotaPerDay, createdAt, lastUsedAt}` — never the value |
| `POST` | `/api/keys` | `{alias, secret, allowedDomains[], nutzung?, tageslimitBesucher?, kennelGrants?, quotaPerDay?}` creates the first key or replaces the only one (two or more: `409 mehrere_schluessel`); with `neu: true` adds another (max 10 per alias, `409 zu_viele_schluessel`); with `id` changes exactly that key, only the fields given (`null` clears limit, grants, quota). `400 invalid_alias\|invalid_secret\|invalid_domains\|quota_required\|invalid_nutzung\|invalid_tageslimit\|alias_unveraenderlich`, `403 no_identity` (super-user without user), `503 keystore_disabled` (no `KEYSTORE_MASTER_KEY_V1`) |
| `DELETE` | `/api/keys/:alias?id=` | Delete one of yours — by `id`, or by alias when it is the only one (else `409 mehrere_schluessel`); foreign and unknown both answer `404` |

Login required. Keys are AES-256-GCM encrypted in the auth database and never returned; dogs use them through `keys.fetch(url, opts)` with `{{key:<alias>}}` — substituted on the server, only to the key's `allowedDomains` (https, no private networks, no redirects), with the keys of whoever runs the kennel. The response body is UTF-8 text (at most 5 MB, no binary answers in the sandbox); only base-dog `schluessel.fetch` takes `{ antwort: 'bytes', maxBytes? }` (up to 8 MB) and gets the bytes as the Response body. The server sets `accept-encoding` itself and refuses encodings it cannot unpack (`unsupported_encoding`); at most 4 calls per run run at once, each body within 30 s. `kennelGrants` (opt-in, needs `quotaPerDay`) lets runs of your own listed kennels use the key for any runner. A database reset deletes the key store. MCP: `set_key`, `list_keys`, `delete_key` — no `get_key`. The `/account?tab=keys` screen manages these.

Several keys per alias: a sandbox `keys.fetch` takes the oldest own key whose `allowedDomains` allow the target host (else the oldest, which then answers `domain_not_allowed`). `nutzung` is `nur_ich` (default; rows from before keep it) or `besucher`.

**Base dogs with an API key** (`static anmeldung = [{art: 'apiKey', alias, domains, wozu}]` — BirdRetriever `ebird`, CoinGeckoRetriever `coingecko`, FoodPornRetriever `youtube`, BloodhoundRoute/IsochroneRetriever `ors`, NasaApodRetriever `nasa`, WebcamRetriever `windy`) have no server key any more (`EBIRD_API_KEY`, `COINGECKO_API_KEY`, `YOUTUBE_API_KEY`, `ORS_API_KEYS`, `NASA_API_KEY`, `WINDY_API_KEY` are gone, no `DEMO_KEY`). In a run the dog gets a key object from the run context, never the value: (1) the runner's own key, any `nutzung`, the oldest whose domains cover all the dog declares; (2) else a `besucher` key of the kennel owner — only in kennels he owns **and confirmed** (`Dog.besucherSchluesselVon` = owner: set when the owner creates or saves the kennel himself, or with `PUT /api/kennels/:id {besucherSchluessel: true}` / MCP `update_kennel {besucherSchluessel: true}`; every transfer, `release_ownership` and import clears it), only at the **head version** (`?version=` on an older version never gets one), and while `tageslimitBesucher` (per day, midnight Europe/Berlin, counted per call in `UserKey.besucherHeute`) is not reached — **default 500**, `0` = explicitly unlimited, `null` = back to the default; (3) else the dog fails with `schluessel_fehlt:<alias>` and a hint to Keys & connections / `set_key`. Anonymous runs start at (2). Its `fetch` substitutes `{{key:<alias>}}` on the server only for hosts both the key and the dog allow, https on port 443, no private networks, no redirects; the value never appears in results, errors or logs. A `besucher` key serves every kennel you own and confirmed — including dogs your editors add there. A run with a key stays shared in the result cache; a dog whose answer depends on the key puts a fingerprint (HMAC, never the value) into its own cache key (WebcamRetriever).

### Sign-ins required by base dogs (keys and connections)

| Method | Endpoint | Purpose |
|--------|----------|---------|
| `GET` | `/api/anmeldungen` | What the loaded base dogs require (`static anmeldung` on the class): per requirement `art` (`google` with `rechte`, `apiKey` with `alias` and `domains`) and `verlangtVon` (dog, package, version, why). Signed in, also `erfuellt` (Google: your own connection has every right; key: you have a key with that alias), `schluessel` (your keys under that alias, masked), `fehlendeRechte`, `kontoMail` and `google.verbindung`. Anonymous: only the requirements. Never a token |
| `DELETE` | `/api/verbindungen/google` | Disconnect: revoke at Google and delete the stored connection (also `POST`). If the revoke fails, the connection is deleted anyway and the failure logged. `401` signed out; with the browser session only from SlopDogs pages (`403 cross_origin_refused`) |
| `GET`, `PUT` | `/api/verbindungen/google/grenzen` | File limits of your account (works without a Google connection): `maxDateiMb` (1-25, default 25: every upload and serving your files), `besucherAbrufeTag` (0-100000) and `besucherMbTag` (0-102400): downloads and MB per day by others (0 = unlimited, default) — your shared files through `/k/datei?datei=` and through `?link=` (when the Drive file is one of your shares), and reads of your kennel folder by editors, per day Europe/Berlin; over the limit `429 tageslimit_besitzer`. These limits hold for all visitors together: one visitor can use up the day's budget, then everyone gets `429` until midnight — editors reading your kennel folder too. A download is a request that starts at byte 0 or carries at least half the file — several small ranges count as none, so only `besucherMbTag` is a hard cap. `PUT` takes any of the three (whole numbers, also as text), answers the new values with `heute` (count today); `400 ungueltig`, `401` signed out, `403 cross_origin_refused` from foreign pages. Same through MCP `set_verbindung_einstellungen` (shown in `list_keys` as `dateiGrenzen`) and on the account page under “File limits”. Visitor uploads per day are the write limits of the connection (`PUT /api/verbindungen/google`, level `auch_andere`) |

Connecting runs in the browser: `/auth/verbinden/google` asks Google for the union of the rights all loaded base dogs declare, plus `openid email`, offline with consent and PKCE. The refresh token is stored AES-256-GCM encrypted with the key store's master key (table `UserVerbindung`); access tokens live only in memory and are renewed from it. A base dog never sees a token: in a run it gets a connection object whose `fetch` adds the bearer only for `https://www.googleapis.com`, with no redirects. Only the runner's own connection is used — never the kennel owner's — and only in kennels with an owner that the runner owns or edits, where every own (non-base) dog is the runner's own — a dog by an editor or any other hand, and a frozen community dog too, means no connection for anyone in that run; base dogs never exclude it. The connection object is closed when the run ends. A run that got a connection is personal: its result is never shared in the result cache, and the dog's own cache is keyed per user — only in runs that may use the connection; elsewhere it caches like an anonymous run. In a kennel run the connection only reads: `GET` and `HEAD`, anything else fails with `nur_lesen` before Google is called — writing to Drive is left to the signed-in server paths (files API, MCP tools). `308 Resume Incomplete` (Drive resumable upload) passes; a 3xx with `Location` is refused. MCP `list_keys` shows per key which loaded dogs need the alias, the open requirements and the Google connection with a link to connect.

A connection Google no longer accepts (expired — in Google's test mode after 7 days — or revoked) is marked (`UserVerbindung.ungueltigSeit`) and not asked again until the user reconnects: `GET /api/anmeldungen` shows `google.verbindung.ungueltig: true` and the requirement as not met, MCP `list_keys` shows `status: "verbindung_ungueltig"` with the connect link, and the account page shows it with a reconnect button.

<!-- dateien -->
### Files (your own Google Drive)

The files feature is a plugin: the package `dogs-drive` brings it as `static plugin` (name `dateien`) on its base dog `DriveDateienRetriever` — REST routes, MCP tools, the system kennel `datei` and the start-up step below. The server registers a plugin only from a base dog class of the loaded app config that comes from an npm package; it never imports the package itself. A config without it has no `/api/dateien`, no kennel `datei`, no `dateien_*` tools and no Files tab (`/api/health` → `funktionen.dateien: false`), and does not load the package; everything else runs as before.

| Method | Endpoint | Purpose |
|--------|----------|---------|
| `GET` | `/api/dateien` | Your files in the Drive folder "SlopDogs" (`?seite=` pages): `{ordner, dateien:[{id, name, mimeType, groesse, geaendert, oeffentlich}], naechsteSeite, maxBytes}` |
| `POST` | `/api/dateien/hochladen-adresse` | `{name, ersetzeId?, freigeben?}` → a one-time upload address `{uploadUrl, uploadPfad, method:'PUT', expiresAt, maxBytes}`: 10 minutes, once, bound to you and the name |
| `PUT` | `/api/dateien/hochladen/:token` | The raw file as body (no JSON), `Content-Type` = the file's type (default `application/octet-stream`); streamed to Drive, at most 25 MB — above that `413 zu_gross` and nothing stays in Drive. The token is the permission; signed in as someone else: `403 fremder_nutzer`; used or expired: `404 upload_token_ungueltig` |
| `POST` | `/api/dateien/:id/freigabe` | Share: `{oeffentlich: "https://…/k/datei?datei=<id>"}` — the public id is random (128 bit), never the Drive id |
| `DELETE` | `/api/dateien/:id/freigabe` | Unshare: the public address answers 404 at once |
| `DELETE` | `/api/dateien/:id` | Move to the Drive trash (30 days) and unshare |
| `GET`/`HEAD` | `/k/datei?datei=<id>` | Public, no login: the shared file, served by the system kennel `datei` (lead `DriveDateiAusgabeRetriever`; the server creates it at start without an owner, if it is missing). Nobody can create a kennel with the id `datei` (any case; REST, MCP and import answer `409 id_reserved`). A kennel `datei` with an owner from before that rule is left alone but not served (`503 system_kennel_blocked`), is logged at start as an error with what to do, and `/api/health` reports `stoerungen: {systemKennelFremd: ["datei"]}` (`funktionen.dateien` stays `true`) — a maintainer saves it under another id and deletes it, then restarts |
| `GET`/`HEAD` | `/k/datei?link=<Drive link>` | Public, no login: a Google Drive file someone shared as "anyone with the link" — see below |

**Deliver, not track.** The table `DateiFreigabe` is the truth about *what* is shared; Google Drive is the truth about the bytes. A file shared through SlopDogs is also shared in Drive itself ("anyone with the link", reader, not discoverable), and `/k/datei?datei=` loads it only from Google's public download (`drive.usercontent.google.com`, no token, no cookies) — so it keeps working when the owner's Google connection expires or is removed. Length, ranges and the `ETag` come from Google's answer, never from the table: a file replaced in Drive is served as it is now, and the table is not updated. The `ETag` is Google's, hashed (no Drive id in a header); without one from Google there is none. `Range` → `206`, `304`, `416`, `Cache-Control: public, max-age=60, no-transform`, `Access-Control-Allow-Origin: *`, `Cross-Origin-Resource-Policy: cross-origin`, `nosniff`, `Content-Security-Policy: sandbox`. The type comes from the table and is checked against SlopDogs' allow list: raster images, audio, video and text inline; HTML, SVG, scripts, PDF and unknown types only as download. If Google answers with an HTML page (quota or virus-scan notice, login redirect) instead of the file: `503`, never the page. Nothing runs in the background and nothing is checked after a hit: a file the owner moves to the Drive trash by hand stays reachable as long as Google serves trashed files (up to 30 days) — unshare in SlopDogs first; deleted for good in Drive, Google has nothing to serve (`404`), and the row stays until it is unshared. Unknown id: `404`; malformed: `400`. Anyone who knows the Drive id of a shared file can load it directly from Google; SlopDogs never shows that id.

**Older shares** (from before shares were also made public in Drive) heal only at a server start: the plugin then shares them in Drive once (best effort, at most 200 per start, one file every 0.5 s, only with the owner's valid connection and the same Google account); afterwards they are public like every other share. Until then they are served only to their owner, in a kennel the owner owns, over the owner's own connection (the whole file, up to 25 MB); everyone else gets `503 nicht_oeffentlich` — and so does the owner at the public address `/k/datei?datei=`, because the system kennel `datei` has no owner and therefore lends nobody a connection. Such a link answers `503` until the next start has healed it (or never, if the owner's connection is gone). If the share cannot be noted in the table, the Drive permission is taken back again.

**Drive links (`?link=`).** `/k/datei?link=` takes a link to a Drive file shared as "anyone with the link": `drive.google.com/file/d/<id>/…`, `drive.google.com/open?id=<id>`, `drive.google.com/uc?id=<id>`, `drive.usercontent.google.com/download?id=<id>` (https only). Folders and Google Docs, Sheets and Slides answer `400`. The file is loaded only over the public path — never over any connection, not even the runner's own — so it works for any public Drive file and for no private one. Name and type come from Google's answer (the same allow list applies); an HTML page instead of the file is `502`; at most 25 MB. The consequence: the kennel `datei` is a pass-through ("Durchreicher") — it serves bytes that someone else shared in Drive under SlopDogs' domain. They are never shown inline as HTML or script, every call counts as a kennel run, and SlopDogs keeps nothing.

All `/api/dateien` routes except the upload `PUT` need a login and, with the browser session, a SlopDogs page (`403 cross_origin_refused`). At most 4 uploads at once (2 per user, uploads and `dateien_ablegen` together; `429 zu_viele_uploads` with `Retry-After`, the upload address stays valid), an upload idle for 30 s is cut off. Every call runs with **your own** Google connection (`drive.file`: SlopDogs only sees the files it created); without one `409 nicht_verbunden | verbindung_ungueltig | rechte_fehlen` with `verbindenPfad: "/auth/verbinden/google"`. Shares live in the auth table `DateiFreigabe` (`driveOeffentlich` = also shared in Drive; `kontoMail` = the Google account of the connection at sharing time). Connected with another Google account than at sharing time, unsharing and deleting fail with `409 anderes_konto` (the remembered account masked, e.g. `m***@example.com`) and change nothing — that account cannot see the file, so "not found" would be wrong. Shares from before have no account and behave as before. A Drive permission that could not be removed is retried a few times in memory (30 s, 2 min, 10 min), unless a share for the file exists again. Sharing and upload with `freigeben` set the Drive permission first and the row second; unsharing and deleting remove the Drive permission first (so they need the connection) — a failure leaves the old state, never half of it. From 24 h before the connection probably expires (`GOOGLE_VERBINDUNG_GUELTIG_TAGE`, default 7, `0` = unknown) every `dateien_*` answer, `list_keys` and the account page carry a reconnect hint. MCP has the same as tools: `dateien_liste`, `dateien_ablegen` (base64 up to 3 MB), `dateien_hochladen_adresse`, `dateien_freigeben`, `dateien_loeschen`. The account tab "Files" lists, uploads, shares and deletes. In kennel runs the base dog `DriveDateienRetriever` only reads: list, metadata, text up to 1 MB — never write, delete or share. When an account is deleted, every plugin forgets the user (its shares; open upload addresses lapse) — today no route deletes accounts.

**Kennel folder (`SlopDogs/<kennel>`).** Each kennel can have a folder of the same name in its owner's Drive. Only the owner puts files there: `dateien_ablegen` / `dateien_hochladen_adresse` with `kennel`, `POST /api/dateien/hochladen-adresse {name, kennel}`, or the kennel settings (`/kennels/<id>/edit`, section "Kennel folder"); anyone else gets `403 nicht_besitzer`. The Drive dog reads it with `bereich=kennel`: the owner in own runs, **editors** in their own runs only while the owner switched `update_kennel {kennelOrdnerLesen: true}` on (`kennelOrdnerVon` = the owner, kept when an editor saves) — read only, only this folder, also in kennels with dogs of other authors. Downloads by editors count against the owner's visitor download limit. A transfer of the kennel turns the switch off (an import never carries it); the folder stays in the old owner's Drive.
<!-- /dateien -->

<!-- telegram -->
### Telegram (your own bot)

The package `dogs-telegram` brings the plugin `telegram` as `static plugin` on its base dog `TelegramNachricht` (registered only when the dog is in the loaded config, like `dateien`). You use **your own bot**: create one with @BotFather, store its token as key `telegram-bot` (domain `api.telegram.org`) on the account page — the entry there has a title, a description, a link to BotFather and a link to the setup page.

| Method | Endpoint | Purpose |
|--------|----------|---------|
| `GET` | `/api/telegram/einrichten` | Setup page (static HTML, script and style from `/api/telegram/einrichten/skript` and `/api/telegram/einrichten/stil`; strict CSP set by the server, no inline code, not embeddable). Signed in |
| `GET` | `/api/telegram/status` | Bot (`getMe`), webhook set or not, bound chats. Never the token |
| `POST` | `/api/telegram/webhook` | Sets the webhook: a random `hookId` and `secret_token` (only hashes are stored), `allowed_updates` `message` and `callback_query` |
| `POST` | `/api/telegram/code` | A binding code (short-lived, single use): send `/start <code>` to your bot from the private chat you want to bind. Only private chats bind (groups, supergroups and channels are ignored); wrong codes from others leave the open code untouched |
| `DELETE` | `/api/telegram/chat/:chatId` | Remove one bound chat |
| `POST` | `/api/telegram/trennen` | Disconnect everything: delete the webhook at Telegram and forget hook, chats, code and inbox |
| `POST` | `/api/telegram/hook/:hookId` | Called by Telegram only. No login, raw body. Unknown `hookId` or wrong `X-Telegram-Bot-Api-Secret-Token`: `401` (the same answer for both, compared in constant time). Before that check a throttle in memory: more than 60 requests per minute to one `hookId`, or — for a `hookId` the process does not know (not in the directory at start, not set up since, never passed the secret check) — more than 20 rejected requests per minute from one client address get `429` with `Retry-After`. Rejections someone provokes through Telegram's shared addresses thus never stop a known hook. Everything else answers `200` quickly: updates from chats that are not bound, from groups, supergroups and channels, and from anyone but the counterpart of a private chat are dropped silently; each update from a bound chat is stored once (`eingang:<update_id>`, at most 200 open, 64 KB per update, expired after 7 days; voice and files only as metadata with `file_id`) |

All routes except the hook need the browser session (or local mode) on a SlopDogs page: signed out `401`, a bearer or personal token `403 sitzung_noetig` (a token must not bind a chat), a foreign page `403`. The plugin stores its data in its own area of the JSON store (`user:<id>:plugin:telegram:` and `plugin:telegram:`), which dog code cannot read or write (`jsonStore` refuses keys under `plugin:`). Its routes get the token server-side through the plugin host, only for the plugin's own alias.

Base dogs: `TelegramNachricht` sends `{ text, link?, knopf? }` from a parent (pact `TelegramNachrichtPact`) as plain text (no formatting, cut to 4096) to the runner's bound chats, `link` only to this server (shown as a button). It acts only in the runner's own run — signed in, own and confirmed kennel, no dogs from other hands (the same rule as Drive) — and only with the runner's own key; otherwise it answers `{ gesendet: false, grund, hinweis }`. At most 20 messages per 10 minutes per user (in memory), never cached. `TelegramEingang` reads the stored inbox since a cursor and can consume it. `TelegramDatei` (dogs-telegram 0.2.0) downloads a photo, voice message, document or video from an open entry of the runner's own inbox: body `{ fileId, art?: 'inhalt' | 'meta' }` through `base:BodyRetriever` (or pact `TelegramDateiPact`), answer `{ ok: true, fileId, art, name?, mime, groesse, base64, text? }`; a fileId that is not in the runner's open inbox answers `unbekannte_datei` without asking Telegram, more than 8 MB answers `zu_gross` with the metadata, at most 30 downloads per 10 minutes per user, never cached or stored. It takes the same key `telegram-bot` (reserved for the package) through `schluessel.fetch`, the bytes with `antwort: 'bytes'` — the dog never sees the token; one download per user at a time (`beschaeftigt`).

<!-- /telegram -->
<!-- gemini -->
### Gemini Live tokens (stage 1)

The package `dogs-gemini` brings the plugin `gemini` on its base dog `GeminiStatus`. Store your Google AI Studio key as key `gemini` (domain `generativelanguage.googleapis.com`; in the EEA, Switzerland and the UK only with a paid tier). `POST /api/gemini/token` (browser session on a SlopDogs page only; a bearer or personal token gets `403 sitzung_noetig`) mints a one-use ephemeral token for `gemini-4-live` — a session must start within 1 minute — and answers only `{ token, ablauf, modell }`; the key never leaves the server. The body is empty or `{ kennel }` (a kennel page in the kennel shell, `shellFaehigkeiten: ['token:gemini']`): your own key first, else the kennel owner's visitor key (below); the server decides, never the page. How long a token lives:

- **30 minutes**: your own key without `kennel`, or your own key in your own kennel that is safe — signed in, you are the owner, the kennel is confirmed and every own (non-base) dog in it is from your own confirmed hand, no dogs of other hands (the same rule as the Google connection). Only there the shell starts Gemini without asking.
- **10 minutes**: everything else — your own key in someone else's kennel or in your own kennel with code from other hands (the shell asks first), and every token from an owner's visitor key.

Daily limits count units of 5 minutes (a 30-minute token = 6, a 10-minute token = 2): 60 units per user and day; with an owner's key also 10 per visitor and kennel and 200 per kennel. Per-minute limits count requests: 6 per minute, with an owner's key 3 per visitor and kennel and 20 per kennel. Over a limit `429 ratenlimit` with `Retry-After`. Without a key `409 kein_schluessel` (with `kennel`: `kein_key`).

`POST /api/gemini/token/besucher` is the same for visitors who are **not** signed in (a signed-in caller gets `409 nutze_token_route`): `{ kennel }` is required (`400 kennel_fehlt`), and it only ever uses the kennel owner's shared key — a key with `nutzung: besucher`, a kennel the owner confirmed for visitor keys (`besucherSchluesselVon`, head version only) that registers `token:gemini` and that the caller may run; never anyone's own key. Tokens live 10 minutes. Limits per source address and per kennel as above, plus the owner's `tageslimitBesucher` of the key, which counts tokens (each now 10 instead of 5 minutes), and a hard server cap of 100 tokens per owner key and day — also with "unlimited" (100 × 10 min = 1000 min, the same as 200 × 5 min before). Used up today: `429 besucher_limit_erreicht`.

`GeminiStatus` tells a kennel page whether the runner can get a token (`bereit`, else `grund` and `hinweis`). A kennel page gets the token through the shell capability `token:gemini` and talks to Gemini Live directly.

<!-- /gemini -->

### Kennels that return a file

A lead dog can return a file instead of text: a result of the form `{ art: 'datei', name, mimeType, inhalt }` (core 0.3.7). `GET`/`HEAD /k/<id>` then sends the bytes; `/execute`, snapshots and MCP show only `{art, name, mimeType, groesse}`, never the content. A dog of your own (sandbox) returns bytes (`Uint8Array`) or text, at most **8 MiB**; a base dog from a package may also return a stream or a source that loads ranges, at most **25 MB**; above that `413`. For example, as the code of your own lead dog:

```js
const zeilen = ['name;rasse', 'Rex;Schaeferhund', 'Bello;Dackel'];
return { art: 'datei', name: 'hunde.csv', mimeType: 'text/plain', inhalt: zeilen.join('\n') };
```

The type is a proposal: the server decides with its allow list (raster images, audio, video and text inline; everything else as download, `application/octet-stream`), always with `nosniff` and `Content-Security-Policy: sandbox`, `Access-Control-Allow-Origin: *` and `Cross-Origin-Resource-Policy: cross-origin` (usable as `<img src>` or `fetch` from any page). `ETag` from the dog (hashed) or from the bytes, `Range` → `206`, `304`. The file name goes into `Content-Disposition` cleaned (well-formed, no control or format characters such as U+202E, at most 255 characters, never half an emoji). A base dog with a source may leave name and type to the source's answer (`kopfAusQuelle`): the type then comes from its `Content-Type`, the name from its `Content-Disposition`, the size from its `Content-Length` (above 25 MB `413`), and the same allow list applies; `HEAD` and `304` do not read the source's body. Every call is a kennel run — no result cache, even with `resultCacheTtl` — and counts against the run quota; the run slot is freed when the run ends, before a source loads and the file streams out, so a slow source or a slow download does not hold it. A page with many images or a `<video>` with range requests calls the same address in quick succession, so a kennel made of a base-dog lead that declares a file output plus at most `QueryRetriever` and `BodyRetriever` runs in its own small pot (2 at once, a queue of 30, 30 s), separate from the public runs, with its own per-source budget: 2 at once, 60 in a burst, 120 per minute (instead of 2 / 6 / 20; above that `429` with `Retry-After`). Exhausting one budget does not block the other. A kennel with any other dog keeps the normal pot and budget, even when its lead returns a file. Delivering is capped too: at most 8 downloads per caller at once (`429 zu_viele_downloads`), at most 64 MB of in-memory file bytes being sent by the whole server (`503 ausgelastet`, both with `Retry-After`), a reader that makes no progress for 60 s is cut off, and every download ends after 10 minutes at the latest — a slow reader resumes with `Range`. Only an anonymous run (nobody signed in) with an impersonal result, of a kennel that anonymous visitors can run, is sent `public, max-age=60`; everything else — every signed-in run, a run that used a personal key, connection or `jsonStore` — `private, no-store`. A kennel whose lead base dog is not in this server's config answers `404 dog_unavailable` without a run (also when another missing base dog leaves no dog ready), and `?version=` only accepts a version of the kennel in the path (`404` otherwise).

Key rotation: `scripts/rotateKeystore.cjs` re-encrypts the stored connections together with the keys (`--owner` limits both to one user); a connection no configured master key opens stays as it is and is counted as failed — the user connects again. Deleting an account: `GoogleVerbindungen.vergissNutzer(userId)` revokes at Google (best effort) and deletes every connection row of the user; `UserVerbindung` has no foreign key on `User` (additive schema), so whatever deletes a user calls it. No route deletes users today.

### Your pages

| Method | Endpoint | Purpose |
|--------|----------|---------|
| `GET` | `/api/my-pages` | Your own landing and kennel list: `{ok, landing, list}` — kennel ids, `null` where the default shows |
| `PUT` | `/api/my-pages` | Set them `{landing?, list?}` — a kennel id or version GUID (the kennel id is stored), `null` or `""` resets; only the keys you send change. `400 kennel_has_no_dogs\|invalid_request`, `403 no_identity` (super-user without user), `404 kennel_not_found` (missing and not visible to you answer the same), `503 my_pages_unavailable`. With the browser session only from SlopDogs pages (`403 cross_origin_refused`, the rule of `/auth/tokens`); bearer tokens and local mode as for `/api/keys` |

Login required, `Cache-Control: no-store`. Any kennel you can see qualifies — yours, shared with you or public — as long as it has a dog. One row per user and page in the store table `UserPage` (user id without a foreign key, like the favourites); deleting a kennel drops the rows that point to it. Signed in with a page set, `/` and `/kennels` redirect you to `/k/<id>` (see [Landing](#landing)). MCP: `get_my_pages`, `set_my_pages`; in the app the profile tab of `/account`.

### Public

| Method | Endpoint | Purpose |
|--------|----------|---------|
| `GET/POST` | `/k/:id` | Run Kennel, return lead dog's yield |

### Meta

| Method | Endpoint | Purpose |
|--------|----------|---------|
| `GET` | `/api/readme` | Project README as rendered HTML |
| `GET` | `/api/health` | Liveness and the running version, public, `Cache-Control: no-store`, no database: `{ok, name, version, commit, core, typedefs, dogs: {packages, versions}, stage, mode, uptimeSec, funktionen: {dateien}}` — `funktionen.dateien` is true only when the app config loads the Drive base dog (the UI shows the Files tab only then); `commit` is the short SHA (`RENDER_GIT_COMMIT`, else written to `dist/build-info.json` at build, else null), `dogs` counts the loaded dog and pact packages per version, `mode` is `local`, `dev` or `deployed`. `stoerungen` appears only when something is wrong: `systemKennelFremd` (see files) and `pluginAusgefallen` — plugins a base dog of the config brings that were not registered (package not resolvable, wrong form, name taken, duplicate, `erzeuge()` failed). The start log always has one line `[plugins] registriert: … | Schluessel nur fuer ihr Paket: … | ausgefallen: …` (a warning when something failed), and a warning per failed plugin with its reason. No users, memory or addresses (those stay in the MCP tool `health_check`, which carries the same `version` block) |
| `GET` | `/api/landing` | The landing's two rankings `{generatedAt, windowDays, topByCalls30d, topByRating}` plus `provenDogs` (dogs with the proven badge, by score) — only what an anonymous visitor may run; `?limit=` (default 10, max 50); 60 s memo, `ETag` |

Calls: every kennel run is counted once, per day (UTC) and source; `stats.calls.ranked`/`ranked30d` count only real use (`/k/:id`, `/api/kennels/:id/execute`, MCP `execute_kennel`), `leadFailed` the runs whose lead errored (`leadFailed30d` in the last 30 days); a dog run fails when it ends in error, timeout or oom (`stats.calls.failures`, `failures30d`). Usage filter (`?usage=`, MCP `list_kennels`/`list_nodes` `usage`), applied after the rights filter and combinable with `q`/`search` and `sort`: `top` = called at least once, most calls first unless `sort` is given; `never_used` = 0 calls; `never_worked` = called, every run failed; `failing` = a failed run in the last 30 days; `dormant` = called before, 0 calls in the last 30 days. Counts live in memory and are flushed every `KENNEL_CALL_FLUSH_MS` (30 s) in one transaction. Stars: 1-5 per user and kennel; `score` is a Bayes average `(5·m + sum) / (5 + count)` with `m` the mean over all ratings — it ranks; `avg` is the raw mean. Favourites: one per user and kennel lineage (table `KennelFavorite`, user id without a foreign key like the ratings), only for kennels, never for dogs; `?favorites=1` keeps yours after the rights filter, before search, sort and paging; deleting a kennel drops its favourites. In super-user mode (no `MCP_AUTH_REQUIRED`) there is no user, so favourites answer 403 `no_identity`.

---

## Landing

`/` is a kennel: the lead output of one of the kennels listed in `LANDING_KENNEL_IDS` (comma-separated), or, behind them, of the seeded `slopdogs-landing` — one content dog, the Mixtape skin and a lead, no look switcher. The same page is reachable as a kennel at `/k/slopdogs-landing`.

- **Rotation:** each visit picks one listed kennel uniformly at random; `?landing=<id>` forces one **from the list** (other ids are ignored). A listed kennel that is missing, not public, throws or yields no HTML is skipped for the memo window. `slopdogs-landing` takes over when the list is empty or none of the listed kennels runs. The old single `LANDING_KENNEL_ID` is still read as a one-entry alias (with a log line).
- **Your own pages:** signed in, a user can make any kennel they can see their own landing and their own kennel list (`/account`, profile tab; `PUT /api/my-pages`; MCP `set_my_pages`). `/` and `/kennels` then answer them with `302` to `/k/<id>`, the query rides along; the page runs there like any kennel page. Before every redirect the server checks again, without a run: kennel there, visible to the user, with a dog — otherwise the default page shows, silently. `?landing=<id>` from the rotation still wins. Signed out, or signed in without a setting, everyone sees the default. In local mode the one local user is everyone on the network, so the setting holds for every device there; in super-user mode (no `MCP_AUTH_REQUIRED`) there is no user and no own page.
- **Locked while listed:** every kennel in `LANDING_KENNEL_IDS` is read-only for everyone — owner and super-user included — as long as it is listed: `myRights {edit: false, own: false, locked: 'landing'}`; `PUT`, rename, `DELETE`, `/acl`, `/freeze`, `/unfreeze` and the MCP mutations answer `403 {"error":"locked_landing"}`. Runs, stars, reading and copying keep working. `slopdogs-landing` is only locked when it is listed itself.
- **Source:** `seed-data/kennels/slopdogs-landing/` (content, skin C, lead) — seeded at boot when the kennel is missing (public, no owner — the system's, only maintainers change it). The seed never overwrites: changes in the repo reach an existing instance only after a maintainer deletes the kennel and the server restarts, or with a **reseed start** — `npm run start:local:reseed` / `npm run dev:reseed` (every time), deployed `SLOPDOGS_RESEED=<marker>` (any text, e.g. a date; applied once per new marker, the last one is kept in the database, so a forgotten variable does not wipe live changes on each restart). A reseed takes the maintainer's delete path for `slopdogs-landing` and `slopdogs-kennels` (unused dogs go, dogs used elsewhere stay) and seeds both fresh; the log says `[seed] reseed <marker>: landing 3 Dogs geloescht, 0 behalten; kennels …`. The former skins a, b and d are archived under `docs/slopdogs/landing/archive/`.
- **Version:** the footer shows `v<version> · core <core> · <commit>` from `GET /api/health`; when the request fails, the line stays empty. `/kennels` (the kennel and the Angular list) shows the same line under the list.
- **No run per visit:** `GET /` serves the lead output from an HTML memo per kennel (`LANDING_HTML_MEMO_MS`, default 300000). When the window is over, the visitor gets the remembered page at once and the kennel runs again in the background. The run counts with source `landing` — in `total`, never in `ranked`/`ranked30d`. `HEAD /` never runs the kennel.
- **Fallback:** if the kennel is missing or its run fails, `/` serves `public/landing/index.html` — the Mixtape page rendered from the same sources at build time (`node scripts/build-landing.cjs`, part of `npm run build`). The page is never empty, not even on a cold start.
- **Host:** the page shows `‹host›` where the address goes; `/` puts in the host of `MCP_BASE_URL` (else the request's host), the page script does the same from `location` on any other address.
- **Headers:** `Content-Type: text/html; charset=utf-8`, `Cache-Control: public, max-age=300` (`no-cache` while more than one kennel rotates), `X-Landing-Source: kennel|fallback`, `X-Landing-Kennel: <id>`, no cookie. `/` and `/kennels` always send `Vary: Cookie`; every answer to a signed-in visitor — the redirect to an own page or the default page — goes out with `Cache-Control: private, no-cache`. Like every text response, the page goes out brotli- or gzip-compressed when the client accepts it (`HTTP_COMPRESSION=0` turns that off). `/robots.txt` lives in `public/landing/`.
- **Fonts:** self-hosted Latin subsets under `/static/landing/*.woff2` (OFL, `public/landing/OFL.txt`); no font CDN.

"Already out there" loads `GET /api/landing?limit=6` — the page's one data request, next to `GET /api/health` for the footer line — and renders `topByCalls30d`, `topByRating` and `provenDogs` (links: kennel `url`, dogs to `/kennels?q=<name>`; numbers en-US, `ranked30d` shown, total in the tooltip, no stars when `avg` is null). States on `#sd-live[data-state]`:

| State | When | Page |
|---|---|---|
| `loading` | fetch running, under 2.5 s | placeholder cards, no numbers |
| `waking` | over 2.5 s without an answer | cold-start note (`aria-live="polite"`), fetch goes on |
| `data` | 200, at least one list filled | the lists; an empty list shows its own line |
| `empty` | 200, all lists empty | one honest line, no numbers |
| `error` | 4xx, or network/5xx after 150 s (backoff 2 s, 5 s, 10 s, then every 15 s) | message and an "Again" button |

---

## Startup tests

`npm run test:startup` boots the server without `listen()` (own SQLite files `test-startup*.db` next to the schemas, created fresh each run; `.env` is not read), runs the boot guard (`assertSlimRegistryCoversKennelDbRefs`), rebuilds the reference index, runs the suite and exits with **1 on any failure**, 0 otherwise. CI runs it after `npm test` (`.github/workflows/ci.yml`).

The suite ([`StartupTest.runAllTests`](StartupTest.ts)) has two blocks:

| Block | Tests | Detects |
|------|-------|---------|
| Minimum set (`StartupTest.ts`) | `testBaseDogsAvailability`, `testRouteTableMatchesExpressStack`, `testRunnerSeesOutputNotCode`, `testLeadFailureIsNot200`, `testPrivateKennelHiddenFromAnon`, `testRightsMatrix` | a broken boot, a broken kennel run, a broken access check |
| Package candidates ([`test/startup/packageCandidates.ts`](test/startup/packageCandidates.ts)) | core mechanics (Pact, MimicDog, `fillKennel`, `runSeason`, lobby, auto BodyRetriever) and two dog tests | move to `slopdogs-core` / `slopdogs-base-dogs` as package tests (PLAN-DOG-PAKETE P4) |

The running dev server still runs the same suite after the reference index rebuild (`RUN_STARTUP_TESTS`: default on in development, off elsewhere; `1` forces it, `0` disables it). It writes test rows with their own IDs into the configured database and removes them afterwards.

## Tech Stack

| Layer | Tech |
|-------|------|
| Backend | Express.js, TypeScript, Node.js VM |
| Databases | **Four** physically-separate Prisma schemas, each with its own `*_DATABASE_URL`: `DATABASE_URL` (kennels + nodes), `CACHE_DATABASE_URL` (run-cache), `JSON_STORAGE_DATABASE_URL` (fachliche JSON-Ablage), `AUTH_DATABASE_URL` (User, OAuthClient, AccessToken, RefreshToken, AuthorizationCode). SQLite for local dev; PostgreSQL for **integration** and production. |
| Auth | Google SSO via `openid-client`, OAuth 2.1 AS via `jose` (HS256 JWTs), browser session via `express-session` |
| Frontend | Angular 21, Monaco Editor, vis-network |
| Core | `@martinschmieschek/slopdogs-core` (with `/runtime` and `/swaggrid`) from [slopdogs-core](https://github.com/MartinSchmieschek/slopdogs-core); BaseDogs from [slopdogs-base-dogs](https://github.com/MartinSchmieschek/slopdogs-base-dogs) — see [Core and Dog packages](#core-and-dog-packages) |

---

## Getting Started

Copy [`.env.example`](.env.example) to `.env` and fill in secrets (API keys, Hue bridge user, and so on) on your machine. Never commit `.env`. The file is grouped (required / operations and limits / features / integrations / development / internal) and names for every variable its purpose, default, phase and what happens without it; the same list lives in code (`server-app/startupEnvCheck.ts`), and the server prints one `[env] missing …` line per missing required variable at start (stricter for `NODE_ENV=integration|production`).

```bash
npm install
npm run dev
```

Backend wakes on `:3000`, UI (dev) on `:4300`. Open the UI. The lodge is warm.

### App routes

The Angular app (`SPA_ROUTES` in `api/routes/routeTable.ts`; Express serves `index.html` for each):

| Route | Screen |
|---|---|
| `/kennels` | Kennel list (side A): `?q=`, `?sort=`, `?dir=`, `?mine=1`, `?favorites=1`, `?projekt=`, `?new=1`. A row's project label filters the list by it; the project chip in the toolbar removes the filter. A click anywhere on a row opens the public page `/k/:id` (with its default query) in a new tab; the flag marks a favourite (signed in; anonymous visitors are sent to the login); `⋯` → Edit opens the kennel page. Signed in with your own list set, the server sends `/kennels` to `/k/<id>` instead |
| `/kennels/:id` | Kennel page: canvas, inspector (`?panel=brief\|versions\|rating\|stats`), run |
| `/kennels/:id/edit` | The same page with the settings drawer open — name, access, freeze, dog order, defaults (there is no separate edit page) |
| `/dogs` | Dog browser (side B): `?q=&sort=&group=&pack=&owner=`; `?dog=<lineageId>` opens the preview — a dog is never a page of its own |
| `/account` | Profile, personal tokens, keys: `?tab=profile\|tokens\|keys`. The profile tab carries *Your pages*: a kennel id each for your own landing (`/`) and kennel list (`/kennels`), suggestions from your kennels, save and reset to default |
| `/login` | One button, one verse: `?returnTo=` (a path on this site) |

Keys in the app: `?` shows them all; `/` search; `Esc` closes the top panel; on the kennel page `Ctrl/⌘+Enter` runs and `Ctrl/⌘+S` saves the open editor. Leaving with unsaved changes asks first.

### Default Kennel seed: server run and UI

**Server-side:** On every startup, `main.ts` calls **`runSeeds()`** ([`seed.ts`](seed.ts)) against the Prisma store. If the database is still empty of those rows, the seed creates **`seed-serialized-1-v1`** (the LayoutInput Mimic) and a **`KennelConfig`** with id **`default-kennel`** — see `dogIds` there (serialized dog first as **lead**, then all registered BaseDogs). Nothing special-cases that Kennel at runtime: **`GET /api/kennels/default-kennel/run`** (waves + config), **`GET /k/default-kennel`** (public **lead** yield only), and **`POST /k/default-kennel`** with a body all go through the same **`KennelRunHandler` → `KennelRun`** path as any other Kennel (load config from DB → fill kennel → run waves).

**UI:** With **`npm run dev`**, the Angular app is proxied to the API. Open **`http://localhost:4300`**, choose **Default Kennel** from the list, or go straight to **`http://localhost:4300/kennels/default-kennel`**. The kennel page loads that Kennel run (canvas + inspector); **⏵ Run** re-runs it. **Open /k/default-kennel** opens the raw public response in a new tab so you can compare browser vs UI.

### Kennel list copy and paste

On the **Kennel list** (`http://localhost:4300/kennels`):

| Action | Where | What it does |
|--------|--------|----------------|
| **Paste / import** | **Import** button in the toolbar | Reads the system clipboard. If the text is valid Kennel bundle JSON (same shape as `GET /api/kennels/:id/export`), calls **`POST /api/kennels/import`** and reloads the list. |
| **Copy / export** | **Export** in a Kennel row's `⋯` menu | Fetches the bundle via **`GET /api/kennels/:id/export`** and copies pretty-printed JSON to the clipboard (falls back to a file download if the clipboard is unavailable). |

Use this to move Kennels between environments, share bundles in chat or tickets, or round-trip with `curl` / file saves without retyping IDs.

Manual seed (e.g. after resetting the DB): `npx prisma db seed` (same [`seed.ts`](seed.ts); set `DATABASE_URL` like for `prisma:sync`).

Backend only:

```bash
npm run prisma:sync
npm start
```

### Build & emit -- where the .js lands

The root `tsconfig.json` is **typecheck-only** (`noEmit: true`). It exists for editor IntelliSense, `tsc --noEmit`, and ts-node. **It must never emit** -- a stray `npx tsc` at the repo root would otherwise drop `.js` next to every `.ts`, and ts-node / Node module resolution prefers those `.js` over the actual source. You then debug ghosts.

The real build runs through dedicated configs that write into `dist/` only:

| Script | Config | Output |
|--------|--------|--------|
| `npm run build` | root [`tsconfig.emit.json`](tsconfig.emit.json) (= `tsconfig.build.json` without the startup-test runner) | `./dist` (main.ts + api/services/store/mcp) |

If you ever see a `.js` file inside `api/`, `mcp/`, `services/`, or `store/` -- delete it. `.gitignore` blocks them from being committed; the root `noEmit: true` prevents new ones from being created. Build output lives in `dist/` only; core and the Dog packages arrive built (see [Core and Dog packages](#core-and-dog-packages)).

### Integration mode (pre-release staging)

**Integration mode** (`NODE_ENV=integration`) is a **staging profile** added for the stretch between local dev and a full production deploy: exercise the app against **external databases** (PostgreSQL for the main store and the HTTP cache — see [`.env.integration.example`](.env.integration.example)) and run with the **built Angular UI only** (no `ng serve`; Express serves `ui-app/dist/.../browser` from the same port as the API).

Typical flow: configure `.env.integration` with your hosted URLs, run `npm run prisma:sync:integration` to align schemas, build the backend with **`npm run build:prod`**, the frontend with **`npm run ui:build:integration`** (injects `PUBLIC_API_BASE_URL` using `NODE_ENV=integration`), then start locally with **`npm run start:integration`** (runs `main.ts` via ts-node). On a host that serves **compiled** output only (e.g. **Render**), use **Build Command** **`npm run render:integration:build`** (runs `npm ci`, then `build:prod`, then `ui:build:integration`) and **Start Command** **`npm run start:integration:dist`** — it runs `dist/main.js` with `NODE_ENV=integration`. Use this as a **pre-release** checkpoint before going fully online.

**Production** and **integration** load the **default app config** (`config/default.config.ts`) with the reduced Base-Dog list (`config/dogs/deployDogs.ts`); **`NODE_ENV=development`** and the local mode on the Pi (`SLOPDOGS_MODE=local`) load `config/local.config.ts` with the full set (`config/dogs/allDogs.ts`). `SLOPDOGS_CONFIG=<path>` loads another config — it also decides the data access and the cache store (`ICacheStore`; default: last calls in memory, behind them the cache database). `jsonAblage` in the config sets where `jsonStore` and plugin data live (default: table `JsonEntry` on `JSON_STORAGE_DATABASE_URL`); `pluginAblage` gives single plugin packages a storage of their own (default: projects and workers in the table `ProjektEintrag` of the main database). Both take any class that implements `IJsonAblage` (`config/json/IJsonAblage.ts`), for another Prisma table `PrismaJsonAblage` is enough. A new storage starts empty — copy the data first. `test/hilfen/jsonAblageVertrag.ts` checks whether your class keeps the contract, locks included. On slim profiles, startup **fails fast** if any **latest** Kennel row in the DB references a `base:…` dog that is not registered — so RAM stays minimal without silently breaking existing kennels. After adding seed kennels that reference new `BASE_DOG_PREFIX + '…'` names, extend that slim registry (or keep **`npm run check:integration-dogs`** green — it scans `seed-data/**/*.ts` against `SLIM_DEPLOY_BASE_DOG_NAMES`).

### Quick Hunt

```bash
# Forge a Kennel
curl -X POST http://localhost:3000/api/kennels \
  -H "Content-Type: application/json" \
  -d '{"id": "my-kennel", "name": "First Hunt", "dogIds": ["base:RandomRecipesRetriever"]}'

# Unleash it
curl http://localhost:3000/k/my-kennel
```

Or skip the terminal -- the [UI](ui-app/README.md) does all of this with a few clicks.

---

## SlopDogs auf dem Pi

Local mode (`SLOPDOGS_MODE=local`, always together with `NODE_ENV=production`) runs SlopDogs on a Raspberry Pi in your home network, like a Hue bridge: no login, no PAT, no OAuth. Every device in the LAN uses the UI and MCP; all of them share one built-in user (`local`), so a key stored in the key store is usable by everyone on the network. Login routes are not mounted, and MCP needs no token. The full Base-Dog registry is loaded, including `dogs-hue`.

**The risk you accept.** Dog code is not securely sandboxed. Without auth, **every device on your Wi-Fi — guests, a compromised IoT gadget — can run code on the Pi.** Never expose it to the internet. That includes every forwarder that replaces the client address, because then an internet client looks like a LAN client and passes the boundary below: no router port forwarding to a container, no `ssh -R`, no `socat`/`netsh portproxy`, no frp/rathole or other TCP tunnels, no tunnel services (ngrok, cloudflared, Tailscale Funnel), no reverse proxy, no `docker run -p` (the Docker proxy replaces the source with the gateway address). HTTP tunnels and proxies are refused by their headers; TCP forwarders cannot be detected. Inside a container the start aborts (exit 79) unless `SLOPDOGS_LOCAL_ALLOW_CONTAINER=1` is set, which logs a warning on every start.

**Network boundary** (instead of auth):
- Only clients whose *socket* address is private or loopback (10/8, 172.16/12, 192.168/16, 169.254/16, 127/8, ::1, fc00::/7, fe80::/10, plus global IPv6 inside the on-link prefix of the Pi's own interfaces) get in; `X-Forwarded-For` is ignored, `trust proxy` is off. Local mode listens dual-stack (`::`), falling back to `0.0.0.0` without IPv6.
- The `Host` header must be on an allowlist — the Pi's hostname, `<hostname>.local`, its interface IPs, `localhost`, `127.0.0.1`, `[::1]`, each with `PORT`; extend it with `LOCAL_ALLOWED_HOSTS` (`name` or `name:port`, comma-separated). This stops DNS rebinding: a foreign web page open in a LAN browser cannot reach the Pi through a DNS name it controls.
- Writes and WebSocket upgrades also check `Origin` against the same list; CORS answers only those origins. Requests carrying proxy/tunnel headers (`X-Forwarded-*`, `Forwarded`, `Via`, `CF-*`, `Tailscale-*`, …) are refused.
- Browser fetch metadata: `/api`, `/mcp`, `/actions`, `/save`, `/k/…` and `/auth` accept only same-origin requests — no cross-site or same-site request, not even a link click, starts a kennel or reads data. UI pages accept a cross-site request only as a visible top-level navigation (`Sec-Fetch-Dest: document`), never in an iframe, object, embed, image or fetch. Every response carries `Content-Security-Policy: frame-ancestors 'self'` and `X-Frame-Options: SAMEORIGIN` (also in dev). Consequence: a `/k/<name>` link opened from another website shows 403; typed, bookmarked or opened from a native app it works.
- **Remaining gap:** browsers that send no `Sec-Fetch-*` headers (very old ones) are judged by Host and Origin alone — there a foreign page can still trigger a GET run (`<img src="http://<pi>/k/…">`) without seeing the result. Writes stay blocked by the Origin check.
- Start aborts with **exit 79** on a public `PUBLIC_API_BASE_URL`, `MCP_BASE_URL` or `LOCAL_ALLOWED_HOSTS` entry (allowed: loopback, private IPs, `localhost`, `*.local`, dot-less hostnames, `*.home.arpa`), `TRUST_PROXY_HOPS` > 0, `MCP_AUTH_REQUIRED=true`, `RENDER` set, or inside a container (see above).

**Dogs and the home network.** User code (SerializedDogs) stays blocked from private networks. Only Base-Dogs from packages reach the LAN, e.g. `dogs-hue` with `HUE_BRIDGE_HOST` / `HUE_BRIDGE_USER`.

**Requirements.** Pi 4 or 5 with 64-bit Raspberry Pi OS (arm64). Node from [`.nvmrc`](.nvmrc) (22.16.0), installed system-wide — the unit expects `/usr/local/bin/node`. Prisma (5.22.0) runs `prisma generate` on the Pi itself (inside `build:local`); the default `binaryTargets = native` picks the arm64 engine there, so the schemas stay unchanged. Only if you build for the Pi on another machine, add `binaryTargets = ["native", "linux-arm64-openssl-3.0.x"]` to the generators yourself — not in the repo, because every extra engine would also be downloaded on each generate on dev machines and Render.

**Two users.** Dog code can break out of its sandbox, so the service must not be able to change its own code or anything the update runs. `slopdogs-deploy` owns `/opt/slopdogs` and runs `git pull` / `npm ci` / `build:local` with its own HOME. `slopdogs` runs the service: it reads `/opt/slopdogs` only and writes only `/var/lib/slopdogs` (SQLite files, `secrets/`). Its HOME `/var/lib/slopdogs` is never read by an update, so a planted `~/.npmrc` or `~/.gitconfig` there only acts inside the sandboxed unit.

**Install** (as root/sudo):

```bash
# Node 22.16.0 (official arm64 build)
curl -fsSLO https://nodejs.org/dist/v22.16.0/node-v22.16.0-linux-arm64.tar.xz
tar -xJf node-v22.16.0-linux-arm64.tar.xz -C /usr/local --strip-components=1

useradd --system --create-home --home-dir /home/slopdogs-deploy --shell /bin/bash slopdogs-deploy
useradd --system --home-dir /var/lib/slopdogs --no-create-home --shell /usr/sbin/nologin slopdogs
install -d -o slopdogs-deploy -g slopdogs-deploy -m 0755 /opt/slopdogs
sudo -u slopdogs-deploy -H git clone <repo-url> /opt/slopdogs
cd /opt/slopdogs
sudo -u slopdogs-deploy -H cp .env.local.example .env.local   # before npm ci: postinstall needs the DB variables
sudo -u slopdogs-deploy -H npm ci
sudo -u slopdogs-deploy -H npm run build:local                # server, packages, UI, Prisma clients — no database
cp deploy/pi/slopdogs.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now slopdogs     # creates /var/lib/slopdogs, syncs the tables, starts
journalctl -u slopdogs -f
```

`build:local` builds the server (and the packages if stale), the precompiled TypeDefs (`dist/type-defs.json`), the UI (`ui-app/dist`) and the four Prisma clients matching the URLs in `.env.local` — it never touches a database. The tables are synced by the service itself before each start (`ExecStartPre`: `prisma db push --skip-generate`); `npm run start:local` does the same on a dev machine. The unit does not restart on exit 78/79 (configuration errors). Note: `scripts/load-env.cjs` loads the `.env*` files in `/opt/slopdogs` with priority over the unit's `Environment=` lines. Build time and the unit's hardening are unmeasured on the Pi.

**Use it.** Open `http://<hostname>.local:3000` from any device in the LAN. Add it to an AI in the LAN, no token:

```bash
claude mcp add --transport http slopdogs http://<hostname>.local:3000/mcp
```

Reaching the Pi under another name (router DNS, `*.home.arpa`, another port) needs that name in `LOCAL_ALLOWED_HOSTS`.

**Keys.** `scripts/local-secrets.cjs` creates `SESSION_SECRET` and `KEYSTORE_MASTER_KEY_V1` on first start (32 random bytes each) in `LOCAL_SECRETS_FILE` — the unit sets `/var/lib/slopdogs/secrets/local-secrets.env`, elsewhere the default is `~/.slopdogs/local-secrets.env` (directory 0700, file 0600, looser permissions are tightened). Values already in the environment win; creation is exclusive (lock file), so two starts never end up with two master keys. A path inside the repo aborts with exit 79, and so does a *new* master key when the auth database already holds stored keys (they would become unreadable — restore the old file instead). The master key lives on the same device as the encrypted key-store rows: that protects a leaked database or backup, not someone with file access on the Pi — so back up the `*.db` files without `secrets/`.

**Update.**

```bash
systemctl stop slopdogs
mkdir -p /root/slopdogs-backup && cp -a /var/lib/slopdogs/*.db /root/slopdogs-backup/   # prisma db push runs with --accept-data-loss
cd /opt/slopdogs && sudo -u slopdogs-deploy -H git pull && sudo -u slopdogs-deploy -H npm ci && sudo -u slopdogs-deploy -H npm run build:local
systemctl start slopdogs
```

**Memory.** The code defaults assume a 512 MB container: memory guard on outside development, `MEMORY_LIMIT_MB=512`, soft limit 85 %, `DOG_WORKER_GLOBAL_LIMIT=2`. [`.env.local.example`](.env.local.example) lists higher values for a 4 GB Pi as commented suggestions — **unmeasured on the Pi**; `NODE_OPTIONS` and `MemoryMax=` belong in the unit, not in `.env.local`.

---

## Core and Dog packages

This repository holds the server and the UI only. The engine and the BaseDogs live in two repositories of their own:

- [**slopdogs-core**](https://github.com/MartinSchmieschek/slopdogs-core) — `@martinschmieschek/slopdogs-core` (Dog, Kennel, waves, Pacts, cache, lobbies; `/runtime`: sandbox, gate, kennel run; `/swaggrid`: OpenAPI generation) and the type tool `@martinschmieschek/slopdogs-typedefs`. One tag `v<version>` for both.
- [**slopdogs-base-dogs**](https://github.com/MartinSchmieschek/slopdogs-base-dogs) — one package per BaseDog domain (`dogs-*`, plus `geo-pact` and `dogs-demo`), one tag `<package>@<version>` each.

**How they get here.** `package.json` pins every package exactly: core, typedefs and the Dog packages by release tarball (`…/releases/download/<tag>/<file>.tgz`), built by the release run of each repo. Installing core from its Git tag (`git+https://github.com/MartinSchmieschek/slopdogs-core.git#v<version>`, builds via `prepare`) still works, but the server does not need it — no `git` in the build image, an https URL with integrity in the lockfile. Both repositories are public — no registry, no `.npmrc`, no token. The packages arrive built (`dist/` with `type-defs.json` and `surface.json`), so `npm ci` compiles none of them, and `npm run build:prod` merges their `type-defs.json` into `dist/type-defs.json`.

**New releases.** `npm run update:dogs` looks up the newest stable tags (`git ls-remote`), raises the pins in `package.json` and refreshes the lockfile (`npm install`). `npm run update:dogs -- --dry-run` only lists what would change; `-- --no-install` writes `package.json` without installing.

**Changing core or a Dog** happens in its repository and ships as a release there (changeset, tag, release workflow — see its README); afterwards `npm run update:dogs` here. A new BaseDog package is created in slopdogs-base-dogs the same way; once released, add its pin to `package.json` here, register its classes and Pacts in [`config/dogs/allDogs.ts`](config/dogs/allDogs.ts) (and in [`deployDogs.ts`](config/dogs/deployDogs.ts) if production and integration need it), and optionally seed a Kennel in `seed.ts`.

**One copy of core, `geo-pact` and `dogs-demo` (F1).** Parents are matched by class identity (`instanceof`), and core keeps singletons (slot gate, capability registry): a second copy matches no parent and doubles the slot cap without a word. The Dog packages declare these as `peerDependencies`, so they resolve to the server's copy. `npm ls @martinschmieschek/slopdogs-core` must list one version, deduped everywhere else.

### Working on a Dog package

To try a change before releasing it:

```bash
# in slopdogs-base-dogs: build, then pack the changed package
npm ci
npm pack --workspace packages/dogs-weather --pack-destination ../tarballs

# in this repository: install the tarball over the pinned version, then build as usual
npm install --no-save ../tarballs/martinschmieschek-slopdogs-dogs-weather-<version>.tgz
npm run build:prod          # merges the package's dist/type-defs.json
```

- Repeat both steps after each change; the server loads the package's `dist/`, not its sources.
- A tarball is installed like a release: its peers resolve to the server's core. `npm link` saves the repacking, but the linked folder resolves its peers from *its own* repository (`slopdogs-base-dogs/node_modules/@martinschmieschek/slopdogs-core` becomes a second copy). Link only together with core, and check before starting that `node -p "require.resolve('@martinschmieschek/slopdogs-core', { paths: [require('fs').realpathSync('node_modules/@martinschmieschek/slopdogs-dogs-weather')] })"` prints a path in this repository's `node_modules`.
- `npm unlink` and `npm ci` return to the pinned versions.

---

## Development

### Startup Tests

The app runs a test suite on every boot -- store ops, controller CRUD, BaseDog availability, TypeDefBuilder, SerializedDog execution. All must pass before the server starts listening. *Ris* -- in luminous space blackened stars; they gaze, accuse, deny.

### Seeds

See [Default Kennel seed](#default-kennel-seed-server-run-and-ui) under *Getting Started*. Example Kennels and SerializedDogs are inserted when the DB has no matching seed rows yet. Landing and kennel list back to the repo state: `npm run start:local:reseed`, `npm run dev:reseed`, or `SLOPDOGS_RESEED=<marker>` deployed (see [Landing](#landing)).

### Project Structure

```
main.ts                       Entry point, dog registration, pact registration
seed.ts                       Database seeds (dogs + kennels)
api/
  Controller.ts               Generic CRUD controller with versioning
  KennelController.ts         Kennel-specific controller
  AbstractController.ts       Base class for all controllers
  routes/
    ConfigRouteHandler.ts     REST routes + /save endpoint
    KennelRunHandler.ts       Run/execute/public endpoints
    KennelBundleHandler.ts    Export/import Kennel bundles
    KennelSwaggerHandler.ts   Swagger/OpenAPI spec generation
  utils/
    versioning.ts             Version ID extraction and generation
store/
  IStore.ts                   Store interface
  PrismaStore.ts              Prisma/SQLite implementation
  prisma/schema.prisma        Database schema
services/
  WavesConverter.ts           Converts execution results to Wave format
  TypeDefBuilder.ts           Generates TypeScript definitions for VM context
  CompilerCache.ts            Caches compiled TypeScript
  swaggridAdapter.ts          Maps Kennel runs to @martinschmieschek/slopdogs-core/swaggrid
  CacheHandler.ts             KV cache with TTL and in-flight deduplication
  AreaCacheStrategy.ts        Geographic area cache (Haversine containment)
config/                       App config as code: data access, cache store (ICacheStore), JSON storage (IJsonAblage), base dog lists (dogs/)
ui-app/                       Angular frontend (see ui-app/README.md)
```

---

## License

[MIT](LICENSE) — Copyright (c) 2026 Martin.

> *Netra — Carrion hordes trill their profane accord with eldritch plans.*
> The hunt goes on in the repository.
