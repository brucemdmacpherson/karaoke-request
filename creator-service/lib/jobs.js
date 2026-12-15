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
const { atomicWriteJson } = require('./atomic.js');
const KaraokeIntent = require('../public/intent.js');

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
        // The intent is what the user picked in the "What are
        // you trying to do?" chooser (v0.8.18); when a valid
        // one is given it decides the internal mode, so the
        // two can never disagree. Jobs created without one
        // (every job before v0.8.18) store null and their
        // intent is derived at read time (public/intent.js).
        const intent = KaraokeIntent.isIntent(fields.intent) ? fields.intent : null;
        const job = {
            id: newJobId(),
            mode: intent ? KaraokeIntent.modeFor(intent) : (fields.mode === 2 ? 2 : 1),
            intent,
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
        // Unique temp name per save (v0.8.12, review 2.4): a
        // fixed job.json.tmp let two concurrent saves of the
        // same job race on one temp file (one rename could
        // publish the other's half-written content). The
        // write itself is the service's one atomic publish
        // (lib/atomic.js, Dec 14, 2026 consolidation).
        atomicWriteJson(file, job, true);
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

    // Boot sweep: a stage still marked running belongs to a
    // previous life of the service (a crash, an OOM kill of the
    // unit, a restart mid-stage) — nothing is running now, and
    // runStage would refuse every new stage on that job forever
    // ("a stage is already running"). Mark each such stage
    // interrupted, with the reason in its log, so the job is
    // usable again and the history says what happened. Returns
    // how many jobs were reconciled.
    reconcileInterruptedStages(now = new Date().toISOString()) {
        let cleared = 0;
        for (const job of this.list()) {
            if (job.stage && job.stage.running) {
                job.stage = Object.assign({}, job.stage, {
                    running: false,
                    error: 'interrupted',
                    finishedAt: now,
                    log: (job.stage.log || []).concat('service restarted while this stage was running; marked interrupted').slice(-60)
                });
                this.save(job);
                cleared++;
            }
        }
        return cleared;
    }
}

module.exports = { JobStore, newJobId };
