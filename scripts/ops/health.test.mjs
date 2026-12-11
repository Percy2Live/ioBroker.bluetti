import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runHealth } from './health.mjs';

const SCRIPT = fileURLToPath(new URL('./health.mjs', import.meta.url));
const PROJECT = fileURLToPath(new URL('../../project', import.meta.url));
const NOW = Date.parse('2026-12-11T12:00:00Z');
const SENTINEL = 'SENTINEL-NATIVE-123';
const MIN = 60 * 1000;

// Fixture-Antworten je Simple-API-Id; ageS ist das Alter von info.connection.ts in Sekunden.
function fixtures({ alive = true, version = '1.0.2', pollInterval = 300, ageS = 60, telemetry = false } = {}) {
	const native = { clientId: SENTINEL, clientSecret: SENTINEL };
	if (pollInterval !== undefined) {
		native.pollInterval = pollInterval;
	}
	return {
		'system.adapter.bluetti.0.alive': { val: alive, ack: true },
		'system.adapter.bluetti.0': { _id: 'system.adapter.bluetti.0', common: { installedVersion: version }, native },
		'bluetti.0.info.connection': { val: true, ts: NOW - ageS * 1000 },
		'bluetti.0.health.telemetryFresh': { val: telemetry, ack: true },
	};
}

let server;
let routes;
let dir;
let opsEnv;
let stateFile;

before(async () => {
	server = createServer((req, res) => {
		const id = decodeURIComponent(req.url.replace(/^\/get\//, ''));
		const route = routes[id];
		if (route === undefined) {
			res.writeHead(404).end(JSON.stringify({ error: `datapoint "${id}" not found` }));
		} else if (typeof route === 'string') {
			res.writeHead(200).end(route);
		} else if (route.status) {
			res.writeHead(route.status).end(route.body);
		} else {
			res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(route));
		}
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
});

after(() => new Promise(resolve => server.close(resolve)));

beforeEach(() => {
	routes = fixtures();
	dir = mkdtempSync(join(tmpdir(), 'health-'));
	opsEnv = join(dir, 'ops.env');
	stateFile = join(dir, 'deploy.json');
	writeOpsEnv();
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function writeOpsEnv(overrides = {}) {
	const values = {
		IOB_HOST: '127.0.0.1',
		IOB_SIMPLE_API_PORT: String(server.address().port),
		BLUETTI_STATE_FILE: stateFile,
		...overrides,
	};
	const lines = ['# Testdatei', ''];
	for (const [key, value] of Object.entries(values)) {
		if (value !== undefined) {
			lines.push(`${key}=${value}`);
		}
	}
	writeFileSync(opsEnv, lines.join('\n'));
}

function writeState(state) {
	writeFileSync(stateFile, JSON.stringify(state));
}

async function health(args = ['1.0.2'], options = {}) {
	const out = [];
	const err = [];
	const code = await runHealth({
		args,
		opsEnvPath: opsEnv,
		now: () => NOW,
		out: line => out.push(line),
		err: line => err.push(line),
		...options,
	});
	return { code, out: out.join('\n'), err: err.join('\n'), all: [...out, ...err].join('\n') };
}

function iso(minutesAgo) {
	return new Date(NOW - minutesAgo * MIN).toISOString();
}

// Asynchron, damit der Fake-Server im selben Prozess weiter antworten kann.
function spawnCli(command, args, env) {
	return new Promise(resolve => {
		const child = spawn(command, args, { env: { ...process.env, ...env } });
		let stdout = '';
		let stderr = '';
		child.stdout.on('data', chunk => (stdout += chunk));
		child.stderr.on('data', chunk => (stderr += chunk));
		child.on('close', status => resolve({ status, stdout, stderr }));
	});
}

describe('health: Bedingungen', () => {
	it('H1: grün bei alive, passender Version und frischem Zeitstempel', async () => {
		const res = await health();
		assert.equal(res.code, 0);
		assert.match(res.out, /^ok alive: true \(soll true\)$/m);
		assert.match(res.out, /^ok version: 1\.0\.2 \(soll 1\.0\.2\)$/m);
		assert.match(res.out, /^ok poll: 60 s alt \(soll < 1800 s\)$/m);
		assert.match(res.out, /^health: ok$/m);
	});

	it('H2: alive false ist rot', async () => {
		routes = fixtures({ alive: false });
		const res = await health();
		assert.equal(res.code, 1);
		assert.match(res.out, /^FAIL alive: false \(soll true\)$/m);
		assert.match(res.out, /^health: FAIL$/m);
	});

	it('H2: falsche Version ist rot', async () => {
		routes = fixtures({ version: '1.0.1' });
		const res = await health();
		assert.equal(res.code, 1);
		assert.match(res.out, /^FAIL version: 1\.0\.1 \(soll 1\.0\.2\)$/m);
	});

	it('H2: Zeitstempel 1900 s alt bei pollInterval 300 ist rot', async () => {
		routes = fixtures({ ageS: 1900 });
		const res = await health();
		assert.equal(res.code, 1);
		assert.match(res.out, /^FAIL poll: 1900 s alt \(soll < 1800 s\)$/m);
	});

	it('H3: Backoff-Fall, Zeitstempel 1700 s alt bei pollInterval 300, ist grün', async () => {
		routes = fixtures({ ageS: 1700 });
		const res = await health();
		assert.equal(res.code, 0);
		assert.match(res.out, /^ok poll: 1700 s alt/m);
	});

	it('pollInterval über dem Backoff-Maximum hebt die Schwelle an; fehlendes pollInterval gilt als 300', async () => {
		routes = fixtures({ pollInterval: 1200, ageS: 2300 });
		assert.equal((await health()).code, 0);
		routes = fixtures({ pollInterval: undefined, ageS: 1700 });
		assert.equal((await health()).code, 0);
	});

	it('fehlender Zeitstempel von info.connection ist rot', async () => {
		routes['bluetti.0.info.connection'] = { val: true };
		const res = await health();
		assert.equal(res.code, 1);
		assert.match(res.out, /^FAIL poll: info\.connection\.ts fehlt/m);
	});
});

describe('health: Telemetrie-Regel', () => {
	it('H4: Baseline true, deployed_at 20 min her, telemetryFresh false ist rot', async () => {
		writeState({ current: '1.0.2', deployed_at: iso(20), baseline: { telemetryFresh: true, at: iso(60) } });
		const res = await health();
		assert.equal(res.code, 1);
		assert.match(res.out, /^FAIL telemetryFresh: false \(soll true\)$/m);
	});

	it('H4: Baseline true, deployed_at 5 min her, telemetryFresh false ist grün mit info', async () => {
		writeState({ current: '1.0.2', deployed_at: iso(5), baseline: { telemetryFresh: true, at: iso(60) } });
		const res = await health();
		assert.equal(res.code, 0);
		assert.match(res.out, /^info telemetryFresh: false$/m);
	});

	it('H4: Baseline false ist grün mit info', async () => {
		writeState({ current: '1.0.2', deployed_at: iso(20), baseline: { telemetryFresh: false, at: iso(60) } });
		const res = await health();
		assert.equal(res.code, 0);
		assert.match(res.out, /^info telemetryFresh: false$/m);
	});

	it('Baseline true, 20 min her, telemetryFresh true ist grün', async () => {
		writeState({ current: '1.0.2', deployed_at: iso(20), baseline: { telemetryFresh: true, at: iso(60) } });
		routes = fixtures({ telemetry: true });
		const res = await health();
		assert.equal(res.code, 0);
		assert.match(res.out, /^ok telemetryFresh: true \(soll true\)$/m);
	});

	it('ohne Zustandsdatei wird telemetryFresh nur gemeldet', async () => {
		const res = await health();
		assert.equal(res.code, 0);
		assert.match(res.out, /^info telemetryFresh: false$/m);
	});
});

describe('health: erwartete Version', () => {
	it('H5: ohne Argument gilt current aus der Zustandsdatei', async () => {
		writeState({ current: '1.0.2' });
		assert.equal((await health([])).code, 0);
		writeState({ current: '1.0.3' });
		const res = await health([]);
		assert.equal(res.code, 1);
		assert.match(res.out, /^FAIL version: 1\.0\.2 \(soll 1\.0\.3\)$/m);
	});

	it('H5: das Argument hat Vorrang vor current', async () => {
		writeState({ current: '1.0.3' });
		assert.equal((await health(['1.0.2'])).code, 0);
	});

	it('H5: ohne Argument und ohne Zustandsdatei ist Exit 2', async () => {
		const res = await health([]);
		assert.equal(res.code, 2);
		assert.match(res.err, /erwartete Version/);
	});

	it('H5: ohne Argument und ohne current in der Zustandsdatei ist Exit 2', async () => {
		writeState({ previous: '1.0.1' });
		assert.equal((await health([])).code, 2);
	});

	it('H5: ungültiges Versionsformat ist Exit 2', async () => {
		for (const bad of ['1.0', 'v1.0.2', '1.0.2-beta', 'latest']) {
			assert.equal((await health([bad])).code, 2, bad);
		}
		assert.equal((await health(['1.0.2', 'extra'])).code, 2);
	});
});

describe('health: Konfiguration', () => {
	it('H6: fehlende Betreiberdatei ist Exit 2 und nennt die Datei', async () => {
		const res = await health(['1.0.2'], { opsEnvPath: join(dir, 'fehlt.env') });
		assert.equal(res.code, 2);
		assert.ok(res.err.includes(join(dir, 'fehlt.env')));
	});

	it('H6: fehlender Schlüssel IOB_HOST ist Exit 2 und nennt den Schlüssel', async () => {
		writeOpsEnv({ IOB_HOST: undefined });
		const res = await health();
		assert.equal(res.code, 2);
		assert.match(res.err, /IOB_HOST/);
	});

	for (const key of ['IOB_SIMPLE_API_PORT', 'BLUETTI_STATE_FILE']) {
		it(`H6: fehlender Schlüssel ${key} ist Exit 2`, async () => {
			writeOpsEnv({ [key]: undefined });
			const res = await health();
			assert.equal(res.code, 2);
			assert.ok(res.err.includes(key));
		});
	}

	it('unlesbare Zustandsdatei ist Exit 2', async () => {
		writeFileSync(stateFile, 'kein json');
		const res = await health();
		assert.equal(res.code, 2);
		assert.ok(res.err.includes(stateFile));
	});

	it('baseUrl überschreibt Host und Port der Betreiberdatei', async () => {
		writeOpsEnv({ IOB_SIMPLE_API_PORT: '1' });
		const res = await health(['1.0.2'], { baseUrl: `http://127.0.0.1:${server.address().port}` });
		assert.equal(res.code, 0);
	});
});

describe('health: API-Fehler', () => {
	it('H7: nicht erreichbare API ist Exit 1 mit Grund', async () => {
		const down = createServer();
		await new Promise(resolve => down.listen(0, '127.0.0.1', resolve));
		const port = down.address().port;
		await new Promise(resolve => down.close(resolve));
		writeOpsEnv({ IOB_SIMPLE_API_PORT: String(port) });
		const res = await health();
		assert.equal(res.code, 1);
		assert.match(res.out, /^FAIL api: system\.adapter\.bluetti\.0\.alive: ECONNREFUSED$/m);
		assert.match(res.out, /^health: FAIL$/m);
	});

	it('H7: HTTP 500 ist Exit 1 mit Grund', async () => {
		routes['bluetti.0.info.connection'] = { status: 500, body: 'boom' };
		const res = await health();
		assert.equal(res.code, 1);
		assert.match(res.out, /^FAIL api: bluetti\.0\.info\.connection: HTTP 500$/m);
	});

	it('H7: HTTP 404 (unbekannte Id) ist Exit 1 mit Grund', async () => {
		delete routes['bluetti.0.health.telemetryFresh'];
		const res = await health();
		assert.equal(res.code, 1);
		assert.match(res.out, /^FAIL api: bluetti\.0\.health\.telemetryFresh: HTTP 404$/m);
	});

	it('H7: ungültiges JSON ist Exit 1 mit Grund', async () => {
		routes['system.adapter.bluetti.0'] = '<html>nicht json</html>';
		const res = await health();
		assert.equal(res.code, 1);
		assert.match(res.out, /^FAIL api: system\.adapter\.bluetti\.0: ungültiges JSON$/m);
	});
});

describe('health: kein Konfigurationsleck', () => {
	it('H8: der native-Inhalt steht in keiner Ausgabe, auch nicht bei Fehlern', async () => {
		const scenarios = [
			() => fixtures(),
			() => fixtures({ alive: false, version: '1.0.1', ageS: 5000 }),
			() => ({ ...fixtures(), 'bluetti.0.info.connection': { status: 500, body: SENTINEL } }),
			() => ({ ...fixtures(), 'system.adapter.bluetti.0': `{"native": "${SENTINEL}", kaputt` }),
		];
		for (const scenario of scenarios) {
			routes = scenario();
			const res = await health();
			assert.ok(!res.all.includes(SENTINEL), res.all);
		}
	});

	it('H8: CLI und ./project health geben den Marker nicht aus', async () => {
		const env = { BLUETTI_OPS_ENV: opsEnv };
		routes = fixtures({ ageS: 5000 });
		routes['system.adapter.bluetti.0.alive'] = { val: false };
		// Zeitstempel relativ zur echten Uhr, weil der CLI-Teil Date.now() nutzt.
		routes['bluetti.0.info.connection'] = { val: true, ts: Date.now() - 60 * 1000 };
		const direct = await spawnCli(process.execPath, [SCRIPT, '1.0.2'], env);
		const viaProject = await spawnCli(PROJECT, ['health', '1.0.2'], env);
		for (const res of [direct, viaProject]) {
			assert.equal(res.status, 1);
			assert.match(res.stdout, /^FAIL alive: false/m);
			assert.ok(!(res.stdout + res.stderr).includes(SENTINEL));
		}
	});
});

describe('project health', () => {
	it('reicht den Exit-Code durch: 0 grün, 2 bei Aufruffehler', async () => {
		const env = { BLUETTI_OPS_ENV: opsEnv };
		routes['bluetti.0.info.connection'] = { val: true, ts: Date.now() - 60 * 1000 };
		const green = await spawnCli(PROJECT, ['health', '1.0.2'], env);
		assert.equal(green.status, 0, green.stdout + green.stderr);
		assert.match(green.stdout, /^health: ok$/m);
		const bad = await spawnCli(PROJECT, ['health', 'x'], env);
		assert.equal(bad.status, 2);
	});
});
