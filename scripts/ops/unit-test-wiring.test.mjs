import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { matchesGlob } from 'node:path';
import { describe, it } from 'node:test';

const ROOT = new URL('../../', import.meta.url);
const readJson = path => JSON.parse(readFileSync(new URL(path, ROOT), 'utf8'));

describe('Unit-Test-Verdrahtung', () => {
	it('jede src-Testdatei liegt im Mocha-spec und test:unit existiert', () => {
		const { scripts } = readJson('package.json');
		const { spec } = readJson('test/mocharc.custom.json');

		assert.ok(scripts['test:unit'], 'scripts.test:unit fehlt (testing-action-adapter ruft es auf)');
		assert.ok(
			scripts['test:ts'].includes('--config test/mocharc.custom.json'),
			'test:ts nutzt die Mocha-Config nicht',
		);
		const positional = scripts['test:ts'].split(/\s+/).filter(arg => arg.endsWith('.test.ts'));
		assert.deepEqual(positional, [], 'test:ts darf kein Glob-Argument enthalten (die Shell expandiert es)');
		assert.ok(Array.isArray(spec) && spec.length > 0, 'spec in test/mocharc.custom.json fehlt oder ist leer');

		const files = readdirSync(new URL('src/', ROOT), { recursive: true })
			.map(name => `src/${String(name).replaceAll('\\', '/')}`)
			.filter(name => name.endsWith('.test.ts'));
		assert.ok(files.includes('src/main.test.ts'), 'src/main.test.ts nicht gefunden');
		const missed = files.filter(file => !spec.some(pattern => matchesGlob(file, pattern)));
		assert.deepEqual(missed, [], `nicht vom Mocha-spec erfasst: ${missed.join(', ')}`);
	});
});
