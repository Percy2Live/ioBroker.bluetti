// deploy, rollback und admin-probe für bluetti.0 über die Admin-Schnittstelle (cmdExec der ioBroker-CLI).
// live-sha liest nur Simple API und Git und gibt die Commit-SHA der laufenden Version aus.
// Exit 0 ok, 1 nicht ok (zurückgerollt, Probe rot bzw. SHA nicht feststellbar), 2 Konfigurations-/Aufruffehler,
// 3 Rollback gescheitert.
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import { ApiError, INSTANCE, get, runHealth } from './health.mjs';
import { AdminError, openAdmin } from './iob-admin.mjs';
import {
	ConfigError,
	isObject,
	loadOpsEnv,
	loadSnapshot,
	loadState,
	opsEnvPath,
	requireKeys,
	saveSnapshot,
	saveState,
	snapshotPath,
} from './ops-config.mjs';

const PACKAGE = 'iobroker.bluetti';
const INSTANCE_OBJECT = `system.adapter.${INSTANCE}`;
const VERSION_FORMAT = /^\d+\.\d+\.\d+$/;
const TAG_FORMAT = /^[A-Za-z0-9][A-Za-z0-9._-]*-v[1-9]\d*$/;
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
// Was vom Adapter ausgeliefert wird: an diesen Pfaden muss ein Feature-Tag dem Release-Tag entsprechen.
const SHIPPED_PATHS = ['src', 'admin', 'io-package.json', ':(exclude,glob)src/**/*.test.ts'];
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

// Git im Repo dieses Skripts, ohne Shell; wirft bei Exit ≠ 0.
async function git(args) {
	const { stdout } = await promisify(execFile)('git', args, { cwd: REPO_ROOT });
	return stdout.trim();
}

// Vorher-Stand über die Simple API (lesend).
async function readInstance(config) {
	const baseUrl = `http://${config.IOB_HOST}:${config.IOB_SIMPLE_API_PORT}`;
	try {
		const adapter = await get(baseUrl, INSTANCE_OBJECT);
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
 * @param {'deploy'|'rollback'|'admin-probe'|'live-sha'} opts.command
 * @param {string[]} [opts.args]
 * @param {string} opts.opsEnvPath Pfad der Betreiberdatei
 * @param {object} [opts.deps] injizierbar: npmView(version), readInstance(config), connectAdmin(config),
 *   health(expected), sleep(ms), now(), git(args)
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
		git,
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

	// Sichert native der Instanz unter <version>. Nur über den Admin: die Simple API lässt protectedNative weg.
	async function backup(admin, version) {
		const native = (await admin.getObject(INSTANCE_OBJECT))?.native;
		if (!isObject(native)) {
			throw new ConfigError(`${INSTANCE_OBJECT} ohne Objekt "native"`);
		}
		const snapshot = { instance: INSTANCE_OBJECT, version, at: iso(), native };
		const name = saveSnapshot(config.BLUETTI_STATE_FILE, snapshot);
		log(`Einstellungen von ${version} gesichert: ${name}`);
		return { name, native };
	}

	// Ersetzt native vollständig. Schreibt nur bei Abweichung, weil jedes Schreiben die Instanz neu startet.
	async function restore(admin, { name, native }) {
		try {
			// Frisch lesen: die Installation hat common und die Definitionen geändert.
			const object = await admin.getObject(INSTANCE_OBJECT);
			if (!isObject(object)) {
				throw new Error(`${INSTANCE_OBJECT} nicht gefunden`);
			}
			if (!isDeepStrictEqual(object.native, native)) {
				out(`MUTATION ${iso()} setObject ${INSTANCE_OBJECT} (native aus ${name})`);
				await admin.setObject(INSTANCE_OBJECT, { ...object, native });
			}
			return true;
		} catch (e) {
			const path = snapshotPath(config.BLUETTI_STATE_FILE, name);
			log(`Einstellungen nicht zurückgespielt: ${e.message}; Sicherung: ${path}`);
			return false;
		}
	}

	// Installiert genau <target>; afterInstall läuft nach cmdExit 0, false bricht ab. True, wenn danach health grün wird.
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
		if ((await afterInstall()) === false) {
			return false;
		}
		const green = await waitHealthy(target);
		if (!green) {
			log(`health nach ${HEALTH_TIMEOUT_MS / 1000} s weiter rot`);
		}
		return green;
	}

	// Rollback auf state.previous; spielt erst die Sicherung zurück, dann tauscht er current und previous.
	function installPrevious(admin, snapshot, previousConfig) {
		const target = state.previous;
		return install(admin, target, async () => {
			if (snapshot && !(await restore(admin, snapshot))) {
				return false;
			}
			state.previous = state.current;
			state.current = target;
			state.previous_config = previousConfig;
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

	async function commitOf(ref) {
		try {
			return await d.git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
		} catch {
			throw new ConfigError(`${ref} nicht auflösbar`);
		}
	}

	// version aus package.json am Ref, nicht aus dem Arbeitsbaum.
	async function versionAt(ref) {
		let version;
		try {
			version = JSON.parse(await d.git(['show', `${ref}:package.json`])).version;
		} catch {
			throw new ConfigError(`package.json an ${ref} nicht lesbar`);
		}
		if (!VERSION_FORMAT.test(version ?? '')) {
			throw new ConfigError(`package.json an ${ref} ohne Version im Format MAJOR.MINOR.PATCH`);
		}
		return version;
	}

	// Version am Feature-Tag; nur wenn der ausgelieferte Adapter-Stand dort dem von v<version> entspricht.
	async function versionOfTag(tag) {
		const ref = `refs/tags/${tag}`;
		const sha = await commitOf(ref);
		const version = await versionAt(ref);
		let changed;
		try {
			changed = await d.git(['diff', '--name-only', `refs/tags/v${version}`, ref, '--', ...SHIPPED_PATHS]);
		} catch {
			throw new ConfigError(`Tag ${tag}: Vergleich mit v${version} nicht möglich (fehlt das Tag v${version}?)`);
		}
		if (changed) {
			throw new ConfigError(`Tag ${tag} weicht von v${version} ab: ${changed.split('\n').join(', ')}`);
		}
		log(`Tag ${tag} (${sha.slice(0, 12)}) -> Version ${version}`);
		return version;
	}

	// Nur lesend. stdout trägt ausschließlich die SHA; jeder Grund geht nach stderr.
	async function liveSha() {
		if (args.length !== 0) {
			err('live-sha: Aufruf: live-sha (ohne Argumente)');
			return 2;
		}
		try {
			config = loadOpsEnv(envPath);
			requireKeys(config, REQUIRED_KEYS, envPath);
			const { installedVersion } = await d.readInstance(config).catch(e => {
				throw new ConfigError(`Simple API: ${e.message}`);
			});
			if (!VERSION_FORMAT.test(installedVersion ?? '')) {
				throw new ConfigError('installedVersion nicht lesbar');
			}
			const atHead = installedVersion === (await versionAt('HEAD'));
			out(await commitOf(atHead ? 'HEAD' : `refs/tags/v${installedVersion}`));
			return 0;
		} catch (e) {
			err(`live-sha: ${e.message}`);
			return 1;
		}
	}

	async function deploy() {
		const [requested] = args;
		if (args.length !== 1 || !(VERSION_FORMAT.test(requested) || TAG_FORMAT.test(requested))) {
			throw new ConfigError('Aufruf: deploy <version> (MAJOR.MINOR.PATCH) oder deploy <feature-id>-v<n>');
		}
		const version = VERSION_FORMAT.test(requested) ? requested : await versionOfTag(requested);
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
			const snapshot = await backup(admin, previous);
			state = {
				current: previous,
				previous,
				previous_config: snapshot.name,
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
			if (await installPrevious(admin, snapshot, null)) {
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
		// Vor dem Admin-Kontakt laden: eine unlesbare Sicherung bricht ohne Änderung ab.
		let snapshot = null;
		const name = state.previous_config ?? null;
		if (name === null) {
			log(`Keine gesicherten Einstellungen für ${state.previous}, Einstellungen bleiben unverändert`);
		} else {
			snapshot = { name, native: loadSnapshot(config.BLUETTI_STATE_FILE, name) };
		}
		const admin = await connectWithExecute();
		try {
			const from = state.current;
			const current = await backup(admin, from);
			state.last_action = { kind: 'rollback', target: state.previous, at: iso(), result: 'running' };
			save();
			if (await installPrevious(admin, snapshot, current.name)) {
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

	// Eigener Weg: live-sha hat andere Exit-Codes als die Admin-Befehle.
	if (command === 'live-sha') {
		return liveSha();
	}
	const commands = { deploy, rollback, 'admin-probe': adminProbe };
	try {
		if (!Object.hasOwn(commands, command)) {
			throw new ConfigError('Aufruf: deploy <version|feature-tag> | rollback | admin-probe | live-sha');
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
