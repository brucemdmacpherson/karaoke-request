#!/usr/bin/env node
// Promote CHANGES.md's "## Unreleased" section to a versioned release
// section, or check that a release can be cut at all.
//
// Since PR #149 the changelog convention is: feature PRs add their
// entry under "## Unreleased" at the top of CHANGES.md and carry no
// version stamp. Cutting a release (the Release workflow,
// .github/workflows/release.yml) bumps the patch version in
// package.json and runs this script to promote the accumulated
// Unreleased entries into a versioned section in the file's existing
// style:
//
//   # Karaoke Request System vX.Y.Z - Changes (YYYY-MM-DD)
//
//   Change record: `YYYY-MM-DD | Release | GitHub Actions | workflow | vX.Y.Z: <summary>`
//
//   ## NEW in vX.Y.Z
//
//   <the Unreleased entries, unchanged>
//
// A fresh, empty "## Unreleased" heading is left at the top for the
// next cycle. The summary in the change record is assembled from the
// bold lead of each Unreleased bullet, which is also the line the
// dashboard update check shows as "what changed", so it stays
// truthful without anyone hand-writing it twice.
//
// Usage:
//   node scripts/promote-changelog.mjs --check
//       Exit 0 when an Unreleased section with content exists,
//       exit 1 (with the reason on stderr) when it is missing/empty.
//   node scripts/promote-changelog.mjs --version X.Y.Z [--date YYYY-MM-DD] [--file PATH]
//       Rewrite the changelog in place with the promoted section.
//       Refuses (exit 1, file untouched) when --check would fail.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const UNRELEASED_HEADING = /^## Unreleased[ \t]*$/;
const SECTION_END = /^#{1,2} /;

// Locate the Unreleased section: its heading line index and the
// index of the first line after its body (the next level-1/2 heading
// or end of file). Returns null when there is no Unreleased heading.
export function findUnreleased(content) {
    const lines = content.split('\n');
    let start = -1;
    for (let i = 0; i < lines.length; i++) {
        if (UNRELEASED_HEADING.test(lines[i])) { start = i; break; }
    }
    if (start === -1) return null;
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i++) {
        if (SECTION_END.test(lines[i])) { end = i; break; }
    }
    return { start, end, body: lines.slice(start + 1, end).join('\n') };
}

// A release can be cut only when the Unreleased section exists and
// carries at least one non-blank line of content.
export function checkUnreleased(content) {
    const found = findUnreleased(content);
    if (!found) {
        return {
            ok: false,
            reason: 'CHANGES.md has no "## Unreleased" section; ' +
                'feature PRs add their entries there before a release can be cut.',
        };
    }
    if (!found.body.split('\n').some((line) => line.trim() !== '')) {
        return {
            ok: false,
            reason: 'The "## Unreleased" section in CHANGES.md is empty; ' +
                'there is nothing to release.',
        };
    }
    return { ok: true, body: found.body };
}

// One-line summary of a changelog body for the change record: the
// bold lead of each top-level bullet, joined with "; ". A bullet
// without a bold lead contributes its first sentence.
export function summarizeBody(body) {
    const leads = [];
    for (const line of body.split('\n')) {
        const bullet = line.match(/^- (.*)$/);
        if (!bullet) continue;
        const bold = bullet[1].match(/^\*\*(.+?)\*\*/);
        if (bold) {
            leads.push(bold[1].replace(/\.$/, ''));
        } else {
            const firstSentence = bullet[1].split(/(?<=\.)\s/)[0];
            leads.push(firstSentence.replace(/\.$/, ''));
        }
    }
    return leads.join('; ');
}

// Return the changelog with the Unreleased section promoted to a
// versioned release section and a fresh empty Unreleased heading
// left on top. Throws (with the check's reason) when there is
// nothing to promote.
export function promoteChangelog(content, { version, date }) {
    if (!/^\d+\.\d+\.\d+$/.test(version || '')) {
        throw new Error('promote-changelog: --version must look like X.Y.Z, got ' +
            JSON.stringify(version));
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) {
        throw new Error('promote-changelog: --date must look like YYYY-MM-DD, got ' +
            JSON.stringify(date));
    }
    const check = checkUnreleased(content);
    if (!check.ok) throw new Error('promote-changelog: ' + check.reason);

    const lines = content.split('\n');
    const { start, end } = findUnreleased(content);
    const body = check.body.replace(/^\n+/, '').replace(/\s+$/, '');
    const summary = summarizeBody(body);

    const section = [
        `# Karaoke Request System v${version} - Changes (${date})`,
        '',
        `Change record: \`${date} | Release | GitHub Actions | workflow | v${version}: ${summary}.\``,
        '',
        `## NEW in v${version}`,
        '',
        body,
        '',
    ];
    const promoted = [
        ...lines.slice(0, start),
        '## Unreleased',
        '',
        ...section,
        ...lines.slice(end),
    ];
    return promoted.join('\n');
}

function localToday() {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function parseArgs(argv) {
    const args = { check: false, version: null, date: localToday(), file: null };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--check') args.check = true;
        else if (arg === '--version') args.version = argv[++i];
        else if (arg === '--date') args.date = argv[++i];
        else if (arg === '--file') args.file = argv[++i];
        else throw new Error('promote-changelog: unknown argument ' + JSON.stringify(arg));
    }
    return args;
}

function main(argv) {
    const args = parseArgs(argv);
    const file = args.file ||
        path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'CHANGES.md');
    const content = fs.readFileSync(file, 'utf8');

    if (args.check) {
        const check = checkUnreleased(content);
        if (!check.ok) {
            console.error('promote-changelog: ' + check.reason);
            return 1;
        }
        console.log('promote-changelog: Unreleased section has content; a release can be cut.');
        return 0;
    }

    if (!args.version) {
        console.error('promote-changelog: --version X.Y.Z is required when not running --check.');
        return 1;
    }
    let promoted;
    try {
        promoted = promoteChangelog(content, { version: args.version, date: args.date });
    } catch (err) {
        console.error(err.message);
        return 1;
    }
    fs.writeFileSync(file, promoted);
    console.log(`promote-changelog: promoted Unreleased to v${args.version} (${args.date}) in ${file}`);
    return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    process.exit(main(process.argv.slice(2)));
}
