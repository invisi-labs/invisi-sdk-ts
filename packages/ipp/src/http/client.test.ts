import { expect, it, vi } from "vitest";
import {
    IppClient,
    IppError,
    parsePaymentRequest,
    parsePaymentSession,
    paymentRequiredResponse,
    type Credential,
    type Mode,
} from "../index";
import {
    checkout,
    creditFields,
    hash,
    initialPaymentReceipt,
    origin,
    receipt,
    request,
    session,
    sessionUrl,
    terms,
    token,
    withExtensions,
} from "../testing/fixtures";

const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(value), {
        status,
        headers: { "content-type": "application/json", ...headers },
    });
function transport(responses: Response[]) {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetcher: typeof fetch = async (input, init = {}) => {
        calls.push({ url: String(input), init });
        const response = responses.shift();
        if (!response) throw Error("Unexpected fetch");
        return response;
    };
    return { calls, fetcher };
}
it("reads, confirms and resumes a selected request via server links without changing its deadline", async () => {
    const h = transport([
        json(session()),
        json(request(), 201, { Location: `${origin}/not/a/fixed/path` }),
        json(request()),
    ]);
    const client = IppClient.fromCheckout(checkout(), { fetch: h.fetcher });
    await client.readSession();
    const req = await client.confirm("base_usdc", "confirm-one");
    expect(req.expiresAt).toBe("2026-11-17T08:20:00Z");
    expect((await client.readRequest()).requestId).toBe("req_test");
    expect(h.calls.map((c) => c.url)).toEqual([
        sessionUrl,
        `${origin}/custom/confirm`,
        `${origin}/not/a/fixed/path`,
    ]);
    expect(h.calls[1]!.init.body).toBe('{"optionId":"base_usdc"}');
    for (const { init } of h.calls) {
        expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${token}`);
        expect(init.redirect).toBe("error");
        expect(init.credentials).toBe("omit");
    }
    expect(JSON.stringify(client)).not.toContain(token);
});
it("treats null and omitted session descriptions equivalently across reads", async () => {
    const { description: _description, ...omitted } = session();
    const withoutDescription = { ...omitted, description: null };
    const h = transport([json(withoutDescription), json(omitted), json(withoutDescription)]);
    const client = new IppClient({ sessionUrl, token, fetch: h.fetcher });
    for (let i = 0; i < 3; i++) {
        expect(await client.readSession()).toEqual(omitted);
    }
});
it("allows logos to change across 402 and reads while freezing the merchant name", async () => {
    const s = session();
    const first = { ...s, merchant: { ...s.merchant, logoUrl: "https://cdn.example/one.png" } };
    const next = { ...s, merchant: { ...s.merchant, logoUrl: "https://cdn.example/two.png" } };
    const entry = paymentRequiredResponse(first, checkout());
    expect(await entry.clone().json()).toStrictEqual(first);
    const h = transport([
        json(next),
        json(s),
        json(first),
        json({ ...first, merchant: { ...first.merchant, name: "Other Store" } }),
    ]);
    const client = await IppClient.fromPaymentRequired(entry, { fetch: h.fetcher });
    for (const expected of [next, s, first])
        await expect(client.readSession()).resolves.toStrictEqual(expected);
    await expect(client.readSession()).rejects.toMatchObject({ code: "invalid_message" });
    expect(h.calls.every(({ url }) => url === sessionUrl)).toBe(true);
});

it("drops logos containing known session or credit secrets without blocking recovery", async () => {
    const s = session("credit");
    const active = {
        ...s,
        status: "requires_action",
        activeRequestId: "req_test",
        links: { ...s.links, request: { href: `${origin}/read`, method: "GET" } },
    };
    const withLogo = (secret: string) => ({
        ...active,
        merchant: { ...s.merchant, logoUrl: `https://cdn.example/${secret}.png` },
    });
    const entry = paymentRequiredResponse(withLogo(`%45${token.slice(1)}`), checkout());
    expect(await entry.json()).toStrictEqual(active);
    const recovery = new Response(JSON.stringify(withLogo(hash)), {
        status: 402,
        headers: entry.headers,
    });
    const h = transport([
        json(request("credit")),
        json(withLogo(token)),
        json(withLogo(hash)),
        json(withLogo(`%30${hash.slice(1)}`)),
    ]);
    const client = await IppClient.fromPaymentRequired(recovery, { fetch: h.fetcher });
    await expect(client.readRequest()).resolves.toStrictEqual(request("credit"));
    for (let i = 0; i < 3; i++) await expect(client.readSession()).resolves.toStrictEqual(active);
});

it("rejects cross-origin Location and unsafe links before sending credentials", async () => {
    const h = transport([
        json(session()),
        json(request(), 201, { Location: "https://evil.example/request" }),
    ]);
    const client = new IppClient({ sessionUrl, token, fetch: h.fetcher });
    await client.readSession();
    await expect(client.confirm("base_usdc", "same-key")).rejects.toBeInstanceOf(IppError);
    expect(h.calls).toHaveLength(2);
});
const flows = [
    { mode: "payment", initial: false },
    { mode: "credit", initial: false },
    { mode: "credit", initial: true },
] as const;

function buyerMessages(mode: Mode, initial: boolean) {
    const open = session(mode);
    const r = request(mode);
    if (r.mode === "credit" && initial) {
        const initialPayment = { amount: initialPaymentReceipt.netAmount };
        r.credit.initialPayment = initialPayment;
        Object.assign(open.options[0]!, { credit: { ...terms, initialPayment } });
    }
    return { open, r };
}

it.each(flows)(
    "ignores changing extensions throughout $mode (initial payment: $initial)",
    async ({ mode, initial }) => {
        const { open, r } = buyerMessages(mode, initial);
        const location = `${origin}/from-confirm`;
        const link = { href: `${origin}/from-session`, method: "GET" };
        const active = {
            ...open,
            status: r.status,
            activeRequestId: r.requestId,
            links: { ...open.links, request: link },
        };
        const confirmed = {
            ...active,
            status: "succeeded",
            evidenceStatus: "confirmed",
            receipt: {
                ...receipt(),
                ...(mode === "credit" && creditFields),
                ...(initial && { initialPayment: initialPaymentReceipt }),
            },
        };
        const binding = { ippVersion: 1, sessionId: r.sessionId, requestId: r.requestId } as const;
        const credential: Credential = {
            ...binding,
            type: "credential",
            method: r.method,
            mode,
            proof: {
                type: mode === "payment" ? "note" : "credit_created",
                transactionHash: hash,
                commitment: hash,
                ...(mode === "credit" && {
                    owner: creditFields.owner,
                    grantId: creditFields.grantId,
                }),
            },
        };
        const ack = { ...binding, type: "credential_acknowledgement", status: "accepted" };
        const h = transport([
            json(open),
            json(withExtensions(r), 201, { Location: location }),
            json(withExtensions(r, 2)),
            json(withExtensions(active)),
            json(r),
            json(withExtensions(ack), 202),
            json(withExtensions({ ...active, status: "processing" }, 2)),
            json(withExtensions({ ...confirmed, evidenceStatus: "provisional" }, 3)),
            json(confirmed),
        ]);
        const client = IppClient.fromCheckout(withExtensions(checkout()), { fetch: h.fetcher });
        expect(await client.readSession()).toStrictEqual(open);
        expect(await client.confirm(r.optionId, "one")).toStrictEqual(r);
        expect(await client.readRequest()).toStrictEqual(r);
        expect(await client.readSession()).toStrictEqual(active);
        expect(await client.readRequest()).toStrictEqual(r);
        expect(await client.submitCredential(credential)).toStrictEqual(ack);
        expect(await client.waitForResult({ intervalMs: 1, timeoutMs: 1000 })).toStrictEqual(
            confirmed
        );
        expect(h.calls.map(({ url, init }) => [init.method, url])).toEqual([
            ["GET", sessionUrl],
            ["POST", open.links.confirm.href],
            ["GET", location],
            ["GET", sessionUrl],
            ["GET", link.href],
            ["POST", r.links.credentials.href],
            ["GET", sessionUrl],
            ["GET", sessionUrl],
            ["GET", sessionUrl],
        ]);
        expect(JSON.parse(h.calls[1]!.init.body as string)).toStrictEqual({ optionId: r.optionId });
        expect(JSON.parse(h.calls[5]!.init.body as string)).toStrictEqual(credential);
    }
);

it.each(flows)(
    "rejects changed $mode terms despite extensions (initial payment: $initial)",
    async ({ mode, initial }) => {
        const { open, r } = buyerMessages(mode, initial);
        const changed = structuredClone(r);
        if (changed.mode === "payment") changed.payment.recipient.identity = `0x${"02".repeat(32)}`;
        else if (changed.credit.initialPayment) changed.credit.initialPayment.amount = "6";
        else changed.credit.singleLimit = "1";
        const updated = withExtensions(changed, 2);
        expect(parsePaymentRequest(updated, origin)).toStrictEqual(changed);
        const h = transport([
            json(open),
            json(withExtensions(r), 201, { Location: `${origin}/read` }),
            json(updated),
            json(r),
        ]);
        const client = new IppClient({ sessionUrl, token, fetch: h.fetcher });
        await client.confirm(r.optionId, "one");
        await expect(client.readRequest()).rejects.toMatchObject({ code: "invalid_message" });
        expect(await client.readRequest()).toStrictEqual(r);
    }
);
it("polls only the original session URL and never confirms or submits a payment", async () => {
    const s = {
        ...session(),
        status: "succeeded",
        activeRequestId: "req_test",
        links: { ...session().links, request: { href: `${origin}/read`, method: "GET" } },
        receipt: receipt(),
        evidenceStatus: "confirmed",
    };
    const h = transport([json(session()), json(s)]);
    const client = new IppClient({ sessionUrl, token, fetch: h.fetcher });
    expect((await client.waitForResult({ intervalMs: 1, timeoutMs: 500 })).status).toBe(
        "succeeded"
    );
    expect(h.calls.every((c) => c.url === sessionUrl && c.init.method === "GET")).toBe(true);
});
it("retries extended 429 and 503 errors by GET and preserves the final failure details", async () => {
    const failed = {
        ...session(),
        status: "failed",
        failureReason: "expired",
        exceptionSummary: { count: 1, unresolvedCount: 1 },
    };
    const busy = {
        ippVersion: 1,
        type: "error",
        error: { code: "busy", message: "Try again", retryable: true },
    };
    const h = transport([
        json(withExtensions(busy), 429, { "Retry-After": "0" }),
        json(withExtensions(busy, 2), 503, { "Retry-After": "0" }),
        json(withExtensions(failed)),
    ]);
    const client = new IppClient({ sessionUrl, token, fetch: h.fetcher });
    expect(await client.waitForResult({ intervalMs: 2000, timeoutMs: 1000 })).toStrictEqual(failed);
    expect(h.calls).toHaveLength(3);
    expect(h.calls.every(({ url, init }) => url === sessionUrl && init.method === "GET")).toBe(
        true
    );
});
it("handles server errors without exposing server text, tokens or private request bodies", async () => {
    const body = {
        ippVersion: 1,
        type: "error",
        extra: token,
        error: { code: "unauthorized", message: token, retryable: false, extra: token },
    };
    const h = transport([
        json(body, 401),
        json({ ...body, error: { ...body.error, code: "busy", retryable: true } }, 503),
        json({ ...body, error: { ...body.error, retryable: "false" } }, 401),
    ]);
    const client = new IppClient({ sessionUrl, token, fetch: h.fetcher });
    try {
        await client.readSession();
        throw Error("Expected failure");
    } catch (error) {
        expect(error).toBeInstanceOf(IppError);
        expect(error).toMatchObject({ code: "unauthorized", status: 401, retryable: false });
        expect(String(error)).not.toContain(token);
        expect(JSON.stringify(error)).not.toContain(token);
    }
    await expect(client.readSession()).rejects.toMatchObject({
        code: "busy",
        status: 503,
        retryable: true,
    });
    await expect(client.readSession()).rejects.toMatchObject({ code: "invalid_message" });
});
it("requires explicit bounded waiting and supports abort", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetcher = vi.fn();
    const client = new IppClient({ sessionUrl, token, fetch: fetcher });
    await expect(client.waitForResult({ signal: controller.signal })).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
    await expect(client.waitForResult({ timeoutMs: 0 })).rejects.toThrow();
});
it("submits optional hints with the correct request binding but never calls settle", async () => {
    const ack = {
        ippVersion: 1,
        type: "credential_acknowledgement",
        sessionId: "ses_test",
        requestId: "req_test",
        status: "accepted",
    };
    const h = transport([
        json(session()),
        json(request(), 201, { Location: `${origin}/read` }),
        json({ ...ack, extra: {} }, 202),
        json({ ...ack, extra: {}, requestId: "wrong" }, 202),
    ]);
    const client = new IppClient({ sessionUrl, token, fetch: h.fetcher });
    await client.readSession();
    await client.confirm("base_usdc", "one");
    const credential = {
        ippVersion: 1,
        type: "credential",
        mode: "payment",
        method: "invisi",
        sessionId: "ses_test",
        requestId: "req_test",
        proof: { type: "note", transactionHash: hash, commitment: hash },
    } as const;
    await expect(client.submitCredential(credential)).resolves.toStrictEqual(ack);
    expect(h.calls[2]!.url).toBe(`${origin}/custom/hints`);
    await expect(client.submitCredential(credential)).rejects.toMatchObject({
        code: "invalid_message",
    });
});
it("rejects request or session transitions that rewrite terminal success", async () => {
    const s = {
        ...session(),
        status: "succeeded",
        activeRequestId: "req_test",
        receipt: receipt(),
        evidenceStatus: "confirmed",
        links: { ...session().links, request: { href: `${origin}/read`, method: "GET" } },
    };
    const h = transport([json(s), json(session())]);
    const client = new IppClient({ sessionUrl, token, fetch: h.fetcher });
    await client.readSession();
    await expect(client.readSession()).rejects.toThrow();
    expect(parsePaymentSession(s, origin).status).toBe("succeeded");
});

function succeededSession(evidenceStatus: string) {
    const open = session();
    return {
        ...open,
        status: "succeeded",
        activeRequestId: "req_test",
        links: { ...open.links, request: { href: `${origin}/read`, method: "GET" } },
        receipt: receipt(),
        evidenceStatus,
    };
}

it("requires a valid receipt for provisional payment and credit evidence", () => {
    const provisional = succeededSession("provisional");
    expect(parsePaymentSession(provisional, origin).evidenceStatus).toBe("provisional");
    expect(() => parsePaymentSession({ ...provisional, receipt: null }, origin)).toThrow();
    expect(() => parsePaymentSession({ ...provisional, status: "processing" }, origin)).toThrow();
    const credit = {
        ...provisional,
        mode: "credit",
        options: session("credit").options,
        receipt: { ...receipt(), ...creditFields },
    };
    expect(parsePaymentSession({ ...credit, evidenceStatus: "confirmed" }, origin).mode).toBe(
        "credit"
    );
    expect(parsePaymentSession(credit, origin).evidenceStatus).toBe("provisional");
});

it.each(["reconciling", "disputed"])("waits past %s evidence until confirmed", async (evidence) => {
    const confirmed = succeededSession("confirmed");
    const h = transport([json(succeededSession(evidence)), json(confirmed)]);
    const client = new IppClient({ sessionUrl, token, fetch: h.fetcher });
    expect(await client.waitForResult({ intervalMs: 1, timeoutMs: 500 })).toEqual(confirmed);
    expect(h.calls).toHaveLength(2);
});
