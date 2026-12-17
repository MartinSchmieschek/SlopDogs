// SlopDogs kennel list · script: early. The first of the two page scripts, right behind the list: the data (copy,
// config) in the shared namespace K, the parts a row needs (state, format, rights, row, cache), then the URL. The
// remembered first page (K.showFirst) follows right after the first frame, so the first paint stays early (bar,
// toolbar, skeleton). Hands K over to SlopdogsKennelsScript (window.__kennelsK, taken once). Throws when a part is
// missing or not a function source.
var parts = [
    ['SlopdogsKennelsScriptState', SlopdogsKennelsScriptState],
    ['SlopdogsKennelsScriptFormat', SlopdogsKennelsScriptFormat],
    ['SlopdogsKennelsScriptRights', SlopdogsKennelsScriptRights],
    ['SlopdogsKennelsScriptRow', SlopdogsKennelsScriptRow],
    ['SlopdogsKennelsScriptCache', SlopdogsKennelsScriptCache],
];
var data = JSON.stringify({ COPY: SlopdogsKennelsCopy, CFG: SlopdogsKennelsConfig }).replace(/</g, '\\u003c');
var calls = parts.map(function (p) {
    if (typeof p[1] !== 'string' || p[1].indexOf('function') !== 0)
        throw new Error('SlopdogsKennelsScriptEarly: ' + p[0] + ' delivered no function source.');
    if (/<\/script/i.test(p[1])) throw new Error('SlopdogsKennelsScriptEarly: ' + p[0] + ' must not close the script tag.');
    return '(' + p[1] + ')(K);';
});
return (
    '(function () {\n"use strict";\nvar K = (window.__kennelsK = ' +
    data +
    ');\n' +
    calls.join('\n') +
    '\ntry {\nK.readUrl();\nrequestAnimationFrame(function () {\nsetTimeout(K.showFirst, 0);\n});\n} catch (e) {\n/* the list then loads as on a first visit */\n}\n})();'
);
