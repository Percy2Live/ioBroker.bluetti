/*
 * Created with @iobroker/create-adapter v3.1.5
 */

import * as utils from '@iobroker/adapter-core';
import { BluettiCloudProvider, BluettiCloudProviderError, type BluettiUserProduct } from './lib/bluetti-cloud-provider';
import { toDeviceSelectItems, type BluettiDeviceSelectItem } from './lib/bluetti-device-selection';
import {
	UnknownTelemetryKeyTracker,
	buildDiagnosticsSnapshot,
	redactSerial,
	type BluettiDiagnosticsSnapshot,
} from './lib/bluetti-diagnostics';
import {
	BluettiOAuthFlow,
	BLUETTI_DEFAULT_CLIENT_ID,
	BLUETTI_DEFAULT_CLIENT_SECRET,
	type BluettiOAuthStartLink,
} from './lib/bluetti-oauth-flow';
import { BluettiOAuthTokenClient } from './lib/bluetti-oauth-token-client';
import { BluettiPollRunner } from './lib/bluetti-poll-runner';
import type { DischargeSchedule, RuntimeForecast, RuntimePoll } from './lib/bluetti-runtime-forecast';
import { BluettiRuntimeForecaster, parseDischargeSchedule } from './lib/bluetti-runtime-forecast';
import {
	BluettiPollingPolicy,
	MIN_POLL_INTERVAL_MS,
	type BluettiPollErrorKind,
	type BluettiPollingHealth,
} from './lib/bluetti-polling-policy';
import {
	BluettiStoredTokenProvider,
	BluettiStoredTokenProviderError,
	stringifyToken,
} from './lib/bluetti-stored-token-provider';
import {
	TELEMETRY_STATES,
	TELEMETRY_FIELD_MAP,
	applyTelemetryHold,
	isTelemetrySnapshotTrustworthy,
	mapDeviceMetadata,
	mapHealth,
	mapTelemetryFields,
	type TelemetryValue,
} from './lib/bluetti-telemetry-model';

interface PendingOAuthCredentials {
	clientId: string;
	clientSecret: string;
	callbackUrl: string;
}

// The rotating OAuth token is stored in this state, NOT in the adapter's native
// config: any write to system.adapter.<ns> makes js-controller restart the instance,
// so persisting a refreshed token to native would restart the adapter on every token
// rotation (and refresh runs whenever the token is near expiry). States can be written
// freely without a restart. The value is encrypted with this.encrypt() at rest.
//
// Security note: the state is declared with read:false/write:false so it does not
// appear in the Admin object tree, and the value is encrypted via this.encrypt()
// (instance-wide key). This protects against casual exposure and backup/file-system
// access. However, any ioBroker admin user can still read the raw state value via
// scripting or the REST API and decrypt it, since the encryption key is shared across
// the ioBroker instance. This is an accepted tradeoff: ioBroker admin users already
// have full system access (filesystem, database, other adapters), so the encrypted
// state does not weaken the overall security posture. See #141.
const TOKEN_STATE_ID = 'auth.tokenJson';

// Hard ceiling for a single poll cycle handed to the poll runner. Above the
// worst-case network path (two token refreshes and four device-states requests, each
// capped at the 15 s request timeout, plus 20 s of pauses between rejected requests:
// 110 s) with headroom for the state writes, so legitimate slow polls are never
// aborted. If a request or state write hangs past this, the runner abandons the cycle
// and reschedules, so a single stuck poll can never permanently stop polling. See #171.
const POLL_WATCHDOG_MS = 120_000;

const RELOGIN_HINT = 'BLUETTI login is no longer valid. Please log in again in the adapter settings.';

const NO_FORECAST: RuntimeForecast = { remainingMinutes: null, warning: false };

const SCHEDULE_HINT =
	'BLUETTI gives no remaining runtime and no runtime warning: the device is not in standard UPS mode and may ' +
	'discharge on a schedule. Enter the discharge schedule in the adapter settings.';

class Bluetti extends utils.Adapter {
	private oauthFlow?: BluettiOAuthFlow;
	private readonly pendingOAuthCredentials = new Map<string, PendingOAuthCredentials>();
	private pollRunner?: BluettiPollRunner<ioBroker.Timeout | undefined>;
	// Plaintext OAuth token JSON held in memory; persisted (encrypted) to TOKEN_STATE_ID.
	private oauthTokenJson = '';
	// In-memory diagnostics state, reset on each adapter restart. The tracker
	// deduplicates unknown telemetry fnCodes so they are logged once, not per poll.
	private readonly unknownKeyTracker = new UnknownTelemetryKeyTracker(TELEMETRY_FIELD_MAP);
	private lastPollingHealth?: BluettiPollingHealth;
	// True when the latest successful poll carried a non-authoritative snapshot and the
	// live telemetry was held at its last-known value (see #185). Reset at the start of
	// every poll so a stale hold never leaks into a later poll's health write.
	private lastSnapshotHeld = false;
	// Model and telemetry of the running poll for the runtime forecast; stays null
	// unless that poll delivered a fresh snapshot.
	private freshSnapshot: Pick<RuntimePoll, 'model' | 'values'> | null = null;
	private lastKnownModel: string | null = null;
	private lastApiStatus = 'unknown';
	// Device model/name from getUserProducts, cached once at poll start. The
	// deviceStates polling endpoint omits these fields, so they are merged into
	// each telemetry write to keep device.model/device.name populated (see #95).
	private cachedDeviceModel: string | null = null;
	private cachedDeviceName: string | null = null;

	public constructor(options: Partial<utils.AdapterOptions> = {}) {
		super({
			...options,
			name: 'bluetti',
		});

		this.on('ready', this.onReady.bind(this));
		this.on('message', this.onMessage.bind(this));
		this.on('unload', this.onUnload.bind(this));
	}

	/**
	 * Is called when databases are connected and adapter received configuration.
	 */
	private async onReady(): Promise<void> {
		// Keep the generated scaffold read-only until the BLUETTI cloud API payloads
		// are validated with sanitized real-world data.
		await this.setState('info.connection', false, true);

		await this.ensureAuthObjects();
		this.oauthTokenJson = await this.loadStoredToken();

		await this.startPolling();
	}

	// Creates the internal auth channel/state that holds the encrypted OAuth token.
	private async ensureAuthObjects(): Promise<void> {
		await this.setObjectNotExistsAsync('auth', { type: 'channel', common: { name: 'Authentication' }, native: {} });
		await this.setObjectNotExistsAsync(TOKEN_STATE_ID, {
			type: 'state',
			common: {
				name: 'Encrypted OAuth token',
				type: 'string',
				role: 'text',
				read: false,
				write: false,
			},
			native: {},
		});
	}

	// Loads the stored OAuth token from the auth state (decrypting it).
	private async loadStoredToken(): Promise<string> {
		const state = await this.getStateAsync(TOKEN_STATE_ID);
		if (typeof state?.val === 'string' && state.val) {
			return this.decrypt(state.val);
		}

		return '';
	}

	// Persists the OAuth token JSON to the auth state (encrypted) and keeps the in-memory
	// copy in sync. Unlike a native-config write, this does NOT restart the instance.
	private async persistTokenJson(tokenJson: string): Promise<void> {
		this.oauthTokenJson = tokenJson;
		await this.setStateAsync(TOKEN_STATE_ID, this.encrypt(tokenJson), true);
	}

	// Start the BLUETTI cloud poll loop, but only once authentication and a device
	// have been configured. Without them polling would only ever fail, so we stay
	// idle and leave info.connection false until the admin finishes setup.
	private async startPolling(): Promise<void> {
		const deviceSerial = (this.config.deviceSerial ?? '').trim();
		if (!this.oauthTokenJson || deviceSerial === '') {
			this.log.info('BLUETTI polling not started: authenticate and select a device in the adapter settings.');
			return;
		}

		await this.ensureTelemetryObjects();

		// One forecaster per poll loop, so no load history or warning survives a restart.
		// Clear the states right away: values of an earlier run are outdated.
		const forecaster = new BluettiRuntimeForecaster(this.readDischargeSchedule());
		await this.writeRuntimeStates(NO_FORECAST);

		// Constructing the token provider parses the persisted OAuth token, which throws
		// on corrupt/invalid JSON. Degrade gracefully instead of crashing into a restart
		// loop (see #71): stay idle with info.connection false and surface the error,
		// mirroring the bail-out for missing auth/device above.
		let provider: BluettiCloudProvider;
		try {
			provider = new BluettiCloudProvider({
				tokenProvider: this.createStoredTokenProvider(),
				wait: delayMs =>
					new Promise(resolve => {
						this.setTimeout(() => resolve(), delayMs);
					}),
				onRejected: summary => this.log.info(summary),
			});
		} catch (error) {
			if (error instanceof BluettiStoredTokenProviderError) {
				const message = `BLUETTI polling not started: stored token is invalid or corrupt: ${extractSafeErrorMessage(error)}`;
				await this.setState('info.connection', false, true);
				await this.setState('status.lastError', message, true);
				this.log.warn(message);
				return;
			}
			throw error;
		}

		// Bind the selected device to this API session before polling. Without it the
		// deviceStates endpoint reports the device as unbound/offline with an empty
		// stateList, so no telemetry is ever written. A bind failure is non-fatal: log it
		// and still start the poll loop.
		try {
			await provider.bindDevices([deviceSerial]);
		} catch (error) {
			this.log.warn(`BLUETTI device binding failed; telemetry may stay empty: ${extractSafeErrorMessage(error)}`);
		}

		await this.cacheDeviceMetadata(provider, deviceSerial);
		if (this.cachedDeviceModel === null) {
			this.cachedDeviceModel = await this.readStoredDeviceModel(deviceSerial);
		}

		const pollIntervalMs = Math.min(
			Math.max(Math.round(this.config.pollInterval * 1000), MIN_POLL_INTERVAL_MS),
			86_400_000,
		);
		const policy = new BluettiPollingPolicy({ basePollIntervalMs: pollIntervalMs });
		// One re-login warning per auth failure phase.
		let reloginWarned = false;
		let scheduleHintLogged = false;

		this.pollRunner = new BluettiPollRunner<ioBroker.Timeout | undefined>({
			policy,
			pollTimeoutMs: POLL_WATCHDOG_MS,
			runPoll: async () => {
				// Reset before the fetch so a failing poll (which throws before the
				// assignment below) never inherits a previous poll's hold state.
				this.lastSnapshotHeld = false;
				this.freshSnapshot = null;
				const products = await provider.getDeviceStates(deviceSerial);
				const product = products.find(candidate => candidate.sn === deviceSerial) ?? products[0];
				// An absent product is itself an empty response: hold last values and flag stale.
				this.lastSnapshotHeld = product ? !(await this.writeTelemetry(product)) : true;
			},
			classifyError: classifyPollError,
			setTimer: (callback, delayMs) => this.setTimeout(callback, delayMs),
			clearTimer: handle => this.clearTimeout(handle),
			onSuccess: async () => {
				reloginWarned = false;
				this.lastApiStatus = 'ok';
				await this.setState('info.connection', true, true);
				await this.setState('status.lastUpdate', new Date().toISOString(), true);
				await this.setState('status.lastError', '', true);
				await this.writeRuntimeForecast(forecaster, this.freshSnapshot);
				if (forecaster.scheduleMissing && !scheduleHintLogged) {
					scheduleHintLogged = true;
					this.log.info(SCHEDULE_HINT);
				}
				await this.writeHealth(policy.health());
			},
			onFailure: async (kind, error) => {
				this.lastApiStatus = kind;
				await this.setState('info.connection', false, true);
				const cause = extractSafeErrorMessage(error);
				let lastError = `${kind}: ${cause}`;
				// Stays up through cloud outages; only a successful poll or a new login ends it.
				if (policy.health().authFailed) {
					lastError = `auth: ${RELOGIN_HINT} (${cause})`;
					if (!reloginWarned) {
						reloginWarned = true;
						this.log.warn(RELOGIN_HINT);
					}
				}
				await this.setState('status.lastError', lastError, true);
				await this.writeRuntimeForecast(forecaster, null);
				await this.writeHealth(policy.health());
			},
		});
		this.pollRunner.start();
		this.log.info(
			`BLUETTI polling started for device ${redactSerial(deviceSerial)} (interval ${this.config.pollInterval}s).`,
		);
	}

	// Stops the current poll loop (if any) and starts a fresh one. Used after a
	// re-authentication so the rebuilt token provider picks up the new token without
	// requiring an instance restart (see #175). Stopping first prevents two
	// concurrent poll loops; startPolling() stays a no-op when auth/device are missing.
	private async restartPolling(): Promise<void> {
		this.pollRunner?.stop();
		this.pollRunner = undefined;
		await this.startPolling();
	}

	// Creates the centralized read-only telemetry objects (channels + states) if
	// they do not exist yet.
	private async ensureTelemetryObjects(): Promise<void> {
		const channels = new Set<string>();
		for (const def of TELEMETRY_STATES) {
			channels.add(def.id.split('.')[0]);
		}
		for (const channel of channels) {
			await this.setObjectNotExistsAsync(channel, { type: 'channel', common: { name: channel }, native: {} });
		}
		for (const def of TELEMETRY_STATES) {
			await this.setObjectNotExistsAsync(def.id, { type: 'state', common: { ...def.common }, native: {} });
		}
	}

	// Fetches device model/name from getUserProducts once at poll start and caches
	// them, because the deviceStates polling endpoint never includes these fields
	// (see #95). A missing device or a failed call is non-fatal: the states simply
	// stay unset, mirroring the previous behavior.
	private async cacheDeviceMetadata(provider: BluettiCloudProvider, deviceSerial: string): Promise<void> {
		try {
			const products = await provider.getUserProducts();
			const product = products.find(candidate => candidate.sn === deviceSerial);
			if (!product) {
				this.log.warn(
					`BLUETTI device ${redactSerial(deviceSerial)} not found in account; model/name stay unset.`,
				);
				return;
			}
			this.cachedDeviceModel = (product.model ?? '').trim() || null;
			this.cachedDeviceName = (product.name ?? '').trim() || null;
		} catch (error) {
			this.log.warn(
				`BLUETTI device metadata unavailable; model/name stay unset: ${extractSafeErrorMessage(error)}`,
			);
		}
	}

	// Returns the model stored by an earlier run, but only if it belongs to the configured device.
	private async readStoredDeviceModel(deviceSerial: string): Promise<string | null> {
		const serial = await this.getStateAsync('device.serial');
		const model = await this.getStateAsync('device.model');
		if (serial?.val !== deviceSerial || typeof model?.val !== 'string') {
			return null;
		}
		return model.val.trim() || null;
	}

	// An unusable entry counts as none; it must never keep the adapter from polling.
	private readDischargeSchedule(): DischargeSchedule | null {
		const { dischargeStart, dischargeEnd, dischargeMinSoc } = this.config;
		try {
			return parseDischargeSchedule(dischargeStart, dischargeEnd, dischargeMinSoc);
		} catch (error) {
			this.log.warn(`BLUETTI discharge schedule ignored: ${extractSafeErrorMessage(error)}`);
			return null;
		}
	}

	// Feeds one finished poll into the forecast (null: failed or held) and writes the
	// result. A failing calculation must not turn a successful poll into a failed one.
	private async writeRuntimeForecast(
		forecaster: BluettiRuntimeForecaster,
		snapshot: Pick<RuntimePoll, 'model' | 'values'> | null,
	): Promise<void> {
		let forecast = NO_FORECAST;
		try {
			forecast = forecaster.update({ at: Date.now(), model: snapshot?.model, values: snapshot?.values ?? null });
		} catch (error) {
			this.log.warn(`BLUETTI runtime forecast failed: ${extractSafeErrorMessage(error)}`);
		}
		await this.writeRuntimeStates(forecast);
	}

	private async writeRuntimeStates({ remainingMinutes, warning }: RuntimeForecast): Promise<void> {
		await this.setState('battery.runtimeRemaining', remainingMinutes, true);
		await this.setState('battery.runtimeWarning', warning, true);
	}

	// Writes a device-states snapshot. Returns true when the live telemetry was written,
	// false when the snapshot was non-authoritative (device offline / empty stateList)
	// and the last-known battery/power values were held instead (see #185).
	private async writeTelemetry(product: BluettiUserProduct): Promise<boolean> {
		this.trackDiagnostics(product);
		// The deviceStates payload omits model/name, so merge the cached values from
		// getUserProducts before mapping metadata (see #95). The payload's own fields
		// still win when present.
		const enrichedProduct: BluettiUserProduct = {
			...product,
			model: (product.model ?? '').trim() || this.cachedDeviceModel,
			name: (product.name ?? '').trim() || this.cachedDeviceName,
		};
		// Always keep device identity/online current, even for a held snapshot.
		const metadata = mapDeviceMetadata(enrichedProduct);
		if (!isTelemetrySnapshotTrustworthy(product)) {
			await this.writeStateValues(metadata);
			this.log.warn(
				`BLUETTI returned a non-authoritative snapshot (device online=${product.online}, ` +
					`${product.stateList?.length ?? 0} state field(s)); holding last-known telemetry (see #185).`,
			);
			return false;
		}
		const values = mapTelemetryFields(product);
		this.freshSnapshot = { model: enrichedProduct.model, values };
		await this.writeStateValues({ ...metadata, ...values });
		return true;
	}

	// Remembers the last-known model for diagnostics and logs any telemetry fnCodes
	// not yet mapped by the adapter. Unknown keys are deduplicated by the tracker so
	// each is warned about once, not on every poll cycle.
	private trackDiagnostics(product: BluettiUserProduct): void {
		const model = (product.model ?? '').trim();
		if (model !== '') {
			this.lastKnownModel = model;
		}

		const newUnknownKeys = this.unknownKeyTracker.track(product.stateList);
		if (newUnknownKeys.length > 0) {
			this.log.warn(
				`BLUETTI telemetry contains unmapped fnCodes (report to add support): ${newUnknownKeys.join(', ')}`,
			);
		}
	}

	private async writeHealth(health: BluettiPollingHealth): Promise<void> {
		// A held snapshot means the poll succeeded but the live values are last-known,
		// not current, so the staleness flags must reflect that (see #185).
		const effective = this.lastSnapshotHeld ? applyTelemetryHold(health) : health;
		this.lastPollingHealth = effective;
		await this.writeStateValues(mapHealth(effective));
	}

	// Builds a sanitized diagnostic snapshot safe to attach to a bug report:
	// credentials, tokens and the full device serial are redacted or truncated.
	private async buildDiagnostics(): Promise<BluettiDiagnosticsSnapshot> {
		return buildDiagnosticsSnapshot(
			{
				adapterVersion: this.version ?? '',
				jsControllerVersion: await this.readJsControllerVersion(),
				model: this.lastKnownModel,
				deviceSerial: (this.config.deviceSerial ?? '').trim(),
				lastApiStatus: this.lastApiStatus,
				lastSuccessAt: this.lastPollingHealth?.lastSuccessAt ?? null,
				unknownKeys: this.unknownKeyTracker.keys(),
			},
			TELEMETRY_FIELD_MAP,
		);
	}

	// The js-controller version is stored on the host object; return null if it
	// cannot be read (e.g. missing host or object), never throwing into the caller.
	private async readJsControllerVersion(): Promise<string | null> {
		if (!this.host) {
			return null;
		}
		try {
			const hostObject = await this.getForeignObjectAsync(`system.host.${this.host}`);
			const version = hostObject?.common?.installedVersion;
			return typeof version === 'string' && version !== '' ? version : null;
		} catch {
			return null;
		}
	}

	private async writeStateValues(values: Record<string, TelemetryValue>): Promise<void> {
		for (const [id, value] of Object.entries(values)) {
			await this.setState(id, value, true);
		}
	}

	private onMessage(message: ioBroker.Message): void {
		void this.handleMessage(message);
	}

	private async handleMessage(message: ioBroker.Message): Promise<void> {
		if (!message.callback) {
			return;
		}

		try {
			switch (message.command) {
				case 'getOAuthStartLink':
					this.sendMessageResponse(message, this.handleGetOAuthStartLink(message.message));
					break;
				case 'oauth2Callback':
					this.sendMessageResponse(message, await this.handleOAuthCallback(message.message));
					break;
				case 'getDevices':
					this.sendMessageResponse(message, await this.handleGetDevices());
					break;
				case 'getDiagnostics':
					this.sendMessageResponse(message, await this.buildDiagnostics());
					break;
				default:
					this.sendMessageResponse(message, { error: `Unsupported BLUETTI command: ${message.command}` });
			}
		} catch (error) {
			// Do NOT persist the failure into native config here: writing
			// system.adapter.<ns> makes js-controller restart the instance, which drops
			// the in-memory OAuth flow mid-login and breaks the callback (see #32). The
			// error is reported to admin via the message response instead.
			this.log.warn(`BLUETTI message "${message.command}" failed: ${extractSafeErrorMessage(error)}`);
			this.sendMessageResponse(message, { error: extractSafeErrorMessage(error) });
		}
	}

	private handleGetOAuthStartLink(payload: unknown): { openUrl: string; window: string; saveConfig: boolean } {
		const message = readObject(payload);
		const adminOrigin = readRequiredString(message, 'adminOrigin');
		// BLUETTI issues no per-user OAuth clients, so blank fields fall back to the
		// shared default credentials instead of failing the flow (see #34).
		const clientId = readOptionalString(message, 'oauthClientId') ?? BLUETTI_DEFAULT_CLIENT_ID;
		const clientSecret = readOptionalString(message, 'oauthClientSecret') ?? BLUETTI_DEFAULT_CLIENT_SECRET;

		this.oauthFlow = new BluettiOAuthFlow({ clientId });
		this.pendingOAuthCredentials.clear();

		const startLink = this.oauthFlow.createStartLink(adminOrigin, this.namespace);
		this.pendingOAuthCredentials.set(startLink.state, {
			clientId,
			clientSecret,
			callbackUrl: startLink.callbackUrl,
		});
		// The pending login (oauthFlow + pendingOAuthCredentials) lives in process
		// memory and must survive until the OAuth callback returns. Persisting a
		// transient 'authentication_started' status here would write system.adapter.<ns>,
		// which makes js-controller restart the instance and wipe that memory — the
		// callback would then fail with "no pending login" (see #32). So we do not
		// persist during the flow; the admin tracks progress via the sendTo response.

		return createOAuthStartResponse(startLink);
	}

	private async handleOAuthCallback(payload: unknown): Promise<{ result: string }> {
		if (!this.oauthFlow) {
			throw new Error('BLUETTI OAuth callback has no pending login');
		}

		const callback = this.oauthFlow.consumeCallback(readCallbackQuery(payload));
		const pendingCredentials = this.pendingOAuthCredentials.get(callback.state);
		this.pendingOAuthCredentials.delete(callback.state);

		if (!pendingCredentials) {
			throw new Error('BLUETTI OAuth callback credentials are missing or expired');
		}

		const tokenClient = new BluettiOAuthTokenClient({
			clientId: pendingCredentials.clientId,
			clientSecret: pendingCredentials.clientSecret,
		});
		const token = await tokenClient.exchangeAuthorizationCode(callback.code, pendingCredentials.callbackUrl);
		await this.persistTokenJson(stringifyToken(token));

		// Re-initialise the poll loop so the freshly stored token takes effect
		// immediately. persistTokenJson only updates the in-memory JSON + encrypted
		// state; the running pollRunner still holds the token provider built with the
		// previous token at startup, so without this a re-auth would have no effect
		// until the next instance restart (see #175).
		await this.restartPolling();

		return {
			result: 'authenticated',
		};
	}

	// Builds a token provider over the stored OAuth token, refreshing via the configured
	// client credentials and persisting rotated tokens to the auth state (no restart).
	private createStoredTokenProvider(): BluettiStoredTokenProvider {
		const clientId = this.resolveClientId();
		const clientSecret = this.resolveClientSecret();
		return new BluettiStoredTokenProvider({
			oauthTokenJson: this.oauthTokenJson,
			refreshToken: async currentToken => {
				const tokenClient = new BluettiOAuthTokenClient({ clientId, clientSecret });
				return await tokenClient.refreshToken(currentToken.refresh_token ?? '');
			},
			persistToken: async (_token, oauthTokenJson) => {
				await this.persistTokenJson(oauthTokenJson);
			},
			// Log the real refresh error once per failure window. onFailure only writes
			// status.lastError, which the throttle message later overwrites, hiding the
			// original cause (#178). This fires only on actual attempts, not throttled polls.
			onRefreshFailure: error => {
				this.log.warn(`BLUETTI OAuth token refresh failed: ${extractSafeErrorMessage(error)}`);
			},
		});
	}

	// Lists the BLUETTI devices bound to the authenticated account for the
	// jsonConfig device selector. Returns an empty list (never an error) so a
	// missing/expired login just yields no options instead of an error.
	private async handleGetDevices(): Promise<BluettiDeviceSelectItem[]> {
		try {
			const provider = new BluettiCloudProvider({ tokenProvider: this.createStoredTokenProvider() });
			const products = await provider.getUserProducts();
			return toDeviceSelectItems(products);
		} catch (error) {
			this.log.warn(`BLUETTI device list unavailable: ${extractSafeErrorMessage(error)}`);
			return [];
		}
	}

	private sendMessageResponse(message: ioBroker.Message, response: unknown): void {
		if (message.callback) {
			this.sendTo(message.from, message.command, response, message.callback);
		}
	}

	private resolveClientId(): string {
		return this.config.oauthClientId?.trim() || BLUETTI_DEFAULT_CLIENT_ID;
	}

	private resolveClientSecret(): string {
		return this.config.oauthClientSecret?.trim() || BLUETTI_DEFAULT_CLIENT_SECRET;
	}

	/**
	 * Is called when adapter shuts down - callback has to be called under any circumstances!
	 *
	 * @param callback - Callback function
	 */
	private onUnload(callback: () => void): void {
		try {
			this.pollRunner?.stop();
			callback();
		} catch (error) {
			this.log.error(`Error during unloading: ${extractSafeErrorMessage(error)}`);
			callback();
		}
	}
}

function createOAuthStartResponse(startLink: BluettiOAuthStartLink): {
	openUrl: string;
	window: string;
	saveConfig: boolean;
} {
	return {
		openUrl: startLink.authorizationUrl,
		window: '_blank',
		saveConfig: true,
	};
}

function readCallbackQuery(payload: unknown): Record<string, unknown> {
	const message = readObject(payload);
	const query = message.query;
	return isObject(query) ? query : message;
}

// A rejected poll is not yet an invalid login: only a rejected refresh or a missing token is.
function classifyPollError(error: unknown): BluettiPollErrorKind {
	if (error instanceof BluettiCloudProviderError) {
		return error.kind === 'auth' ? 'auth_rejected' : error.kind;
	}
	if (
		error instanceof BluettiStoredTokenProviderError &&
		(error.refreshFailureClass === 'auth' ||
			error.reason === 'missing_token' ||
			error.reason === 'missing_refresh_token')
	) {
		return 'auth';
	}
	return 'network';
}

function readObject(value: unknown): Record<string, unknown> {
	if (isObject(value)) {
		return value;
	}

	return {};
}

function readRequiredString(payload: Record<string, unknown>, property: string): string {
	const value = payload[property];
	if (typeof value !== 'string' || !value.trim()) {
		throw new Error(`Missing BLUETTI OAuth parameter: ${property}`);
	}

	return value.trim();
}

function readOptionalString(payload: Record<string, unknown>, property: string): string | undefined {
	const value = payload[property];
	if (typeof value !== 'string' || !value.trim()) {
		return undefined;
	}

	return value.trim();
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}

function extractSafeErrorMessage(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return message
		.replace(/(code\s*[:=]\s*)([^\s,;}]+)/gi, '$1<redacted>')
		.replace(/(client[_-]?secret\s*[:=]\s*)([^\s,;}]+)/gi, '$1<redacted>')
		.replace(/(access[_-]?token\s*[:=]\s*)([^\s,;}]+)/gi, '$1<redacted>')
		.replace(/(refresh[_-]?token\s*[:=]\s*)([^\s,;}]+)/gi, '$1<redacted>')
		.replace(/([A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,})/g, '<redacted-jwt>');
}

if (require.main !== module) {
	// Export the constructor in compact mode
	module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new Bluetti(options);
} else {
	// otherwise start the instance directly
	(() => new Bluetti())();
}
