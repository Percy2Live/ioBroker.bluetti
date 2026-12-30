import { expect } from 'chai';

import type { DischargeSchedule, RuntimeForecast, RuntimePoll } from './bluetti-runtime-forecast';
import type { TelemetryValue } from './bluetti-telemetry-model';
// Mocha imports TypeScript test files as ESM in this scaffold; the explicit .ts
// suffix is needed at runtime, while the main tsc config does not enable it.
// @ts-expect-error Runtime import resolved by ts-node.
import { BluettiRuntimeForecaster, parseDischargeSchedule } from './bluetti-runtime-forecast.ts';

const MODEL = 'EL30V2-EL30V2';
const NONE: RuntimeForecast = { remainingMinutes: null, warning: false };
const SCHEDULE: DischargeSchedule = { startMinute: 2 * 60, endMinute: 6 * 60, minSoc: 30 };

type Values = Record<string, TelemetryValue>;

// Values of a poll on battery power with a 250 W AC load.
function values(soc: number, overrides: Values = {}): Values {
	return {
		'battery.soc': soc,
		'power.pvInput': 0,
		'power.gridInput': 0,
		'power.acOutput': 250,
		'power.dcOutput': 0,
		'device.workMode': 'workmode_1',
		...overrides,
	};
}

// The same outside standard UPS mode, where only a schedule tells an outage apart.
function scheduled(soc: number, overrides: Values = {}): Values {
	return values(soc, { 'device.workMode': 'workmode_3', ...overrides });
}

// Minute of a local time on a day without a daylight saving change, as poll() takes it.
function time(hours: number, minutes = 0): number {
	return new Date(2026, 11, 27, hours, minutes).getTime() / 60_000;
}

// Forecaster with the schedule after three polls on grid power before the minute `at`.
function warmedUpAt(at: number, soc: number, schedule = SCHEDULE): BluettiRuntimeForecaster {
	const forecaster = new BluettiRuntimeForecaster(schedule);
	[15, 10, 5].forEach(ago => forecaster.update(poll(at - ago, scheduled(soc, { 'power.gridInput': 250 }))));
	return forecaster;
}

// First poll on battery power at the minute `at`, after three polls on grid power.
function firstOnBattery(at: number, soc: number, schedule = SCHEDULE): RuntimeForecast {
	return warmedUpAt(at, soc, schedule).update(poll(at, scheduled(soc)));
}

function poll(minute: number, pollValues: Values | null, model: RuntimePoll['model'] = MODEL): RuntimePoll {
	return { at: minute * 60_000, model, values: pollValues };
}

// Forecaster after three polls on grid power at minute -15, -10 and -5.
function warmedUp(soc: number, overrides: Values = {}, model: RuntimePoll['model'] = MODEL): BluettiRuntimeForecaster {
	const forecaster = new BluettiRuntimeForecaster();
	for (const minute of [-15, -10, -5]) {
		forecaster.update(poll(minute, values(soc, { 'power.gridInput': 250, ...overrides }), model));
	}
	return forecaster;
}

// Polls on battery power every 5 minutes, starting at minute 0.
function discharge(forecaster: BluettiRuntimeForecaster, socs: number[]): RuntimeForecast[] {
	return socs.map((soc, i) => forecaster.update(poll(i * 5, values(soc))));
}

describe('BluettiRuntimeForecaster', () => {
	it('counts down with the state of charge at a constant load', () => {
		const forecasts = discharge(warmedUp(80), [80, 72, 64, 56, 48, 5, 4]);
		expect(forecasts.map(f => f.remainingMinutes)).to.deep.equal([45, 40, 35, 30, 25, 0, 0]);

		const split = { 'power.acOutput': 200, 'power.dcOutput': 50 };
		expect(warmedUp(80, split).update(poll(0, values(80, split))).remainingMinutes).to.equal(45);
		const solar = { 'power.pvInput': 100 };
		expect(warmedUp(80, solar).update(poll(0, values(80, solar))).remainingMinutes).to.equal(73);
		// At a small load the device's own consumption changes the whole minutes.
		const small = { 'power.acOutput': 50 };
		expect(warmedUp(80, small).update(poll(0, values(80, small))).remainingMinutes).to.equal(197);
	});

	it('gives no forecast and no warning on grid power', () => {
		const onGrid = { 'power.gridInput': 250 };
		const forecaster = warmedUp(80);
		expect(forecaster.update(poll(0, values(80, onGrid)))).to.deep.equal(NONE);
		expect(forecaster.update(poll(5, values(10, onGrid)))).to.deep.equal(NONE);
		expect(forecaster.update(poll(10, values(10, { 'power.gridInput': 1 })))).to.deep.equal(NONE);

		expect(forecaster.update(poll(15, values(20))).warning).to.equal(true);
		expect(forecaster.update(poll(20, values(20, onGrid)))).to.deep.equal(NONE);
	});

	it('gives no forecast without load, fresh values, a complete payload or a known model', () => {
		// At 20 % a wrong forecast would also raise the warning.
		const good = { remainingMinutes: 9, warning: true };

		const idle = { 'power.acOutput': 0, 'power.dcOutput': 0 };
		expect(warmedUp(20).update(poll(0, values(20, idle)))).to.deep.equal(NONE);
		for (const pvInput of [250, 300]) {
			const solar = { 'power.pvInput': pvInput };
			expect(warmedUp(20, solar).update(poll(0, values(20, solar)))).to.deep.equal(NONE);
		}
		// Polls with 0 W are part of the load history.
		const rested = warmedUp(20);
		rested.update(poll(0, values(20, idle)));
		rested.update(poll(5, values(20, idle)));
		expect(rested.update(poll(10, values(20)))).to.deep.equal(NONE);

		const failed = warmedUp(20);
		expect(failed.update(poll(0, null))).to.deep.equal(NONE);
		expect(failed.update(poll(5, values(20)))).to.deep.equal(good);

		for (const field of Object.keys(values(20))) {
			const missing = { ...values(20) };
			delete missing[field];
			for (const broken of [missing, values(20, { [field]: '20' }), values(20, { [field]: Number.NaN })]) {
				expect(warmedUp(20).update(poll(0, broken)), field).to.deep.equal(NONE);
			}
		}
		// An incomplete poll adds nothing to the load history.
		const partial = warmedUp(20);
		const noSoc = values(20, { 'power.acOutput': 1000 });
		delete noSoc['battery.soc'];
		partial.update(poll(0, noSoc));
		partial.update(poll(1, noSoc));
		expect(partial.update(poll(5, values(20)))).to.deep.equal(good);

		for (const model of [null, undefined, '', 'AC300', 'EL300V2', 'el30v2']) {
			// Spread instead of a poll() argument: passing undefined would select its default model.
			expect(warmedUp(20).update({ ...poll(0, values(20)), model }), String(model)).to.deep.equal(NONE);
		}
		// Polls with an unknown model still count as load history.
		expect(warmedUp(20, {}, null).update(poll(0, values(20), ` ${MODEL} `))).to.deep.equal(good);

		const fresh = new BluettiRuntimeForecaster();
		expect(fresh.update(poll(-5, values(20)))).to.deep.equal(NONE);
		expect(fresh.update(poll(0, values(20)))).to.deep.equal(NONE);

		expect(warmedUp(20).update(poll(10, values(20)))).to.deep.equal(good);
		expect(warmedUp(20).update(poll(11, values(20)))).to.deep.equal(NONE);
	});

	it('ignores a single load peak but follows a lasting change', () => {
		const forecaster = warmedUp(80);
		const forecasts = [250, 1000, 250, 250, 500, 500].map((watts, i) =>
			forecaster.update(poll(i * 5, values(80, { 'power.acOutput': watts }))),
		);
		expect(forecasts.map(f => f.remainingMinutes)).to.deep.equal([45, 45, 45, 45, 45, 22]);
		expect(forecasts.map(f => f.warning)).to.deep.equal([false, false, false, false, false, true]);
	});

	it('warns 15 minutes ahead at every 5-minute poll phase with a 20 percent error', () => {
		for (const phase of [0, 1, 2, 3, 4]) {
			const forecaster = warmedUp(80);
			const switchedOnAt: number[] = [];
			let warning = false;
			// The estimate is 20 % above the true remaining time.
			let estimate = Number.POSITIVE_INFINITY;
			for (let t = phase; estimate > 0; t += 5) {
				estimate = (75 * 155.52) / 259 - 1.2 * t;
				const soc = Math.round(5 + (estimate * 259) / 155.52);
				const forecast = forecaster.update(poll(t, values(soc)));
				if (forecast.warning && !warning) {
					switchedOnAt.push(estimate / 1.2);
				}
				warning = forecast.warning;
			}
			expect(switchedOnAt, `phase ${phase}`).to.have.length(1);
			expect(switchedOnAt[0], `phase ${phase}`).to.be.at.least(15);
			expect(warning, `phase ${phase}`).to.equal(true);
		}
	});

	it('warns at the first battery poll when the charge is already low', () => {
		expect(warmedUp(26).update(poll(0, values(26)))).to.deep.equal({ remainingMinutes: 12, warning: true });
	});

	it('stays silent during a scheduled discharge with 28 W grid input', () => {
		const forecaster = warmedUp(33);
		for (let soc = 33; soc >= 20; soc--) {
			const scheduled = values(soc, { 'power.gridInput': 28, 'power.acOutput': 249 });
			expect(forecaster.update(poll((33 - soc) * 5, scheduled)), `soc ${soc}`).to.deep.equal(NONE);
		}
	});

	it('keeps the warning on until the forecast reaches 36 minutes', () => {
		const forecasts = discharge(warmedUp(60), [60, 57, 56, 60, 64, 65, 64]);
		expect(forecasts.map(f => f.remainingMinutes)).to.deep.equal([33, 31, 30, 33, 35, 36, 35]);
		expect(forecasts.map(f => f.warning)).to.deep.equal([false, false, true, true, true, false, false]);

		const forecaster = warmedUp(56);
		expect(forecaster.update(poll(0, values(56))).warning).to.equal(true);
		forecaster.update(poll(5, null));
		expect(forecaster.update(poll(10, values(60)))).to.deep.equal({ remainingMinutes: 33, warning: false });
	});

	it('parses the discharge schedule and rejects unusable entries', () => {
		for (const empty of ['', '  ', undefined]) {
			expect(parseDischargeSchedule(empty, empty, 30), JSON.stringify(empty)).to.equal(null);
		}
		expect(parseDischargeSchedule(' 02:00 ', '06:00', 30)).to.deep.equal(SCHEDULE);

		for (const times of ['02:00|', '|06:00', '25:00|06:00', '02:00|2:00', '02:00|02:00']) {
			const [start, end] = times.split('|');
			expect(() => parseDischargeSchedule(start, end, 30), times).to.throw(Error);
		}
		for (const minSoc of [-1, 101, Number.NaN, '30', undefined]) {
			expect(() => parseDischargeSchedule('02:00', '06:00', minSoc), String(minSoc)).to.throw(Error);
		}
	});

	it('stays silent only inside the window and above the lower state of charge', () => {
		const running = { remainingMinutes: 44, warning: false };
		expect(firstOnBattery(time(1, 59), 79)).to.deep.equal(running);
		expect(firstOnBattery(time(2), 79)).to.deep.equal(NONE);
		expect(firstOnBattery(time(5, 59), 79)).to.deep.equal(NONE);
		expect(firstOnBattery(time(6), 79)).to.deep.equal(running);

		expect(firstOnBattery(time(3), 31)).to.deep.equal(NONE);
		expect(firstOnBattery(time(3), 30)).to.deep.equal({ remainingMinutes: 15, warning: true });

		const overnight = { startMinute: 22 * 60, endMinute: 6 * 60, minSoc: 30 };
		for (const at of [time(21, 59), time(6), time(22), time(0), time(5, 59)]) {
			const expected = at === time(21, 59) || at === time(6) ? running : NONE;
			expect(firstOnBattery(at, 79, overnight), `minute ${at}`).to.deep.equal(expected);
		}

		// Without load before the window there is no outage to carry into it.
		const idle = warmedUpAt(time(1, 55), 71);
		expect(idle.update(poll(time(1, 55), scheduled(71, { 'power.acOutput': 0 })))).to.deep.equal(NONE);
		expect(idle.update(poll(time(2), scheduled(71)))).to.deep.equal(NONE);
	});

	it('warns 15 minutes ahead of an outage outside the window at every poll phase', () => {
		// The battery holds the full capacity of the manual or only 80 % of it.
		for (const capacity of [1, 0.8]) {
			// Minutes from the outage at 80 % until the reserve is reached at 250 W.
			const end = (capacity * 75 * 155.52) / 259;
			for (let tenth = 0; tenth < 50; tenth++) {
				const forecaster = warmedUpAt(time(14), 80);
				let warnedAt: number | undefined;
				for (let t = tenth / 10; t < end && warnedAt === undefined; t += 5) {
					const pollValues = scheduled(Math.round(80 - (75 * t) / end));
					warnedAt = forecaster.update(poll(time(14) + t, pollValues)).warning ? t : undefined;
				}
				expect(end - warnedAt!, `capacity ${capacity}, phase ${tenth / 10}`).to.be.at.least(15);
			}
		}
	});

	it('gives no forecast without a schedule unless the device is in standard UPS mode', () => {
		const standard = warmedUp(20);
		expect(standard.update(poll(0, values(20)))).to.deep.equal({ remainingMinutes: 9, warning: true });
		expect(standard.scheduleMissing).to.equal(false);

		const noMode = values(20);
		delete noMode['device.workMode'];
		for (const other of [scheduled(20), values(20, { 'device.workMode': 'workmode_9' }), noMode]) {
			const mode = String(other['device.workMode']);
			const forecaster = new BluettiRuntimeForecaster();
			for (const minute of [-15, -10, -5]) {
				forecaster.update(poll(minute, { ...other, 'power.gridInput': 250 }));
				expect(forecaster.scheduleMissing, mode).to.equal(true);
			}
			expect(forecaster.update(poll(0, other)), mode).to.deep.equal(NONE);
			expect(forecaster.scheduleMissing, mode).to.equal(true);
			// A failed poll says nothing about the mode.
			forecaster.update(poll(5, null));
			expect(forecaster.scheduleMissing, mode).to.equal(true);
		}

		expect(warmedUpAt(time(14), 20).scheduleMissing).to.equal(false);
		expect(warmedUp(20, { 'device.workMode': 'workmode_3' }, 'AC300').scheduleMissing).to.equal(false);
	});
});
