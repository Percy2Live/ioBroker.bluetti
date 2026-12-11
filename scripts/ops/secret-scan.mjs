// Secret-Scan über alle von git getrackten Dateien. Gibt nie den gefundenen Wert aus.
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';

const SKIP_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.pdf', '.zip', '.ico', '.tgz']);

const PATTERNS = [
	{ name: 'GitHub-PAT', regex: /github_pat_[A-Za-z0-9_]{22,}/ },
	{ name: 'GitHub-Token', regex: /\bgh[pousr]_[A-Za-z0-9]{20,}/ },
	{ name: 'AWS-Key', regex: /\bAKIA[0-9A-Z]{16}\b/ },
	{ name: 'Private-Key', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
	{
		name: 'Secret-Zuweisung',
		regex: /\b(password|passwd|secret|api[_-]?key|token)\b\s*[:=]\s*['"`][^'"`\s]{8,}/i,
	},
];

const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);

let scanned = 0;
let findings = 0;

for (const file of files) {
	if (SKIP_EXTENSIONS.has(extname(file).toLowerCase())) {
		continue;
	}
	const full = join(root, file);
	let stat;
	try {
		stat = lstatSync(full);
	} catch {
		continue; // getrackt, aber im Arbeitsbaum gelöscht
	}
	if (stat.isSymbolicLink() || !stat.isFile()) {
		continue;
	}
	scanned++;
	const lines = readFileSync(full, 'utf8').split('\n');
	lines.forEach((line, index) => {
		for (const { name, regex } of PATTERNS) {
			if (regex.test(line)) {
				console.log(`${file}:${index + 1}: ${name}`);
				findings++;
			}
		}
	});
}

if (findings > 0) {
	console.log(`secret-scan: ${findings} Fund(e)`);
	process.exit(1);
}
console.log(`secret-scan: ok (${scanned} Dateien)`);
