"""What a merchant asks to be paid, what a token has to be, and what an audit record is about."""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

import httpx
import jwt as pyjwt
import pytest
from cryptography.hazmat.primitives.asymmetric import ec

from facet_sdk import (
    AuditVerifierOptions,
    FacetError,
    FacetTerminal,
    PaymentRequiredError,
    VerifierOptions,
    verify_audit_record,
    verify_kya_token,
)
from facet_sdk import verifier

TO = "0x" + "ab" * 20
QUOTE = {"quote_id": "q1", "amount": "250.00", "currency": "USDC", "expires_at": 1}
TERMS = {"amount": "250.00", "currency": "USDC", "chain": "base", "to": TO}


def shop(reserve: Any, settle: Any = None, status: int = 402) -> FacetTerminal:
    """A client of a merchant that quotes QUOTE, and then asks for these terms."""

    def answer(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/quote":
            return httpx.Response(200, json=QUOTE)
        terms = settle if request.url.path == "/v1/settle" else reserve
        return httpx.Response(status, json={"reservation_id": "r1", "x402_required": terms})

    client = httpx.Client(transport=httpx.MockTransport(answer))
    facet = FacetTerminal(get_kya_token=lambda: "kya", client=client)
    facet.request_quote({"listing_id": "l"})
    return facet


@pytest.mark.parametrize("amount", ["250.00", "250", "0250.0"])
def test_the_payment_is_the_one_that_was_quoted(amount: str) -> None:
    with pytest.raises(PaymentRequiredError) as err:
        shop({**TERMS, "amount": amount}).reserve({"quote_id": "q1"})
    assert err.value.required["to"] == TO


@pytest.mark.parametrize(
    ("change", "why"),
    [
        ({"amount": "2500.00"}, "the amount is not the one quoted"),
        ({"chain": "base-sepolia"}, "the chain is not the one quoted"),
        ({"chain": "ethereum"}, "it names no chain"),
        ({"currency": "EUR"}, "it names another currency"),
        ({"amount": 250}, "it names no amount"),
        ({"amount": "9" * 31}, "it names no amount"),
        ({"to": "merchant"}, "it names no address"),
    ],
)
def test_another_payment_is_refused(change: dict[str, Any], why: str) -> None:
    terms = {**TERMS, **change}
    for status in (402, 200):
        with pytest.raises(FacetError, match=why) as err:
            shop(terms, status=status).reserve({"quote_id": "q1"})
        assert not isinstance(err.value, PaymentRequiredError)
    later = shop(TERMS, terms)
    with pytest.raises(PaymentRequiredError):
        later.reserve({"quote_id": "q1"})
    with pytest.raises(FacetError, match=why):
        later.settle({"reservation_id": "r1", "x402_payment": {}})


def test_a_redirect_is_no_answer() -> None:
    away = httpx.MockTransport(
        lambda _: httpx.Response(302, headers={"location": "https://other.example/"})
    )
    facet = FacetTerminal(
        get_kya_token=lambda: "kya", client=httpx.Client(transport=away, follow_redirects=True)
    )
    with pytest.raises(FacetError):
        facet.get_capabilities()


KEY = ec.generate_private_key(ec.SECP256R1())
JWK = {**json.loads(pyjwt.algorithms.ECAlgorithm.to_jwk(KEY.public_key())), "kid": "k"}


def token(headers: dict[str, Any], **claims: Any) -> str:
    now = int(time.time())
    said = {"iss": "https://i.example", "aud": "https://m.example", "iat": now, "exp": now + 60}
    kept = {k: v for k, v in {**said, **claims}.items() if v is not None}
    return pyjwt.encode(kept, KEY, algorithm="ES256", headers={"kid": "k", **headers})


@pytest.mark.parametrize("now", [None, int(time.time())])
def test_a_token_is_a_kya_that_says_when_it_ends(now: int | None) -> None:
    def check(jwt: str) -> Any:
        options = VerifierOptions("https://m.example", jwks={"keys": [JWK]}, current_time=now)
        return verify_kya_token(jwt, options)

    for typ in ("kya+jwt", "KYA+JWT", "application/kya+jwt", "pay+jwt", "kya-pay+jwt"):
        assert check(token({"typ": typ})).verified, typ
    for typ in ("at+jwt", "JWT"):
        result = check(token({"typ": typ}))
        assert not result.verified and "not a Facet KYA" in result.errors[0]
    for left in ("exp", "iat"):
        result = check(token({"typ": "kya+jwt"}, **{left: None}))
        assert not result.verified and left in result.errors[0]


def test_an_issuers_keys_are_not_fetched_for_every_token(monkeypatch: pytest.MonkeyPatch) -> None:
    asked: list[str] = []

    class Client:
        def __init__(self, url: str, **_: Any) -> None:
            self.url = url

        def get_jwk_set(self, refresh: bool = False) -> Any:
            asked.append(self.url)
            return pyjwt.PyJWKSet.from_dict({"keys": [JWK]})

    clock = [1000.0]
    monkeypatch.setattr(verifier.pyjwt, "PyJWKClient", Client)
    monkeypatch.setattr(verifier.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(verifier, "_issuer_keys", type(verifier._issuer_keys)())

    def check(**header: str) -> bool:
        options = VerifierOptions("https://m.example", expected_issuers=["https://i.example"])
        return verify_kya_token(token({"typ": "kya+jwt", **header}), options).verified

    assert [check(), check(), check(kid="other"), check(kid="another")] == [True, True, False, False]
    assert asked == ["https://i.example/.well-known/jwks.json"]
    clock[0] += verifier.ASK_AGAIN_AFTER  # a new key is found soon, and an old one is gone in time
    assert [check(kid="other"), check(kid="other"), len(asked)] == [False, False, 2]
    clock[0] += verifier.KEYS_FOR
    assert [check(), len(asked)] == [True, 3]


def test_a_record_is_compared_with_what_the_reader_knows() -> None:
    vectors = Path(__file__).resolve().parents[3] / "test-vectors" / "audit"
    given = json.loads((vectors / "01-valid-audit.json").read_text())["input"]
    record = given["record"]
    known = {k: record[k] for k in ("merchant", "agent", "txn_id", "amount")}
    assert verify_audit_record(record, AuditVerifierOptions(given["jwks"], known)).verified
    for wrong in (
        {"merchant": "did:facet:somebody-else"},
        {"txn_id": "txn_of_another_purchase"},
        {"chain": "base"},  # this record does not say
        {"agent": None},  # nor does the reader
    ):
        result = verify_audit_record(record, AuditVerifierOptions(given["jwks"], {**known, **wrong}))
        assert not result.verified and "is not the expected one" in result.errors[0]
