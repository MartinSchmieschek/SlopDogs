// SlopDogs kennel list · head start. A small script for <head>, run before the body is parsed. It reads the view as
// SlopdogsKennelsScriptState does (saved sort, then ?sort ?dir, ?q ?mine ?favorites) and starts GET /auth/me and
// the first page at once, under the exact paths SlopdogsKennelsScriptApi asks for, which takes each answer once
// (window.__kennelsEarly). mine/favorites wait for /auth/me, as before.
// Browser code only: the server just turns it into text.
function kennelsHeadStart(c) {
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
    var q = (u.get('q') || '').trim(),
        filtered = u.get('mine') === '1' || u.get('favorites') === '1';
    if (!window.fetch) return;
    var early = (window.__kennelsEarly = {}),
        init = { credentials: 'same-origin', headers: { Accept: 'application/json' } },
        list = new URLSearchParams({ limit: String(c.limit), offset: '0', sort: sort, dir: dir });
    if (q) list.set('q', q);
    function start(path) {
        early[path] = fetch(path, init);
        early[path].catch(function () {});
    }
    start(c.me);
    if (!filtered) start(c.api + '?' + list);
}
var CFG = SlopdogsKennelsConfig;
var args = JSON.stringify({
    store: CFG.sortStore,
    keys: CFG.sortKeys,
    limit: CFG.pageSize,
    api: CFG.api,
    me: CFG.me,
});
return '<script>(' + String(kennelsHeadStart) + ')(' + args.replace(/</g, '\\u003c') + ');</' + 'script>';
