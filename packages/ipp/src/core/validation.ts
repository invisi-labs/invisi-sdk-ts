import { IppError, invalid } from "./errors";
import { methodValidation } from "./methods";
import {
    object,
    record,
    text,
    number,
    timestamp,
    apiUrl,
    returnUrl,
    link,
    header,
    mode,
    status,
    bearer,
    assertNoSecret,
    assertReturnUrlNoSecret,
    type ObjectValue,
    type UnknownFieldPolicy,
} from "./values";
import type { Checkout, CheckoutInput, Credential, Option, PaymentSession, Request } from "./types";

function cloneResponse(value: unknown): ObjectValue {
    const raw = record(value);
    try {
        return structuredClone(raw);
    } catch {
        return invalid();
    }
}

function options(
    value: unknown,
    selectedMode: "payment" | "credit",
    unknownFields: UnknownFieldPolicy
): void {
    if (!Array.isArray(value) || value.length === 0 || value.length > 100) return invalid();
    const ids = new Set<string>();
    for (const candidate of value) {
        const option = record(candidate);
        const id = text(option.id);
        if (ids.has(id)) return invalid();
        ids.add(id);
        methodValidation(option.method).option(option, selectedMode, unknownFields);
    }
}
function receipt(value: unknown, selectedMode: "payment" | "credit", options: Option[]): void {
    const methods = new Set(options.map((option) => option.method));
    for (const method of methods) {
        try {
            methodValidation(method).receipt(value, selectedMode);
            return;
        } catch (error) {
            if (!(error instanceof IppError) || error.code !== "invalid_message") throw error;
        }
    }
    return invalid();
}

export function filterMerchantLogo(merchant: ObjectValue, secrets: string[] = []): void {
    if (!Object.hasOwn(merchant, "logoUrl")) return;
    try {
        const url = apiUrl(merchant.logoUrl);
        if (/[?#]/.test(url)) return invalid();
        for (const secret of secrets) assertReturnUrlNoSecret(url, secret);
    } catch (error) {
        if (!(error instanceof IppError) || error.code !== "invalid_message") throw error;
        delete merchant.logoUrl;
    }
}

export function parsePaymentSession(value: unknown, origin?: string): PaymentSession {
    const s = object(
        cloneResponse(value),
        [
            "ippVersion",
            "type",
            "mode",
            "sessionId",
            "status",
            "merchant",
            "options",
            "activeRequestId",
            "createdAt",
            "expiresAt",
            "links",
            "failureReason",
            "receipt",
            "evidenceStatus",
            "exceptionSummary",
        ],
        { optional: ["description", "returnUrl"], unknownFields: "discard" }
    );
    header(s, "payment_session");
    mode(s.mode);
    text(s.sessionId);
    status(s, true);
    const merchant = object(s.merchant, ["name"], {
        optional: ["logoUrl"],
        unknownFields: "discard",
    });
    text(merchant.name);
    filterMerchantLogo(merchant);
    if (s.description !== null && s.description !== undefined) text(s.description);
    if (s.returnUrl !== undefined) returnUrl(s.returnUrl);
    options(s.options, s.mode, "discard");
    if (timestamp(s.expiresAt) <= timestamp(s.createdAt)) return invalid();
    const links = object(s.links, ["confirm", "request"], { unknownFields: "discard" });
    link(links.confirm, "POST", origin);
    if (s.activeRequestId === null) {
        if (links.request !== null || !["open", "failed"].includes(s.status as string))
            return invalid();
    } else {
        text(s.activeRequestId);
        if (s.status === "open") return invalid();
        link(links.request, "GET", origin);
    }
    if (s.status === "succeeded") {
        receipt(s.receipt, s.mode, s.options as Option[]);
        if (
            !["confirmed", "provisional", "reconciling", "disputed"].includes(
                s.evidenceStatus as string
            )
        )
            return invalid();
    } else if (s.receipt !== null || s.evidenceStatus !== null) return invalid();
    const e = object(s.exceptionSummary, ["count", "unresolvedCount"], {
        unknownFields: "discard",
    });
    number(e.count, Number.MAX_SAFE_INTEGER);
    if (number(e.unresolvedCount, Number.MAX_SAFE_INTEGER) > (e.count as number)) return invalid();
    if (s.description === null) delete s.description;
    return s as unknown as PaymentSession;
}

export function parsePaymentRequest(value: unknown, origin?: string): Request {
    const candidate = cloneResponse(value);
    const validator = methodValidation(candidate.method);
    const raw = object(
        candidate,
        [
            "ippVersion",
            "type",
            "mode",
            "method",
            "sessionId",
            "requestId",
            "optionId",
            "status",
            "createdAt",
            "expiresAt",
            "links",
            "failureReason",
        ],
        { optional: validator.requestFields, forbidden: ["action"], unknownFields: "discard" }
    );
    mode(raw.mode);
    header(raw, raw.mode === "payment" ? "payment_request" : "credit_request");
    for (const k of ["sessionId", "requestId", "optionId"]) text(raw[k]);
    status(raw);
    if (timestamp(raw.expiresAt) <= timestamp(raw.createdAt)) return invalid();
    const links = object(raw.links, ["credentials"], {
        forbidden: ["authorizeInitialPayment"],
        unknownFields: "discard",
    });
    link(links.credentials, "POST", origin);
    validator.request(raw);
    return raw as unknown as Request;
}

export function assertRequestMatchesSession(request: Request, session: PaymentSession): void {
    if (
        request.sessionId !== session.sessionId ||
        request.mode !== session.mode ||
        (session.activeRequestId && session.activeRequestId !== request.requestId)
    )
        return invalid();
    const option = session.options.find((o) => o.id === request.optionId);
    if (!option || option.method !== request.method) return invalid();
    methodValidation(request.method).match(request, option);
}

export function parseCheckoutEntry(value: string): { sessionUrl: string; token: string } {
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return invalid();
    }
    if (url.protocol !== "https:" || url.username || url.password || !url.hash) return invalid();
    try {
        decodeURIComponent(url.hash.slice(1));
    } catch {
        return invalid();
    }
    const base = apiUrl(value.slice(0, value.indexOf("#")));
    const params = new URLSearchParams(url.hash.slice(1));
    if (
        [...params.keys()].length !== 2 ||
        params.getAll("sessionUrl").length !== 1 ||
        params.getAll("token").length !== 1
    )
        return invalid();
    const sessionUrl = apiUrl(params.get("sessionUrl"));
    const token = bearer(params.get("token"));
    assertNoSecret(base, token);
    assertNoSecret(sessionUrl, token);
    return { sessionUrl, token };
}

export function parseCheckout(value: unknown): Checkout {
    const c = object(
        cloneResponse(value),
        ["ippVersion", "type", "sessionUrl", "checkoutUrl", "expiresAt"],
        { unknownFields: "discard" }
    );
    header(c, "checkout");
    apiUrl(c.sessionUrl);
    timestamp(c.expiresAt);
    const entry = parseCheckoutEntry(text(c.checkoutUrl));
    if (entry.sessionUrl !== c.sessionUrl) return invalid();
    return c as unknown as Checkout;
}

export function parseCheckoutInput(value: unknown, now?: number): CheckoutInput {
    const c = object(value, ["ippVersion", "mode", "options", "expiresAt"], {
        optional: ["description", "returnUrl"],
    });
    if (c.ippVersion !== 1) return invalid();
    mode(c.mode);
    options(c.options, c.mode, "reject");
    if (c.description !== undefined) text(c.description);
    if (c.returnUrl !== undefined) returnUrl(c.returnUrl);
    const expires = timestamp(c.expiresAt);
    if (now !== undefined && expires <= now) return invalid();
    return structuredClone(c) as unknown as CheckoutInput;
}

export function parseCredential(value: unknown, request?: Request): Credential {
    const c = object(value, [
        "ippVersion",
        "type",
        "mode",
        "method",
        "sessionId",
        "requestId",
        "proof",
    ]);
    header(c, "credential");
    mode(c.mode);
    const validator = methodValidation(c.method);
    text(c.sessionId);
    text(c.requestId);
    validator.credential(c);
    if (
        request &&
        (c.mode !== request.mode ||
            c.sessionId !== request.sessionId ||
            c.requestId !== request.requestId ||
            c.method !== request.method)
    )
        return invalid();
    return structuredClone(c) as unknown as Credential;
}

export function assertReceiptMatchesRequest(
    receipt: NonNullable<PaymentSession["receipt"]>,
    request: Request
): void {
    methodValidation(request.method).matchReceipt(receipt, request);
}
export function assertRequestLinksSafe(request: Request, token: string): void {
    const urls = [request.links.credentials.href];
    for (const url of urls) {
        assertNoSecret(url, token);
        for (const value of methodValidation(request.method).privateValues(request))
            assertNoSecret(url, value);
    }
}
