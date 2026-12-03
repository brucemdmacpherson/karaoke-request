// Tests for the LYRX database.xml write-back (public/player/lib/xmlwrite.js).
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const X = require('../public/player/lib/xmlwrite.js');

const XML = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<database>',
    '<tracks>',
    '<track id="1" arti="Old Artist" titl="Old Title" fnam="a.cdg" genr="Pop" />',
    '<track id="2" arti="Other" titl="Untouched" fnam="b.cdg" genr="Rock" />',
    '</tracks>',
    '</database>',
    ''
].join('\n');

function editTitle(title) {
    const r = X.updateXmlText(XML, [{ lyrxId: '1', artist: 'A', title: title, genre: 'Pop' }], []);
    return { r, line: r.text.split('\n')[3] };
}

test('titles with $ patterns are written literally', () => {
    for (const title of ['Cash $$ Money', "Song $' Title", 'Ke$ha $& Co', 'Back$`tick', 'Plain']) {
        const { r, line } = editTitle(title);
        assert.strictEqual(r.updated, 1);
        assert.strictEqual(line, '<track id="1" arti="A" titl="' + X.escapeXmlAttr(title) + '" fnam="a.cdg" genr="Pop" />', title);
    }
});

test('XML special characters are escaped', () => {
    const { line } = editTitle('Rock & Roll <Live> "Remix"');
    assert.ok(line.includes('titl="Rock &amp; Roll &lt;Live&gt; &quot;Remix&quot;"'), line);
});

test('other tracks and the rest of the file are unchanged', () => {
    const { r } = editTitle("Song $' Title");
    const before = XML.split('\n');
    const after = r.text.split('\n');
    assert.strictEqual(after.length, before.length);
    for (let i = 0; i < before.length; i++) if (i !== 3) assert.strictEqual(after[i], before[i]);
    assert.strictEqual((r.text.match(/<track /g) || []).length, 2);
});

test('attribute name must match whole, not inside a longer name', () => {
    const line = '<track id="1" subtitl="keep" titl="Old" />';
    const out = X.transformTrackLine(line, new Map([['1', { artist: 'A', title: 'New', genre: '' }]])).line;
    assert.ok(out.includes('subtitl="keep"'), out);
    assert.ok(out.includes(' titl="New"'), out);
});
