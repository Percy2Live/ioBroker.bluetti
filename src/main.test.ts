/*
 * Adapter lifecycle tests for the Bluetti main adapter.
 *
 * These exercise onReady/startup behavior against the @iobroker/testing mock
 * adapter core, so no real BLUETTI credentials or network access are required.
 * The mock adapter core is injected into the module cache under the
 * '@iobroker/adapter-core' specifier before main.ts is (re)loaded, so the real
 * `Bluetti extends utils.Adapter` class runs against the in-memory mock DB.
 */

import { expect } from 'chai';
import sinon from 'sinon';
import { MockDatabase } from '@iobroker/testing';

import { mockAdapterCore } from '@iobroker/testing/build/tests/unit/mocks/mockAdapterCore';
import type { MockAdapter } from '@iobroker/testing/build/tests/unit/mocks/mockAdapter';

import { BluettiRuntimeForecaster } from './lib/bluetti-runtime-forecast';

interface TestConfig {
	deviceSerial?: string;
	pollInterval?: number;
	oauthClientId?: string;
	oauthClientSecret?: string;
	dischargeStart?: string;
	dischargeEnd?: string;
	dischargeMinSoc?: number;
}

// Instantiate the real Bluetti adapter class against a fresh mock DB. main.ts is
// reloaded per call with the mock adapter core in place, so each adapter binds to
// its own database while the real config/lifecycle code path stays intact.
function createAdapter(config: TestConfig): { adapter: MockAdapter; database: MockDatabase } {
	const database = new MockDatabase();
	let created: MockAdapter | undefined;
	const adapterCoreMock = mockAdapterCore(database, {
		onAdapterCreated: adapter => {
			created = adapter;
		},
	});

	const adapterCoreId = require.resolve('@iobroker/adapter-core');
	const previousCore = require.cache[adapterCoreId];
	require.cache[adapterCoreId] = {
		id: adapterCoreId,
		filename: adapterCoreId,
		loaded: true,
		exports: adapterCoreMock,
	} as NodeModule;

	const mainId = require.resolve('./main.ts');
	delete require.cache[mainId];
	try {
		// eslint-disable-next-line @typescript-eslint/no-require-imports
		const createBluetti = require('./main.ts') as (options: { config: TestConfig }) => void;
		createBluetti({ config });
	} finally {
		// Restore the real adapter core so unrelated test files are unaffected.
		delete require.cache[mainId];
		if (previousCore) {
			require.cache[adapterCoreId] = previousCore;
		} else {
			delete require.cache[adapterCoreId];
		}
	}

	if (!created) {
		throw new Error('Bluetti adapter mock was not created');
	}

	// The mock adapter core does not implement encrypt()/decrypt(); the token
	// round-trip is irrelevant to these lifecycle tests, so wire identity transforms.
	created.encrypt = ((value: string) => value) as typeof created.encrypt;
	created.decrypt = ((value: string) => value) as typeof created.decrypt;
	return { adapter: created, database };
}

interface SimulatedCloud {
	adapter: MockAdapter;
	database: MockDatabase;
	nextPoll(): Promise<() => void>;
	stop(): void;
}

const HINT = 'BLUETTI login is no longer valid. Please log in again in the adapter settings.';

function jsonReply(body: unknown, status = 200): Promise<Response> {
	return Promise.resolve(
		new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
	);
}

interface CloudOptions {
	// Answers or fails a request itself; undefined keeps the simulated answer.
	override?: (url: string) => Promise<Response> | undefined;
	// Replaces fields of the stored login.
	stored?: Record<string, unknown>;
	// Model named by the device list; the device states never carry one.
	model?: string;
	// Replaces fields of the device in each /deviceStates answer.
	reading?: () => Record<string, unknown>;
	// States that exist before the adapter starts, by id without the namespace.
	states?: Record<string, string | number | boolean>;
	// Adapter settings on top of the device and the poll interval.
	settings?: TestConfig;
	// Working mode of the runtime forecast readings that name none.
	mode?: string;
	// Clock at the first poll of the runtime forecast tests.
	startAt?: number;
}

function stateOf(cloud: SimulatedCloud, id: string): unknown {
	return cloud.database.getState(`bluetti.0.${id}`)?.val;
}

function hintWarnings(cloud: SimulatedCloud): number {
	return cloud.adapter.log.warn.getCalls().filter(call => String(call.args[0]).includes(HINT)).length;
}

// Starts the adapter against a simulated BLUETTI cloud. `answers` are the msgCodes of the
// successive /deviceStates requests; once the list is used up every request is accepted.
// The retry pauses run at once, the poll watchdog never, and the next poll only when the
// test calls the function returned by nextPoll().
async function startWithSimulatedCloud(answers: number[], options: CloudOptions = {}): Promise<SimulatedCloud> {
	const reply = (body: unknown): Promise<Response> =>
		Promise.resolve(new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } }));
	const stateList = [{ fnCode: 'SOC', fnValue: '55' }];
	const device = { sn: 'BX-123456', online: '1', isBindByCurUser: '1', stateList };
	const fetchStub = sinon.stub(globalThis, 'fetch').callsFake(input => {
		const url = input instanceof Request ? input.url : input.toString();
		const overridden = options.override?.(url);
		if (overridden) {
			return overridden;
		}
		if (url.includes('/oauth2/token')) {
			return reply({ access_token: 'FAKE_NEW_ACCESS', refresh_token: 'FAKE_NEW_REFRESH', expires_in: 3600 });
		}
		if (url.includes('/deviceStates')) {
			return reply({ msgCode: answers.shift() ?? 0, data: [{ ...device, ...options.reading?.() }] });
		}
		return reply({ msgCode: 0, data: [{ ...device, model: options.model }] });
	});

	const config = { deviceSerial: 'BX-123456', pollInterval: 300, ...options.settings };
	const { adapter, database } = createAdapter(config);
	let scheduled: (() => void) | undefined;
	Object.assign(adapter, {
		setTimeout: (callback: () => void, delayMs: number) => {
			if (delayMs === 5_000 || delayMs === 15_000) {
				setImmediate(callback);
			} else if (delayMs !== 120_000) {
				scheduled = callback;
			}
		},
		clearTimeout: () => undefined,
	});
	database.publishState('bluetti.0.auth.tokenJson', {
		val: JSON.stringify({
			access_token: 'FAKE_OLD_ACCESS',
			refresh_token: 'FAKE_OLD_REFRESH',
			created_at: Math.floor(Date.now() / 1000) - 1834,
			expires_in: 2_678_391,
			...options.stored,
		}),
		ack: true,
	});
	for (const [id, val] of Object.entries(options.states ?? {})) {
		database.publishState(`bluetti.0.${id}`, { val, ack: true });
	}
	await adapter.readyHandler!();

	return {
		adapter,
		database,
		// Resolves once the running poll has finished and scheduled its successor.
		async nextPoll(): Promise<() => void> {
			for (let waited = 0; waited < 1000 && !scheduled; waited += 10) {
				await new Promise(resolve => setTimeout(resolve, 10));
			}
			const poll = scheduled;
			scheduled = undefined;
			expect(poll, 'the next poll must be scheduled').to.not.be.undefined;
			return poll!;
		},
		stop(): void {
			(adapter as unknown as { pollRunner?: { stop(): void } }).pollRunner?.stop();
			fetchStub.restore();
		},
	};
}

// One poll of the runtime forecast tests: on battery unless `grid` is above 0, held
// when `offline`, and a network error when null.
type Reading = { soc: number; grid?: number; offline?: boolean; mode?: string } | null;

function deviceReading(reading: Reading): Record<string, unknown> {
	const values = {
		SOC: reading?.soc,
		GridAllTotalPower: reading?.grid ?? 0,
		ACLoadAllTotalPower: 250,
		DCLoadAllTotalPower: 0,
		PVAllTotalPower: 0,
		SetCtrlWorkMode: reading?.mode ?? 'workmode_1',
	};
	const stateList = Object.entries(values).map(([fnCode, value]) => ({ fnCode, fnValue: String(value) }));
	return reading?.offline ? { online: '0', stateList: [] } : { stateList };
}

// Starts the adapter and runs three polls on grid power, 5 minutes apart. poll() runs
// the next one and returns the runtime and the warning it left behind.
async function startForecast(
	options: CloudOptions = {},
): Promise<SimulatedCloud & { poll(reading: Reading): Promise<unknown[]> }> {
	const onGrid = { soc: 80, grid: 250 };
	let current: Reading = onGrid;
	let now = options.startAt ?? Date.now();
	const clock = sinon.stub(Date, 'now').callsFake(() => now);
	const cloud = await startWithSimulatedCloud([], {
		model: 'EL30V2-EL30V2',
		reading: () => deviceReading(current && { mode: options.mode, ...current }),
		...options,
		override: url =>
			current === null && url.includes('/deviceStates')
				? Promise.reject(new TypeError('fetch failed'))
				: options.override?.(url),
	});
	let scheduled = await cloud.nextPoll();
	const poll = async (reading: Reading): Promise<unknown[]> => {
		current = reading;
		now += 5 * 60_000;
		scheduled();
		scheduled = await cloud.nextPoll();
		return [stateOf(cloud, 'battery.runtimeRemaining'), stateOf(cloud, 'battery.runtimeWarning')];
	};
	await poll(onGrid);
	await poll(onGrid);
	return {
		...cloud,
		poll,
		stop(): void {
			cloud.stop();
			clock.restore();
		},
	};
}

function writesOf(cloud: SimulatedCloud, id: string): unknown[] {
	return cloud.adapter.setState
		.getCalls()
		.filter(call => call.args[0] === id)
		.map(call => call.args[1] as unknown);
}

// Local time on a day without a daylight saving change.
function time(hours: number, minutes = 0, seconds = 0): number {
	return new Date(2026, 11, 27, hours, minutes, seconds).getTime();
}

// Log lines of one level that mention the discharge schedule.
function scheduleLogs(cloud: SimulatedCloud, level: 'info' | 'warn'): string[] {
	const lines = cloud.adapter.log[level].getCalls().map(call => String(call.args[0]));
	return lines.filter(line => line.includes('discharge schedule'));
}

// Starts at `startAt` with a schedule from 02:00 to 06:00 down to 30 % outside standard
// UPS mode, runs one poll per reading and returns all runtimes and all warnings.
async function pollScheduled(startAt: number, readings: Reading[]): Promise<unknown[][]> {
	const settings = { dischargeStart: '02:00', dischargeEnd: '06:00', dischargeMinSoc: 30 };
	const cloud = await startForecast({ settings, mode: 'workmode_3', startAt });
	try {
		const results: unknown[][] = [];
		for (const reading of readings) {
			results.push(await cloud.poll(reading));
		}
		return [results.map(result => result[0]), results.map(result => result[1])];
	} finally {
		cloud.stop();
	}
}

describe('Bluetti adapter lifecycle', () => {
	it('stays silent during the recorded scheduled discharge', async () => {
		const gridWatts = [0, 0, 0, 1, 0, 245, 254];
		const readings = [67, 55, 49, 43, 37, 31, 30].map((soc, i) => ({ soc, grid: gridWatts[i] }));

		// Each poll writes the warning once, so no result being true means it was never on.
		expect(await pollScheduled(time(1, 47, 44), readings)).to.deep.equal([
			new Array(7).fill(null),
			new Array(7).fill(false),
		]);
	});

	it('warns about an outage outside the discharge window', async () => {
		const readings = [80, 72, 63, 55, 47].map(soc => ({ soc }));

		// The first warning comes at 30 minutes left, so at least 15 minutes ahead of the end.
		expect(await pollScheduled(time(14), readings)).to.deep.equal([
			[45, 40, 34, 30, 25],
			[false, false, false, true, true],
		]);
	});

	it('reports an outage inside the window from the lower state of charge on', async () => {
		const readings = [31, 30, 23, 14, 6].map(soc => ({ soc }));

		expect(await pollScheduled(time(2, 15), readings)).to.deep.equal([
			[null, 15, 10, 5, 0],
			[false, true, true, true, true],
		]);
	});

	it('keeps a detected outage when the window begins', async () => {
		// The second poll is at exactly 02:00, the third one fails.
		const readings = [{ soc: 79 }, { soc: 71 }, null, { soc: 54 }, { soc: 54, grid: 250 }, { soc: 50 }];

		expect(await pollScheduled(time(1, 40), readings)).to.deep.equal([
			[44, 39, null, 29, null, null],
			[false, false, false, true, false, false],
		]);
	});

	it('asks once for the discharge schedule and ignores an unusable entry', async () => {
		const entries: TestConfig[] = [
			{},
			{ dischargeStart: '02:00', dischargeEnd: '', dischargeMinSoc: 30 },
			{ dischargeStart: '25:00', dischargeEnd: '06:00', dischargeMinSoc: 30 },
		];
		const modes = [
			{ mode: 'workmode_3', expected: [null, false, null, false], hints: 1 },
			{ mode: 'workmode_1', expected: [27, true, 22, true], hints: 0 },
		];

		for (const settings of entries) {
			for (const { mode, expected, hints } of modes) {
				const label = `${JSON.stringify(settings)} in ${mode}`;
				const cloud = await startForecast({ settings, mode });
				try {
					const results = [...(await cloud.poll({ soc: 50 })), ...(await cloud.poll({ soc: 42 }))];
					expect(results, label).to.deep.equal(expected);
					expect(scheduleLogs(cloud, 'info'), label).to.have.length(hints);
					const warned = scheduleLogs(cloud, 'warn').map(line => line.split(':')[0]);
					const ignored = settings.dischargeStart ? ['BLUETTI discharge schedule ignored'] : [];
					expect(warned, label).to.deep.equal(ignored);
				} finally {
					cloud.stop();
				}
			}
		}
	});

	it('writes the runtime and one warning while discharging', async () => {
		const cloud = await startForecast();
		try {
			const results: unknown[][] = [];
			for (const soc of [80, 72, 64, 56, 48, 40]) {
				results.push(await cloud.poll({ soc }));
			}

			expect(results).to.deep.equal([
				[45, false],
				[40, false],
				[35, false],
				[30, true],
				[25, true],
				[21, true],
			]);
			const warnings = writesOf(cloud, 'battery.runtimeWarning');
			expect(warnings).to.deep.equal([...new Array(7).fill(false), true, true, true]);
			// Both states once at startup, then in each of the 9 polls ahead of health.*.
			const order = cloud.adapter.setState
				.getCalls()
				.map(call => String(call.args[0]).replace(/^health\..*/, 'health'))
				.filter(id => id === 'health' || id.startsWith('battery.runtime'))
				.filter((id, index, ids) => id !== ids[index - 1]);
			const pair = ['battery.runtimeRemaining', 'battery.runtimeWarning'];
			expect(order).to.deep.equal([...pair, ...new Array(9).fill([...pair, 'health']).flat()]);
			const acked = cloud.adapter.setState.getCalls().filter(call => String(call.args[0]).includes('.runtime'));
			expect(acked.every(call => call.args[2] === true)).to.equal(true);
		} finally {
			cloud.stop();
		}
	});

	it('writes no runtime and no warning on grid power', async () => {
		const cloud = await startForecast();
		try {
			expect(await cloud.poll({ soc: 20, grid: 250 })).to.deep.equal([null, false]);
			// One write at startup and one in each of the 4 polls.
			expect(writesOf(cloud, 'battery.runtimeRemaining')).to.deep.equal(new Array(5).fill(null));
			expect(writesOf(cloud, 'battery.runtimeWarning')).to.deep.equal(new Array(5).fill(false));
		} finally {
			cloud.stop();
		}
	});

	it('clears runtime and warning after a failed or held poll', async () => {
		const cloud = await startForecast();
		try {
			expect(await cloud.poll({ soc: 50 })).to.deep.equal([27, true]);
			expect(await cloud.poll(null)).to.deep.equal([null, false]);
			expect(stateOf(cloud, 'status.lastError')).to.match(/^network: /);
			expect(await cloud.poll({ soc: 49 })).to.deep.equal([26, true]);
			expect(await cloud.poll({ soc: 49, offline: true })).to.deep.equal([null, false]);
			expect(stateOf(cloud, 'health.telemetryFresh')).to.equal(false);
			expect(await cloud.poll({ soc: 48 })).to.deep.equal([25, true]);
		} finally {
			cloud.stop();
		}
	});

	it('keeps polling when the runtime calculation fails', async () => {
		const cloud = await startForecast();
		let update: sinon.SinonStub | undefined;
		try {
			expect(await cloud.poll({ soc: 50 })).to.deep.equal([27, true]);
			update = sinon.stub(BluettiRuntimeForecaster.prototype, 'update').throws(new Error('broken forecast'));

			expect(await cloud.poll({ soc: 49 })).to.deep.equal([null, false]);
			const warnings = cloud.adapter.log.warn.getCalls().map(call => String(call.args[0]));
			expect(warnings).to.deep.equal(['BLUETTI runtime forecast failed: broken forecast']);
			expect(stateOf(cloud, 'info.connection')).to.equal(true);
			expect(stateOf(cloud, 'health.consecutiveFailures')).to.equal(0);
			expect(stateOf(cloud, 'health.telemetryFresh')).to.equal(true);

			update.restore();
			expect(await cloud.poll({ soc: 48 })).to.deep.equal([25, true]);
		} finally {
			update?.restore();
			cloud.stop();
		}
	});

	it('clears a stored runtime at startup and falls back to the stored model', async () => {
		const states = {
			'battery.runtimeRemaining': 12,
			'battery.runtimeWarning': true,
			'device.model': 'EL30V2-EL30V2',
		};
		const cases = [
			{ serial: 'BX-123456', expected: [27, true] },
			{ serial: 'BX-999999', expected: [null, false] },
		];

		for (const { serial, expected } of cases) {
			const polled = sinon.spy();
			const cloud = await startForecast({
				model: undefined,
				states: { ...states, 'device.serial': serial },
				override: url => {
					if (url.includes('/deviceStates')) {
						polled();
					}
					return url.includes('/devices') ? Promise.reject(new TypeError('fetch failed')) : undefined;
				},
			});
			try {
				for (const [id, value] of [
					['battery.runtimeRemaining', null],
					['battery.runtimeWarning', false],
				] as const) {
					const first = cloud.adapter.setState.getCalls().find(call => call.args[0] === id)!;
					expect(first.args[1], id).to.equal(value);
					expect(first.calledBefore(polled.firstCall), id).to.equal(true);
				}
				expect(await cloud.poll({ soc: 50 }), serial).to.deep.equal(expected);
			} finally {
				cloud.stop();
			}
		}

		// A corrupt token stops the start, but the outdated values are cleared before.
		const cloud = await startWithSimulatedCloud([], { states: { ...states, 'auth.tokenJson': 'GARBAGE' } });
		try {
			expect(stateOf(cloud, 'battery.runtimeRemaining')).to.equal(null);
			expect(stateOf(cloud, 'battery.runtimeWarning')).to.equal(false);
		} finally {
			cloud.stop();
		}
	});

	it('keeps the poll successful when the same token is accepted after the pause', async () => {
		const cloud = await startWithSimulatedCloud([805, 805]);
		try {
			await cloud.nextPoll();

			const authFailed = cloud.adapter.setState
				.getCalls()
				.filter(call => call.args[0] === 'health.authFailed')
				.map(call => call.args[1] as unknown);
			expect(authFailed).to.include(false).and.not.include(true);
			expect(cloud.database.getState('bluetti.0.info.connection')!.val).to.equal(true);
			expect(cloud.database.getState('bluetti.0.battery.soc')?.val).to.equal(55);
		} finally {
			cloud.stop();
		}
	});

	it('logs rejections without token values', async () => {
		const cloud = await startWithSimulatedCloud([805, 805, 805]);
		try {
			await cloud.nextPoll();

			const { silly, debug, info, warn, error } = cloud.adapter.log;
			const infoLines = info.getCalls().map(call => String(call.args[0]));
			const allLines = [silly, debug, info, warn, error]
				.flatMap(level => level.getCalls())
				.map(call => call.args.join(' '));
			const rejections = infoLines.filter(line => line.startsWith('BLUETTI rejected the login:'));
			expect(rejections).to.have.length(1);
			expect(rejections[0]).to.match(
				/^BLUETTI rejected the login: (\+\d+s http 200 api 805; ){3}\+\d+s ok \| token age 183[45]s \| refresh returned a different token: yes \| result: accepted$/,
			);
			for (const value of ['FAKE_OLD_ACCESS', 'FAKE_NEW_ACCESS', 'FAKE_OLD_REFRESH', 'FAKE_NEW_REFRESH']) {
				expect(allLines.filter(line => line.includes(value))).to.deep.equal([]);
			}
			expect(allLines.filter(line => line.includes('api 805'))).to.have.length(1);
		} finally {
			cloud.stop();
		}
	});

	it('reports a rejected refresh as auth failure with a re-login hint', async () => {
		const cloud = await startWithSimulatedCloud([805], {
			override: url => (url.includes('/oauth2/token') ? jsonReply({ error: 'invalid_grant' }, 400) : undefined),
		});
		try {
			let poll = await cloud.nextPoll();
			for (const attempt of ['rejected', 'throttled']) {
				expect(stateOf(cloud, 'health.authFailed'), attempt).to.equal(true);
				expect(stateOf(cloud, 'health.outageReason'), attempt).to.equal('auth_failed');
				expect(stateOf(cloud, 'health.outageSuspected'), attempt).to.equal(false);
				expect(stateOf(cloud, 'status.lastError'), attempt).to.match(new RegExp(`^auth: ${HINT} \\(.+\\)$`));
				poll();
				poll = await cloud.nextPoll();
			}
			expect(stateOf(cloud, 'status.lastError')).to.include('throttled');
			expect(hintWarnings(cloud)).to.equal(1);
		} finally {
			cloud.stop();
		}
	});

	it('reports a missing refresh token as auth failure', async () => {
		const cloud = await startWithSimulatedCloud([805], { stored: { refresh_token: undefined } });
		try {
			await cloud.nextPoll();

			expect(stateOf(cloud, 'health.authFailed')).to.equal(true);
			expect(stateOf(cloud, 'status.lastError')).to.include(HINT);
		} finally {
			cloud.stop();
		}
	});

	it('keeps an unreachable cloud a cloud outage and holds the last values', async () => {
		let down = false;
		const cloud = await startWithSimulatedCloud([], {
			override: () => (down ? Promise.reject(new TypeError('fetch failed')) : undefined),
		});
		try {
			let poll = await cloud.nextPoll();
			expect(stateOf(cloud, 'battery.soc')).to.equal(55);

			down = true;
			for (let failure = 0; failure < 3; failure++) {
				poll();
				poll = await cloud.nextPoll();
				expect(stateOf(cloud, 'health.authFailed')).to.equal(false);
			}
			expect(stateOf(cloud, 'health.outageReason')).to.equal('consecutive_failures');
			expect(stateOf(cloud, 'status.lastError')).to.match(/^network: /);
			expect(stateOf(cloud, 'battery.soc')).to.equal(55);
			expect(hintWarnings(cloud)).to.equal(0);
		} finally {
			cloud.stop();
		}
	});

	it('does not report an auth failure when the refresh fails on the network', async () => {
		const cloud = await startWithSimulatedCloud([805], {
			override: url =>
				url.includes('/oauth2/token') ? Promise.reject(new TypeError('fetch failed')) : undefined,
		});
		try {
			let poll = await cloud.nextPoll();
			for (const attempt of ['failed', 'throttled']) {
				expect(stateOf(cloud, 'health.authFailed'), attempt).to.equal(false);
				expect(stateOf(cloud, 'status.lastError'), attempt).to.match(/^network: /);
				poll();
				poll = await cloud.nextPoll();
			}
			expect(stateOf(cloud, 'status.lastError')).to.include('throttled');
		} finally {
			cloud.stop();
		}
	});

	it('warns once per auth failure phase of repeatedly rejected polls', async () => {
		// A rejected poll consumes four answers; the clock advances 15 minutes per poll.
		let now = Date.now();
		const clock = sinon.stub(Date, 'now').callsFake(() => now);
		const rejectedPolls = (polls: number): number[] => new Array<number>(polls * 4).fill(805);
		const answers = rejectedPolls(3);
		let down = false;
		const cloud = await startWithSimulatedCloud(answers, {
			override: () => (down ? Promise.reject(new TypeError('fetch failed')) : undefined),
		});
		try {
			let poll = await cloud.nextPoll();
			const runNextPoll = async (): Promise<void> => {
				now += 15 * 60_000;
				poll();
				poll = await cloud.nextPoll();
			};
			expect(stateOf(cloud, 'health.authFailed')).to.equal(false);
			expect(stateOf(cloud, 'status.lastError')).to.match(/^auth_rejected: /);
			await runNextPoll();
			await runNextPoll();
			expect(stateOf(cloud, 'health.authFailed')).to.equal(true);
			expect(stateOf(cloud, 'status.lastError')).to.include(HINT);

			down = true;
			await runNextPoll();
			expect(stateOf(cloud, 'status.lastError')).to.include(HINT);

			down = false;
			await runNextPoll();
			expect(stateOf(cloud, 'health.authFailed')).to.equal(false);
			expect(stateOf(cloud, 'status.lastError')).to.equal('');
			expect(hintWarnings(cloud)).to.equal(1);

			answers.push(...rejectedPolls(3));
			await runNextPoll();
			await runNextPoll();
			await runNextPoll();
			expect(hintWarnings(cloud)).to.equal(2);
		} finally {
			cloud.stop();
			clock.restore();
		}
	});

	it('onReady sets info.connection to a conservative false', async () => {
		const { adapter, database } = createAdapter({});

		expect(adapter.readyHandler).to.be.a('function');
		await adapter.readyHandler!();

		const connection = database.getState('bluetti.0.info.connection');
		expect(connection, 'info.connection state should be written').to.not.be.undefined;
		expect(connection!.val).to.equal(false);
		expect(connection!.ack, 'the initial state must be acked').to.equal(true);
	});

	it('onReady creates the auth objects that hold the encrypted token', async () => {
		const { adapter, database } = createAdapter({});

		await adapter.readyHandler!();

		expect(database.hasObject('bluetti.0.auth')).to.equal(true);
		expect(database.hasObject('bluetti.0.auth.tokenJson')).to.equal(true);
	});

	it('does not start polling when neither auth token nor device is configured', async () => {
		const { adapter, database } = createAdapter({});

		await adapter.readyHandler!();

		// No telemetry objects are created because startPolling() bails out early.
		expect(database.hasObject('bluetti.0.battery.soc')).to.equal(false);
		expect(database.hasObject('bluetti.0.device.serial')).to.equal(false);
		// The bail-out is surfaced to the user and connection stays false.
		expect(
			adapter.log.info.calledWith(sinon.match(/polling not started/i)),
			'should log polling not started',
		).to.equal(true);
		expect(database.getState('bluetti.0.info.connection')!.val).to.equal(false);
	});

	it('does not start polling when a device is set but authentication is missing', async () => {
		const { adapter, database } = createAdapter({ deviceSerial: 'BX-123456', pollInterval: 30 });

		await adapter.readyHandler!();

		expect(database.hasObject('bluetti.0.battery.soc')).to.equal(false);
		expect(adapter.log.info.calledWith(sinon.match(/polling not started/i))).to.equal(true);
	});

	it('does not start polling when authenticated but no device is selected', async () => {
		const { adapter, database } = createAdapter({ pollInterval: 30 });

		// Publish a valid token to the auth state (the token is now stored in a
		// state, not in native config — see #140).
		database.publishState('bluetti.0.auth.tokenJson', { val: '{"access_token":"x"}', ack: true });

		await adapter.readyHandler!();

		expect(database.hasObject('bluetti.0.battery.soc')).to.equal(false);
		expect(adapter.log.info.calledWith(sinon.match(/polling not started/i))).to.equal(true);
		expect(database.getState('bluetti.0.info.connection')!.val).to.equal(false);
	});

	it('re-authentication rebuilds the poll loop with the new token, no restart required (#175)', async () => {
		// A running poll loop is built once at startup from the stored token. After a
		// re-auth the new token is only written to the auth state + in-memory JSON, so
		// the loop must be re-initialised or it keeps using the stale token forever.
		type ReauthInternals = {
			handleGetOAuthStartLink(payload: unknown): { openUrl: string };
			handleOAuthCallback(payload: unknown): Promise<{ result: string }>;
			pollRunner?: { stop(): void };
		};

		const seen: { url: string; auth: string | null }[] = [];
		const json = (body: unknown): Promise<Response> =>
			Promise.resolve(
				new Response(JSON.stringify(body), {
					status: 200,
					headers: { 'content-type': 'application/json' },
				}),
			);
		const device = { sn: 'BX-123456', online: '1', isBindByCurUser: '1', stateList: [] };

		const fetchStub = sinon.stub(globalThis, 'fetch');
		fetchStub.callsFake((input, init) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
			seen.push({ url, auth: new Headers(init?.headers).get('authorization') });

			if (url.includes('/oauth2/token')) {
				// Authorization-code exchange returns the new token B.
				return json({
					access_token: 'TOKEN_B',
					refresh_token: 'rB',
					token_type: 'bearer',
					expires_in: 2_678_391,
				});
			}
			if (url.includes('/deviceStates')) {
				return json({ msgCode: 0, message: 'OK', data: [device] });
			}
			if (url.includes('/devices')) {
				return json({ msgCode: 0, message: 'OK', data: [{ ...device, name: 'Home', model: 'AC300' }] });
			}
			// bindDevices
			return json({ msgCode: 0, message: 'OK', data: null });
		});

		try {
			const { adapter, database } = createAdapter({ deviceSerial: 'BX-123456', pollInterval: 30 });
			// The @iobroker/testing mock does not implement the adapter timer helpers,
			// which the poll loop needs once it actually starts. Wire minimal stubs; the
			// reschedule setTimer is a no-op so no real timer leaks past the test.
			(adapter as unknown as { setTimeout: () => unknown }).setTimeout = () => undefined;
			(adapter as unknown as { clearTimeout: () => void }).clearTimeout = () => undefined;
			// Token A is already stored: the initial poll loop binds with TOKEN_A.
			database.publishState('bluetti.0.auth.tokenJson', {
				val: '{"access_token":"TOKEN_A","refresh_token":"rA","token_type":"bearer","expires_in":2678391}',
				ack: true,
			});

			await adapter.readyHandler!();

			const internal = adapter as unknown as ReauthInternals;

			// Simulate the admin OAuth flow: start link (arms the pending state) then callback.
			const start = internal.handleGetOAuthStartLink({ adminOrigin: 'http://localhost:8081' });
			const state = new URL(start.openUrl).searchParams.get('state');
			const result = await internal.handleOAuthCallback({ state, code: 'auth-code-xyz' });
			expect(result.result).to.equal('authenticated');

			// Stop the (rebuilt) loop so no detached poll timer leaks past the test.
			internal.pollRunner?.stop();

			const binds = seen.filter(entry => entry.url.includes('/bindDevices'));
			expect(
				binds.length,
				'device is (re)bound on both the initial start and the re-auth',
			).to.be.greaterThanOrEqual(2);
			expect(binds[0].auth, 'initial poll loop uses the pre-auth token').to.equal('TOKEN_A');
			expect(binds[binds.length - 1].auth, 're-auth must rebuild the poll loop with the new token').to.equal(
				'TOKEN_B',
			);
		} finally {
			fetchStub.restore();
		}
	});

	it('writes device.unreachable as the inverse of device.online', async () => {
		// typedetector, vis and iot only recognise reachability via the
		// indicator.maintenance.unreach role (#202). online '0' is answered with an empty
		// stateList, i.e. a held snapshot (#185): the metadata must still be written.
		const cases = [
			{ online: '0', unreachable: true, reachable: false },
			{ online: '1', unreachable: false, reachable: true },
		];

		for (const testCase of cases) {
			const device = { sn: 'BX-123456', online: testCase.online, isBindByCurUser: '1', stateList: [] };
			const json = (body: unknown): Promise<Response> =>
				Promise.resolve(
					new Response(JSON.stringify(body), {
						status: 200,
						headers: { 'content-type': 'application/json' },
					}),
				);

			const fetchStub = sinon.stub(globalThis, 'fetch');
			fetchStub.callsFake(input => {
				const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
				if (url.includes('/deviceStates')) {
					return json({ msgCode: 0, message: 'OK', data: [device] });
				}
				if (url.includes('/devices')) {
					return json({ msgCode: 0, message: 'OK', data: [{ ...device, name: 'Home', model: 'AC300' }] });
				}
				// bindDevices
				return json({ msgCode: 0, message: 'OK', data: null });
			});

			const { adapter, database } = createAdapter({ deviceSerial: 'BX-123456', pollInterval: 30 });
			(adapter as unknown as { setTimeout: () => unknown }).setTimeout = () => undefined;
			(adapter as unknown as { clearTimeout: () => void }).clearTimeout = () => undefined;
			database.publishState('bluetti.0.auth.tokenJson', {
				val: '{"access_token":"TOKEN_A","refresh_token":"rA","token_type":"bearer","expires_in":2678391}',
				ack: true,
			});

			try {
				await adapter.readyHandler!();
				// The first poll starts in pollRunner.start() without being awaited, so wait
				// until it has written the metadata.
				for (let waited = 0; waited < 2000; waited += 10) {
					if (database.getState('bluetti.0.device.unreachable') !== undefined) {
						break;
					}
					await new Promise(resolve => setTimeout(resolve, 10));
				}

				const unreachable = database.getState('bluetti.0.device.unreachable');
				const online = database.getState('bluetti.0.device.online');
				expect(unreachable, `device.unreachable written for online=${testCase.online}`).to.not.be.undefined;
				expect(unreachable!.val).to.equal(testCase.unreachable);
				expect(unreachable!.ack).to.equal(true);
				expect(online!.val).to.equal(testCase.reachable);
				expect(online!.ack).to.equal(true);
				const object = database.getObject('bluetti.0.device.unreachable');
				expect(object, 'device.unreachable object exists').to.not.be.undefined;
				expect(object!.common.role).to.equal('indicator.maintenance.unreach');
			} finally {
				(adapter as unknown as { pollRunner?: { stop(): void } }).pollRunner?.stop();
				fetchStub.restore();
			}
		}
	});

	it('degrades gracefully when the persisted OAuth token is corrupt', async () => {
		const { adapter, database } = createAdapter({ deviceSerial: 'BX-123456', pollInterval: 30 });

		// A corrupt token in the auth state makes the token provider throw during
		// startPolling(). The adapter must degrade gracefully instead of crashing
		// into an uncaught-exception restart loop (see #71). encrypt/decrypt are
		// wired to identity transforms, so the raw string is returned by decrypt().
		database.publishState('bluetti.0.auth.tokenJson', { val: 'GARBAGE', ack: true });

		// readyHandler must resolve (no crash) even though the stored token is invalid.
		const fetchStub = sinon.stub(globalThis, 'fetch');
		try {
			await adapter.readyHandler!();

			// Polling never starts: no BLUETTI request is made.
			await new Promise(resolve => setTimeout(resolve, 50));
			expect(fetchStub.notCalled, 'polling must not start').to.equal(true);
			expect(database.getState('bluetti.0.info.connection')!.val).to.equal(false);

			const lastError = database.getState('bluetti.0.status.lastError');
			expect(lastError, 'status.lastError should be written').to.not.be.undefined;
			expect(lastError!.val).to.match(/invalid|corrupt|token/i);
			expect(
				adapter.log.warn.calledWith(sinon.match(/invalid|corrupt|token/i)),
				'should warn about the corrupt token',
			).to.equal(true);
		} finally {
			fetchStub.restore();
		}
	});
});
