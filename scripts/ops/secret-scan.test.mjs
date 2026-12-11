import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./secret-scan.mjs', import.meta.url));

// Fake-Secrets zur Laufzeit zusammensetzen, damit der Scan das eigene Repo nicht anschlägt.
const FAKE_TOKEN = ['gh', 'p_', 'A'.repeat(36)].join('');
const FAKE_PASSWORD_LINE = ['pass', 'word = "hunter2', 'hunter2"'].join('');

const dirs = [];
let repo;

function git(...args) {
	execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
}

function scan() {
	return spawnSync(process.execPath, [SCRIPT], { cwd: repo, encoding: 'utf8' });
}

function track(name, content) {
	writeFileSync(join(repo, name), content);
	git('add', name);
}

beforeEach(() => {
	repo = mkdtempSync(join(tmpdir(), 'secret-scan-'));
	dirs.push(repo);
	git('init', '-q');
});

after(() => {
	for (const dir of dirs) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe('secret-scan', () => {
	it('meldet GitHub-Token mit Pfad, Zeile und Mustername, nie den Wert', () => {
		track('a.txt', `ok\nconst t = '${FAKE_TOKEN}';\n`);
		const res = scan();
		assert.equal(res.status, 1);
		assert.match(res.stdout, /^a\.txt:2: GitHub-Token$/m);
		assert.match(res.stdout, /secret-scan: 1 Fund\(e\)/);
		assert.ok(!res.stdout.includes(FAKE_TOKEN));
		assert.ok(!res.stderr.includes(FAKE_TOKEN));
	});

	it('meldet quotierte Passwort-Zuweisung', () => {
		track('b.js', `${FAKE_PASSWORD_LINE}\n`);
		const res = scan();
		assert.equal(res.status, 1);
		assert.match(res.stdout, /^b\.js:1: Secret-Zuweisung$/m);
		assert.ok(!res.stdout.includes('hunter2'));
	});

	it('meldet Private-Key-Header', () => {
		track('c.pem', ['-----BEGIN RSA ', 'PRIVATE KEY-----\n'].join(''));
		const res = scan();
		assert.equal(res.status, 1);
		assert.match(res.stdout, /^c\.pem:1: Private-Key$/m);
	});

	it('ignoriert unquotierte Zuweisung (token: BluettiOAuthToken)', () => {
		track('d.ts', 'token: BluettiOAuthToken\n// Secret: Kommentar zum Thema\n');
		const res = scan();
		assert.equal(res.status, 0);
		assert.match(res.stdout, /^secret-scan: ok \(1 Dateien\)$/m);
	});

	it('sauberes Repo: Exit 0', () => {
		track('e.txt', 'nichts zu sehen\n');
		const res = scan();
		assert.equal(res.status, 0);
		assert.match(res.stdout, /^secret-scan: ok \(1 Dateien\)$/m);
	});

	it('überspringt Binär-Endungen wie .png', () => {
		track('f.png', `${FAKE_TOKEN}\n`);
		const res = scan();
		assert.equal(res.status, 0);
		assert.match(res.stdout, /^secret-scan: ok \(0 Dateien\)$/m);
	});
});
