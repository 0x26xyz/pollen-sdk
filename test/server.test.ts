import { afterEach, describe, expect, it, vi } from "vitest";
import { PollenApplication } from "../src/server.js";

const applicationKey = "fixture-application-key-with-private-length";
const user = {
    subject: "person-1",
    proof: "fixture-user-proof",
    signal: new AbortController().signal,
};
const options = {
    endpoint: "https://pollen.example/",
    sourceId: "registered-app",
    applicationKey,
    identityIssuer: "https://application.example/auth",
};
const envelope = (value: unknown) => ({
    source_id: options.sourceId,
    identity: { issuer: options.identityIssuer, subject: user.subject },
    result: { isError: false, structuredContent: value },
});
afterEach(() => vi.unstubAllGlobals());

describe("registered application client", () => {
    it("sends credentials as headers and binds the result to the current user", async () => {
        const request = vi.fn(async (_url, init) => {
            expect(new Headers(init.headers).get("authorization")).toBe("Bearer " + applicationKey);
            expect(new Headers(init.headers).get("pollen-user-authorization")).toBe("Bearer " + user.proof);
            expect(JSON.parse(init.body)).toEqual({
                tool_name: "list_inputs",
                arguments: {},
            });
            expect(init.redirect).toBe("error");
            return Response.json(envelope({ connections: [] }));
        });
        const client = new PollenApplication({
            ...options,
            fetch: request as typeof fetch,
        });
        expect(await client.callTool(user, "list_inputs", {})).toEqual({
            connections: [],
        });
    });
    it("rejects a result for a different user", async () => {
        const body = envelope({ memories: [] });
        body.identity.subject = "other-person";
        const client = new PollenApplication({
            ...options,
            fetch: vi.fn(async () => Response.json(body)),
        });
        await expect(client.callTool(user, "list_space_memories", {})).rejects.toMatchObject({
            code: "invalid_response",
        });
    });
    it("keeps connection and missing-record states distinct", async () => {
        const request = vi
            .fn()
            .mockResolvedValueOnce(Response.json({ error: "connection_required" }, { status: 403 }))
            .mockResolvedValueOnce(Response.json({ error: "missing" }, { status: 404 }));
        const client = new PollenApplication({ ...options, fetch: request });
        await expect(client.callTool(user, "list_inputs", {})).rejects.toMatchObject({ code: "connection_required" });
        await expect(
            client.callTool(user, "read_memory", {
                space_id: "personal",
                memory_id: "context",
            }),
        ).rejects.toMatchObject({ code: "record_not_found" });
    });
    it("rejects an echoed credential before returning the result", async () => {
        const client = new PollenApplication({
            ...options,
            fetch: vi.fn(async () => Response.json(envelope({ text: user.proof }))),
        });
        await expect(client.callTool(user, "read_memory", {})).rejects.toMatchObject({ code: "invalid_response" });
    });
});

describe("watch signals", () => {
    const signals = [
        { subject: "person-1", tool_name: "read_readings", scope: { site: "north", line: [1, 2] } },
        { subject: "person-2", tool_name: "read_readings" },
    ];
    it("sends the application credential without a user proof and checks the receipt", async () => {
        const request = vi.fn(async (url, init) => {
            expect(String(url)).toBe("https://pollen.example/app-sources/registered-app/watch-signals");
            const headers = new Headers(init.headers);
            expect(headers.get("authorization")).toBe("Bearer " + applicationKey);
            expect(headers.get("pollen-user-authorization")).toBeNull();
            expect(JSON.parse(init.body)).toEqual({ signals });
            expect(init.redirect).toBe("error");
            return Response.json({ accepted: 2, matched: 3, queued: 1 }, { status: 202 });
        });
        const client = new PollenApplication({ ...options, fetch: request as typeof fetch });
        expect(await client.sendWatchSignals(signals)).toEqual({ accepted: 2, matched: 3, queued: 1 });
    });
    it("rejects a refusal or a receipt that does not match the request", async () => {
        for (const [response, code] of [
            [Response.json({ error: "watch_signal_auth" }, { status: 401 }), "unavailable"],
            [Response.json({ accepted: 2, matched: 3, queued: 1 }, { status: 200 }), "unavailable"],
            [Response.json({ accepted: 1, matched: 0, queued: 0 }, { status: 202 }), "invalid_response"],
            [Response.json({ accepted: 2, matched: 1, queued: 2 }, { status: 202 }), "invalid_response"],
            [new Response("x".repeat(5000), { status: 202 }), "invalid_response"],
        ] as const) {
            const client = new PollenApplication({ ...options, fetch: vi.fn(async () => response) });
            await expect(client.sendWatchSignals(signals)).rejects.toMatchObject({ code });
        }
        const failing = new PollenApplication({
            ...options,
            fetch: vi.fn(async () => {
                throw new Error("network");
            }),
        });
        await expect(failing.sendWatchSignals(signals)).rejects.toMatchObject({ code: "unavailable" });
    });
    it("checks the Pollen limits before a request", async () => {
        const request = vi.fn();
        const client = new PollenApplication({ ...options, fetch: request });
        const many = Array.from({ length: 101 }, () => signals[1]!);
        for (const value of [
            [],
            many,
            [{ subject: "has space", tool_name: "read_readings" }],
            [{ subject: "person-1", tool_name: "bad/tool" }],
            [{ subject: "person-1", tool_name: "read_readings", scope: { site: { nested: true } } }],
            [{ subject: "person-1", tool_name: "read_readings", scope: { site: [] } }],
            [{ subject: "person-1", tool_name: "read_readings", extra: 1 }],
        ])
            await expect(client.sendWatchSignals(value as never)).rejects.toThrow();
        expect(request).not.toHaveBeenCalled();
    });
});
