// A small streaming multipart/form-data parser for the job
// upload endpoint: one file part (named "file") streamed to
// disk, plus plain text fields. Zero-dependency by design (the
// service installs with no npm step). The parser keeps a
// rolling tail of one boundary length so a boundary split
// across chunks is still found; the file part is written
// incrementally, never buffered whole.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function parseContentType(header) {
    const m = /multipart\/form-data\s*;\s*boundary=(?:"([^"]+)"|([^;]+))/i.exec(header || '');
    if (!m) return null;
    return (m[1] || m[2]).trim();
}

// req: the HTTP request. destDir: where the file part lands.
// Returns { fields, file: { fieldName, filename, path, size } }.
function parseMultipart(req, destDir, { maxFileBytes = 512 * 1024 * 1024 } = {}) {
    return new Promise((resolve, reject) => {
        const boundary = parseContentType(req.headers['content-type']);
        if (!boundary) return reject(new Error('Expected multipart/form-data'));
        const dash = Buffer.from('--' + boundary);
        const crlfDash = Buffer.from('\r\n--' + boundary);
        let buffer = Buffer.alloc(0);
        let state = 'preamble'; // preamble -> headers -> body -> done
        let current = null; // { name, filename, stream }
        const fields = {};
        let file = null;
        let failed = false;

        const fail = (e) => {
            if (failed) return;
            failed = true;
            if (current && current.stream) current.stream.destroy();
            reject(e);
        };

        let fileFinished = null; // resolves when the file stream has flushed
        function endPart() {
            if (!current) return;
            if (current.stream) {
                const stream = current.stream;
                fileFinished = new Promise((res) => stream.on('finish', res));
                stream.end();
                file = { fieldName: current.name, filename: current.filename, path: current.path, size: current.size };
            } else if (current.name) {
                fields[current.name] = current.value || '';
            }
            current = null;
        }

        function startPart(headerText) {
            const disp = /content-disposition:\s*form-data([^\r\n]*)/i.exec(headerText);
            if (!disp) return fail(new Error('Malformed multipart part'));
            const name = /name="([^"]*)"/.exec(disp[1]);
            const filename = /filename="([^"]*)"/.exec(disp[1]);
            if (filename) {
                const safe = path.basename(filename[1]).replace(/[^\w.\- ]+/g, '_') || 'upload.bin';
                const dest = path.join(destDir, 'upload-' + crypto.randomBytes(3).toString('hex') + '-' + safe);
                current = { name: name && name[1], filename: filename[1], path: dest, size: 0, stream: fs.createWriteStream(dest) };
                current.stream.on('error', fail);
            } else {
                current = { name: name && name[1], value: '' };
            }
            state = 'body';
        }

        function writeBody(chunk) {
            if (!current) return;
            if (current.stream) {
                current.size += chunk.length;
                if (current.size > maxFileBytes) return fail(new Error('Uploaded file is too large'));
                current.stream.write(chunk);
            } else {
                current.value = (current.value || '') + chunk.toString('utf8');
            }
        }

        req.on('data', (chunk) => {
            if (failed) return;
            buffer = Buffer.concat([buffer, chunk]);
            let progressed = true;
            while (progressed && !failed) {
                progressed = false;
                if (state === 'preamble') {
                    const idx = buffer.indexOf(dash);
                    if (idx === -1) { buffer = buffer.slice(Math.max(0, buffer.length - dash.length)); break; }
                    buffer = buffer.slice(idx + dash.length);
                    if (buffer[0] === 0x2d && buffer[1] === 0x2d) { state = 'done'; break; }
                    if (buffer[0] === 0x0d && buffer[1] === 0x0a) buffer = buffer.slice(2);
                    state = 'headers';
                    progressed = true;
                } else if (state === 'headers') {
                    const idx = buffer.indexOf('\r\n\r\n');
                    if (idx === -1) break;
                    const headerText = buffer.slice(0, idx).toString('utf8');
                    buffer = buffer.slice(idx + 4);
                    startPart(headerText);
                    progressed = true;
                } else if (state === 'body') {
                    const idx = buffer.indexOf(crlfDash);
                    if (idx === -1) {
                        // Keep a tail long enough to catch a split boundary.
                        const keep = crlfDash.length + 2;
                        if (buffer.length > keep) {
                            writeBody(buffer.slice(0, buffer.length - keep));
                            buffer = buffer.slice(buffer.length - keep);
                        }
                        break;
                    }
                    writeBody(buffer.slice(0, idx));
                    buffer = buffer.slice(idx + crlfDash.length);
                    endPart();
                    if (buffer[0] === 0x2d && buffer[1] === 0x2d) { state = 'done'; break; }
                    if (buffer[0] === 0x0d && buffer[1] === 0x0a) buffer = buffer.slice(2);
                    state = 'headers';
                    progressed = true;
                } else {
                    break;
                }
            }
        });
        req.on('end', async () => {
            if (failed) return;
            if (state !== 'done' && state !== 'body') return fail(new Error('Truncated multipart body'));
            if (state === 'body') endPart();
            // Do not resolve until the file stream has flushed:
            // callers move the file the moment we resolve.
            if (fileFinished) await fileFinished;
            resolve({ fields, file });
        });
        req.on('error', fail);
    });
}

module.exports = { parseMultipart, parseContentType };
