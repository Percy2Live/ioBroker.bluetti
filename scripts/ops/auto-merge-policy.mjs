// Policy für den Dependabot-Auto-Merge: Regelliste und verbotener Workflow-Trigger.
// Nur Node-Builtins; parst genau das Regel-Subset von .github/auto-merge.yml.

// Zur Laufzeit zusammengesetzt, damit der Name als Literal nirgends im Repo steht.
export const BASE_CONTEXT_TRIGGER = ['pull_request', 'target'].join('_');

export const EXPECTED_RULES = {
	production: 'semver:patch',
	development: 'semver:minor',
	'package-lock': 'semver:minor',
};

const MATCH_LINE = /^- match:\s*$/;
const KEY_LINE = /^\s+(dependency_type|update_type):\s*(?:"([^"]*)"|'([^']*)'|([^\s"'#]+))\s*$/;

/**
 * Parst das Regel-Subset von .github/auto-merge.yml.
 *
 * @param {string} text Dateiinhalt
 * @returns {{ dependency_type?: string, update_type?: string }[]} Regeln in Dateireihenfolge
 */
export function parseAutoMergeConfig(text) {
	const rules = [];
	let current = null;
	text.split(/\r?\n/).forEach((line, index) => {
		const where = `auto-merge.yml:${index + 1}`;
		if (line.trim() === '' || /^\s*#/.test(line)) {
			return;
		}
		if (MATCH_LINE.test(line)) {
			current = {};
			rules.push(current);
			return;
		}
		const key = KEY_LINE.exec(line);
		if (!key) {
			throw new Error(`${where}: unbekannte Zeile`);
		}
		if (!current) {
			throw new Error(`${where}: ${key[1]} außerhalb eines "- match:"-Blocks`);
		}
		if (key[1] in current) {
			throw new Error(`${where}: ${key[1]} doppelt im selben Block`);
		}
		current[key[1]] = key[2] ?? key[3] ?? key[4];
	});
	return rules;
}

/**
 * Prüft die Regelliste gegen die erwartete Regelmenge.
 *
 * @param {string} text Dateiinhalt
 * @returns {string[]} Befunde, leer = ok
 */
export function checkAutoMergeConfig(text) {
	let rules;
	try {
		rules = parseAutoMergeConfig(text);
	} catch (err) {
		return [err.message];
	}
	const findings = [];
	rules.forEach((rule, index) => {
		if (!rule.dependency_type || !rule.update_type) {
			findings.push(`Regel ${index + 1} ohne dependency_type oder update_type`);
		}
		if (rule.update_type === 'semver:major') {
			findings.push(`Major-Regel: ${rule.dependency_type}`);
		}
	});
	const actual = rules.map(rule => `${rule.dependency_type}->${rule.update_type}`).sort();
	const expected = Object.entries(EXPECTED_RULES)
		.map(([dependencyType, updateType]) => `${dependencyType}->${updateType}`)
		.sort();
	if (JSON.stringify(actual) !== JSON.stringify(expected)) {
		findings.push(`Regeln weichen ab: ${actual.join(', ') || '(keine)'}`);
	}
	return findings;
}

/**
 * Sucht den Base-Kontext-Trigger in Workflow-Dateien.
 *
 * @param {{ path: string, text: string }[]} files Pfad und Inhalt je Datei
 * @returns {string[]} Fundstellen als <path>:<zeile>
 */
export function findBaseContextTrigger(files) {
	const findings = [];
	for (const { path, text } of files) {
		text.split(/\r?\n/).forEach((line, index) => {
			if (line.includes(BASE_CONTEXT_TRIGGER)) {
				findings.push(`${path}:${index + 1}`);
			}
		});
	}
	return findings;
}

export const IOBROKER_ACTION_ORGS = ['iobroker', 'iobroker-community-adapters', 'iobroker-bot-orga'];

const USES_LINE = /^\s*(?:-\s+)?uses:\s*(.*)$/;

/**
 * Sucht ioBroker-Actions ohne Versions-Tag als Ref (Repochecker E8918).
 *
 * @param {{ path: string, text: string }[]} files Pfad und Inhalt je Datei
 * @returns {string[]} Fundstellen als <path>:<zeile>: <uses-wert>, leer = ok
 */
export function findUnversionedIoBrokerActions(files) {
	const findings = [];
	for (const { path, text } of files) {
		text.split(/\r?\n/).forEach((line, index) => {
			const match = USES_LINE.exec(line);
			if (!match) {
				return;
			}
			const value = match[1]
				.trim()
				.replace(/^["']|["']$/g, '')
				.split(/[\s#]/)[0];
			if (value.startsWith('./') || value.startsWith('docker://')) {
				return;
			}
			if (!IOBROKER_ACTION_ORGS.includes(value.split('/')[0].toLowerCase())) {
				return;
			}
			const at = value.lastIndexOf('@');
			if (at === -1 || !/^v\d/.test(value.slice(at + 1))) {
				findings.push(`${path}:${index + 1}: ${value}`);
			}
		});
	}
	return findings;
}
