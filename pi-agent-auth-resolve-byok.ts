// packages/ai/src/auth/resolve-byok.ts
// BYOK auth resolution — hooks into resolveProviderAuth

import { resolveProviderAuth, type AuthResolutionOverrides, type AuthResult } from "./resolve.ts";
import type { CredentialStore, AuthContext, ProviderAuth } from "./types.ts";
import { byokRegistry, resolveByok, storeByok, type ByokCredential } from "../byok/provider.ts";

/**
 * Extended auth resolution that checks BYOK credentials BEFORE falling back
 * to native provider auth. This mirrors opencode.ai's behavior where BYOK
 * is "top priority — if user set their own API key, we should use it".
 *
 * Usage: replace `resolveProviderAuth()` calls with `resolveProviderAuthWithByok()`
 * in Models.getAuth() and stream setup.
 */
export async function resolveProviderAuthWithByok(
	provider: { id: string; auth: ProviderAuth },
	credentials: CredentialStore,
	authContext: AuthContext,
	overrides?: AuthResolutionOverrides,
): Promise<AuthResult | undefined> {
	// 1. BYOK takes precedence: check if user has stored a key for this provider
	const byok = await resolveByok(provider.id, "", credentials, overrides?.headers);
	if (byok) {
		return {
			auth: {
				apiKey: byok.credential.apiKey,
				headers: byok.headers,
				baseUrl: byok.baseUrl,
			},
			env: byok.credential.env,
			source: `BYOK:${byok.config.name}`,
		};
	}

	// 2. Fall back to native provider auth (env vars, OAuth, etc.)
	return resolveProviderAuth(provider, credentials, authContext, overrides);
}

/**
 * CLI helper: register a BYOK provider interactively.
 * Mirrors `superqode providers doctor` / `opencode providers list`.
 */
export async function registerByokProvider(
	credentials: CredentialStore,
	providerId: string,
	apiKey: string,
	env?: Record<string, string>,
	label?: string,
): Promise<ByokCredential> {
	const config = byokRegistry.get(providerId);
	if (!config) {
		throw new Error(`Unknown BYOK provider: ${providerId}. Available: ${byokRegistry.list().map(p => p.id).join(", ")}`);
	}

	await storeByok(credentials, {
		providerId,
		apiKey,
		env,
		label,
	});

	return {
		type: "byok",
		providerId,
		apiKey,
		env,
		label,
		updatedAt: Date.now(),
	};
}

/**
 * List all BYOK providers and their stored credential status.
 */
export async function listByokStatus(credentials: CredentialStore): Promise<
	Array<{
		providerId: string;
		name: string;
		configured: boolean;
		label?: string;
		updatedAt?: number;
	}>
> {
	const all = byokRegistry.list();
	const results = await Promise.all(
		all.map(async (config) => {
			const stored = await credentials.read(`byok:${config.id}`);
			const cred = stored?.type === "byok" ? (stored as ByokCredential) : undefined;
			return {
				providerId: config.id,
				name: config.name,
				configured: !!cred,
				label: cred?.label,
				updatedAt: cred?.updatedAt,
			};
		})
	);
	return results;
}
