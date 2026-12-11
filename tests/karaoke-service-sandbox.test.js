// The karaoke unit carries the sandbox flags (roadmap S4).
// This does not start systemd. Installing the unit on a show
// machine is a separate step, after a request still saves.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const unit = fs.readFileSync(path.join(__dirname, '..', 'karaoke.service'), 'utf8');

test('the karaoke unit sandboxes the process and keeps the data tree writable', () => {
    assert.match(unit, /^User=karaoke$/m);
    assert.match(unit, /^ExecStart=\/usr\/bin\/node server\.js$/m);
    assert.match(unit, /^NoNewPrivileges=true$/m);
    assert.match(unit, /^PrivateTmp=true$/m);
    assert.match(unit, /^ProtectHome=true$/m);
    assert.match(unit, /^ProtectSystem=strict$/m);
    assert.match(unit, /^ReadWritePaths=\/opt\/karaoke-system$/m);
    assert.match(unit, /ReadOnlyPaths=.*\/opt\/karaoke-system\/server\.js/);
    assert.match(unit, /\/opt\/karaoke-system\/public\/player/);
    assert.ok(!/public\/uploads/.test(unit.split('ReadOnlyPaths=')[1] || ''), 'uploads stay writable');
});
