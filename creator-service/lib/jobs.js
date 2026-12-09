// Creator job store: one directory per job under the service's
// data dir, with a job.json record. Deliberately the same shape
// the rebuild steps grow into: a job carries its mode, sources,
// stage status, timings and package info as plain JSON, written
// atomically (tmp + rename) so a crash mid-write never leaves a
// torn record.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function newJobId() {
    return 'cj-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
}

class JobStore {
    constructor(jobsDir) {
        this.jobsDir = jobsDir;
        fs.mkdirSync(jobsDir, { recursive: true });
    }

    dir(id) {
        return path.join(this.jobsDir, String(id));
    }

    create(fields = {}) {
        const job = {
            id: newJobId(),
            mode: fields.mode === 2 ? 2 : 1,
            status: 'new',
            artist: fields.artist || '',
            title: fields.title || '',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
        };
        fs.mkdirSync(this.dir(job.id), { recursive: true });
        this.save(job);
        return job;
    }

    save(job) {
        job.updatedAt = new Date().toISOString();
        const file = path.join(this.dir(job.id), 'job.json');
        const tmp = file + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(job, null, 2));
        fs.renameSync(tmp, file);
        return job;
    }

    get(id) {
        try {
            return JSON.parse(fs.readFileSync(path.join(this.dir(id), 'job.json'), 'utf8'));
        } catch (e) {
            return null;
        }
    }

    list() {
        const out = [];
        let entries = [];
        try { entries = fs.readdirSync(this.jobsDir, { withFileTypes: true }); } catch (e) { return out; }
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            const job = this.get(entry.name);
            if (job) out.push(job);
        }
        out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
        return out;
    }

    remove(id) {
        fs.rmSync(this.dir(id), { recursive: true, force: true });
    }
}

module.exports = { JobStore, newJobId };
