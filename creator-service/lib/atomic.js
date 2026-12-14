// Atomic JSON publish for the Creator service (Dec 14, 2026
// consolidation, Phase 2): write to a UNIQUE temp file next
// to the target, then rename over it. A reader never sees a
// half-written file, and two concurrent saves never race on
// one shared temp name (the race the jobs store hit in
// v0.8.12, whose fix this generalises). The karaoke server's
// saveJson follows the same pattern.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function atomicWriteFile(file, contents) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
    fs.writeFileSync(tmp, contents);
    fs.renameSync(tmp, file);
}

function atomicWriteJson(file, value, pretty) {
    atomicWriteFile(file, pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value));
}

module.exports = { atomicWriteFile, atomicWriteJson };
