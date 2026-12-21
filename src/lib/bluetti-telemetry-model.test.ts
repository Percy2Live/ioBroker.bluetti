import { expect } from 'chai';

// Mocha imports TypeScript test files as ESM in this scaffold; the explicit .ts
// suffix is needed at runtime, while the main tsc config does not enable it.
// @ts-expect-error Runtime import resolved by ts-node.
import * as telemetry from './bluetti-telemetry-model.ts';

const {
	TELEMETRY_STATES,
	mapDeviceMetadata,
	mapTelemetryFields,
	mapHealth,
	resolveModeLabel,
	toTelemetryNumber,
	isTelemetrySnapshotTrustworthy,
	applyTelemetryHold,
} = telemetry;

describe('bluetti telemetry model', () => {
	describe('object definitions', () => {
		it('defines battery.soc as a read-only 0-100 % number', () => {
			const soc = TELEMETRY_STATES.find(s => s.id === 'battery.soc');
			if (!soc) {
				throw new Error('battery.soc state is not defined');
			}
			expect(soc.common.type).to.equal('number');
			expect(soc.common.unit).to.equal('%');
			expect(soc.common.min).to.equal(0);
			expect(soc.common.max).to.equal(100);
			expect(soc.common.read).to.equal(true);
			expect(soc.common.write).to.equal(false);
		});

		it('defines the added EL30V2 telemetry states with correct type/role/unit', () => {
			const byId = new Map(TELEMETRY_STATES.map(s => [s.id, s.common]));
			const expectations: Record<string, { type: string; role: string; unit?: string }> = {
				'battery.dischargeRemaining': { type: 'number', role: 'value', unit: 'min' },
				'battery.chargeRemaining': { type: 'number', role: 'value', unit: 'min' },
				'power.acOutputActive': { type: 'boolean', role: 'indicator' },
				'power.dcOutputActive': { type: 'boolean', role: 'indicator' },
				'power.acEco': { type: 'boolean', role: 'indicator' },
				'power.dcEco': { type: 'boolean', role: 'indicator' },
				'device.workMode': { type: 'string', role: 'text' },
			};
			for (const [id, exp] of Object.entries(expectations)) {
				const common = byId.get(id);
				if (!common) {
					throw new Error(`${id} state is not defined`);
				}
				expect(common.type, `${id} type`).to.equal(exp.type);
				expect(common.role, `${id} role`).to.equal(exp.role);
				expect(common.unit, `${id} unit`).to.equal(exp.unit);
				expect(common.desc, `${id} description`).to.be.a('string').and.not.equal('');
				expect(common.read).to.equal(true);
				expect(common.write).to.equal(false);
			}
		});

		it('exposes health/outage-suspicion states', () => {
			const ids = TELEMETRY_STATES.map(s => s.id);
			expect(ids).to.include('health.outageSuspected');
			expect(ids).to.include('health.consecutiveFailures');
			expect(ids).to.include('health.authFailed');
			expect(ids).to.include('health.telemetryFresh');
			expect(ids).to.include('health.socStale');
			expect(ids).to.include('health.outageReason');
		});

		it('defines the UPS/outage health states with correct type/role', () => {
			const byId = new Map(TELEMETRY_STATES.map(s => [s.id, s.common]));
			const expectations: Record<string, { type: string; role: string }> = {
				'health.telemetryFresh': { type: 'boolean', role: 'indicator.maintenance' },
				'health.socStale': { type: 'boolean', role: 'indicator.maintenance' },
				'health.outageReason': { type: 'string', role: 'text' },
			};
			for (const [id, exp] of Object.entries(expectations)) {
				const common = byId.get(id);
				if (!common) {
					throw new Error(`${id} state is not defined`);
				}
				expect(common.type, `${id} type`).to.equal(exp.type);
				expect(common.role, `${id} role`).to.equal(exp.role);
				expect(common.read).to.equal(true);
				expect(common.write).to.equal(false);
			}
		});

		it('never defines a writable/control state', () => {
			for (const state of TELEMETRY_STATES) {
				expect(state.common.write, `${state.id} must be read-only`).to.equal(false);
				expect(state.common.read).to.equal(true);
			}
		});

		it('defines device.unreachable next to device.online', () => {
			const byId = new Map(TELEMETRY_STATES.map(s => [s.id, s.common]));
			const unreachable = byId.get('device.unreachable');
			const online = byId.get('device.online');
			if (!unreachable || !online) {
				throw new Error('device.unreachable / device.online state is not defined');
			}
			expect(unreachable.type).to.equal('boolean');
			expect(unreachable.role).to.equal('indicator.maintenance.unreach');
			expect(unreachable.read).to.equal(true);
			expect(unreachable.write).to.equal(false);
			expect(online.role).to.equal('indicator.reachable');
		});

		it('has unique state ids', () => {
			const ids = TELEMETRY_STATES.map(s => s.id);
			expect(new Set(ids).size).to.equal(ids.length);
		});
	});

	describe('mapDeviceMetadata', () => {
		it('maps verified product fields and normalizes online', () => {
			const values = mapDeviceMetadata({
				sn: 'SN1',
				name: 'Keller',
				model: 'EL30V2',
				online: '1',
				stateList: [],
			});
			expect(values).to.deep.equal({
				'device.serial': 'SN1',
				'device.name': 'Keller',
				'device.model': 'EL30V2',
				'device.online': true,
				'device.unreachable': false,
			});
		});

		it('skips empty metadata and reports offline', () => {
			const values = mapDeviceMetadata({ sn: 'SN2', online: '0', stateList: [] });
			expect(values).to.deep.equal({
				'device.serial': 'SN2',
				'device.online': false,
				'device.unreachable': true,
			});
		});
	});

	describe('mapTelemetryFields', () => {
		// Sanitized real Elite 30 V2 `deviceStates` payload captured 2026-07-05.
		const richEl30V2StateList = [
			{ fnCode: 'SetCtrlWorkMode', fnName: 'Working mode', fnType: 'SELECT', fnValue: 'workmode_3' },
			{ fnCode: 'SetACECO', fnName: 'AC ECO', fnType: 'SWITCH', fnValue: '0' },
			{ fnCode: 'DsgFullTime', fnName: 'Battery Time In Minutes', fnType: 'SENSOR', fnValue: '2592' },
			{ fnCode: 'SOC', fnName: 'Battery Level', fnType: 'SENSOR', fnValue: '79' },
			{ fnCode: 'SetDCECO', fnName: 'DC ECO', fnType: 'SWITCH', fnValue: '1' },
			{ fnCode: 'ChgFullTime', fnName: 'Full Charge Time In Minutes', fnType: 'SENSOR', fnValue: '0' },
			{ fnCode: 'SetCtrlAc', fnName: 'AC', fnType: 'SWITCH', fnValue: '1' },
			{ fnCode: 'PVAllTotalPower', fnName: 'Photovoltaics Input Power', fnType: 'SENSOR', fnValue: '0' },
			{ fnCode: 'GridAllTotalPower', fnName: 'Grid Input Power', fnType: 'SENSOR', fnValue: '241' },
			{ fnCode: 'SetCtrlDc', fnName: 'DC', fnType: 'SWITCH', fnValue: '0' },
			{ fnCode: 'DCLoadAllTotalPower', fnName: 'Direct Current Out Power', fnType: 'SENSOR', fnValue: '0' },
			{
				fnCode: 'ACLoadAllTotalPower',
				fnName: 'Alternating Current Out Power',
				fnType: 'SENSOR',
				fnValue: '241',
			},
		];

		it('maps a minimal payload (SOC only) and ignores everything else', () => {
			const values = mapTelemetryFields({
				sn: 'SN1',
				online: '1',
				stateList: [{ fnCode: 'SOC', fnValue: '79' }],
			});
			expect(values).to.deep.equal({ 'battery.soc': 79 });
		});

		it('maps the full verified EL30V2 payload with correct types', () => {
			const values = mapTelemetryFields({ sn: 'SN1', online: '1', stateList: richEl30V2StateList });
			expect(values).to.deep.equal({
				'battery.soc': 79,
				'battery.dischargeRemaining': 2592,
				'battery.chargeRemaining': 0,
				'power.pvInput': 0,
				'power.gridInput': 241,
				'power.acOutput': 241,
				'power.dcOutput': 0,
				'power.acOutputActive': true,
				'power.dcOutputActive': false,
				'power.acEco': false,
				'power.dcEco': true,
				'device.workMode': 'workmode_3',
			});
		});

		it('ignores unknown extra fnCodes and non-conforming values', () => {
			const values = mapTelemetryFields({
				sn: 'SN1',
				online: '1',
				stateList: [
					{ fnCode: 'SOC', fnValue: '80' },
					{ fnCode: 'FutureUnknownCode', fnValue: '123' },
					{ fnCode: 'DsgFullTime', fnValue: 'n/a' },
					{ fnCode: 'SetCtrlAc', fnValue: 'maybe' },
					{ fnCode: 'device.workMode', fnValue: '' },
				],
			});
			expect(values).to.deep.equal({ 'battery.soc': 80 });
		});

		it('provides at least five verified fields beyond the v0.1 SOC/power set', () => {
			const values = mapTelemetryFields({ sn: 'SN1', online: '1', stateList: richEl30V2StateList });
			const v01 = new Set([
				'battery.soc',
				'power.pvInput',
				'power.gridInput',
				'power.acOutput',
				'power.dcOutput',
			]);
			const added = Object.keys(values).filter(id => !v01.has(id));
			expect(added.length).to.be.at.least(5);
		});

		it('every field-map target is a defined telemetry state', () => {
			const ids = new Set(TELEMETRY_STATES.map(s => s.id));
			for (const target of Object.values(telemetry.TELEMETRY_FIELD_MAP)) {
				expect(ids.has(target), `${target} must be a defined state`).to.equal(true);
			}
		});

		it('resolves workMode to its supportModeValues label instead of the raw code', () => {
			const values = mapTelemetryFields({
				sn: 'SN1',
				online: '1',
				stateList: [
					{
						fnCode: 'SetCtrlWorkMode',
						fnType: 'SELECT',
						fnValue: 'workmode_3',
						supportModeValues: [
							{ code: 'workmode_1', name: 'Standard' },
							{ code: 'workmode_3', name: 'Time Control' },
						],
					},
				],
			});
			expect(values).to.deep.equal({ 'device.workMode': 'Time Control' });
		});

		it('falls back to the raw workMode value when no supportModeValues code matches', () => {
			const values = mapTelemetryFields({
				sn: 'SN1',
				online: '1',
				stateList: [
					{
						fnCode: 'SetCtrlWorkMode',
						fnType: 'SELECT',
						fnValue: 'workmode_9',
						supportModeValues: [{ code: 'workmode_1', name: 'Standard' }],
					},
				],
			});
			expect(values).to.deep.equal({ 'device.workMode': 'workmode_9' });
		});

		it('maps numeric fnValues via an injected field map and ignores unknown/non-numeric', () => {
			const values = mapTelemetryFields(
				{
					sn: 'SN1',
					online: '1',
					stateList: [
						{ fnCode: 'SOC', fnValue: 87 },
						{ fnCode: 'AC_OUT', fnValue: '150' },
						{ fnCode: 'JUNK', fnValue: 'not-a-number' },
						{ fnCode: 'UNMAPPED', fnValue: 5 },
					],
				},
				{ SOC: 'battery.soc', AC_OUT: 'power.acOutput', JUNK: 'power.dcOutput' },
			);
			expect(values).to.deep.equal({ 'battery.soc': 87, 'power.acOutput': 150 });
		});
	});

	describe('resolveModeLabel', () => {
		it('returns the matching mode name for the fnValue code', () => {
			const label = resolveModeLabel({
				fnCode: 'SetCtrlWorkMode',
				fnValue: 'workmode_3',
				supportModeValues: [
					{ code: 'workmode_2', name: 'Silent' },
					{ code: 'workmode_3', name: 'Time Control' },
				],
			});
			expect(label).to.equal('Time Control');
		});

		it('matches numeric fnValues against string codes', () => {
			const label = resolveModeLabel({
				fnCode: 'SetCtrlWorkMode',
				fnValue: 3,
				supportModeValues: [{ code: '3', name: 'Time Control' }],
			});
			expect(label).to.equal('Time Control');
		});

		it('returns null when supportModeValues is absent, malformed, or has no match', () => {
			expect(resolveModeLabel({ fnCode: 'SetCtrlWorkMode', fnValue: 'workmode_3' })).to.equal(null);
			expect(
				resolveModeLabel({ fnCode: 'SetCtrlWorkMode', fnValue: 'workmode_3', supportModeValues: 'nope' }),
			).to.equal(null);
			expect(
				resolveModeLabel({
					fnCode: 'SetCtrlWorkMode',
					fnValue: 'workmode_9',
					supportModeValues: [{ code: 'workmode_3', name: 'Time Control' }],
				}),
			).to.equal(null);
			expect(
				resolveModeLabel({
					fnCode: 'SetCtrlWorkMode',
					fnValue: 'workmode_3',
					supportModeValues: [{ code: 'workmode_3', name: '' }],
				}),
			).to.equal(null);
		});
	});

	// The polling deviceStates payload omits model/name, so main.ts merges the
	// cached getUserProducts values into the product before calling mapDeviceMetadata.
	// These tests cover that merge shape at the model level.
	describe('mapDeviceMetadata with merged cache values', () => {
		it('populates model/name from merged cache when the payload lacks them', () => {
			const values = mapDeviceMetadata({
				sn: 'SN1',
				online: '1',
				stateList: [],
				// Values a caller merged from the getUserProducts cache.
				model: 'EL30V2',
				name: 'Keller',
			});
			expect(values).to.deep.equal({
				'device.serial': 'SN1',
				'device.name': 'Keller',
				'device.model': 'EL30V2',
				'device.online': true,
				'device.unreachable': false,
			});
		});
	});

	describe('toTelemetryNumber', () => {
		it('accepts numbers and numeric strings, rejects the rest', () => {
			expect(toTelemetryNumber(12)).to.equal(12);
			expect(toTelemetryNumber('3.5')).to.equal(3.5);
			expect(toTelemetryNumber('')).to.equal(null);
			expect(toTelemetryNumber('abc')).to.equal(null);
			expect(toTelemetryNumber(Number.NaN)).to.equal(null);
			expect(toTelemetryNumber(null)).to.equal(null);
			expect(toTelemetryNumber(undefined)).to.equal(null);
		});
	});

	describe('isTelemetrySnapshotTrustworthy', () => {
		it('accepts an online device with a non-empty stateList', () => {
			expect(
				isTelemetrySnapshotTrustworthy({
					sn: 'SN1',
					online: '1',
					stateList: [{ fnCode: 'SOC', fnValue: '100' }],
				}),
			).to.equal(true);
		});

		it('accepts the "true"/"online" spellings of the online flag', () => {
			for (const online of ['true', 'online', 'ONLINE']) {
				expect(
					isTelemetrySnapshotTrustworthy({
						sn: 'SN1',
						online,
						stateList: [{ fnCode: 'SOC', fnValue: '50' }],
					}),
					`online=${online}`,
				).to.equal(true);
			}
		});

		it('rejects an offline snapshot even when a stateList is present (#185)', () => {
			expect(
				isTelemetrySnapshotTrustworthy({
					sn: 'SN1',
					online: '0',
					stateList: [{ fnCode: 'SOC', fnValue: '0' }],
				}),
			).to.equal(false);
		});

		it('rejects an empty stateList even when the device reports online (#185)', () => {
			expect(isTelemetrySnapshotTrustworthy({ sn: 'SN1', online: '1', stateList: [] })).to.equal(false);
		});
	});

	describe('applyTelemetryHold', () => {
		const freshHealth = {
			nextDelayMs: 30_000,
			consecutiveFailures: 0,
			outageSuspected: false,
			authFailed: false,
			telemetryFresh: true,
			socStale: false,
			outageReason: '' as const,
			lastErrorKind: null,
			lastSuccessAt: 1_000,
			lastFailureAt: null,
		};

		it('forces the staleness flags and a stale reason on an otherwise-healthy snapshot (#185)', () => {
			const held = applyTelemetryHold(freshHealth);
			expect(held.telemetryFresh).to.equal(false);
			expect(held.socStale).to.equal(true);
			expect(held.outageReason).to.equal('stale_telemetry');
			// Unrelated fields are preserved.
			expect(held.consecutiveFailures).to.equal(0);
			expect(held.lastSuccessAt).to.equal(1_000);
		});

		it('preserves an existing outage reason rather than masking it', () => {
			const held = applyTelemetryHold({ ...freshHealth, outageReason: 'auth_failed' });
			expect(held.outageReason).to.equal('auth_failed');
			expect(held.socStale).to.equal(true);
		});
	});

	describe('mapHealth', () => {
		it('maps the polling health snapshot to health states', () => {
			const values = mapHealth({
				nextDelayMs: 60_000,
				consecutiveFailures: 2,
				outageSuspected: false,
				authFailed: true,
				telemetryFresh: true,
				socStale: false,
				outageReason: 'auth_failed',
				lastErrorKind: 'timeout',
				lastSuccessAt: null,
				lastFailureAt: 123,
			});
			expect(values).to.deep.equal({
				'health.outageSuspected': false,
				'health.consecutiveFailures': 2,
				'health.authFailed': true,
				'health.telemetryFresh': true,
				'health.socStale': false,
				'health.outageReason': 'auth_failed',
			});
		});

		it('maps a stale/outage snapshot including the outage reason string', () => {
			const values = mapHealth({
				nextDelayMs: 240_000,
				consecutiveFailures: 3,
				outageSuspected: true,
				authFailed: false,
				telemetryFresh: false,
				socStale: true,
				outageReason: 'consecutive_failures',
				lastErrorKind: 'timeout',
				lastSuccessAt: 1_000,
				lastFailureAt: 5_000,
			});
			expect(values).to.deep.equal({
				'health.outageSuspected': true,
				'health.consecutiveFailures': 3,
				'health.authFailed': false,
				'health.telemetryFresh': false,
				'health.socStale': true,
				'health.outageReason': 'consecutive_failures',
			});
		});
	});
});
