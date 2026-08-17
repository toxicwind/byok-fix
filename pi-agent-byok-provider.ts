// packages/ai/src/byok/provider.ts
// Native BYOK (Bring Your Own Key) provider for pi-agent
// Based on opencode.ai handler.ts patterns + OmniRoute gateway catalog

import type { Credential, CredentialStore, ProviderEnv, ProviderHeaders } from "../auth/types.ts";
import type { Model, Api, Context, AssistantMessageEventStream, SimpleStreamOptions, ApiStreamOptions } from "../types.ts";
import type { Provider, ProviderAuth, ApiKeyAuth } from "../models.ts";

/**
 * BYOK provider configuration — static catalog entry or dynamic registration.
 * Mirrors opencode.ai ProviderTable + OmniRoute gateway metadata.
 */
export interface ByokProviderConfig {
	id: string;
	name: string;
	baseUrl: string;
	modelsUrl?: string;
	apiKeyHeader?: string;
	apiKeyFormat?: string; // "Bearer {key}" or "{key}"
	passthroughModels?: boolean;
	/** Provider-specific env vars (e.g., Cloudflare account/gateway IDs) */
	env?: ProviderEnv;
	/** Additional headers injected by the gateway */
	gatewayHeaders?: Record<string, string>;
	/** Cost tracking: does the gateway report upstream cost? */
	reportsUpstreamCost?: boolean;
	upstreamCostField?: string;
}

/**
 * Stored BYOK credential — extends pi-agent's Credential union.
 * Stored in CredentialStore under `byok:{providerId}` key.
 */
export interface ByokCredential {
	type: "byok";
	providerId: string;
	apiKey: string;
	env?: ProviderEnv;
	label?: string;
	updatedAt: number;
}

/** Runtime-resolved BYOK config for a single request. */
export interface ResolvedByok {
	config: ByokProviderConfig;
	credential: ByokCredential;
	baseUrl: string;
	headers: ProviderHeaders;
	modelId: string;
}

/**
 * BYOK provider registry — singleton catalog of supported gateways.
 * Pre-seeded with OmniRoute gateway catalog + opencode.ai providers.
 */
export class ByokRegistry {
	private providers = new Map<string, ByokProviderConfig>();

	constructor() {
		this.seedDefaults();
	}

	private seedDefaults() {
		// OpenCode Zen (opencode.ai) — free + paid tier
		this.register({
			id: "opencode-zen",
			name: "OpenCode Zen",
			baseUrl: "https://opencode.ai/zen/v1",
			modelsUrl: "https://opencode.ai/zen/v1/models",
			apiKeyHeader: "Authorization",
			apiKeyFormat: "Bearer {key}",
			passthroughModels: true,
		});

		// OpenCode Go (opencode.ai) — subscription tier
		this.register({
			id: "opencode-go",
			name: "OpenCode Go",
			baseUrl: "https://opencode.ai/go/v1",
			apiKeyFormat: "Bearer {key}",
			passthroughModels: true,
		});

		// Cloudflare AI Gateway — inline BYOK mode
		this.register({
			id: "cloudflare-ai-gateway",
			name: "Cloudflare AI Gateway",
			baseUrl: "https://gateway.ai.cloudflare.com/v1/{CLOUDFLARE_ACCOUNT_ID}/{CLOUDFLARE_GATEWAY_ID}",
			apiKeyHeader: "cf-aig-authorization",
			apiKeyFormat: "Bearer {key}",
			gatewayHeaders: { "Authorization": "$upstream" }, // placeholder for upstream key
			env: { CLOUDFLARE_ACCOUNT_ID: "", CLOUDFLARE_GATEWAY_ID: "" },
		});

		// OpenRouter — unified gateway
		this.register({
			id: "openrouter",
			name: "OpenRouter",
			baseUrl: "https://openrouter.ai/api/v1",
			apiKeyHeader: "Authorization",
			apiKeyFormat: "Bearer {key}",
			passthroughModels: true,
		});

		// Groq
		this.register({
			id: "groq",
			name: "Groq",
			baseUrl: "https://api.groq.com/openai/v1",
			apiKeyFormat: "Bearer {key}",
		});

		// Together AI
		this.register({
			id: "together",
			name: "Together AI",
			baseUrl: "https://api.together.ai/v1",
			apiKeyFormat: "Bearer {key}",
		});

		// Generic OpenAI-compatible — catch-all
		this.register({
			id: "openai-compatible",
			name: "OpenAI Compatible",
			baseUrl: "",
			apiKeyFormat: "Bearer {key}",
			passthroughModels: true,
		});
	}

	register(config: ByokProviderConfig) {
		this.providers.set(config.id, config);
	}

	get(id: string): ByokProviderConfig | undefined {
		return this.providers.get(id);
	}

	list(): ByokProviderConfig[] {
		return [...this.providers.values()];
	}
}

/** Global registry instance. */
export const byokRegistry = new ByokRegistry();

/**
 * Resolve BYOK auth for a request.
 * Checks credential store for `byok:{providerId}` entries first,
 * falls back to env vars (e.g., `OPENROUTER_API_KEY`),
 * then falls back to request-level headers.
 *
 * Mirrors opencode.ai `authenticate()` + `updateProviderKey()` logic.
 */
export async function resolveByok(
	providerId: string,
	modelId: string,
	credentials: CredentialStore,
	requestHeaders?: ProviderHeaders,
): Promise<ResolvedByok | undefined> {
	const config = byokRegistry.get(providerId);
	if (!config) return undefined;

	// 1. Check credential store for stored BYOK credential
	const stored = await credentials.read(`byok:${providerId}`);
	let credential: ByokCredential | undefined;

	if (stored && stored.type === "byok") {
		credential = stored as ByokCredential;
	}

	// 2. Fallback: env var (e.g., OPENROUTER_API_KEY)
	if (!credential) {
		const envKey = process.env[`${providerId.toUpperCase().replace(/-/g, "_")}_API_KEY`];
		if (envKey) {
			credential = {
				type: "byok",
				providerId,
				apiKey: envKey,
				updatedAt: Date.now(),
			};
		}
	}

	// 3. Fallback: request-level Authorization header (inline BYOK)
	if (!credential && requestHeaders) {
		const auth = Object.entries(requestHeaders).find(
			([k]) => k.toLowerCase() === "authorization"
		);
		if (auth) {
			const key = auth[1].replace(/^Bearer\s+/i, "");
			credential = {
				type: "byok",
				providerId,
				apiKey: key,
				updatedAt: Date.now(),
			};
		}
	}

	if (!credential) return undefined;

	// Resolve base URL with env substitution
	let baseUrl = config.baseUrl;
	if (config.env) {
		for (const [key, val] of Object.entries(config.env)) {
			const envVal = credential.env?.[key] ?? process.env[key] ?? val;
			baseUrl = baseUrl.replace(`{${key}}`, envVal);
		}
	}

	// Build headers
	const headers: ProviderHeaders = {};
	const format = config.apiKeyFormat ?? "Bearer {key}";
	const authValue = format.replace("{key}", credential.apiKey);
	const headerName = config.apiKeyHeader ?? "Authorization";
	headers[headerName] = authValue;

	// Add gateway headers (e.g., Cloudflare upstream auth)
	if (config.gatewayHeaders) {
		for (const [k, v] of Object.entries(config.gatewayHeaders)) {
			if (v === "$upstream" && requestHeaders) {
				const upstream = Object.entries(requestHeaders).find(
					([hk]) => hk.toLowerCase() === "authorization"
				);
				if (upstream) headers[k] = upstream[1];
			} else {
				headers[k] = v;
			}
		}
	}

	return { config, credential, baseUrl, headers, modelId };
}

/**
 * Store a BYOK credential in the credential store.
 * Usage: `await storeByok(credentials, { providerId: "openrouter", apiKey: "sk-..." })`
 */
export async function storeByok(
	credentials: CredentialStore,
	credential: Omit<ByokCredential, "type" | "updatedAt">,
): Promise<void> {
	const full: ByokCredential = {
		...credential,
		type: "byok",
		updatedAt: Date.now(),
	};
	await credentials.modify(`byok:${credential.providerId}`, async () => full);
}
