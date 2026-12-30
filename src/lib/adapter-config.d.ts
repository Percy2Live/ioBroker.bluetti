// This file extends the AdapterConfig type from "@iobroker/types"

// Augment the globally declared type ioBroker.AdapterConfig
declare global {
	namespace ioBroker {
		interface AdapterConfig {
			pollInterval: number;
			oauthClientId?: string;
			oauthClientSecret?: string;
			deviceSerial?: string;
			dischargeStart?: string;
			dischargeEnd?: string;
			dischargeMinSoc?: number;
		}
	}
}

// this is required so the above AdapterConfig is found by TypeScript / type checking
export {};
