import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { runOps } from './deploy.mjs';
import { AdminError, connectAdmin, loadSecret, openAdmin, processFrame } from './iob-admin.mjs';
import { ConfigError } from './ops-config.mjs';

const SID = 4711;

// Fake-Server: antwortet auf getUserPermissions, getObject, setObject und cmdExec; fremde Sessions stören den Ablauf.
function socketClass({
	execute = true,
	code = 0,
	stdout = '1.0.2',
	accept = [null],
	object = { common: {}, native: {} },
	objectError = null,
} = {}) {
	return class FakeWebSocket extends EventTarget {
		static last;
		constructor(url) {
			super();
			FakeWebSocket.last = this;
			this.url = url;
			this.sent = [];
			queueMicrotask(() => {
				this.emit([0, 1, 'tokenInfo', [{}]]);
				this.emit([1]);
				this.emit([0, 2, '___ready___']);
			});
		}
		emit(frame) {
			this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }));
		}
		send(text) {
			const frame = JSON.parse(text);
			this.sent.push(frame);
			const [, id, command, args] = frame;
			if (command === 'getUserPermissions') {
				this.emit([3, id, command, [null, { other: { execute } }]]);
			} else if (command === 'getObject') {
				this.emit([3, id, command, [objectError, object]]);
			} else if (command === 'setObject') {
				if (objectError === null) {
					Object.assign(object, args[1]);
				}
				this.emit([3, id, command, [objectError, { id: args[0] }]]);
			} else if (command === 'cmdExec') {
				const [, version] = String(args[2]).split('@');
				if (version) {
					object.common.installedVersion = version;
					object.native = { forecast: false, ...object.native };
				}
				const sid = args[1];
				this.emit([3, id, command, accept]);
				if (accept[0] !== null) {
					return;
				}
				this.emit([0, 90, 'cmdStdout', [sid + 1, 'FREMD']]);
				this.emit([0, 91, 'cmdExit', [sid + 1, 7]]);
				this.emit([0, 92, 'cmdStdout', [sid, stdout]]);
				this.emit([0, 93, 'cmdExit', [sid, code]]);
			}
		}
		close() {}
	};
}

const credentials = {
	host: '127.0.0.1',
	port: '8081',
	hostObject: 'system.host.iobroker',
	username: 'u',
	password: 'p',
};
const okFetch = async () => Response.json({ access_token: 'tok' });

describe('processFrame (D10)', () => {
	it('beantwortet [1] mit [2]', () => {
		assert.deepEqual(processFrame('[1]', SID), [{ type: 'send', frame: [2] }]);
	});

	it('ordnet Antworten über die id zu, auch wenn das Kommando zurückgespiegelt wird', () => {
		assert.deepEqual(processFrame('[3,7,"getUserPermissions",[null,{"other":{"execute":true}}]]', SID), [
			{ type: 'response', id: 7, args: [null, { other: { execute: true } }] },
		]);
	});

	it('meldet cmdStdout, cmdStderr und cmdExit nur für die eigene sessionId', () => {
		assert.deepEqual(processFrame(`[0,1,"cmdStdout",[${SID},"a"]]`, SID), [{ type: 'stdout', text: 'a' }]);
		assert.deepEqual(processFrame(`[0,1,"cmdStderr",[${SID},"b"]]`, SID), [{ type: 'stderr', text: 'b' }]);
		assert.deepEqual(processFrame(`[0,1,"cmdExit",[${SID},3]]`, SID), [{ type: 'exit', code: 3 }]);
		assert.deepEqual(processFrame(`[0,1,"cmdExit",[${SID + 1},0]]`, SID), []);
		assert.deepEqual(processFrame('[0,1,"cmdExit",[1,0]]', undefined), []);
	});

	it('erkennt ___ready___ und ignoriert andere Events und Unbrauchbares', () => {
		assert.deepEqual(processFrame('[0,1,"___ready___"]', SID), [{ type: 'ready' }]);
		for (const name of ['tokenInfo', 'reauthenticate', 'log']) {
			assert.deepEqual(processFrame(JSON.stringify([0, 1, name, [SID, 'x']]), SID), []);
		}
		assert.deepEqual(processFrame('kein json', SID), []);
		assert.deepEqual(processFrame('{"a":1}', SID), []);
	});
});

describe('connectAdmin', () => {
	it('loggt per OAuth ein, wartet auf ready und führt cmdExec aus', async () => {
		const requests = [];
		const WebSocketImpl = socketClass();
		const admin = await connectAdmin({
			...credentials,
			fetchFn: async (url, init) => {
				requests.push({ url, init });
				return Response.json({ access_token: 'tok' });
			},
			WebSocketImpl,
		});
		assert.equal(requests[0].url, 'https://127.0.0.1:8081/oauth/token');
		assert.equal(requests[0].init.method, 'POST');
		assert.equal(requests[0].init.headers['Content-Type'], 'application/x-www-form-urlencoded');
		assert.equal(requests[0].init.body, 'grant_type=password&client_id=ioBroker&username=u&password=p');
		assert.match(WebSocketImpl.last.url, /^wss:\/\/127\.0\.0\.1:8081\/\?sid=\d+&name=admin&token=tok$/);

		const chunks = [];
		const [permissions, result] = await Promise.all([
			admin.permissions(),
			admin.exec('version bluetti', t => chunks.push(t)),
		]);
		assert.deepEqual(permissions, { execute: true });
		assert.deepEqual(result, { code: 0, out: '1.0.2' });
		assert.deepEqual(chunks, ['1.0.2']);
		const exec = WebSocketImpl.last.sent.find(f => f[2] === 'cmdExec');
		assert.equal(exec[0], 3);
		assert.deepEqual(
			[exec[3][0], typeof exec[3][1], exec[3][2]],
			['system.host.iobroker', 'number', 'version bluetti'],
		);
		// Server-Ping [1] wurde mit [2] beantwortet.
		assert.deepEqual(WebSocketImpl.last.sent[0], [2]);
	});

	it('execute false und fehlender Eintrag zählen nicht als Berechtigung', async () => {
		const admin = await connectAdmin({
			...credentials,
			fetchFn: okFetch,
			WebSocketImpl: socketClass({ execute: false }),
		});
		assert.deepEqual(await admin.permissions(), { execute: false });
	});

	it('meldet Login-Fehler ohne Zugangsdaten', async () => {
		const rejected = connectAdmin({
			...credentials,
			fetchFn: async () => new Response('Nutzer u Passwort p', { status: 401 }),
		});
		await assert.rejects(rejected, e => e instanceof AdminError && e.message === 'Admin-Login: HTTP 401');
		const noToken = connectAdmin({ ...credentials, fetchFn: async () => Response.json({}) });
		await assert.rejects(noToken, /kein access_token/);
	});

	it('wertet ein anderes erstes Antwort-Element von cmdExec als Fehler', async () => {
		const admin = await connectAdmin({
			...credentials,
			fetchFn: okFetch,
			WebSocketImpl: socketClass({ accept: ['permissionError'] }),
		});
		await assert.rejects(admin.exec('version bluetti'), /cmdExec abgelehnt: permissionError/);
	});
});

describe('loadSecret', () => {
	let dir;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'secret-'));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it('liest Schlüssel case-insensitive, Wert nach dem ersten Doppelpunkt, getrimmt', () => {
		writeFileSync(join(dir, 's'), 'Username:  alice \nPasswort: pa:ss\n');
		assert.deepEqual(loadSecret(join(dir, 's')), { username: 'alice', password: 'pa:ss' });
	});

	it('wirft ConfigError bei fehlendem Schlüssel oder fehlender Datei', () => {
		writeFileSync(join(dir, 's'), 'username: alice\n');
		assert.throws(
			() => loadSecret(join(dir, 's')),
			e => e instanceof ConfigError && /passwort/.test(e.message),
		);
		assert.throws(() => loadSecret(join(dir, 'fehlt')), ConfigError);
	});
});

describe('Kein Leck (D9)', () => {
	const MARKER = { user: 'MARKER-USER-1', pass: 'MARKER-PASS-2', jwt: 'MARKER-TOKEN-3' };
	let dir;
	let paths;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'leak-'));
		paths = { env: join(dir, 'ops.env'), state: join(dir, 'state', 'deploy.json'), secret: join(dir, 'secret') };
		writeFileSync(paths.secret, `username: ${MARKER.user}\npasswort: ${MARKER.pass}\n`);
		writeFileSync(
			paths.env,
			[
				'IOB_HOST=127.0.0.1',
				'IOB_SIMPLE_API_PORT=8087',
				'IOB_ADMIN_PORT=8081',
				'IOB_HOST_OBJECT=system.host.iobroker',
				`IOB_SECRET_FILE=${paths.secret}`,
				`BLUETTI_STATE_FILE=${paths.state}`,
			].join('\n'),
		);
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	async function run(fetchFn, WebSocketImpl, deps = {}) {
		const lines = [];
		const code = await runOps({
			command: 'deploy',
			args: ['1.0.1'],
			opsEnvPath: paths.env,
			out: line => lines.push(line),
			err: line => lines.push(line),
			deps: {
				npmView: async v => v,
				readInstance: async () => ({ installedVersion: '1.0.2', telemetryFresh: false }),
				connectAdmin: config => openAdmin(config, { fetchFn, WebSocketImpl }),
				health: async () => 0,
				...deps,
			},
		});
		let state = '';
		try {
			state = readFileSync(paths.state, 'utf8');
		} catch {
			// Bei Login-Fehler gibt es keine Zustandsdatei.
		}
		return { code, text: `${lines.join('\n')}\n${state}`, state };
	}

	it('Deploy: weder Benutzer, Passwort, Token noch URL in Ausgabe oder Zustandsdatei', async () => {
		const bodies = [];
		const WebSocketImpl = socketClass();
		const result = await run(async (url, init) => {
			bodies.push(init.body);
			return Response.json({ access_token: MARKER.jwt });
		}, WebSocketImpl);
		assert.equal(result.code, 0);
		assert.match(bodies[0], new RegExp(`username=${MARKER.user}&password=${MARKER.pass}`));
		assert.ok(WebSocketImpl.last.url.includes(MARKER.jwt));
		for (const marker of [...Object.values(MARKER), 'wss://']) {
			assert.ok(!result.text.includes(marker), `${marker} geleakt`);
		}
	});

	it('Auto-Rollback über den WebSocket: Einstellungen zurück, kein Marker in Ausgabe oder Zustandsdatei', async () => {
		const id = 'system.adapter.bluetti.0';
		const native = { oauthClientSecret: 'MARKER-CLIENT-4', pollInterval: 300 };
		const object = { common: { installedVersion: '1.0.2' }, native: { ...native } };
		const WebSocketImpl = socketClass({ object });
		let t = Date.parse('2026-12-11T12:00:00Z');
		const result = await run(async () => Response.json({ access_token: MARKER.jwt }), WebSocketImpl, {
			health: async version => (version === '1.0.1' ? 1 : 0),
			now: () => t,
			sleep: async ms => {
				t += ms;
			},
		});
		assert.equal(result.code, 1);
		assert.deepEqual(object, { common: { installedVersion: '1.0.2' }, native });
		const frames = command => WebSocketImpl.last.sent.filter(f => f[2] === command).map(f => f[3]);
		assert.deepEqual(frames('getObject'), [[id], [id]]);
		assert.deepEqual(frames('setObject'), [[id, { common: { installedVersion: '1.0.2' }, native }]]);
		for (const marker of [...Object.values(MARKER), native.oauthClientSecret]) {
			assert.ok(!result.text.includes(marker), `${marker} geleakt`);
		}

		// Der Fehlertext des Servers kann Werte spiegeln und bleibt draußen.
		const admin = await connectAdmin({
			...credentials,
			fetchFn: okFetch,
			WebSocketImpl: socketClass({ objectError: `abgelehnt: ${native.oauthClientSecret}` }),
		});
		await assert.rejects(admin.getObject(id), { constructor: AdminError, message: 'getObject abgelehnt' });
		await assert.rejects(admin.setObject(id, object), { constructor: AdminError, message: 'setObject abgelehnt' });
	});

	it('Login-Fehler: Exit 2 ohne Marker', async () => {
		const result = await run(
			async () => new Response(`${MARKER.user} ${MARKER.pass}`, { status: 401 }),
			socketClass(),
		);
		assert.equal(result.code, 2);
		for (const marker of Object.values(MARKER)) {
			assert.ok(!result.text.includes(marker), `${marker} geleakt`);
		}
	});
});
