// SlopDogs kennel list · head start. A small script for <head>, run before the body is parsed. It reads the view as
// SlopdogsKennelsScriptState does (saved sort, then ?sort ?dir, ?q ?mine ?favorites ?projekt) and starts the first page at once,
// under the exact path SlopdogsKennelsScriptApi asks for, which takes the answer once (window.__kennelsEarly). The page
// carries who asks (`ich`) and the own list (`ichListe`), so nothing waits for /auth/me: mine/favorites go out at once
// too (without a session the server answers them empty, and the page asks again without the filter).
// Browser code only: the server just turns it into text.
function kennelsHeadStart(c) {
    // Back/Forward-Cache: after sign-out, Back must not restore the list filled for the previous account (name, own
    // private kennels). A restored page loads again and asks who it is.
    if (window.addEventListener)
        window.addEventListener('pageshow', function (e) {
            if (e.persisted) location.reload();
        });
    var sort = 'name',
        dir = 'asc',
        u,
        saved;
    try {
        u = new URLSearchParams(location.search);
        saved = JSON.parse(localStorage.getItem(c.store) || 'null');
    } catch {
        return;
    }
    if (saved && c.keys.indexOf(saved.sortKey) >= 0) {
        sort = saved.sortKey;
        dir = saved.sortDir === 'desc' ? 'desc' : 'asc';
    }
    if (c.keys.indexOf(u.get('sort')) >= 0) sort = u.get('sort');
    if (u.get('dir') === 'asc' || u.get('dir') === 'desc') dir = u.get('dir');
    var q = (u.get('q') || '').trim();
    if (!window.fetch) return;
    var early = (window.__kennelsEarly = {}),
        init = { credentials: 'same-origin', headers: { Accept: 'application/json' } },
        list = new URLSearchParams({ limit: String(c.limit), offset: '0', sort: sort, dir: dir });
    if (q) list.set('q', q);
    if (u.get('mine') === '1') list.set('mine', '1');
    if (u.get('favorites') === '1') list.set('favorites', '1');
    var projekt = (u.get('projekt') || '').trim().toLowerCase();
    if (projekt) list.set('projekt', projekt);
    function start(path) {
        early[path] = fetch(path, init);
        early[path].catch(function () {});
    }
    start(c.api + '?' + list);
}
var CFG = SlopdogsKennelsConfig;
var args = JSON.stringify({
    store: CFG.sortStore,
    keys: CFG.sortKeys,
    limit: CFG.pageSize,
    api: CFG.api,
});
return '<script>(' + String(kennelsHeadStart) + ')(' + args.replace(/</g, '\\u003c') + ');</' + 'script>';
