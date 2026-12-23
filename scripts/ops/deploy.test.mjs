import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runOps } from './deploy.mjs';
import { AdminError } from './iob-admin.mjs';
import { saveState } from './ops-config.mjs';

const START = Date.parse('2026-12-11T12:00:00Z');
const PROJECT = fileURLToPath(new URL('../../project', import.meta.url));
const INSTALL = version => `url iobroker.bluetti@${version}`;

let dir;
let opsEnv;
let stateFile;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'deploy-'));
	opsEnv = join(dir, 'ops.env');
	stateFile = join(dir, 'state', 'deploy.json');
	const values = {
		IOB_HOST: '127.0.0.1',
		IOB_SIMPLE_API_PORT: '8087',
		IOB_ADMIN_PORT: '8081',
		IOB_HOST_OBJECT: 'system.host.iobroker',
		IOB_SECRET_FILE: join(dir, 'secret'),
		BLUETTI_STATE_FILE: stateFile,
	};
	writeFileSync(
		opsEnv,
		Object.entries(values)
			.map(([k, v]) => `${k}=${v}`)
			.join('\n'),
	);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const readState = () => JSON.parse(readFileSync(stateFile, 'utf8'));

// Fake-Instanz: exec installiert bei Exit 0 die Version; health ist grün, wenn sie installiert und nicht kaputt ist.
function harness({
	published = true,
	installed = '1.0.2',
	telemetry = false,
	execute = true,
	execCodes = [],
	broken = [],
	redPolls = 0,
	args = ['1.0.1'],
	command = 'deploy',
	connectError,
	refs = {},
	versions = {},
	changed = [],
} = {}) {
	let t = START;
	const calls = [];
	const stateAtExec = [];
	const lines = [];
	const stdout = [];
	const gitCalls = [];
	const resolve = ref => {
		if (!Object.hasOwn(refs, ref)) {
			throw new Error(`unbekannter Ref ${ref}`);
		}
		return refs[ref];
	};
	const instance = { version: installed };
	let polls = 0;
	const admin = {
		permissions: async () => (calls.push('permissions'), { execute }),
		exec: async cmd => {
			calls.push(cmd);
			stateAtExec.push(existsSync(stateFile) ? readState() : null);
			const code = execCodes.shift() ?? 0;
			if (code === 'throw') {
				throw new AdminError('Admin-Verbindung geschlossen');
			}
			if (code === 0 && cmd.startsWith('url ')) {
				instance.version = cmd.split('@')[1];
			}
			return { code, out: cmd === 'version bluetti' ? ' 1.0.2\n' : '' };
		},
		close: () => calls.push('close'),
	};
	const deps = {
		npmView: async v => (calls.push('npmView'), published ? v : ''),
		readInstance: async () => (
			calls.push('readInstance'),
			{ installedVersion: installed, telemetryFresh: telemetry }
		),
		connectAdmin: async () => {
			calls.push('connect');
			if (connectError) {
				throw connectError;
			}
			return admin;
		},
		health: async v => {
			calls.push(`health ${v}`);
			const green = instance.version === v && !broken.includes(v) && (v !== args[0] || ++polls > redPolls);
			return green ? 0 : 1;
		},
		sleep: async ms => {
			t += ms;
		},
		now: () => t,
		// Git-Fake: refs (Ref -> Commit-SHA), versions (Ref -> version in package.json), changed (Diff-Liste).
		git: async argv => {
			calls.push(`git ${argv[0]}`);
			gitCalls.push(argv);
			if (argv[0] === 'rev-parse') {
				return resolve(argv.at(-1).replace('^{commit}', ''));
			}
			if (argv[0] === 'show') {
				const ref = argv[1].split(':')[0];
				resolve(ref);
				return JSON.stringify({ version: versions[ref] });
			}
			resolve(argv[2]);
			resolve(argv[3]);
			return changed.join('\n');
		},
	};
	const run = async () => {
		const code = await runOps({
			command,
			args,
			opsEnvPath: opsEnv,
			deps,
			out: line => (lines.push(line), stdout.push(line)),
			err: line => lines.push(line),
		});
		return { code, text: lines.join('\n') };
	};
	return {
		run,
		calls,
		stateAtExec,
		lines,
		stdout,
		gitCalls,
		elapsed: () => t - START,
		execCalls: () => calls.filter(c => c.startsWith('url ') || c === 'version bluetti'),
	};
}

describe('deploy', () => {
	it('D2: Normalfall - Reihenfolge, Zustand vor exec, current/previous/deployed_at', async () => {
		const h = harness({ telemetry: true });
		const { code, text } = await h.run();
		assert.equal(code, 0);
		assert.deepEqual(h.calls, [
			'npmView',
			'readInstance',
			'connect',
			'permissions',
			INSTALL('1.0.1'),
			'health 1.0.1',
			'close',
		]);
		assert.deepEqual(h.stateAtExec[0].current, '1.0.2');
		assert.deepEqual(h.stateAtExec[0].previous, '1.0.2');
		assert.equal(h.stateAtExec[0].last_action.result, 'running');
		assert.equal(h.stateAtExec[0].baseline.telemetryFresh, true);
		const state = readState();
		assert.equal(state.current, '1.0.1');
		assert.equal(state.previous, '1.0.2');
		assert.equal(state.deployed_at, new Date(START).toISOString());
		assert.deepEqual(state.last_action, {
			kind: 'deploy',
			target: '1.0.1',
			at: new Date(START).toISOString(),
			result: 'ok',
		});
		assert.match(text, /^MUTATION 2026-12-11T12:00:00.000Z url iobroker\.bluetti@1\.0\.1$/m);
		assert.match(text, /^deploy: ok 1\.0\.2 -> 1\.0\.1$/m);
		assert.equal(statSync(stateFile).mode & 0o777, 0o600);
	});

	it('wartet auf das erste Grün, health alle 15 s', async () => {
		const h = harness({ redPolls: 2 });
		assert.equal((await h.run()).code, 0);
		assert.equal(h.calls.filter(c => c === 'health 1.0.1').length, 3);
		assert.equal(h.elapsed(), 30_000);
	});

	it('D3: unveröffentlichte Version - Exit 2, kein Admin-Kontakt', async () => {
		const h = harness({ published: false });
		const { code, text } = await h.run();
		assert.equal(code, 2);
		assert.match(text, /nicht veröffentlicht/);
		assert.deepEqual(h.calls, ['npmView']);
		assert.equal(existsSync(stateFile), false);
	});

	it('Version im falschen Format - Exit 2 ohne npm-Aufruf', async () => {
		for (const args of [['1.0'], ['latest'], [], ['1.0.1', '1.0.0']]) {
			const h = harness({ args });
			assert.equal((await h.run()).code, 2);
			assert.deepEqual(h.calls, []);
		}
	});

	it('D4: execute false - Exit 2, kein exec, Zustandsdatei unverändert', async () => {
		const h = harness({ execute: false });
		const before = { current: '1.0.2', previous: '1.0.0', deployed_at: null };
		saveState(stateFile, before);
		const { code, text } = await h.run();
		assert.equal(code, 2);
		assert.match(text, /execute/);
		assert.equal(h.execCalls().length, 0);
		assert.deepEqual(readState(), before);
	});

	it('Login-Fehler - Exit 2 ohne Zustandsdatei', async () => {
		const h = harness({ connectError: new AdminError('Admin-Login: HTTP 401') });
		const { code, text } = await h.run();
		assert.equal(code, 2);
		assert.match(text, /HTTP 401/);
		assert.equal(existsSync(stateFile), false);
	});

	it('D5: Install-Fehler - Auto-Rollback auf die vorherige Version, Exit 1', async () => {
		const h = harness({ execCodes: [1] });
		const { code, text } = await h.run();
		assert.equal(code, 1);
		assert.deepEqual(h.execCalls(), [INSTALL('1.0.1'), INSTALL('1.0.2')]);
		assert.match(text, /^AUTO-ROLLBACK 2026-12-11T12:00:00.000Z$/m);
		assert.equal(readState().last_action.result, 'rolled_back');
		assert.equal(readState().current, '1.0.2');
	});

	it('D6: health bleibt 300 s rot - Auto-Rollback, Exit 1', async () => {
		const h = harness({ broken: ['1.0.1'] });
		const { code, text } = await h.run();
		assert.equal(code, 1);
		assert.deepEqual(h.execCalls(), [INSTALL('1.0.1'), INSTALL('1.0.2')]);
		assert.equal(h.calls.filter(c => c === 'health 1.0.1').length, 21);
		assert.equal(h.elapsed(), 300_000);
		assert.match(text, /AUTO-ROLLBACK/);
		const state = readState();
		assert.deepEqual([state.current, state.previous, state.last_action.result], ['1.0.2', '1.0.1', 'rolled_back']);
	});

	it('D7: Auto-Rollback scheitert - Exit 3, genau 2 exec-Aufrufe, result failed', async () => {
		const h = harness({ execCodes: [1, 1] });
		const { code, text } = await h.run();
		assert.equal(code, 3);
		assert.equal(h.execCalls().length, 2);
		assert.match(text, /ROLLBACK FEHLGESCHLAGEN – keine weiteren Versuche/);
		assert.equal(readState().last_action.result, 'failed');
	});

	it('Rollback grün aber health rot - Exit 3, kein dritter Installationsversuch', async () => {
		const h = harness({ broken: ['1.0.1', '1.0.2'] });
		assert.equal((await h.run()).code, 3);
		assert.equal(h.execCalls().length, 2);
		assert.equal(readState().last_action.result, 'failed');
	});

	it('Verbindungsabbruch beim Installieren zählt als Fehlschlag - Auto-Rollback', async () => {
		const h = harness({ execCodes: ['throw'] });
		const { code, text } = await h.run();
		assert.equal(code, 1);
		assert.match(text, /Installation fehlgeschlagen: Admin-Verbindung geschlossen/);
		assert.equal(h.execCalls().length, 2);
	});
});

const TAG = 'demo-feature-v1';
const SHA = { tag: 'a'.repeat(40), head: 'b'.repeat(40), old: 'c'.repeat(40), release: 'd'.repeat(40) };

describe('deploy mit Feature-Tag', () => {
	const options = {
		args: [TAG],
		refs: { [`refs/tags/${TAG}`]: SHA.tag, 'refs/tags/v1.1.1': SHA.release },
		versions: { [`refs/tags/${TAG}`]: '1.1.1' },
	};

	it('Feature-Tag installiert die Version am Tag', async () => {
		const h = harness(options);
		const { code, text } = await h.run();
		assert.equal(code, 0);
		assert.deepEqual(h.calls, [
			'git rev-parse',
			'git show',
			'git diff',
			'npmView',
			'readInstance',
			'connect',
			'permissions',
			INSTALL('1.1.1'),
			'health 1.1.1',
			'close',
		]);
		const state = readState();
		assert.deepEqual([state.current, state.previous, state.last_action.target], ['1.1.1', '1.0.2', '1.1.1']);
		assert.doesNotMatch(readFileSync(stateFile, 'utf8'), /demo-feature/);
		assert.match(text, /^2026-12-11T12:00:00.000Z Tag demo-feature-v1 \(a{12}\) -> Version 1\.1\.1$/m);
		assert.match(text, /^deploy: ok 1\.0\.2 -> 1\.1\.1$/m);
	});

	it('Feature-Tag mit abweichendem Adapter-Stand - Exit 2', async () => {
		for (const [variant, message] of [
			[{ changed: ['src/main.ts'] }, /demo-feature-v1 weicht von v1\.1\.1 ab: src\/main\.ts$/m],
			[{ refs: {} }, /refs\/tags\/demo-feature-v1 nicht auflösbar/],
			[{ refs: { [`refs/tags/${TAG}`]: SHA.tag } }, /demo-feature-v1: Vergleich mit v1\.1\.1 nicht möglich/],
			[{ versions: { [`refs/tags/${TAG}`]: 'next' } }, /ohne Version im Format/],
		]) {
			const h = harness({ ...options, ...variant });
			const { code, text } = await h.run();
			assert.equal(code, 2);
			assert.match(text, message);
			assert.equal(h.calls.filter(c => !c.startsWith('git ')).length, 0);
			assert.equal(existsSync(stateFile), false);
		}
		const h = harness({ ...options, changed: ['src/main.ts'] });
		await h.run();
		assert.deepEqual(h.gitCalls.at(-1), [
			'diff',
			'--name-only',
			'refs/tags/v1.1.1',
			`refs/tags/${TAG}`,
			'--',
			'src',
			'admin',
			'io-package.json',
			':(exclude,glob)src/**/*.test.ts',
		]);
	});
});

describe('live-sha', () => {
	const options = {
		command: 'live-sha',
		args: [],
		refs: { HEAD: SHA.head, 'refs/tags/v1.0.2': SHA.old },
		versions: { HEAD: '1.1.1' },
	};

	it('live-sha vor und nach dem Update', async () => {
		for (const [installed, sha] of [
			['1.0.2', SHA.old],
			['1.1.1', SHA.head],
		]) {
			const h = harness({ ...options, installed });
			assert.equal((await h.run()).code, 0);
			assert.deepEqual(h.lines, [sha]);
			assert.deepEqual(h.stdout, [sha]);
			assert.deepEqual(h.calls, ['readInstance', 'git show', 'git rev-parse']);
			assert.equal(existsSync(stateFile), false);
		}
		// Tag v1.0.0 fehlt; installedVersion ist kein x.y.z.
		for (const installed of ['1.0.0', 'latest']) {
			const h = harness({ ...options, installed });
			assert.equal((await h.run()).code, 1);
			assert.deepEqual(h.stdout, []);
			assert.equal(h.lines.length, 1);
		}
		assert.equal((await harness({ ...options, args: ['1.0.2'] }).run()).code, 2);
		rmSync(opsEnv);
		const h = harness(options);
		assert.equal((await h.run()).code, 1);
		assert.deepEqual(h.stdout, []);
		assert.deepEqual(h.calls, []);
	});

	it('./project live-sha ohne API - Exit 1', async () => {
		// Port belegen und wieder freigeben: dort lauscht danach niemand.
		const server = createServer();
		await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
		const { port } = server.address();
		await new Promise(resolve => server.close(resolve));
		writeFileSync(opsEnv, readFileSync(opsEnv, 'utf8').replace('PORT=8087', `PORT=${port}`));

		const res = spawnSync(PROJECT, ['live-sha'], {
			env: { ...process.env, BLUETTI_OPS_ENV: opsEnv },
			encoding: 'utf8',
		});
		assert.equal(res.status, 1);
		assert.equal(res.stdout, '');
		assert.match(res.stderr, /^live-sha: Simple API: .*ECONNREFUSED$/m);
	});
});

describe('rollback', () => {
	const stateBefore = {
		current: '1.0.1',
		previous: '1.0.2',
		deployed_at: null,
		baseline: { telemetryFresh: false, at: 'x' },
	};

	it('D8: installiert previous und tauscht current/previous', async () => {
		saveState(stateFile, stateBefore);
		const h = harness({ command: 'rollback', args: [], installed: '1.0.1' });
		const { code, text } = await h.run();
		assert.equal(code, 0);
		assert.deepEqual(h.calls, ['connect', 'permissions', INSTALL('1.0.2'), 'health 1.0.2', 'close']);
		assert.equal(h.stateAtExec[0].last_action.result, 'running');
		const state = readState();
		assert.deepEqual([state.current, state.previous], ['1.0.2', '1.0.1']);
		assert.deepEqual(
			[state.last_action.kind, state.last_action.target, state.last_action.result],
			['rollback', '1.0.2', 'ok'],
		);
		assert.equal(state.deployed_at, new Date(START).toISOString());
		assert.match(text, /^rollback: ok 1\.0\.1 -> 1\.0\.2$/m);
	});

	it('D8: ohne Zustandsdatei - Exit 2 ohne Admin-Kontakt', async () => {
		const h = harness({ command: 'rollback', args: [] });
		assert.equal((await h.run()).code, 2);
		assert.deepEqual(h.calls, []);
	});

	it('Install-Fehler oder rotes health - Exit 3 ohne weiteren Versuch', async () => {
		for (const options of [{ execCodes: [1] }, { broken: ['1.0.2'] }]) {
			saveState(stateFile, stateBefore);
			const h = harness({ command: 'rollback', args: [], installed: '1.0.1', ...options });
			const { code, text } = await h.run();
			assert.equal(code, 3);
			assert.equal(h.execCalls().length, 1);
			assert.match(text, /ROLLBACK FEHLGESCHLAGEN – keine weiteren Versuche/);
			assert.equal(readState().last_action.result, 'failed');
		}
	});
});

describe('admin-probe', () => {
	it('gibt execute und installierte Version aus, Exit 0, ohne Zustandsdatei', async () => {
		const h = harness({ command: 'admin-probe', args: [] });
		const { code, text } = await h.run();
		assert.equal(code, 0);
		assert.match(text, /^execute: true$/m);
		assert.match(text, /^installed: 1\.0\.2$/m);
		assert.deepEqual(h.execCalls(), ['version bluetti']);
		assert.equal(existsSync(stateFile), false);
	});

	it('ohne execute - Exit 1, kein exec', async () => {
		const h = harness({ command: 'admin-probe', args: [], execute: false });
		const { code, text } = await h.run();
		assert.equal(code, 1);
		assert.match(text, /^execute: false$/m);
		assert.equal(h.execCalls().length, 0);
	});

	it('cmdExit ungleich 0 - Exit 1', async () => {
		assert.equal((await harness({ command: 'admin-probe', args: [], execCodes: [1] }).run()).code, 1);
	});
});

it('unbekannter Befehl - Exit 2', async () => {
	assert.equal((await harness({ command: 'upgrade' }).run()).code, 2);
});
