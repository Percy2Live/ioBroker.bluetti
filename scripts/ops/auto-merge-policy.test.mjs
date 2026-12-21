import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
	BASE_CONTEXT_TRIGGER,
	checkAutoMergeConfig,
	findBaseContextTrigger,
	findUnversionedIoBrokerActions,
	parseAutoMergeConfig,
} from './auto-merge-policy.mjs';

const GITHUB_DIR = new URL('../../.github/', import.meta.url);
const WORKFLOWS_DIR = new URL('workflows/', GITHUB_DIR);

const TARGET_CONFIG = `# Auto-merge rules for Dependabot PRs (schema of iobroker-bot-orga/action-automerge-dependabot)
# Major updates are never merged automatically.
- match:
    dependency_type: production
    update_type: "semver:patch"
- match:
    dependency_type: development
    update_type: "semver:minor"
- match:
    dependency_type: package-lock
    update_type: "semver:minor"
`;

const OLD_SCHEMA = `# Auto-merge configuration
# Dependabot PRs are auto-merged once CI passes
minActors:
  - dependabot[bot]
mergeMethod: squash
deleteBranchAfterMerge: true`;

describe('auto-merge.yml', () => {
	it('echte Datei hat keine Befunde', () => {
		const text = readFileSync(new URL('auto-merge.yml', GITHUB_DIR), 'utf8');
		assert.deepEqual(checkAutoMergeConfig(text), []);
	});

	it('Zielinhalt-Fixture hat keine Befunde und drei Regeln', () => {
		assert.deepEqual(checkAutoMergeConfig(TARGET_CONFIG), []);
		assert.equal(parseAutoMergeConfig(TARGET_CONFIG).length, 3);
	});

	it('altes Objekt-Schema ist ein Befund', () => {
		const findings = checkAutoMergeConfig(OLD_SCHEMA);
		assert.equal(findings.length, 1);
		assert.match(findings[0], /^auto-merge\.yml:3: unbekannte Zeile$/);
	});

	it('production mit semver:minor ist ein Befund', () => {
		const text = TARGET_CONFIG.replace('"semver:patch"', '"semver:minor"');
		const findings = checkAutoMergeConfig(text);
		assert.equal(findings.length, 1);
		assert.match(findings[0], /^Regeln weichen ab: /);
	});

	it('zusätzliche Major-Regel ist ein Befund', () => {
		const text = `${TARGET_CONFIG}- match:\n    dependency_type: development\n    update_type: "semver:major"\n`;
		const findings = checkAutoMergeConfig(text);
		assert.ok(findings.includes('Major-Regel: development'), findings.join('\n'));
	});

	it('fehlende, doppelte und verwaiste Schlüssel sind Befunde', () => {
		const missing = '- match:\n    dependency_type: production\n';
		assert.ok(checkAutoMergeConfig(missing).some(f => f.startsWith('Regel 1 ohne')));
		const duplicate = '- match:\n    update_type: a\n    update_type: b\n';
		assert.match(checkAutoMergeConfig(duplicate)[0], /^auto-merge\.yml:3: update_type doppelt/);
		const orphan = '    update_type: a\n';
		assert.match(checkAutoMergeConfig(orphan)[0], /^auto-merge\.yml:1: update_type außerhalb/);
	});

	it('fehlende Regel ist ein Befund', () => {
		const text = TARGET_CONFIG.split('- match:').slice(0, 3).join('- match:');
		assert.equal(checkAutoMergeConfig(text).length, 1);
	});
});

describe('Workflow-Trigger', () => {
	it('keine Workflow-Datei nutzt den Base-Kontext-Trigger', () => {
		const files = readdirSync(WORKFLOWS_DIR)
			.filter(name => /\.ya?ml$/.test(name))
			.map(name => ({
				path: `.github/workflows/${name}`,
				text: readFileSync(new URL(name, WORKFLOWS_DIR), 'utf8'),
			}));
		assert.ok(files.length > 0, 'keine Workflow-Dateien gefunden');
		assert.deepEqual(findBaseContextTrigger(files), []);
	});

	it('Trigger in Zeile 3 wird als <path>:3 gemeldet', () => {
		const text = `name: x\non:\n  ${BASE_CONTEXT_TRIGGER}:\n    types: [opened]\n`;
		const path = '.github/workflows/x.yml';
		assert.deepEqual(findBaseContextTrigger([{ path, text }]), [`${path}:3`]);
	});
});

describe('Action-Refs', () => {
	it('ioBroker-Actions nutzen einen Versions-Tag', () => {
		const files = readdirSync(WORKFLOWS_DIR)
			.filter(name => /\.ya?ml$/.test(name))
			.map(name => ({
				path: `.github/workflows/${name}`,
				text: readFileSync(new URL(name, WORKFLOWS_DIR), 'utf8'),
			}));
		assert.ok(files.length > 0, 'keine Workflow-Dateien gefunden');
		assert.deepEqual(findUnversionedIoBrokerActions(files), []);
	});

	it('SHA-, Branch- und fehlender Ref einer ioBroker-Action sind Befunde, Tags und Fremd-Actions nicht', () => {
		const text = [
			'steps:',
			'  - uses: iobroker-bot-orga/action-automerge-dependabot@cdb8d11b3ff0bd8f3b4e9ee41886c187be641fb4 # v1',
			'  - uses: ioBroker/testing-action-check@main',
			'  - uses: iobroker/testing-action-adapter',
			'  - uses: ioBroker/testing-action-deploy@v1',
			'  - uses: actions/checkout@0123456789abcdef0123456789abcdef01234567',
			'  - uses: ./local-action',
			'',
		].join('\n');
		const path = '.github/workflows/x.yml';
		assert.deepEqual(findUnversionedIoBrokerActions([{ path, text }]), [
			`${path}:2: iobroker-bot-orga/action-automerge-dependabot@cdb8d11b3ff0bd8f3b4e9ee41886c187be641fb4`,
			`${path}:3: ioBroker/testing-action-check@main`,
			`${path}:4: iobroker/testing-action-adapter`,
		]);
	});
});
