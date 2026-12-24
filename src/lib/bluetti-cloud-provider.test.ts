import { expect } from 'chai';
import type { BluettiCloudProviderOptions, BluettiTokenProvider } from './bluetti-cloud-provider';

// Mocha imports TypeScript test files as ESM in this scaffold; the explicit .ts
// suffix is needed at runtime, while the main tsc config does not enable it.
// @ts-expect-error Runtime import resolved by ts-node.
import { BluettiCloudProvider, BluettiCloudProviderError, redactSensitiveText } from './bluetti-cloud-provider.ts';
// @ts-expect-error Runtime import resolved by ts-node.
import { BluettiStoredTokenProvider } from './bluetti-stored-token-provider.ts';

interface FetchCall {
	url: string;
	init?: RequestInit;
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			'content-type': 'application/json',
		},
	});
}

function textResponse(body: string, status: number): Response {
	return new Response(body, {
		status,
		headers: {
			'content-type': 'text/plain',
		},
	});
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
	if (typeof input === 'string') {
		return input;
	}

	if (input instanceof URL) {
		return input.toString();
	}

	return input.url;
}

function getAuthorizationHeader(init?: RequestInit): string | undefined {
	const headers = init?.headers as Record<string, string> | undefined;
	return headers?.Authorization;
}

interface RejectingCloud {
	options: BluettiCloudProviderOptions;
	sent: (string | undefined)[];
	pauses: number[];
	lines: string[];
}

// Answers each request with the next entry: an API msgCode, an HTTP 403 or a network error.
// Time only passes while refreshing (1 s) and while waiting.
function rejectingCloud(answers: (number | 'http403' | 'network')[]): RejectingCloud {
	const sent: (string | undefined)[] = [];
	const pauses: number[] = [];
	const lines: string[] = [];
	let now = 0;
	const tokenProvider: BluettiTokenProvider = {
		getAccessToken: () => Promise.resolve('FAKE_OLD'),
		refreshAccessToken: () => {
			now += 1_000;
			return Promise.resolve('FAKE_NEW');
		},
	};
	const fetchImpl: typeof fetch = (_input, init) => {
		sent.push(getAuthorizationHeader(init));
		const answer = answers.shift() ?? 0;
		if (answer === 'network') {
			return Promise.reject(new Error('socket hang up'));
		}
		return Promise.resolve(
			answer === 'http403' ? textResponse('denied', 403) : jsonResponse({ msgCode: answer, data: [] }),
		);
	};
	const options = {
		tokenProvider,
		fetchImpl,
		wait: (delayMs: number): Promise<void> => {
			pauses.push(delayMs);
			now += delayMs;
			return Promise.resolve();
		},
		onRejected: (summary: string): void => {
			lines.push(summary);
		},
		now: () => now,
	};
	return { options, sent, pauses, lines };
}

async function rejectionOf(promise: Promise<unknown>): Promise<Error & { kind?: string }> {
	try {
		await promise;
	} catch (error) {
		return error as Error;
	}
	expect.fail('Expected the promise to reject');
}

describe('BluettiCloudProvider', () => {
	it('waits 5 s and 15 s with the same token, then gives up', async () => {
		const cloud = rejectingCloud([805, 805, 805, 805]);

		const error = await rejectionOf(new BluettiCloudProvider(cloud.options).getUserProducts());

		expect(error.kind).to.equal('auth');
		expect(error.message).to.equal('BLUETTI cloud token expired');
		expect(cloud.sent).to.deep.equal(['FAKE_OLD', 'FAKE_NEW', 'FAKE_NEW', 'FAKE_NEW']);
		expect(cloud.pauses).to.deep.equal([5_000, 15_000]);
		expect(cloud.lines).to.deep.equal([
			'BLUETTI rejected the login: +0s http 200 api 805; +1s http 200 api 805; +6s http 200 api 805; ' +
				'+21s http 200 api 805 | token age unknown | refresh returned a different token: yes | result: rejected',
		]);
	});

	it('does not refresh again after a late acceptance', async () => {
		const cloud = rejectingCloud([805, 805]);
		let refreshCalls = 0;
		const tokenProvider = new BluettiStoredTokenProvider({
			oauthTokenJson: JSON.stringify({ access_token: 'FAKE_OLD', refresh_token: 'r', expires_at: 2_000 }),
			now: () => 1_000_000,
			refreshToken: () => {
				refreshCalls++;
				return Promise.resolve({ access_token: 'FAKE_NEW' });
			},
			persistToken: () => Promise.resolve(),
		});
		const provider = new BluettiCloudProvider({ ...cloud.options, tokenProvider });

		await provider.getUserProducts();
		await provider.getUserProducts();

		expect(refreshCalls).to.equal(1);
		expect(cloud.sent).to.deep.equal(['FAKE_OLD', 'FAKE_NEW', 'FAKE_NEW', 'FAKE_NEW']);
		expect(cloud.lines).to.have.length(1);
	});

	it('stops retrying on a network error', async () => {
		const cloud = rejectingCloud([805, 805, 'network']);

		const error = await rejectionOf(new BluettiCloudProvider(cloud.options).getUserProducts());

		expect(error.kind).to.equal('network');
		expect(cloud.sent).to.have.length(3);
		expect(cloud.pauses).to.deep.equal([5_000]);
		expect(cloud.lines[0])
			.to.include('; +6s network |')
			.and.match(/result: network$/);
	});

	it('does not pause when the refresh fails', async () => {
		const cloud = rejectingCloud(['http403']);
		cloud.options.tokenProvider.refreshAccessToken = () => Promise.reject(new Error('refresh broke'));

		const error = await rejectionOf(new BluettiCloudProvider(cloud.options).getUserProducts());

		expect(error.message).to.equal('refresh broke');
		expect(cloud.sent).to.have.length(1);
		expect(cloud.pauses).to.deep.equal([]);
		expect(cloud.lines).to.deep.equal([
			'BLUETTI rejected the login: +0s http 403 api - | token age unknown | ' +
				'refresh returned a different token: - | result: refresh failed',
		]);
	});

	it('retries only once without a wait function', async () => {
		const cloud = rejectingCloud([805, 805, 805]);
		const provider = new BluettiCloudProvider({ ...cloud.options, wait: undefined });

		const error = await rejectionOf(provider.getUserProducts());

		expect(error.kind).to.equal('auth');
		expect(cloud.sent).to.have.length(2);
		expect(cloud.lines[0]).to.match(/result: rejected$/);
	});

	it('calls the verified device list endpoint with a bare Authorization token', async () => {
		const calls: FetchCall[] = [];
		const tokenProvider: BluettiTokenProvider = {
			getAccessToken: () => Promise.resolve('access-token-secret'),
		};
		const fetchImpl: typeof fetch = (input, init) => {
			calls.push({ url: requestUrl(input), init });
			return Promise.resolve(
				jsonResponse({
					msgCode: 0,
					data: [
						{
							sn: 'AC3001234567890',
							stateList: [],
							online: '1',
							model: 'EL30V2',
							name: 'Elite 30',
						},
					],
				}),
			);
		};

		const provider = new BluettiCloudProvider({ tokenProvider, fetchImpl });
		const products = await provider.getUserProducts();

		expect(products).to.have.length(1);
		expect(products[0].model).to.equal('EL30V2');
		expect(calls).to.have.length(1);
		expect(calls[0].url).to.equal('https://gw.bluettipower.com/api/bluiotdata/ha/v1/devices');
		expect(getAuthorizationHeader(calls[0].init)).to.equal('access-token-secret');
		expect(getAuthorizationHeader(calls[0].init)).not.to.match(/^Bearer /);
	});

	it('calls the verified device state endpoint with the serial query parameter', async () => {
		const calls: FetchCall[] = [];
		const tokenProvider: BluettiTokenProvider = {
			getAccessToken: () => Promise.resolve('state-token-secret'),
		};
		const fetchImpl: typeof fetch = (input, init) => {
			calls.push({ url: requestUrl(input), init });
			return Promise.resolve(
				jsonResponse({ msgCode: 0, data: [{ sn: 'EL30V2-SN', stateList: [], online: '1' }] }),
			);
		};

		const provider = new BluettiCloudProvider({ tokenProvider, fetchImpl });
		await provider.getDeviceStates('EL30V2-SN');

		expect(calls).to.have.length(1);
		expect(calls[0].url).to.equal('https://gw.bluettipower.com/api/bluiotdata/ha/v1/deviceStates?sns=EL30V2-SN');
	});

	it('binds selected devices with a bindSnList POST body', async () => {
		const calls: FetchCall[] = [];
		const tokenProvider: BluettiTokenProvider = {
			getAccessToken: () => Promise.resolve('state-token-secret'),
		};
		const fetchImpl: typeof fetch = (input, init) => {
			calls.push({ url: requestUrl(input), init });
			return Promise.resolve(jsonResponse({ msgCode: 0, data: null }));
		};

		const provider = new BluettiCloudProvider({ tokenProvider, fetchImpl });
		await provider.bindDevices(['EL30V2-SN']);

		expect(calls).to.have.length(1);
		expect(calls[0].url).to.equal('https://gw.bluettipower.com/api/bluiotdata/ha/v1/bindDevices');
		expect(calls[0].init?.method).to.equal('POST');
		expect(calls[0].init?.body).to.equal('{"bindSnList":["EL30V2-SN"]}');
	});

	it('throws when bindDevices returns a non-zero API code', async () => {
		const tokenProvider: BluettiTokenProvider = {
			getAccessToken: () => Promise.resolve('state-token-secret'),
		};
		const fetchImpl: typeof fetch = () => Promise.resolve(jsonResponse({ msgCode: 500, data: null }));

		const provider = new BluettiCloudProvider({ tokenProvider, fetchImpl });
		let caught: unknown;
		try {
			await provider.bindDevices(['EL30V2-SN']);
		} catch (error) {
			caught = error;
		}
		expect(caught).to.be.instanceOf(BluettiCloudProviderError);
	});

	it('marks an expired token, refreshes it once and retries auth failures', async () => {
		const calls: FetchCall[] = [];
		let markTokenExpiredCalls = 0;
		const tokenProvider: BluettiTokenProvider = {
			getAccessToken: () => Promise.resolve('stale-token-secret'),
			refreshAccessToken: () => Promise.resolve('fresh-token-secret'),
			markTokenExpired: () => {
				markTokenExpiredCalls++;
				return Promise.resolve();
			},
		};
		const fetchImpl: typeof fetch = (input, init) => {
			calls.push({ url: requestUrl(input), init });
			if (calls.length === 1) {
				return Promise.resolve(jsonResponse({ msgCode: 0, data: null }, 401));
			}

			return Promise.resolve(jsonResponse({ msgCode: 0, data: [] }));
		};

		const provider = new BluettiCloudProvider({ tokenProvider, fetchImpl });
		const products = await provider.getUserProducts();

		expect(products).to.deep.equal([]);
		expect(markTokenExpiredCalls).to.equal(1);
		expect(calls).to.have.length(2);
		expect(getAuthorizationHeader(calls[0].init)).to.equal('stale-token-secret');
		expect(getAuthorizationHeader(calls[1].init)).to.equal('fresh-token-secret');
	});

	it('maps HTTP auth failures to auth status without leaking the response body', async () => {
		const tokenProvider: BluettiTokenProvider = {
			getAccessToken: () => Promise.resolve('auth-token-secret'),
		};
		const fetchImpl: typeof fetch = () => Promise.resolve(textResponse('Authorization: auth-token-secret', 403));
		const provider = new BluettiCloudProvider({ tokenProvider, fetchImpl });

		try {
			await provider.getUserProducts();
			expect.fail('Expected an auth error');
		} catch (error) {
			expect(error).to.be.instanceOf(BluettiCloudProviderError);
			const providerError = error as InstanceType<typeof BluettiCloudProviderError>;
			expect(providerError.kind).to.equal('auth');
			expect(providerError.statusState).to.equal('auth_failed');
			expect(providerError.httpStatus).to.equal(403);
			expect(providerError.message).not.to.include('auth-token-secret');
		}
	});

	it('maps BLUETTI token-expiry code 805 to auth status', async () => {
		let markTokenExpiredCalls = 0;
		const tokenProvider: BluettiTokenProvider = {
			getAccessToken: () => Promise.resolve('expired-token-secret'),
			markTokenExpired: () => {
				markTokenExpiredCalls++;
				return Promise.resolve();
			},
		};
		const fetchImpl: typeof fetch = () => Promise.resolve(jsonResponse({ msgCode: 805, data: null }));
		const provider = new BluettiCloudProvider({ tokenProvider, fetchImpl });

		try {
			await provider.getUserProducts();
			expect.fail('Expected a token-expiry error');
		} catch (error) {
			expect(error).to.be.instanceOf(BluettiCloudProviderError);
			const providerError = error as InstanceType<typeof BluettiCloudProviderError>;
			expect(providerError.kind).to.equal('auth');
			expect(providerError.statusState).to.equal('auth_failed');
			expect(providerError.apiCode).to.equal(805);
			expect(markTokenExpiredCalls).to.equal(1);
		}
	});

	it('maps request timeouts to cloud reachability status', async () => {
		const tokenProvider: BluettiTokenProvider = {
			getAccessToken: () => Promise.resolve('timeout-token-secret'),
		};
		const fetchImpl: typeof fetch = (_input, init) => {
			return new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener('abort', () => {
					const error = new Error('aborted');
					error.name = 'AbortError';
					reject(error);
				});
			});
		};
		const provider = new BluettiCloudProvider({ tokenProvider, fetchImpl, requestTimeoutMs: 1 });

		try {
			await provider.getUserProducts();
			expect.fail('Expected a timeout error');
		} catch (error) {
			expect(error).to.be.instanceOf(BluettiCloudProviderError);
			const providerError = error as InstanceType<typeof BluettiCloudProviderError>;
			expect(providerError.kind).to.equal('timeout');
			expect(providerError.statusState).to.equal('cloud_unreachable');
		}
	});

	it('redacts tokens from sanitized provider messages', async () => {
		const tokenProvider: BluettiTokenProvider = {
			getAccessToken: () => Promise.resolve('safe-token-secret'),
		};
		const fetchImpl: typeof fetch = () =>
			Promise.resolve(textResponse('access_token=super-secret-access-token-1234567890', 500));
		const provider = new BluettiCloudProvider({ tokenProvider, fetchImpl });

		try {
			await provider.getUserProducts();
			expect.fail('Expected an HTTP error');
		} catch (error) {
			expect(error).to.be.instanceOf(BluettiCloudProviderError);
			expect((error as Error).message).not.to.include('super-secret-access-token-1234567890');
		}

		expect(redactSensitiveText('Authorization: safe-token-secret')).to.equal('Authorization: <redacted>');
	});
});
