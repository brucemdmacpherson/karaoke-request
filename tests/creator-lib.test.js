// Karaoke Creator shared logic (lib/creator.js): YouTube link
// parsing, metadata guesses, Genius response parsing and
// lyrics extraction, and the tap-sync session that turns
// plain lyrics into a synced LRC. All pure functions; the
// process and HTTP boundaries live in server.js and are
// covered in tests/creator-server.test.js.
// Run with: npm test
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const Creator = require(path.join(__dirname, '..', 'public', 'player', 'lib', 'creator.js'));
const Lrc = require(path.join(__dirname, '..', 'public', 'player', 'lib', 'lrc.js'));

test('parseYouTubeId accepts the link shapes a host pastes', () => {
    assert.equal(Creator.parseYouTubeId('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
    assert.equal(Creator.parseYouTubeId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s'), 'dQw4w9WgXcQ');
    assert.equal(Creator.parseYouTubeId('https://youtu.be/dQw4w9WgXcQ?si=xyz'), 'dQw4w9WgXcQ');
    assert.equal(Creator.parseYouTubeId('https://www.youtube.com/shorts/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
    assert.equal(Creator.parseYouTubeId('https://music.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
    assert.equal(Creator.parseYouTubeId('dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
    assert.equal(Creator.parseYouTubeId('https://vimeo.com/123456789'), '');
    assert.equal(Creator.parseYouTubeId('not a link'), '');
    assert.equal(Creator.parseYouTubeId(''), '');
    assert.equal(Creator.isYouTubeUrl('https://youtu.be/dQw4w9WgXcQ'), true);
    assert.equal(Creator.isYouTubeUrl('https://example.com/watch?v=dQw4w9WgXcQ'), false);
});

test('guessArtistTitle splits and cleans video titles', () => {
    assert.deepEqual(
        Creator.guessArtistTitle("Journey - Don't Stop Believin' (Official Video)", 'Journey'),
        { artist: 'Journey', title: "Don't Stop Believin'" });
    assert.deepEqual(
        Creator.guessArtistTitle('Journey – Don\'t Stop Believin\' [Official Audio]', ''),
        { artist: 'Journey', title: "Don't Stop Believin'" });
    assert.deepEqual(
        Creator.guessArtistTitle("Don't Stop Believin'", 'Journey - Topic'),
        { artist: 'Journey', title: "Don't Stop Believin'" });
    assert.deepEqual(
        Creator.guessArtistTitle('Some Song (Lyrics)', ''),
        { artist: '', title: 'Some Song' });
});

test('parseGeniusSearch keeps song hits with page URLs', () => {
    const json = { response: { hits: [
        { type: 'song', result: { id: 1, title: 'Song One', primary_artist: { name: 'Artist A' }, url: 'https://genius.com/a-lyrics' } },
        { type: 'song', result: { id: 2, title: 'Song Two', primary_artist: { name: 'Artist B' } } },
        { type: 'article', result: { id: 3, title: 'News', url: 'https://genius.com/news' } }
    ] } };
    assert.deepEqual(Creator.parseGeniusSearch(json), [
        { id: 1, title: 'Song One', artist: 'Artist A', url: 'https://genius.com/a-lyrics' }
    ]);
    assert.deepEqual(Creator.parseGeniusSearch(null), []);
    assert.deepEqual(Creator.parseGeniusSearch({}), []);
});

test('isGeniusSongUrl only allows https genius.com pages', () => {
    assert.equal(Creator.isGeniusSongUrl('https://genius.com/Artist-song-lyrics'), true);
    assert.equal(Creator.isGeniusSongUrl('https://www.genius.com/Artist-song-lyrics'), true);
    assert.equal(Creator.isGeniusSongUrl('http://genius.com/Artist-song-lyrics'), false);
    assert.equal(Creator.isGeniusSongUrl('https://genius.com.evil.example/x'), false);
    assert.equal(Creator.isGeniusSongUrl('not a url'), false);
});

test('extractGeniusLyrics reads the lyrics containers and cleans the chrome', () => {
    const html = '<html><body>' +
        '<div data-lyrics-container="true" class="Lyrics__Container-sc-1ynbvzw-1">' +
        '12 Contributors<br/>[Verse 1]<br/>First line &amp; more<br/>Second <a href="/x">line</a> here' +
        '</div>' +
        '<div data-lyrics-container="true">[Chorus]<br/>Sing it &#39;til the end</div>' +
        '<div class="other">Not lyrics</div>' +
        '</body></html>';
    const lyrics = Creator.extractGeniusLyrics(html);
    assert.equal(lyrics, '[Verse 1]\nFirst line & more\nSecond line here\n[Chorus]\nSing it \'til the end');
    assert.equal(Creator.extractGeniusLyrics('<html><body>No containers</body></html>'), '');
    assert.equal(Creator.extractGeniusLyrics(''), '');
});

test('tap sync stamps lines in order, skips blanks, and undoes', () => {
    const s = Creator.createTapSession('Line one\n\nLine two\nLine three');
    assert.deepEqual(Creator.tapProgress(s), { stamped: 0, total: 3, complete: false });
    assert.equal(Creator.tap(s, 1.234), 0);
    assert.equal(s.stamps[0], 1.23);
    assert.equal(Creator.tap(s, 3.5), 2); // blank line at index 1 is skipped
    assert.equal(Creator.tapProgress(s).stamped, 2);
    assert.equal(Creator.undoTap(s), 2);
    assert.equal(s.stamps[2], null);
    assert.equal(Creator.tap(s, 3.75), 2);
    assert.equal(Creator.tap(s, 9), 3);
    assert.equal(Creator.tap(s, 12), -1); // nothing left
    assert.equal(Creator.tapProgress(s).complete, true);
});

test('tap stamps never move backwards', () => {
    const s = Creator.createTapSession('One\nTwo');
    Creator.tap(s, 10);
    const idx = Creator.tap(s, 4); // tapped early by mistake
    assert.equal(idx, 1);
    assert.equal(s.stamps[1], 10); // clamped to the previous stamp
});

test('buildLrc emits a synced LRC the player parser reads back', () => {
    const s = Creator.createTapSession('Line one\nLine two\nLine three');
    Creator.tap(s, 0.5);
    Creator.tap(s, 62.25);
    // Line three deliberately unstamped: it is dropped + counted.
    const { lrc, dropped } = Creator.buildLrc(s, { artist: 'Journey', title: "Don't Stop Believin'" });
    assert.equal(dropped, 1);
    assert.match(lrc, /\[ar:Journey\]/);
    assert.match(lrc, /\[00:00\.50\]Line one/);
    assert.match(lrc, /\[01:02\.25\]Line two/);
    const parsed = Lrc.parseLrc(lrc);
    assert.deepEqual(parsed.map(l => [Math.round(l.time * 100) / 100, l.text]), [
        [0.5, 'Line one'],
        [62.25, 'Line two']
    ]);
});

test('formatLrcTime pads and carries rounding', () => {
    assert.equal(Creator.formatLrcTime(0), '[00:00.00]');
    assert.equal(Creator.formatLrcTime(61.5), '[01:01.50]');
    assert.equal(Creator.formatLrcTime(59.999), '[01:00.00]');
    assert.equal(Creator.formatLrcTime(600.25), '[10:00.25]');
});

test('trackFileBase builds a filesystem-safe shared base name', () => {
    assert.equal(Creator.trackFileBase('AC/DC', 'T.N.T.'), 'ACDC - T.N.T.');
    assert.equal(Creator.trackFileBase('Journey', "Don't Stop Believin'"), "Journey - Don't Stop Believin'");
    assert.equal(Creator.trackFileBase('', 'Only Title'), 'Only Title');
    assert.equal(Creator.trackFileBase('', ''), 'Untitled');
    assert.equal(Creator.trackFileBase('A: B?', 'C * D'), 'A B - C D');
});

test('parseSearchResults decodes DuckDuckGo redirect targets in order', () => {
    const html =
        '<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.azlyrics.com%2Flyrics%2Fx.html&amp;rut=abc">AZ</a>' +
        '<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fgenius.com%2FArtist-song-lyrics&amp;rut=def">Genius</a>' +
        '<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fgenius.com%2FArtist-song-lyrics&amp;rut=ghi">Dupe</a>' +
        '<a class="result__snippet" href="https://spam.example/x">not a result link</a>';
    assert.deepEqual(Creator.parseSearchResults(html), [
        'https://www.azlyrics.com/lyrics/x.html',
        'https://genius.com/Artist-song-lyrics'
    ]);
    assert.deepEqual(Creator.parseSearchResults(''), []);
});

test('rankLyricsCandidates prefers known lyrics hosts, genius first', () => {
    const ranked = Creator.rankLyricsCandidates([
        'https://blog.example/post',
        'https://www.azlyrics.com/lyrics/x.html',
        'https://genius.com/Artist-song-lyrics',
        'https://www.musixmatch.com/lyrics/A/B'
    ]);
    assert.deepEqual(ranked, [
        'https://genius.com/Artist-song-lyrics',
        'https://www.musixmatch.com/lyrics/A/B',
        'https://www.azlyrics.com/lyrics/x.html',
        'https://blog.example/post'
    ]);
    assert.equal(Creator.isLyricsHostUrl('https://genius.com/x'), true);
    assert.equal(Creator.isLyricsHostUrl('https://blog.example/x'), false);
});

test('extractLyricsFromPage handles the musixmatch and azlyrics shapes', () => {
    const mm = '<html><body><span class="lyrics__content__ok">First musix line\nSecond musix line\nThird musix line\nFourth musix line</span></body></html>';
    const mmOut = Creator.extractLyricsFromPage(mm);
    assert.match(mmOut, /First musix line/);
    assert.match(mmOut, /Fourth musix line/);
    const az = '<html><body><!-- Usage of azlyrics.com content by any third-party -->' +
        '<div>First az line<br/>Second az line<br/>Third az line<br/>Fourth az line</div></body></html>';
    const azOut = Creator.extractLyricsFromPage(az);
    assert.match(azOut, /First az line/);
    assert.match(azOut, /Fourth az line/);
});

test('extractLyricsFromPage generic fallback finds the lyric block', () => {
    const page = '<html><head><style>.x{color:red}</style></head><body>' +
        '<div class="nav">Home<br/>Songs<br/>Artists</div>' +
        '<div class="lyrics"><p>Generic line one</p><p>Generic line two</p><p>Generic line three</p><p>Generic line four</p><p>Generic line five</p></div>' +
        '<div class="footer">Copyright 2026</div>' +
        '<script>var tracking = 1;</script></body></html>';
    const out = Creator.extractLyricsFromPage(page);
    assert.match(out, /Generic line one/);
    assert.match(out, /Generic line five/);
    assert.equal(out.includes('Copyright'), false);
    assert.equal(Creator.extractLyricsFromPage('<html><body><p>Too short</p></body></html>'), '');
    assert.equal(Creator.lyricsUsable('one\ntwo\nthree'), false);
    assert.equal(Creator.lyricsUsable('one line here\ntwo line here\nthree line here\nfour line here'), true);
});
