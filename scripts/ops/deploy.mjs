// deploy, rollback und admin-probe für bluetti.0 über die Admin-Schnittstelle (cmdExec der ioBroker-CLI).
// Exit 0 ok, 1 nicht ok (zurückgerollt bzw. Probe rot), 2 Konfigurations-/Aufruffehler, 3 Rollback gescheitert.
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ApiError, INSTANCE, get, runHealth } from './health.mjs';
import { AdminError, openAdmin } from './iob-admin.mjs';
import { ConfigError, loadOpsEnv, loadState, opsEnvPath, requireKeys, saveState } from './ops-config.mjs';

const PACKAGE = 'iobroker.bluetti';
const VERSION_FORMAT = /^\d+\.\d+\.\d+$/;
const HEALTH_INTERVAL_MS = 15_000;
const HEALTH_TIMEOUT_MS = 300_000;
const REQUIRED_KEYS = [
	'IOB_HOST',
	'IOB_SIMPLE_API_PORT',
	'IOB_ADMIN_PORT',
	'IOB_HOST_OBJECT',
	'IOB_SECRET_FILE',
	'BLUETTI_STATE_FILE',
];

// Nur veröffentlichte Versionen: leerer String, wenn npm die Version nicht kennt.
async function npmView(version) {
	try {
		const { stdout } = await promisify(execFile)('npm', ['view', `${PACKAGE}@${version}`, 'version'], {
			timeout: 60_000,
		});
		return stdout.trim();
	} catch {
		return '';
	}
}

// Vorher-Stand über die Simple API (lesend).
async function readInstance(config) {
	const baseUrl = `http://${config.IOB_HOST}:${config.IOB_SIMPLE_API_PORT}`;
	try {
		const adapter = await get(baseUrl, `system.adapter.${INSTANCE}`);
		const telemetry = await get(baseUrl, `${INSTANCE}.health.telemetryFresh`);
		return { installedVersion: adapter?.common?.installedVersion, telemetryFresh: telemetry?.val === true };
	} catch (e) {
		if (e instanceof ApiError) {
			throw new ConfigError(`Vorher-Stand nicht lesbar: ${e.message}`);
		}
		throw e;
	}
}

/**
 * @param {object} opts
 * @param {'deploy'|'rollback'|'admin-probe'} opts.command
 * @param {string[]} [opts.args]
 * @param {string} opts.opsEnvPath Pfad der Betreiberdatei
 * @param {object} [opts.deps] injizierbar: npmView(version), readInstance(config), connectAdmin(config),
 *   health(expected), sleep(ms), now()
 * @returns {Promise<number>} Exit-Code
 */
export async function runOps({
	command,
	args = [],
	opsEnvPath: envPath,
	deps = {},
	out = console.log,
	err = console.error,
}) {
	const d = {
		npmView,
		readInstance,
		connectAdmin: openAdmin,
		health: expected => runHealth({ args: [expected], opsEnvPath: envPath, out, err }),
		sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
		now: Date.now,
		...deps,
	};
	const iso = () => new Date(d.now()).toISOString();
	const log = line => out(`${iso()} ${line}`);
	let config;
	let state;
	const save = () => saveState(config.BLUETTI_STATE_FILE, state);

	// Health alle 15 s, höchstens 300 s; true beim ersten Grün.
	async function waitHealthy(expected) {
		const deadline = d.now() + HEALTH_TIMEOUT_MS;
		for (;;) {
			if ((await d.health(expected)) === 0) {
				return true;
			}
			if (d.now() >= deadline) {
				return false;
			}
			await d.sleep(Math.min(HEALTH_INTERVAL_MS, deadline - d.now()));
		}
	}

	// Installiert genau <target>; afterInstall läuft nach cmdExit 0. True, wenn danach health grün wird.
	async function install(admin, target, afterInstall) {
		const cmd = `url ${PACKAGE}@${target}`;
		out(`MUTATION ${iso()} ${cmd}`);
		let res;
		try {
			res = await admin.exec(cmd, text => text.trim() && out(text.trimEnd()));
		} catch (e) {
			log(`Installation fehlgeschlagen: ${e.message}`);
			return false;
		}
		if (res.code !== 0) {
			log(`Installation fehlgeschlagen (Exit ${res.code})`);
			return false;
		}
		afterInstall();
		const green = await waitHealthy(target);
		if (!green) {
			log(`health nach ${HEALTH_TIMEOUT_MS / 1000} s weiter rot`);
		}
		return green;
	}

	// Rollback auf state.previous; tauscht current und previous.
	function installPrevious(admin) {
		const target = state.previous;
		return install(admin, target, () => {
			state.previous = state.current;
			state.current = target;
			state.deployed_at = iso();
			save();
		});
	}

	// OAuth, WebSocket, getUserPermissions; ohne execute gibt es keine Mutation.
	async function connectWithExecute() {
		const admin = await d.connectAdmin(config);
		try {
			if (!(await admin.permissions()).execute) {
				throw new ConfigError('Admin-Benutzer hat keine execute-Berechtigung');
			}
		} catch (e) {
			admin.close?.();
			throw e;
		}
		return admin;
	}

	function conclude(result) {
		state.last_action.result = result;
		save();
	}

	async function deploy() {
		const version = args[0];
		if (args.length !== 1 || !VERSION_FORMAT.test(version)) {
			throw new ConfigError('Aufruf: deploy <version> mit Format MAJOR.MINOR.PATCH');
		}
		if ((await d.npmView(version)) !== version) {
			throw new ConfigError(`Version ${version} ist nicht veröffentlicht (npm view ${PACKAGE}@${version})`);
		}
		const before = await d.readInstance(config);
		if (!VERSION_FORMAT.test(before.installedVersion ?? '')) {
			throw new ConfigError('Vorher-Stand: installedVersion nicht lesbar');
		}
		const previous = before.installedVersion;
		const old = loadState(config.BLUETTI_STATE_FILE);
		const admin = await connectWithExecute();
		try {
			state = {
				current: previous,
				previous,
				deployed_at: old?.deployed_at ?? null,
				baseline: { telemetryFresh: before.telemetryFresh, at: iso() },
				last_action: { kind: 'deploy', target: version, at: iso(), result: 'running' },
			};
			save();
			const green = await install(admin, version, () => {
				state.current = version;
				state.deployed_at = iso();
				save();
			});
			if (green) {
				conclude('ok');
				out(`deploy: ok ${previous} -> ${version}`);
				return 0;
			}
			out(`AUTO-ROLLBACK ${iso()}`);
			if (await installPrevious(admin)) {
				conclude('rolled_back');
				out(`deploy: FAIL zurückgerollt auf ${previous}`);
				return 1;
			}
			log('ROLLBACK FEHLGESCHLAGEN – keine weiteren Versuche');
			conclude('failed');
			return 3;
		} finally {
			admin.close?.();
		}
	}

	async function rollback() {
		if (args.length !== 0) {
			throw new ConfigError('Aufruf: rollback (ohne Argumente)');
		}
		state = loadState(config.BLUETTI_STATE_FILE);
		if (!VERSION_FORMAT.test(state?.previous ?? '') || !VERSION_FORMAT.test(state?.current ?? '')) {
			throw new ConfigError(`Zustandsdatei ohne gültiges "previous"/"current": ${config.BLUETTI_STATE_FILE}`);
		}
		const admin = await connectWithExecute();
		try {
			const from = state.current;
			state.last_action = { kind: 'rollback', target: state.previous, at: iso(), result: 'running' };
			save();
			if (await installPrevious(admin)) {
				conclude('ok');
				out(`rollback: ok ${from} -> ${state.current}`);
				return 0;
			}
			log('ROLLBACK FEHLGESCHLAGEN – keine weiteren Versuche');
			conclude('failed');
			return 3;
		} finally {
			admin.close?.();
		}
	}

	async function adminProbe() {
		const admin = await d.connectAdmin(config);
		try {
			const { execute } = await admin.permissions();
			out(`execute: ${execute}`);
			if (!execute) {
				return 1;
			}
			const res = await admin.exec('version bluetti');
			out(`installed: ${res.out.trim()}`);
			return res.code === 0 ? 0 : 1;
		} finally {
			admin.close?.();
		}
	}

	const commands = { deploy, rollback, 'admin-probe': adminProbe };
	try {
		if (!Object.hasOwn(commands, command)) {
			throw new ConfigError('Aufruf: deploy <version> | rollback | admin-probe');
		}
		config = loadOpsEnv(envPath);
		requireKeys(config, REQUIRED_KEYS, envPath);
		return await commands[command]();
	} catch (e) {
		if (e instanceof ConfigError || e instanceof AdminError) {
			err(`${command}: ${e.message}`);
			return 2;
		}
		throw e;
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	process.exitCode = await runOps({
		command: process.argv[2],
		args: process.argv.slice(3),
		opsEnvPath: opsEnvPath(),
	});
}
