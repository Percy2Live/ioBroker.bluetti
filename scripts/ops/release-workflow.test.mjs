import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const WORKFLOW = readFileSync(new URL('../../.github/workflows/test-and-release.yml', import.meta.url), 'utf8');
const TEST_JOBS = {
	'adapter-tests': ['ubuntu-latest', 'windows-latest'],
	'adapter-tests-macos': ['macos-latest'],
};

// Reads only the format of test-and-release.yml. Whatever it does not understand is a finding, never "ok".
function parseJobs(text, findings) {
	const jobs = new Map();
	let inJobs = false;
	let job;
	let block;
	for (const [index, line] of text.split(/\r?\n/).entries()) {
		if (/^\s*(#.*)?$/.test(line)) {
			continue;
		}
		if (/^\S/.test(line)) {
			inJobs = line === 'jobs:';
			continue;
		}
		if (!inJobs) {
			continue;
		}
		const jobName = /^ {2}([\w-]+):$/.exec(line)?.[1];
		const [, key, value = ''] = /^ {4}([\w-]+):(?: +(.+?))? *$/.exec(line) ?? [];
		if (jobName && !jobs.has(jobName)) {
			job = new Map();
			jobs.set(jobName, job);
			block = undefined;
		} else if (job && key && !job.has(key)) {
			block = [];
			job.set(key, { value, block });
		} else if (block && /^ {5}/.test(line)) {
			block.push(line);
		} else {
			findings.push(`Zeile ${index + 1}: nicht verstanden`);
		}
	}
	return jobs;
}

// `[a, b]`, with `scalar` also `a`; sorted and without duplicates. undefined: missing or not understood.
function readList(field, { scalar = false } = {}) {
	if (!field || field.block.length > 0) {
		return undefined;
	}
	const inline = /^\[([\w.-]+(?:, *[\w.-]+)*)\]$/.exec(field.value)?.[1];
	const items = inline?.split(/, */) ?? (scalar && /^[\w.-]+$/.test(field.value) ? [field.value] : undefined);
	return items && [...new Set(items)].sort();
}

function readMatrix(job, name, findings) {
	const [head, ...lines] = job.get('strategy')?.block ?? [];
	const matrix = {};
	if (head !== '      matrix:') {
		findings.push(`${name}.strategy: matrix fehlt oder nicht verstanden`);
		return matrix;
	}
	for (const line of lines) {
		// include/exclude would change what the job runs on, so only these two keys are understood.
		const [, key, value] = /^ {8}(os|node-version): (.+?) *$/.exec(line) ?? [];
		if (!key || key in matrix) {
			findings.push(`${name}.strategy: nicht verstanden: ${line.trim()}`);
		} else {
			matrix[key] = readList({ value, block: [] });
		}
	}
	return matrix;
}

function readSteps(job) {
	const field = job.get('steps');
	return field?.value === '' && field.block.length > 0 ? field.block.join('\n') : undefined;
}

function readCondition(field) {
	if (!field) {
		return '';
	}
	if (/^[|>][+-]?$/.test(field.value)) {
		return field.block.length > 0 ? field.block.join('\n') : undefined;
	}
	return /^[^&*]/.test(field.value) && field.block.length === 0 ? field.value : undefined;
}

function checkReleaseWorkflow(text) {
	const findings = [];
	const jobs = parseJobs(text, findings);
	const deploy = jobs.get('deploy') ?? new Map();

	const needs = readList(deploy.get('needs'), { scalar: true }) ?? [];
	if (String(needs) !== 'adapter-tests,check-and-lint') {
		findings.push(`deploy.needs: [${needs.join(', ')}] statt check-and-lint und adapter-tests`);
	}

	const tests = [];
	for (const [name, expected] of Object.entries(TEST_JOBS)) {
		const job = jobs.get(name);
		if (!job) {
			findings.push(`${name}: Job fehlt`);
			continue;
		}
		if (job.get('runs-on')?.value !== '${{ matrix.os }}') {
			findings.push(`${name}.runs-on: nicht \${{ matrix.os }}`);
		}
		const matrix = readMatrix(job, name, findings);
		if (String(matrix.os) !== String(expected)) {
			findings.push(`${name}: os [${matrix.os?.join(', ')}] statt [${expected.join(', ')}]`);
		}
		tests.push({ 'node-version': String(matrix['node-version'] ?? ''), steps: readSteps(job) ?? '' });
	}
	if (tests.length === 2) {
		for (const field of ['node-version', 'steps']) {
			if (!tests[0][field] || tests[0][field] !== tests[1][field]) {
				findings.push(`adapter-tests-macos: ${field} fehlt oder weicht von adapter-tests ab`);
			}
		}
	}

	const condition = readCondition(deploy.get('if'));
	if (condition === undefined) {
		findings.push('deploy.if: nicht verstanden');
	} else if (/\b(always|failure|cancelled)\s*\(/i.test(condition)) {
		findings.push('deploy.if: Statusfunktion, deploy liefe trotz roter Tests');
	}
	for (const name of needs) {
		const fields = [...(jobs.get(name) ?? [])];
		const tolerant = ([key, { block }]) => [key, ...block].some(line => line.includes('continue-on-error'));
		if (fields.some(tolerant)) {
			findings.push(`${name}: continue-on-error, deploy liefe trotz roter Tests`);
		}
	}
	return findings;
}

function findingsAfter(search, replacement) {
	const changed = WORKFLOW.replace(search, replacement);
	assert.notEqual(changed, WORKFLOW, `Ersetzung greift nicht: ${search}`);
	return checkReleaseWorkflow(changed);
}

describe('test-and-release.yml', () => {
	it('echter Workflow hat keine Befunde', () => {
		assert.deepEqual(checkReleaseWorkflow(WORKFLOW), []);
	});

	it('meldet macOS im Release-Pfad', () => {
		assert.deepEqual(findingsAfter('windows-latest]', 'windows-latest, macos-latest]'), [
			'adapter-tests: os [macos-latest, ubuntu-latest, windows-latest] statt [ubuntu-latest, windows-latest]',
		]);
		assert.deepEqual(findingsAfter(', adapter-tests]', ', adapter-tests, adapter-tests-macos]'), [
			'deploy.needs: [adapter-tests, adapter-tests-macos, check-and-lint] statt check-and-lint und adapter-tests',
		]);
	});

	it('meldet fehlende Ubuntu- oder Windows-Tests im Release-Pfad', () => {
		assert.deepEqual(findingsAfter(', adapter-tests]', ']'), [
			'deploy.needs: [check-and-lint] statt check-and-lint und adapter-tests',
		]);
		assert.deepEqual(findingsAfter(', windows-latest]', ']'), [
			'adapter-tests: os [ubuntu-latest] statt [ubuntu-latest, windows-latest]',
		]);
	});

	it('meldet Bedingungen, die rote Tests übergehen', () => {
		assert.deepEqual(findingsAfter('if: |\n', 'if: |\n      always() &&\n'), [
			'deploy.if: Statusfunktion, deploy liefe trotz roter Tests',
		]);
		assert.deepEqual(findingsAfter('  adapter-tests:\n', '  adapter-tests:\n    continue-on-error: true\n'), [
			'adapter-tests: continue-on-error, deploy liefe trotz roter Tests',
		]);
	});

	it('meldet abweichende macOS-Tests', () => {
		assert.deepEqual(findingsAfter(/ {2}adapter-tests-macos:[\s\S]*?(?= {2}# Deploys)/, ''), [
			'adapter-tests-macos: Job fehlt',
		]);
		assert.deepEqual(findingsAfter(/(adapter-tests-macos:[\s\S]*?), 26\.x\]/, '$1]'), [
			'adapter-tests-macos: node-version fehlt oder weicht von adapter-tests ab',
		]);
		assert.deepEqual(findingsAfter(/(adapter-tests-macos:[\s\S]*?)build: true/, '$1build: false'), [
			'adapter-tests-macos: steps fehlt oder weicht von adapter-tests ab',
		]);
	});

	it('meldet Zeilen, die der Parser nicht versteht', () => {
		const blockList = findingsAfter('needs: [check-and-lint, adapter-tests]', 'needs:\n      - adapter-tests');
		assert.deepEqual(blockList, ['deploy.needs: [] statt check-and-lint und adapter-tests']);
		assert.deepEqual(findingsAfter('matrix:\n', 'matrix:\n        include: [{ os: macos-latest }]\n'), [
			'adapter-tests.strategy: nicht verstanden: include: [{ os: macos-latest }]',
		]);
	});
});
