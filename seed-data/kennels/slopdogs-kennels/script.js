// SlopDogs kennel list · script. Joins the remaining script dogs into one IIFE on the namespace K that
// SlopdogsKennelsScriptEarly started behind the list (window.__kennelsK, taken once): the verses as JSON, each part
// called with K in order, then K.boot(). No globals beyond that handover. Throws when a part is missing or not a
// function source.
var parts = [
    ['SlopdogsKennelsScriptApi', SlopdogsKennelsScriptApi],
    ['SlopdogsKennelsScriptUi', SlopdogsKennelsScriptUi],
    ['SlopdogsKennelsScriptAuth', SlopdogsKennelsScriptAuth],
    ['SlopdogsKennelsScriptList', SlopdogsKennelsScriptList],
    ['SlopdogsKennelsScriptMenu', SlopdogsKennelsScriptMenu],
    ['SlopdogsKennelsScriptRowMenu', SlopdogsKennelsScriptRowMenu],
    ['SlopdogsKennelsScriptActions', SlopdogsKennelsScriptActions],
    ['SlopdogsKennelsScriptClipboard', SlopdogsKennelsScriptClipboard],
    ['SlopdogsKennelsScriptImport', SlopdogsKennelsScriptImport],
    ['SlopdogsKennelsScriptCreateFields', SlopdogsKennelsScriptCreateFields],
    ['SlopdogsKennelsScriptCreate', SlopdogsKennelsScriptCreate],
    ['SlopdogsKennelsScriptVeil', SlopdogsKennelsScriptVeil],
    ['SlopdogsKennelsScriptCinema', SlopdogsKennelsScriptCinema],
    ['SlopdogsKennelsScriptEmpty', SlopdogsKennelsScriptEmpty],
    ['SlopdogsKennelsScriptRender', SlopdogsKennelsScriptRender],
    ['SlopdogsKennelsScriptEvents', SlopdogsKennelsScriptEvents],
    ['SlopdogsKennelsScriptVersion', SlopdogsKennelsScriptVersion],
    ['SlopdogsKennelsScriptBoot', SlopdogsKennelsScriptBoot],
];
var verses = JSON.stringify(SlopdogsKennelsVerses).replace(/</g, '\\u003c');
var calls = parts.map(function (p) {
    if (typeof p[1] !== 'string' || p[1].indexOf('function') !== 0)
        throw new Error('SlopdogsKennelsScript: ' + p[0] + ' delivered no function source.');
    if (/<\/script/i.test(p[1])) throw new Error('SlopdogsKennelsScript: ' + p[0] + ' must not close the script tag.');
    return '(' + p[1] + ')(K);';
});
return (
    '(function () {\n"use strict";\nvar K = window.__kennelsK;\ndelete window.__kennelsK;\n' +
    'if (!K) throw new Error("SlopdogsKennelsScript: the early script did not run.");\nK.VERSES = ' +
    verses +
    ';\n' +
    calls.join('\n') +
    '\nK.boot();\n})();'
);
