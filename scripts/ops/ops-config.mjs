// Betreiberdatei (KEY=VALUE, außerhalb des Repos) und Zustandsdatei (JSON) lesen.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export class ConfigError extends Error {}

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
		if (state === null || typeof state !== 'object' || Array.isArray(state)) {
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
