/* eslint-disable jsdoc/require-jsdoc */

import type { TelemetryValue } from './bluetti-telemetry-model';

// Battery figures of the Elite 30 V2 as stated in its manual; not measured yet.
const BATTERY_CAPACITY_WH = 288;
const DISCHARGE_EFFICIENCY = 0.9;
const RESERVE_SOC_PERCENT = 5;
const SELF_CONSUMPTION_W = 9;

// The load is the median of this many recent polls (odd, so it is the middle value).
const LOAD_SAMPLE_COUNT = 3;
const MAX_LOAD_SAMPLE_AGE_MS = 20 * 60_000;

// The warning starts and ends at different values so that it does not flap.
const WARNING_ON_MINUTES = 30;
const WARNING_OFF_MINUTES = 36;

const SUPPORTED_MODEL_PREFIX = 'EL30V2';

export interface RuntimePoll {
	/** Time of the poll in ms since epoch. */
	at: number;
	/** Device model as reported by BLUETTI, e.g. "EL30V2-EL30V2". */
	model: string | null | undefined;
	/** Mapped telemetry of a fresh poll; null after a failed or held poll. */
	values: Readonly<Record<string, TelemetryValue>> | null;
}

export interface RuntimeForecast {
	/** Whole minutes until the battery is empty; null when no forecast is possible. */
	remainingMinutes: number | null;
	warning: boolean;
}

interface LoadSample {
	at: number;
	watts: number;
}

interface PowerReading {
	soc: number;
	pvInput: number;
	gridInput: number;
	acOutput: number;
	dcOutput: number;
}

export class BluettiRuntimeForecaster {
	private loadSamples: LoadSample[] = [];
	private warning = false;

	public update(poll: RuntimePoll): RuntimeForecast {
		const remainingMinutes = this.estimateMinutes(poll);
		if (remainingMinutes === null || remainingMinutes >= WARNING_OFF_MINUTES) {
			this.warning = false;
		} else if (remainingMinutes <= WARNING_ON_MINUTES) {
			this.warning = true;
		}
		return { remainingMinutes, warning: this.warning };
	}

	private estimateMinutes(poll: RuntimePoll): number | null {
		const reading = readPower(poll.values);
		if (reading === null) {
			return null;
		}
		// Every complete poll counts as load history, also on grid power or for an unknown model.
		const outputWatts = reading.acOutput + reading.dcOutput;
		this.loadSamples.push({ at: poll.at, watts: outputWatts - reading.pvInput });
		this.loadSamples = this.loadSamples.slice(-LOAD_SAMPLE_COUNT);

		const supported = poll.model?.trim().startsWith(SUPPORTED_MODEL_PREFIX) === true;
		if (!supported || reading.gridInput !== 0 || outputWatts <= 0) {
			return null;
		}
		const recent = this.loadSamples.filter(sample => poll.at - sample.at <= MAX_LOAD_SAMPLE_AGE_MS);
		if (recent.length < LOAD_SAMPLE_COUNT) {
			return null;
		}
		const loadWatts = recent.map(sample => sample.watts).sort((a, b) => a - b)[Math.floor(LOAD_SAMPLE_COUNT / 2)];
		if (loadWatts <= 0) {
			return null;
		}
		// A single division keeps whole-minute results exact before rounding down.
		const minutes =
			(60 * BATTERY_CAPACITY_WH * DISCHARGE_EFFICIENCY * (reading.soc - RESERVE_SOC_PERCENT)) /
			(100 * (loadWatts + SELF_CONSUMPTION_W));
		return Math.max(0, Math.floor(minutes));
	}
}

// Returns the values the forecast needs, or null unless all of them are finite numbers.
function readPower(values: RuntimePoll['values']): PowerReading | null {
	const reading = {
		soc: values?.['battery.soc'],
		pvInput: values?.['power.pvInput'],
		gridInput: values?.['power.gridInput'],
		acOutput: values?.['power.acOutput'],
		dcOutput: values?.['power.dcOutput'],
	};
	return Object.values(reading).every(value => Number.isFinite(value)) ? (reading as PowerReading) : null;
}
