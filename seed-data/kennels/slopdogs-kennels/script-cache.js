// SlopDogs kennel list · script: cache. The last first page of each sort of the plain view (no search, no filter),
// remembered in localStorage (CFG.firstStore, version in the key; at most CFG.firstViews sorts, the newest first), so a
// repeat visit shows the page of its saved sort at once while /api/kennels is still on its way; the fresh page then
// settles over it. Only rows an anonymous visitor would get go in, and only as that visitor would
// see them: public, run-only, or an explicit community row (ownerId null and no visibility); a row without ownerId
// (the RUN view hides it) or with an unknown visibility is left out, because the server may count it as private.
// Run-only rows lose defaultQuery and dogIds (an anonymous visitor's RUN view has neither). Rights are an anonymous
// visitor's, no favorite, no owner, so the entry needs no user key. At most CFG.firstMaxChars per sort. Signing out forgets
// it with everything else this device knows about the account (K.forgetDevice: CFG.deviceStores, the same prefixes
// as the Angular UI and the kennel shell). Rows come from K.buildRow. Storage errors count as "nothing remembered".
function kennelsCache(K) {
    var S = K.S,
        CFG = K.CFG;
    function open(k) {
        if (!k) return false;
        if (k.visibility === 'public' || k.visibility === 'run-only') return true;
        var none = k.visibility === null || k.visibility === undefined || k.visibility === '';
        return none && 'ownerId' in k && k.ownerId === null;
    }
    function plain(k) {
        var r = k.myRights || {},
            st = k.stats || null,
            calls = st && st.calls,
            rt = st && st.rating,
            runOnly = k.visibility === 'run-only';
        return {
            id: k.id,
            lineageId: k.lineageId,
            name: k.name,
            emoji: k.emoji,
            description: k.description,
            projekt: k.projekt || null,
            visibility: k.visibility,
            frozen: !!k.frozen,
            defaultQuery: runOnly ? undefined : k.defaultQuery,
            myRights: {
                run: true,
                read: k.visibility !== 'run-only',
                edit: false,
                own: false,
                frozen: !!r.frozen,
                locked: r.locked || null,
            },
            dogIds:
                !runOnly && Array.isArray(k.dogIds)
                    ? k.dogIds.map(function () {
                          return 0;
                      })
                    : undefined,
            stats: st && {
                calls: calls && { ranked30d: calls.ranked30d, ranked: calls.ranked },
                rating: rt && { avg: rt.avg, count: rt.count },
            },
            updatedAt: k.updatedAt,
            createdAt: k.createdAt,
        };
    }
    /** The remembered pages, newest first: [{ view: 'name.asc', items: [...] }, ...]. */
    function pages() {
        try {
            var v = JSON.parse(localStorage.getItem(CFG.firstStore) || 'null');
            return v && Array.isArray(v.pages)
                ? v.pages.filter(function (p) {
                      return p && typeof p.view === 'string' && Array.isArray(p.items);
                  })
                : [];
        } catch {
            return [];
        }
    }
    function read(view) {
        var hit = pages().filter(function (p) {
            return p.view === view;
        })[0];
        return hit ? hit.items.slice(0, CFG.pageSize) : [];
    }
    /** Remembers a fresh first page of the plain view under its sort; the oldest sort beyond CFG.firstViews goes. */
    K.rememberFirst = function (page) {
        var view = K.viewKey(),
            entry = { view: view, items: page.filter(open).map(plain) },
            list = pages().filter(function (p) {
                return p.view !== view;
            });
        if (JSON.stringify(entry).length <= CFG.firstMaxChars) list.unshift(entry);
        list = list.slice(0, CFG.firstViews);
        try {
            localStorage.removeItem(CFG.firstStoreOld);
            if (list.length) localStorage.setItem(CFG.firstStore, JSON.stringify({ pages: list }));
            else localStorage.removeItem(CFG.firstStore);
        } catch {
            /* storage full or off: the next visit loads as a first one */
        }
    };
    /** Signing out: forgets what this device knows about the account (list storage and the kennel shell's permissions). */
    K.forgetDevice = function () {
        try {
            var gone = [];
            for (var i = 0; i < localStorage.length; i++) {
                var key = localStorage.key(i);
                if (
                    key &&
                    CFG.deviceStores.some(function (p) {
                        return key.indexOf(p) === 0;
                    })
                )
                    gone.push(key);
            }
            gone.forEach(function (key) {
                localStorage.removeItem(key);
            });
        } catch {
            /* nothing to forget */
        }
    };
    /**
     * Draws the remembered page of the current sort as stand-in rows (data-pre) for the plain view, once, after the first
     * paint (SlopdogsKennelsScriptEarly); sets S.pre and S.preView. The first screen at once (CFG.firstRows), the rest in
     * idle slots (K.later). Not once the fresh page or an error is there.
     */
    K.showFirst = function () {
        if (S.firstShown || S.items.length || S.error) return;
        S.firstShown = true;
        var list = K.$('#list'),
            items = K.standardView() ? read(K.viewKey()) : [];
        function add(from) {
            var end = Math.min(items.length, from + (from ? CFG.rowChunk : CFG.firstRows));
            for (var i = from; i < end; i++) {
                try {
                    var row = K.buildRow(items[i], i);
                    row.setAttribute('data-pre', '');
                    row.style.animation = 'none';
                    list.appendChild(row);
                } catch {
                    /* a broken entry is left out */
                }
            }
            if (end < items.length)
                K.later(function () {
                    if (S.pre && !S.items.length) add(end);
                });
        }
        add(0);
        S.pre = list.children.length > 0;
        S.preView = K.viewKey();
        if (!S.pre) return;
        if (K.render) K.render();
        else K.$('#skeleton').hidden = true;
    };
}
return String(kennelsCache);
