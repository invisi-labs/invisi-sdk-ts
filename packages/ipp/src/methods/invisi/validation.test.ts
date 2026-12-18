import { expect, it } from "vitest";
import { parsePaymentRequest, parsePaymentSession } from "../../index";
import {
    address,
    creditFields,
    hash,
    initialPaymentReceipt as initialPayment,
    origin,
    receipt,
    request,
    session,
    terms,
} from "../../testing/fixtures";
import { invisiValidation } from "./validation";

it.each(["01", "1e6", "1.0", "-1", "0", (1n << 128n).toString()])(
    "rejects invalid payment amount %s",
    (amount) => {
        const r = request();
        expect(() =>
            parsePaymentRequest({ ...r, payment: { ...r.payment, amount } }, origin)
        ).toThrow();
    }
);

it("validates canonical positive uint128 Credit receipt and credential grant IDs", () => {
    const value = { ...receipt(), ...creditFields };
    expect(() => invisiValidation.receipt(value, "credit")).not.toThrow();
    const proof = {
        type: "credit_created",
        transactionHash: hash,
        commitment: hash,
        owner: address,
        grantId: value.grantId,
    };
    expect(() => invisiValidation.credential({ mode: "credit", proof })).not.toThrow();
    for (const grantId of ["0", "01", "0x1", "1.0", (1n << 128n).toString(), 1]) {
        expect(() => invisiValidation.receipt({ ...value, grantId }, "credit")).toThrow();
        expect(() =>
            invisiValidation.credential({ mode: "credit", proof: { ...proof, grantId } })
        ).toThrow();
    }
    for (const legacy of [{ revocationShard: "1" }, { revocationSlot: 0 }])
        expect(() => invisiValidation.receipt({ ...value, ...legacy }, "credit")).toThrow();
});

it.each(Object.entries({ ...creditFields, initialPayment }))(
    "rejects %s on payment receipts even when null",
    (key, value) => {
        for (const field of [value, null])
            expect(() =>
                invisiValidation.receipt({ ...receipt(), [key]: field }, "payment")
            ).toThrow();
    }
);

it("discards credit receipt extensions but rejects an initial payment recipient", () => {
    const s = session("credit");
    const expected = { ...receipt(), ...creditFields, initialPayment };
    const settled = {
        ...s,
        options: [{ ...s.options[0], credit: { ...terms, initialPayment: { amount: "5" } } }],
        status: "succeeded",
        activeRequestId: "req_test",
        links: { ...s.links, request: { href: `${origin}/read`, method: "GET" } },
        evidenceStatus: "confirmed",
    };
    const extended = {
        ...expected,
        extra: true,
        verificationBlock: { ...expected.verificationBlock, extra: 1 },
        initialPayment: { ...initialPayment, extra: "ignored" },
    };
    expect(parsePaymentSession({ ...settled, receipt: extended }, origin).receipt).toStrictEqual(
        expected
    );
    const invalid = { ...expected, initialPayment: { ...initialPayment, recipient: address } };
    expect(() => parsePaymentSession({ ...settled, receipt: invalid }, origin)).toThrow();
});
