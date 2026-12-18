// SlopDogs kennel list · script: render. Draws the state: kicker and sort note, pressed chips, error banner, auth,
// skeleton and veil while the first page loads, the rows (a further page only appends, so focus and stagger
// stay), the empty state (SlopdogsKennelsScriptEmpty) and the status line (Load more, loading more, End of side A).
// While remembered rows stand in (S.pre, SlopdogsKennelsScriptCache) the list stays as it is and neither skeleton nor
// veil shows. The first page then settles over them: a row that already shows what the fresh one would stays, any
// other is replaced without its entry animation. Rows are drawn and settled in batches: the first screen at once
// (CFG.firstRows), the rest in idle slots (K.later); the status line and the paging sentinel wait for the last batch.
function kennelsRender(K) {
    var S = K.S,
        CFG = K.CFG,
        COPY = K.COPY,
        $ = K.$,
        $$ = K.$$,
        d = K.d;
    function kicker() {
        var yours = K.yoursCount();
        return (
            K.t(COPY.kickerN, { n: S.total, unit: COPY.unit[S.total === 1 ? 0 : 1] }) + (yours ? K.t(COPY.kickerYours, { n: yours }) : '')
        );
    }
    function sameRow(old, next) {
        var a = old.cloneNode(true),
            b = next.cloneNode(true);
        a.removeAttribute('data-pre');
        a.removeAttribute('style');
        b.removeAttribute('style');
        return a.isEqualNode(b);
    }
    function batchEnd(from) {
        return Math.min(S.items.length, from + (from ? CFG.rowChunk : CFG.firstRows));
    }
    function rowsDone(list) {
        [].slice.call(list.children, S.items.length).forEach(function (row) {
            list.removeChild(row);
        });
        renderStatus();
        if (K.rowsDrawn) K.rowsDrawn();
    }
    function settleRows(list, from) {
        var end = batchEnd(from);
        for (var j = from; j < end; j++) {
            var old = list.children[j],
                next = K.buildRow(S.items[j], j);
            if (old && sameRow(old, next)) {
                old.removeAttribute('data-pre');
                continue;
            }
            next.style.animation = 'none';
            if (old) list.replaceChild(next, old);
            else list.appendChild(next);
        }
        if (end < S.items.length) K.later(settleRows.bind(null, list, end));
        else rowsDone(list);
    }
    function appendRows(list) {
        var end = batchEnd(list.children.length);
        for (var j = list.children.length; j < end; j++) list.appendChild(K.buildRow(S.items[j], j));
        if (end < S.items.length) K.later(appendRows.bind(null, list));
        else rowsDone(list);
    }
    function drawRows(list, fresh, settle) {
        if (S.loading && !S.items.length) {
            K.cancelLater();
            list.textContent = '';
            return;
        }
        if (settle) {
            K.cancelLater();
            return settleRows(list, 0);
        }
        if (fresh || list.children.length > S.items.length) {
            K.cancelLater();
            list.textContent = '';
        }
        // A batch still under way finishes the rows (and the status line) itself.
        if (!K.rowsPending()) appendRows(list);
    }
    function renderStatus() {
        var status = $('#status');
        status.textContent = '';
        if (S.error || !S.items.length || K.rowsPending()) return;
        if (S.more) status.textContent = COPY.loadingMore;
        else if (K.hasMore()) status.appendChild(K.button(K.t(COPY.loadMore, { n: S.total - S.items.length }), 'more'));
        else status.textContent = K.t(COPY.end, { n: S.total });
        if (status.firstChild && status.firstChild.className) status.firstChild.className = 'sd-btn sd-btn--sm';
    }
    K.render = function (fresh, settle) {
        var list = $('#list'),
            skel = $('#skeleton'),
            empty = $('#empty'),
            waiting = (S.loading || S.pre) && !S.items.length,
            showSkel = S.loading && !S.items.length && !S.pre;
        $('#kicker').textContent = waiting ? COPY.kicker : kicker();
        $('#aside').textContent = K.t(COPY.sortedBy, { key: CFG.sortLabels[S.sort] });
        $$('[data-sort]').forEach(function (b) {
            b.setAttribute('aria-pressed', String(b.dataset.sort === S.sort));
        });
        $('#dir .dir-word').textContent = S.dir;
        $('#dir').setAttribute('aria-label', COPY.dir[S.dir]);
        $('#sort-select').value = S.sort;
        $('#f-mine').setAttribute('aria-pressed', String(S.mine));
        $('#f-fav').setAttribute('aria-pressed', String(S.fav));
        $('#f-fav .pennant').setAttribute('fill', S.fav ? 'currentColor' : 'none');
        $('#projg').hidden = !S.projekt;
        $('#f-projekt .pj').textContent = S.projekt;
        $('#f-projekt').setAttribute('aria-label', K.t(COPY.projektOff, { p: S.projekt }));
        if ($('#q') !== d.activeElement) $('#q').value = S.q;
        $('#error').hidden = !S.error;
        if (S.error) $('#error-text').textContent = S.error;
        K.renderAuth();
        list.setAttribute('aria-busy', String(S.loading));
        skel.hidden = !showSkel;
        if (showSkel && !skel.children.length) {
            for (var i = 0; i < 8; i++) {
                var r = $('template[data-tpl="skeleton"]').content.firstElementChild.cloneNode(true);
                r.querySelector('.a').style.width = 30 + ((i * 17) % 35) + '%';
                skel.appendChild(r);
            }
        }
        if (showSkel) K.startVeil();
        else K.stopVeil();
        if (!S.pre) drawRows(list, fresh, settle);
        empty.textContent = '';
        if (!S.loading && !S.error && !S.items.length) empty.appendChild(K.emptyState());
        renderStatus();
    };
}
return String(kennelsRender);
