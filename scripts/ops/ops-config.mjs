// Betreiberdatei (KEY=VALUE, außerhalb des Repos) lesen; Zustandsdatei und Config-Sicherungen (JSON) lesen und schreiben.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export class ConfigError extends Error {}

export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function opsEnvPath(env = process.env) {
	return env.BLUETTI_OPS_ENV || join(homedir(), '.config', 'iobroker-bluetti', 'ops.env');
}

export function loadOpsEnv(path) {
	let text;
	try {
		text = readFileSync(path, 'utf8');
	} catch {
		throw new ConfigError(`Betreiberdatei nicht lesbar: ${path}`);
	}
	const config = {};
	for (const raw of text.split('\n')) {
		const line = raw.trim();
		if (!line || line.startsWith('#')) {
			continue;
		}
		const eq = line.indexOf('=');
		if (eq > 0) {
			config[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
		}
	}
	return config;
}

export function requireKeys(config, keys, path) {
	for (const key of keys) {
		if (!config[key]) {
			throw new ConfigError(`Schlüssel ${key} fehlt in ${path}`);
		}
	}
}

// Fehlende Datei ist kein Fehler (null); unlesbares JSON schon.
export function loadState(path) {
	let text;
	try {
		text = readFileSync(path, 'utf8');
	} catch (err) {
		if (err.code === 'ENOENT') {
			return null;
		}
		throw new ConfigError(`Zustandsdatei nicht lesbar: ${path}`);
	}
	try {
		const state = JSON.parse(text);
		if (!isObject(state)) {
			throw new Error('kein Objekt');
		}
		return state;
	} catch {
		throw new ConfigError(`Zustandsdatei enthält kein gültiges JSON-Objekt: ${path}`);
	}
}

// Atomar (Temp-Datei + rename), Modus 600; legt das Verzeichnis bei Bedarf an.
export function saveState(path, state) {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
	renameSync(tmp, path);
}

export const snapshotPath = (stateFile, name) => join(dirname(stateFile), 'config-snapshots', name);

// Je Aufruf eine neue Datei (Modus 600, `wx` überschreibt nie); liefert den Dateinamen.
export function saveSnapshot(stateFile, { instance, version, at, native }) {
	const name = `${version}-${at.replace(/[:.]/g, '-')}.json`;
	const path = snapshotPath(stateFile, name);
	const text = `${JSON.stringify({ instance, version, at, native }, null, 2)}\n`;
	try {
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		writeFileSync(path, text, { mode: 0o600, flag: 'wx' });
	} catch (err) {
		throw new ConfigError(`Sicherung nicht schreibbar: ${path} (${err.code})`);
	}
	return name;
}

// Liefert native der Sicherung. Meldungen nennen nie Dateiinhalt, auch nicht den Text von JSON.parse.
export function loadSnapshot(stateFile, name) {
	const path = snapshotPath(stateFile, String(name));
	let snapshot;
	try {
		snapshot = JSON.parse(readFileSync(path, 'utf8'));
	} catch (err) {
		throw new ConfigError(`Sicherung nicht lesbar: ${path} (${err.code ?? 'kein gültiges JSON'})`);
	}
	if (!isObject(snapshot?.native)) {
		throw new ConfigError(`Sicherung ohne Objekt "native": ${path}`);
	}
	return snapshot.native;
}
