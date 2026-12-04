// Test helper: a tiny SMTP server that accepts every message and
// keeps it in memory. Lets the email tests use the real nodemailer
// transport without a mail server or network access.
// Supports EHLO/HELO, AUTH PLAIN and AUTH LOGIN (any credentials are
// accepted and recorded), MAIL, RCPT, DATA, RSET, NOOP, QUIT.
// No STARTTLS is offered, so nodemailer stays on plain text.
'use strict';
const net = require('node:net');

function startSmtpSink() {
    const messages = [];
    const server = net.createServer((sock) => {
        let buf = '';
        let mode = 'cmd'; // cmd | data | authLoginUser | authLoginPass
        let cur = { from: null, to: [], data: '', auth: null };
        const reply = (line) => sock.write(line + '\r\n');
        reply('220 sink.test ESMTP ready');
        sock.on('error', () => {});
        sock.on('data', (chunk) => {
            buf += chunk.toString('utf8');
            pump();
        });
        // Handle every complete command line or DATA block in buf.
        function pump() {
            for (;;) {
                if (mode === 'data') {
                    const end = buf.indexOf('\r\n.\r\n');
                    if (end === -1) return;
                    cur.data = buf.slice(0, end).replace(/^\.\./gm, '.');
                    buf = buf.slice(end + 5);
                    messages.push(cur);
                    cur = { from: null, to: [], data: '', auth: cur.auth };
                    mode = 'cmd';
                    reply('250 OK queued');
                    continue;
                }
                const i = buf.indexOf('\r\n');
                if (i === -1) return;
                const line = buf.slice(0, i);
                buf = buf.slice(i + 2);
                handleLine(line);
            }
        }
        function handleLine(line) {
            if (mode === 'authLoginUser') {
                cur.auth = { user: Buffer.from(line, 'base64').toString() };
                mode = 'authLoginPass';
                return reply('334 UGFzc3dvcmQ6');
            }
            if (mode === 'authLoginPass') {
                cur.auth.pass = Buffer.from(line, 'base64').toString();
                mode = 'cmd';
                return reply('235 Authentication successful');
            }
            const verb = line.split(' ')[0].toUpperCase();
            if (verb === 'EHLO') {
                return sock.write('250-sink.test\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n');
            }
            if (verb === 'HELO') return reply('250 sink.test');
            if (verb === 'AUTH') {
                const parts = line.split(' ');
                const mech = (parts[1] || '').toUpperCase();
                if (mech === 'PLAIN' && parts[2]) {
                    const [, user, pass] = Buffer.from(parts[2], 'base64').toString().split('\0');
                    cur.auth = { user, pass };
                    return reply('235 Authentication successful');
                }
                if (mech === 'LOGIN') { mode = 'authLoginUser'; return reply('334 VXNlcm5hbWU6'); }
                return reply('504 Unsupported');
            }
            if (verb === 'MAIL') { cur.from = (line.match(/<([^>]*)>/) || [])[1] || ''; return reply('250 OK'); }
            if (verb === 'RCPT') { cur.to.push((line.match(/<([^>]*)>/) || [])[1] || ''); return reply('250 OK'); }
            if (verb === 'DATA') { mode = 'data'; return reply('354 End data with <CR><LF>.<CR><LF>'); }
            if (verb === 'RSET') { cur = { from: null, to: [], data: '', auth: cur.auth }; return reply('250 OK'); }
            if (verb === 'NOOP') return reply('250 OK');
            if (verb === 'QUIT') { reply('221 Bye'); return sock.end(); }
            return reply('502 Command not implemented');
        }
    });
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            resolve({
                port,
                messages,
                // Wait until at least n messages arrived (or time out).
                async waitFor(n, ms = 5000) {
                    const start = Date.now();
                    while (messages.length < n) {
                        if (Date.now() - start > ms) throw new Error('timed out waiting for ' + n + ' email(s), got ' + messages.length);
                        await new Promise(r => setTimeout(r, 25));
                    }
                    return messages;
                },
                // Wait for a message that matches pred (or time out).
                async waitForMessage(pred, ms = 5000) {
                    const start = Date.now();
                    for (;;) {
                        const m = messages.find(pred);
                        if (m) return m;
                        if (Date.now() - start > ms) throw new Error('timed out waiting for a matching email; got ' + messages.length + ' email(s)');
                        await new Promise(r => setTimeout(r, 25));
                    }
                },
                close: () => new Promise(r => server.close(() => r()))
            });
        });
    });
}

module.exports = { startSmtpSink };
