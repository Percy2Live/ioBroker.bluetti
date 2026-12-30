// Admin-Zugang zur ioBroker-Instanz: OAuth-Login, WebSocket, cmdExec der ioBroker-CLI und Objektzugriff.
// Benutzername, Passwort, Token und die WebSocket-URL (enthält den Token) erscheinen nie in Meldungen.
import { readFileSync } from 'node:fs';
import { ConfigError } from './ops-config.mjs';

export class AdminError extends Error {}

const CALL_TIMEOUT_MS = 15_000;
const EXEC_TIMEOUT_MS = 600_000;

// Secret-Datei: Zeilen `username: <wert>` und `passwort: <wert>` (Schlüssel case-insensitive).
export function loadSecret(path) {
	let text;
	try {
		text = readFileSync(path, 'utf8');
	} catch {
		throw new ConfigError(`Secret-Datei nicht lesbar: ${path}`);
	}
	const values = new Map();
	for (const line of text.split('\n')) {
		const colon = line.indexOf(':');
		if (colon > 0) {
			values.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
		}
	}
	for (const key of ['username', 'passwort']) {
		if (!values.get(key)) {
			throw new ConfigError(`Schlüssel ${key} fehlt in ${path}`);
		}
	}
	return { username: values.get('username'), password: values.get('passwort') };
}

// Frame-Protokoll ohne Netzwerk: ein Frame (Text) rein, Aktionen raus.
// Frames sind JSON-Arrays: [0, id, name, args] Server-Event, [3, id, command, args] Antwort, [1] Ping.
export function processFrame(text, sessionId) {
	let frame;
	try {
		frame = JSON.parse(text);
	} catch {
		return [];
	}
	if (!Array.isArray(frame)) {
		return [];
	}
	const [type, id, name, args] = frame;
	if (type === 1) {
		return [{ type: 'send', frame: [2] }];
	}
	if (type === 3) {
		// Das Kommando wird zurückgespiegelt; zugeordnet wird nur über die id.
		return [{ type: 'response', id, args: Array.isArray(args) ? args : [] }];
	}
	if (type !== 0) {
		return [];
	}
	if (name === '___ready___') {
		return [{ type: 'ready' }];
	}
	// Alle weiteren Events (tokenInfo, reauthenticate, log, fremde Sessions) werden ignoriert.
	if (!Array.isArray(args) || args[0] !== sessionId) {
		return [];
	}
	if (name === 'cmdStdout' || name === 'cmdStderr') {
		return [{ type: name === 'cmdStdout' ? 'stdout' : 'stderr', text: String(args[1]) }];
	}
	return name === 'cmdExit' ? [{ type: 'exit', code: args[1] }] : [];
}

/**
 * Meldet sich an der Admin-Oberfläche an und öffnet die WebSocket-Verbindung.
 *
 * @returns {Promise<{permissions: Function, getObject: Function, setObject: Function, exec: Function,
 *   close: Function}>} Client für Berechtigungen, Objekte und cmdExec
 */
export async function connectAdmin({
	host,
	port,
	hostObject,
	username,
	password,
	fetchFn = fetch,
	WebSocketImpl = WebSocket,
	execTimeoutMs = EXEC_TIMEOUT_MS,
}) {
	let res;
	try {
		res = await fetchFn(`https://${host}:${port}/oauth/token`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ grant_type: 'password', client_id: 'ioBroker', username, password }).toString(),
			signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
		});
	} catch (err) {
		throw new AdminError(
			`Admin-Login: ${err.name === 'TimeoutError' ? 'Timeout' : (err.cause?.code ?? 'nicht erreichbar')}`,
		);
	}
	if (res.status !== 200) {
		throw new AdminError(`Admin-Login: HTTP ${res.status}`);
	}
	let token;
	try {
		token = (await res.json()).access_token;
	} catch {
		// Meldung bleibt generisch: der Body kann Zugangsdaten spiegeln.
	}
	if (typeof token !== 'string' || !token) {
		throw new AdminError('Admin-Login: kein access_token');
	}

	const ws = new WebSocketImpl(
		`wss://${host}:${port}/?sid=${Date.now()}&name=admin&token=${encodeURIComponent(token)}`,
	);
	const responders = new Map();
	const waiters = new Set();
	let session;
	let nextId = 1;
	let closedReason;
	let onReady;

	const fail = reason => {
		closedReason ??= reason;
		for (const waiter of [...waiters]) {
			waiter.reject(new AdminError(closedReason));
		}
		session?.reject(new AdminError(closedReason));
	};
	// Wartet auf ein Ereignis; Verbindungsabbruch und Timeout beenden das Warten mit AdminError.
	const wait = (what, ms, start) =>
		new Promise((resolve, reject) => {
			if (closedReason) {
				reject(new AdminError(closedReason));
				return;
			}
			const waiter = {
				reject: e => {
					clearTimeout(timer);
					waiters.delete(waiter);
					reject(e);
				},
			};
			const timer = setTimeout(() => waiter.reject(new AdminError(`${what}: Timeout`)), ms);
			waiters.add(waiter);
			start(value => {
				clearTimeout(timer);
				waiters.delete(waiter);
				resolve(value);
			});
		});

	ws.addEventListener('message', event => {
		for (const action of processFrame(String(event.data), session?.id)) {
			if (action.type === 'send') {
				ws.send(JSON.stringify(action.frame));
			} else if (action.type === 'ready') {
				onReady?.();
			} else if (action.type === 'response') {
				responders.get(action.id)?.(action.args);
			} else if (action.type === 'exit') {
				session?.resolve(action.code);
			} else if (session) {
				session.onData(action.text, action.type === 'stdout');
			}
		}
	});
	ws.addEventListener('close', () => fail('Admin-Verbindung geschlossen'));
	ws.addEventListener('error', () => fail('Admin-Verbindung: WebSocket-Fehler'));

	const call = (command, args) => {
		const id = nextId++;
		return wait(command, CALL_TIMEOUT_MS, resolve => {
			responders.set(id, resolve);
			ws.send(JSON.stringify([3, id, command, args]));
		}).finally(() => responders.delete(id));
	};

	try {
		await wait('Admin-Verbindung', CALL_TIMEOUT_MS, resolve => {
			onReady = resolve;
		});
	} catch (e) {
		ws.close();
		throw e;
	}

	// Antwort ist [fehler, ergebnis]; der Fehlertext des Servers kann Werte spiegeln und bleibt draußen.
	const objectCall = async (command, args) => {
		const [error, result] = await call(command, args);
		if (error !== null && error !== undefined) {
			throw new AdminError(`${command} abgelehnt`);
		}
		return result;
	};

	return {
		getObject: id => objectCall('getObject', [id]),
		async setObject(id, obj) {
			await objectCall('setObject', [id, obj]);
		},
		async permissions() {
			const args = await call('getUserPermissions', []);
			return { execute: args[1]?.other?.execute === true };
		},
		async exec(cmd, onData = () => {}) {
			const id = Date.now();
			let out = '';
			let timer;
			try {
				const code = await new Promise((resolve, reject) => {
					timer = setTimeout(() => reject(new AdminError('cmdExec: Timeout')), execTimeoutMs);
					session = {
						id,
						resolve,
						reject,
						onData: (text, isStdout) => {
							out += isStdout ? text : '';
							onData(text);
						},
					};
					call('cmdExec', [hostObject, id, cmd]).then(args => {
						if (args[0] !== null) {
							reject(
								new AdminError(
									`cmdExec abgelehnt: ${typeof args[0] === 'string' ? args[0] : 'Fehler'}`,
								),
							);
						}
					}, reject);
				});
				return { code, out };
			} finally {
				clearTimeout(timer);
				session = undefined;
			}
		},
		close: () => ws.close(),
	};
}

// Liest Zugangsdaten aus IOB_SECRET_FILE und verbindet mit den Werten der Betreiberdatei.
export function openAdmin(config, options = {}) {
	return connectAdmin({
		host: config.IOB_HOST,
		port: config.IOB_ADMIN_PORT,
		hostObject: config.IOB_HOST_OBJECT,
		...loadSecret(config.IOB_SECRET_FILE),
		...options,
	});
}
