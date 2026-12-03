import { boundedResponse } from "./response.js";
import { PollenOnboarding } from "./onboarding.js";
export {
    onboardingTemplates,
    type OnboardingPolicy,
    type OnboardingStatus,
    type OnboardingTransaction,
} from "./onboarding.js";

type FailureCode =
    | "connection_required"
    | "record_not_found"
    | "invalid_response"
    | "unavailable"
    | "policy_required"
    | "onboarding_unavailable"
    | "onboarding_expired"
    | "onboarding_conflict";

export class PollenApplicationError extends Error {
    constructor(readonly code: FailureCode) {
        super("The Pollen application request failed: " + code + ".");
        this.name = "PollenApplicationError";
    }
}

export interface PollenApplicationOptions {
    endpoint: string;
    sourceId: string;
    applicationKey: string;
    identityIssuer: string;
    allowLocalHttp?: boolean;
    fetch?: typeof fetch;
}

/** A scope value: a scalar or a list of scalars, in the application's own terms. */
export type WatchSignalScopeValue = string | number | boolean | (string | number | boolean)[];

/**
 * A notice that a source tool has new data for one user. A signal holds no records.
 * Pollen checks the matching watches and reads the data with that user's own grant.
 */
export interface WatchSignal {
    /** The external subject of the user, as the application's identity endpoint returns it. */
    subject: string;
    /** The approved source tool that has new data. */
    tool_name: string;
    /** Optional. A watch matches when each scope key that its source arguments also have shares a value. */
    scope?: Record<string, WatchSignalScopeValue>;
}

export interface WatchSignalReceipt {
    accepted: number;
    matched: number;
    queued: number;
}

export const MAX_WATCH_SIGNALS = 100;

export interface ApplicationUser {
    subject: string;
    proof: string;
    signal: AbortSignal;
}

const object = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === "object" && !Array.isArray(value);
const invalid = () => new PollenApplicationError("invalid_response");

const scalar = (value: unknown) =>
    (typeof value === "string" && value.length <= 500) ||
    (typeof value === "number" && Number.isFinite(value)) ||
    typeof value === "boolean";

/** The same limits that Pollen checks. A local check stops a request that Pollen would reject. */
function checkSignals(signals: WatchSignal[]): void {
    if (!Array.isArray(signals) || !signals.length || signals.length > MAX_WATCH_SIGNALS)
        throw new Error("Send 1 to " + MAX_WATCH_SIGNALS + " watch signals.");
    for (const item of signals) {
        if (!object(item) || Object.keys(item).some((key) => !["subject", "tool_name", "scope"].includes(key)))
            throw new Error("A watch signal is invalid.");
        if (typeof item.subject !== "string" || !/^[\x21-\x7e]{1,256}$/.test(item.subject))
            throw new Error("A watch signal needs the external subject of the user.");
        if (typeof item.tool_name !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(item.tool_name))
            throw new Error("A watch signal needs a source tool name.");
        if (item.scope === undefined) continue;
        if (!object(item.scope) || Object.keys(item.scope).length > 12)
            throw new Error("A watch signal scope has at most 12 keys.");
        for (const [key, value] of Object.entries(item.scope)) {
            const list = Array.isArray(value) && value.length > 0 && value.length <= 50 && value.every(scalar);
            if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(key) || !(scalar(value) || list))
                throw new Error("A watch signal scope value must be a scalar or a list of scalars.");
        }
    }
}

/** Keep this client on the application server. User proofs exist only for the current request. */
export class PollenApplication {
    readonly onboarding: PollenOnboarding;
    private readonly url: URL;
    private readonly request: typeof fetch;

    constructor(private readonly options: PollenApplicationOptions) {
        const endpoint = new URL(options.endpoint);
        const localHttp =
            options.allowLocalHttp &&
            endpoint.protocol === "http:" &&
            ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
        if (
            (endpoint.protocol !== "https:" && !localHttp) ||
            endpoint.username ||
            endpoint.password ||
            endpoint.search ||
            endpoint.hash ||
            endpoint.pathname !== "/"
        ) {
            throw new Error("Use the Pollen HTTPS application origin.");
        }
        if (
            !/^[A-Za-z0-9_.:-]{1,128}$/.test(options.sourceId) ||
            !/^[\x21-\x7e]{32,4096}$/.test(options.applicationKey)
        ) {
            throw new Error("Configure the registered application and its server credential.");
        }
        this.url = new URL("app-sources/" + encodeURIComponent(options.sourceId) + "/rpc", endpoint);
        this.request = options.fetch ?? globalThis.fetch;
        this.onboarding = new PollenOnboarding(
            (user, action, body) => this.call(user, "onboarding/" + action, body),
            endpoint.origin,
            options.allowLocalHttp,
        );
    }

    /**
     * Send watch signals with the application credential. No user proof is needed:
     * a signal can only start a check, and the check uses each user's own grant.
     * Send a signal only after the source data for the change is complete.
     * A failure leaves the scheduled Pollen check as the backstop. Retry later.
     */
    async sendWatchSignals(signals: WatchSignal[], signal?: AbortSignal): Promise<WatchSignalReceipt> {
        checkSignals(signals);
        let response: Response;
        try {
            response = await this.request(new URL("watch-signals", this.url), {
                method: "POST",
                headers: {
                    authorization: "Bearer " + this.options.applicationKey,
                    "content-type": "application/json",
                },
                body: JSON.stringify({ signals }),
                cache: "no-store",
                redirect: "error",
                signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(25000)]),
            });
        } catch {
            throw new PollenApplicationError("unavailable");
        }
        let body: unknown;
        try {
            body = await boundedResponse(response, 4096).json();
        } catch {
            throw invalid();
        }
        if (response.status !== 202) throw new PollenApplicationError("unavailable");
        const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
        if (
            !object(body) ||
            body.accepted !== signals.length ||
            !count(body.matched) ||
            !count(body.queued) ||
            (body.queued as number) > (body.matched as number)
        )
            throw invalid();
        return { accepted: body.accepted as number, matched: body.matched as number, queued: body.queued as number };
    }

    async callTool(
        user: ApplicationUser,
        name: string,
        args: Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
        return this.call(user, "rpc", { tool_name: name, arguments: args }, name);
    }

    private async call(user: ApplicationUser, operation: string, args: Record<string, unknown>, name?: string) {
        if (!user.proof || user.proof.length > 16384 || /\s/.test(user.proof))
            throw new Error("A current user proof is required.");
        let response: Response;
        try {
            response = await this.request(new URL(operation, this.url), {
                method: "POST",
                headers: {
                    authorization: "Bearer " + this.options.applicationKey,
                    "pollen-user-authorization": "Bearer " + user.proof,
                    "content-type": "application/json",
                },
                body: JSON.stringify(args),
                cache: "no-store",
                redirect: "error",
                signal: AbortSignal.any([user.signal, AbortSignal.timeout(25000)]),
            });
        } catch {
            throw new PollenApplicationError("unavailable");
        }

        let body: unknown;
        try {
            body = await boundedResponse(response, 512 * 1024).json();
        } catch {
            throw invalid();
        }
        if (!object(body)) throw invalid();
        if (!response.ok) {
            if (
                ["policy_required", "onboarding_unavailable", "onboarding_expired", "onboarding_conflict"].includes(
                    String(body.error),
                )
            )
                throw new PollenApplicationError(body.error as FailureCode);
            if (response.status === 403 && body.error === "connection_required")
                throw new PollenApplicationError("connection_required");
            if (response.status === 404 && name === "read_memory") throw new PollenApplicationError("record_not_found");
            throw new PollenApplicationError("unavailable");
        }
        if (
            body.source_id !== this.options.sourceId ||
            !object(body.identity) ||
            body.identity.issuer !== this.options.identityIssuer ||
            body.identity.subject !== user.subject ||
            !object(body.result) ||
            (body.result.isError !== undefined && body.result.isError !== false) ||
            !object(body.result.structuredContent)
        )
            throw invalid();

        const result = body.result.structuredContent;
        const serialized = JSON.stringify(result);
        if (
            [this.options.applicationKey, user.proof].some((secret) =>
                serialized.includes(JSON.stringify(secret).slice(1, -1)),
            )
        )
            throw invalid();
        return result;
    }
}
