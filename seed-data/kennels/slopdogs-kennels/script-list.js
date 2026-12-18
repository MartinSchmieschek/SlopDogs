// SlopDogs kennel list · script: list. Paging against GET /api/kennels (20 a page): a replacing load starts a new
// generation (the last request wins), a further page appends; duplicates drop out, an empty further page ends the
// list, an answer without `total` is the whole list. Counts for the kicker ("M yours" once everything is loaded).
// Remembered rows (data-pre, SlopdogsKennelsScriptCache) stand in for the plain view of their sort until its first
// page settles over them: no skeleton, no scroll jump, no row animation; any other view or sort drops them at once, and
// so does an error (no remembered row next to the error banner as if it were fresh). A fresh first page of the plain
// view is remembered under its sort for the next visit. The first answer also says who asks (K.takeIch, `ich`).
function kennelsList(K) {
    var S = K.S,
        CFG = K.CFG,
        COPY = K.COPY;
    K.hasMore = function () {
        return S.offset < S.total;
    };
    K.yoursCount = function () {
        if (!S.user || K.hasMore()) return 0;
        return S.items.filter(function (k) {
            return k.myRights && k.myRights.own;
        }).length;
    };
    K.load = function (replace) {
        var gen = replace ? ++S.gen : S.gen;
        if (replace && (!K.standardView() || S.preView !== K.viewKey())) S.pre = false;
        if (replace) {
            S.offset = 0;
            S.error = null;
            S.loading = true;
            S.startedAt = Date.now();
        } else S.more = true;
        K.render();
        var p = {
            limit: CFG.pageSize,
            offset: replace ? 0 : S.offset,
            q: S.q,
            sort: S.sort,
            dir: S.dir,
            // Before the first answer nobody knows who asks: the filter goes out, the answer says (K.takeIch).
            mine: S.mine && (!S.ready || !!S.user),
            favorites: S.fav && (!S.ready || !!S.user),
            projekt: S.projekt,
        };
        function current() {
            return gen === S.gen;
        }
        return K.API.list(p, current).then(
            function (res) {
                if (!current()) return;
                if (K.takeIch(res, p)) return K.load(true);
                var swap = replace && S.pre,
                    page = Array.isArray(res.data) ? res.data : [],
                    seen = {},
                    kept = (replace ? [] : S.items).filter(function (k) {
                        seen[k.id] = true;
                        return true;
                    });
                S.items = kept.concat(
                    page.filter(function (k) {
                        if (seen[k.id]) return false;
                        seen[k.id] = true;
                        return true;
                    }),
                );
                S.total = typeof res.total === 'number' ? res.total : S.items.length;
                S.offset = p.offset + page.length;
                if (!page.length) S.total = S.items.length;
                S.loading = false;
                S.more = false;
                S.pre = false;
                if (replace && K.standardView()) K.rememberFirst(page);
                if (replace && !swap) window.scrollTo(0, 0);
                K.render(replace, swap);
            },
            function (err) {
                if (!current()) return;
                K.ichFailed();
                S.loading = false;
                S.more = false;
                S.pre = false;
                S.error = K.t(COPY.error, { s: (err && err.status) || 'network' });
                K.render();
            },
        );
    };
}
return String(kennelsList);
