// Lesender Health-Check der Instanz bluetti.0 über die ioBroker Simple API.
// Exit 0 = grün, 1 = rot, 2 = Konfigurations-/Aufruffehler.
import { fileURLToPath } from 'node:url';
import { ConfigError, loadOpsEnv, loadState, opsEnvPath, requireKeys } from './ops-config.mjs';

export const INSTANCE = 'bluetti.0';
const FETCH_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_INTERVAL_S = 300;
// DEFAULT_MAX_BACKOFF_MS in src/lib/bluetti-polling-policy.ts: im Fehler-Backoff pollt der Adapter höchstens alle 15 min.
const MAX_BACKOFF_S = 900;
// Beobachtungsfenster nach Deploy (AGENTS.md).
const OBSERVATION_WINDOW_MS = 15 * 60 * 1000;
const VERSION_FORMAT = /^\d+\.\d+\.\d+$/;

export class ApiError extends Error {}

export async function get(baseUrl, id) {
	let res;
	try {
		res = await fetch(`${baseUrl}/get/${encodeURIComponent(id)}`, {
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
		});
	} catch (err) {
		const reason = err.name === 'TimeoutError' ? 'Timeout' : (err.cause?.code ?? 'nicht erreichbar');
		throw new ApiError(`${id}: ${reason}`);
	}
	if (res.status !== 200) {
		throw new ApiError(`${id}: HTTP ${res.status}`);
	}
	try {
		return JSON.parse(await res.text());
	} catch {
		// Die Fehlermeldung von JSON.parse enthält Ausschnitte des Bodys, daher nicht weiterreichen.
		throw new ApiError(`${id}: ungültiges JSON`);
	}
}

/**
 * @param {object} opts
 * @param {string[]} [opts.args] CLI-Argumente nach dem Skriptnamen (optional `<version>`)
 * @param {string} opts.opsEnvPath Pfad der Betreiberdatei
 * @param {string} [opts.baseUrl] überschreibt http://<IOB_HOST>:<IOB_SIMPLE_API_PORT>
 * @param {() => number} [opts.now] Uhr in ms
 * @param {(line: string) => void} [opts.out]
 * @param {(line: string) => void} [opts.err]
 * @returns {Promise<number>} Exit-Code
 */
export async function runHealth({
	args = [],
	opsEnvPath: envPath,
	baseUrl,
	now = Date.now,
	out = console.log,
	err = console.error,
}) {
	let expected;
	let state;
	let config;
	try {
		if (args.length > 1 || (args[0] !== undefined && !VERSION_FORMAT.test(args[0]))) {
			throw new ConfigError('Aufruf: health [<version>] mit Format MAJOR.MINOR.PATCH');
		}
		config = loadOpsEnv(envPath);
		requireKeys(config, ['IOB_HOST', 'IOB_SIMPLE_API_PORT', 'BLUETTI_STATE_FILE'], envPath);
		state = loadState(config.BLUETTI_STATE_FILE);
		expected = args[0] ?? state?.current;
		if (!VERSION_FORMAT.test(expected ?? '')) {
			throw new ConfigError(
				`Keine erwartete Version: weder Argument noch gültiges "current" in ${config.BLUETTI_STATE_FILE}`,
			);
		}
	} catch (e) {
		if (e instanceof ConfigError) {
			err(`health: ${e.message}`);
			return 2;
		}
		throw e;
	}

	const url = baseUrl ?? `http://${config.IOB_HOST}:${config.IOB_SIMPLE_API_PORT}`;
	let alive;
	let adapter;
	let connection;
	let telemetry;
	try {
		alive = await get(url, `system.adapter.${INSTANCE}.alive`);
		adapter = await get(url, `system.adapter.${INSTANCE}`);
		connection = await get(url, `${INSTANCE}.info.connection`);
		telemetry = await get(url, `${INSTANCE}.health.telemetryFresh`);
	} catch (e) {
		if (e instanceof ApiError) {
			out(`FAIL api: ${e.message}`);
			out('health: FAIL');
			return 1;
		}
		throw e;
	}

	// Nur diese Felder werden gelesen; der Rest des Objekts (native) bleibt unberührt.
	const installed = adapter?.common?.installedVersion;
	const pollRaw = Number(adapter?.native?.pollInterval);
	const pollInterval = Number.isFinite(pollRaw) && pollRaw > 0 ? pollRaw : DEFAULT_POLL_INTERVAL_S;
	const limitS = 2 * Math.max(pollInterval, MAX_BACKOFF_S);
	const ts = connection?.ts;
	const ageS = typeof ts === 'number' ? Math.round((now() - ts) / 1000) : undefined;

	const results = [
		{ ok: alive?.val === true, name: 'alive', actual: String(alive?.val), want: 'true' },
		{ ok: installed === expected, name: 'version', actual: String(installed), want: expected },
		{
			ok: ageS !== undefined && ageS < limitS,
			name: 'poll',
			actual: ageS === undefined ? 'info.connection.ts fehlt' : `${ageS} s alt`,
			want: `< ${limitS} s`,
		},
	];

	const deployedAt = Date.parse(state?.deployed_at);
	const telemetryEnforced =
		state?.baseline?.telemetryFresh === true &&
		Number.isFinite(deployedAt) &&
		now() - deployedAt >= OBSERVATION_WINDOW_MS;
	if (telemetryEnforced) {
		results.push({
			ok: telemetry?.val === true,
			name: 'telemetryFresh',
			actual: String(telemetry?.val),
			want: 'true',
		});
	}

	for (const { ok, name, actual, want } of results) {
		out(`${ok ? 'ok' : 'FAIL'} ${name}: ${actual} (soll ${want})`);
	}
	if (!telemetryEnforced) {
		out(`info telemetryFresh: ${telemetry?.val}`);
	}
	const green = results.every(r => r.ok);
	out(green ? 'health: ok' : 'health: FAIL');
	return green ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	process.exitCode = await runHealth({ args: process.argv.slice(2), opsEnvPath: opsEnvPath() });
}
