// SlopDogs kennel list · script: boot. Wires the search (debounced 250 ms; Esc clears, then closes), the phone sort
// select, the document click and key handlers (SlopdogsKennelsScriptEvents) and the paging sentinel (240 px ahead; it
// waits until the last row batch is drawn, then looks again); then reads the URL (the remembered first page comes from
// SlopdogsKennelsScriptEarly after the first frame) and asks the first page (with the session cookie, mine/favorites
// included). Its answer says who asks (`ich`: null, { id, name } or { lokal: true }) and fills the signed-in
// parts, ?new=1 opens the sheet, and /api/health writes the version line after the list. Signed in with an own list
// (account page), the same answer names it (`ichListe`) and the page moves there (/k/<id> with the same query) — the
// server sends this page to everybody alike and never redirects before it. Only when the list fails does the page ask
// /auth/me, so the account menu still shows. `ich` is never remembered (the remembered first page stays anonymous).
function kennelsBoot(K) {
    var S = K.S,
        CFG = K.CFG,
        $ = K.$,
        d = K.d;
    /** Signed in with an own list: replace this page by it, query and all — only at /kennels (an own list built from
     *  these dogs runs this script under /k/<id> and must not move itself again). */
    K.followOwnList = function (res) {
        if (location.pathname.replace(/\/+$/, '') !== '/kennels') return;
        if (!res || res.source !== 'user' || !res.active || typeof res.kennelId !== 'string' || !res.kennelId) return;
        location.replace('/k/' + encodeURIComponent(res.kennelId) + location.search);
    };
    var whenReady = null;
    function ready() {
        S.ready = true;
        var then = whenReady;
        whenReady = null;
        if (then) then();
    }
    /** The first list answer says who asks. True: the filter was the visitor's guess and must go again without it. */
    K.takeIch = function (res, p) {
        if (S.ready || !res) return false;
        if (!('ich' in res)) {
            // An older server without `ich`: /auth/me says who asks.
            K.ichFailed();
            return false;
        }
        var ich = res.ich;
        S.user = ich && ich.lokal ? { id: null, name: null } : ich || null;
        S.mode = ich && ich.lokal ? 'local' : null;
        S.ichListe = typeof res.ichListe === 'string' && res.ichListe ? res.ichListe : null;
        ready();
        return !S.user && !!(p.mine || p.favorites);
    };
    /** The list failed before anyone knew who asks: /auth/me fills the account parts instead. */
    K.ichFailed = function () {
        if (S.ready) return;
        K.API.me().then(
            function (res) {
                if (S.ready) return;
                S.user = res && res.authenticated ? res.user : null;
                S.mode = (res && res.mode) || null;
                ready();
            },
            function () {
                if (S.ready) return;
                S.user = null;
                ready();
            },
        );
    };
    K.boot = function () {
        var debounce = null,
            q = $('#q');
        q.addEventListener('input', function () {
            clearTimeout(debounce);
            debounce = setTimeout(function () {
                S.q = q.value.trim();
                K.reload();
            }, CFG.debounceMs);
        });
        q.addEventListener('keydown', function (ev) {
            if (ev.key !== 'Escape') return;
            ev.preventDefault();
            ev.stopPropagation();
            if (q.value) {
                q.value = '';
                S.q = '';
                K.reload();
            } else {
                K.closeSearch();
                q.blur();
            }
        });
        q.addEventListener('blur', function () {
            if (!q.value) K.closeSearch();
        });
        $('#sort-select').addEventListener('change', function (ev) {
            S.sort = ev.target.value;
            S.dir = K.defaultDir(S.sort);
            K.saveSort();
            K.reload();
        });
        d.addEventListener('click', K.onClick);
        d.addEventListener('keydown', K.onKey);
        if ('IntersectionObserver' in window) {
            var pager = new IntersectionObserver(
                function (e) {
                    if (e[0].isIntersecting && K.hasMore() && !S.loading && !S.more && !S.error && !K.rowsPending()) K.load(false);
                },
                { rootMargin: '240px' },
            );
            pager.observe($('#sentinel'));
            K.rowsDrawn = function () {
                pager.unobserve($('#sentinel'));
                pager.observe($('#sentinel'));
            };
        }
        var wantsNew = K.readUrl();
        S.loading = true;
        S.startedAt = Date.now();
        K.render();
        whenReady = function () {
            K.render();
            if (wantsNew) K.openCreate();
            if (S.user && S.ichListe) K.followOwnList({ source: 'user', active: true, kennelId: S.ichListe });
        };
        K.load(true).then(K.showVersion);
    };
}
return String(kennelsBoot);
