// SlopDogs kennel list · script: cache. The last first page of the standard view, remembered in localStorage
// (CFG.firstStore, version in the key), so a repeat visit shows it at once while /api/kennels is still on its way;
// the fresh page then settles over it. Only rows an anonymous visitor would get go in, and only as that visitor would
// see them: public, run-only, or an explicit community row (ownerId null and no visibility); a row without ownerId
// (the RUN view hides it) or with an unknown visibility is left out, because the server may count it as private.
// Run-only rows lose defaultQuery and dogIds (an anonymous visitor's RUN view has neither). Rights are an anonymous
// visitor's, no favorite, no owner, so the entry needs no user key. At most CFG.firstMaxChars. Signing out forgets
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
    function read() {
        try {
            var v = JSON.parse(localStorage.getItem(CFG.firstStore) || 'null');
            return v && Array.isArray(v.items) ? v.items.slice(0, CFG.pageSize) : [];
        } catch {
            return [];
        }
    }
    /** Remembers a fresh first page of the standard view. */
    K.rememberFirst = function (page) {
        var text = JSON.stringify({
            items: page.filter(open).map(plain),
        });
        try {
            if (text.length > CFG.firstMaxChars) localStorage.removeItem(CFG.firstStore);
            else localStorage.setItem(CFG.firstStore, text);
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
     * Draws the remembered page as stand-in rows (data-pre) for the standard view, once, after the first paint
     * (SlopdogsKennelsScriptEarly); sets S.pre. Not once the fresh page or an error is there.
     */
    K.showFirst = function () {
        if (S.firstShown || S.items.length || S.error) return;
        S.firstShown = true;
        var list = K.$('#list'),
            items = K.standardView() ? read() : [];
        items.forEach(function (k, i) {
            try {
                var row = K.buildRow(k, i);
                row.setAttribute('data-pre', '');
                row.style.animation = 'none';
                list.appendChild(row);
            } catch {
                /* a broken entry is left out */
            }
        });
        S.pre = list.children.length > 0;
        if (!S.pre) return;
        if (K.render) K.render();
        else K.$('#skeleton').hidden = true;
    };
}
return String(kennelsCache);
