import { expect, it } from "vitest";
import { IppClient, paymentRequiredResponse } from "../index";
import { checkout, session, sessionUrl, token, withExtensions } from "../testing/fixtures";
it("continues a merchant 402 through the same neutral session entry without an implicit payment", async () => {
    let calls = 0;
    const response = paymentRequiredResponse(session(), checkout());
    const client = await IppClient.fromPaymentRequired(response, {
        fetch: async (url, init) => {
            calls++;
            expect(String(url)).toBe(sessionUrl);
            expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token}`);
            return new Response(JSON.stringify(session()), {
                headers: { "content-type": "application/json" },
            });
        },
    });
    expect(calls).toBe(0);
    expect((await client.readSession()).sessionId).toBe("ses_test");
    expect(calls).toBe(1);
});
it("rejects conflicting 402 entry links", async () => {
    const response = paymentRequiredResponse(session(), checkout());
    response.headers.append("Link", `<https://evil.example/read>; rel="ipp-session"`);
    await expect(IppClient.fromPaymentRequired(response)).rejects.toThrow();
});
it("ignores changing extensions but freezes the merchant return URL across 402 and reads", async () => {
    const returnUrl = "http://merchant.example/orders/1";
    const prepared = { ...session(), returnUrl };
    const generated = paymentRequiredResponse(prepared, checkout());
    expect(await generated.json()).toEqual(prepared);
    const response = new Response(JSON.stringify(withExtensions(prepared)), {
        status: 402,
        headers: generated.headers,
    });
    const reads = [
        withExtensions(prepared, 2),
        prepared,
        { ...prepared, returnUrl: "merchant-app://orders/1" },
    ];
    const client = await IppClient.fromPaymentRequired(response, {
        fetch: async () =>
            new Response(JSON.stringify(reads.shift()), {
                headers: { "content-type": "application/json" },
            }),
    });
    await expect(client.readSession()).resolves.toStrictEqual(prepared);
    await expect(client.readSession()).resolves.toStrictEqual(prepared);
    await expect(client.readSession()).rejects.toMatchObject({ code: "invalid_message" });
});
it.each([token, `%45${token.slice(1)}`])(
    "rejects the session bearer in a return URL in raw or percent-encoded form %#",
    async (secret) => {
        const payload = { ...session(), returnUrl: `http://merchant.example/%FF#${secret}` };
        expect(() => paymentRequiredResponse(payload, checkout())).toThrow();

        const { headers } = paymentRequiredResponse(session(), checkout());
        const response = new Response(JSON.stringify(payload), { status: 402, headers });
        await expect(IppClient.fromPaymentRequired(response)).rejects.toThrow();

        const client = IppClient.fromCheckout(checkout(), {
            fetch: async () =>
                new Response(JSON.stringify(payload), {
                    headers: { "content-type": "application/json" },
                }),
        });
        await expect(client.readSession()).rejects.toThrow();
    }
);
