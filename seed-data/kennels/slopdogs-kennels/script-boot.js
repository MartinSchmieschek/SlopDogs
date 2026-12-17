// SlopDogs kennel list · script: boot. Wires the search (debounced 250 ms; Esc clears, then closes), the phone sort
// select, the document click and key handlers (SlopdogsKennelsScriptEvents) and the paging sentinel (240 px
// ahead); then reads the URL (the remembered first page comes from SlopdogsKennelsScriptEarly after the first
// frame) and asks /auth/me and the first page at once (the list call carries the session cookie; only mine/favorites wait for
// /auth/me). /auth/me then fills the signed-in parts, ?new=1 opens the sheet, and /api/health writes the version
// line after the list.
function kennelsBoot(K) {
    var S = K.S,
        CFG = K.CFG,
        $ = K.$,
        d = K.d;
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
            new IntersectionObserver(
                function (e) {
                    if (e[0].isIntersecting && K.hasMore() && !S.loading && !S.more && !S.error) K.load(false);
                },
                { rootMargin: '240px' },
            ).observe($('#sentinel'));
        }
        var wantsNew = K.readUrl();
        S.loading = true;
        S.startedAt = Date.now();
        K.render();
        var me = K.API.me().then(
            function (res) {
                S.user = res && res.authenticated ? res.user : null;
                S.mode = (res && res.mode) || null;
                S.ready = true;
            },
            function () {
                S.user = null;
                S.ready = true;
            },
        );
        var first = S.mine || S.fav ? me.then(K.load.bind(null, true)) : K.load(true);
        me.then(function () {
            K.render();
            if (wantsNew) K.openCreate();
        });
        first.then(K.showVersion);
    };
}
return String(kennelsBoot);
