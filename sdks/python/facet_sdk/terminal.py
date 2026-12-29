"""Client for the hosted Facet Terminal."""

from __future__ import annotations

import re
from collections import OrderedDict
from dataclasses import dataclass
from decimal import Decimal
from typing import Any, Callable
from urllib.parse import quote

import httpx

from facet_sdk.errors import FacetError, PaymentRequiredError


@dataclass
class SearchOptions:
    q: str
    k: int | None = None
    naics: str | None = None
    geo: str | None = None


MAX_REMEMBERED = 1000


def _amount(value: Any) -> Decimal | None:
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]{1,30}(\.[0-9]{1,30})?", value):
        return None
    return Decimal(value)


def _terms_of(body: Any, quoted: dict[str, Any] | None) -> dict[str, Any] | None:
    """The payment that an answer asks for, checked against the quote when this
    client has it (SPEC.md section 6.1)."""
    terms = body.get("x402_required") if isinstance(body, dict) else None
    if terms is None:
        return None
    if not isinstance(terms, dict):
        terms = {}
    wrong = None
    if _amount(terms.get("amount")) is None:
        wrong = "it names no amount"
    elif terms.get("currency") != "USDC":
        wrong = "it names another currency"
    elif terms.get("chain") not in ("base", "base-sepolia"):
        wrong = "it names no chain"
    elif not re.fullmatch(r"0x[0-9a-fA-F]{40}", str(terms.get("to"))):
        wrong = "it names no address"
    elif quoted is not None:
        if _amount(terms["amount"]) != _amount(quoted.get("amount")):
            wrong = "the amount is not the one quoted"
        elif terms["currency"] != quoted.get("currency"):
            wrong = "the currency is not the one quoted"
        elif terms["chain"] != quoted.get("chain", "base"):
            wrong = "the chain is not the one quoted"
    if wrong:
        raise FacetError(f"the payment asked for is not to be made: {wrong}", 402, body)
    return terms


class FacetTerminal:
    """Client for the hosted Facet Terminal.

    Wraps the six v0.1 endpoints (capabilities, search, quote, reserve,
    settle, audit) with Facet KYA authorization and typed errors.

    It remembers what it was quoted, and refuses a reserve or settle answer that
    asks for another payment. A client that is made anew for each call cannot:
    compare `required` with the quote yourself then.

    Example:
        facet = FacetTerminal(get_kya_token=lambda: os.environ["KYA_TOKEN"])
        result = facet.search_listings(SearchOptions(q="dallas plumbing"))
        listing = result["results"][0]
        quote = facet.request_quote({"listing_id": listing["id"]})
        reservation = facet.reserve({"quote_id": quote["quote_id"]})
        receipt = facet.settle({
            "reservation_id": reservation["reservation_id"],
            "x402_payment": {"tx_hash": "0x...", "chain": "base"},
        })
        audit = facet.get_audit_record(receipt["txn_id"])
    """

    def __init__(
        self,
        get_kya_token: Callable[[], str],
        base_url: str = "https://facet.llc",
        client: httpx.Client | None = None,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.get_kya_token = get_kya_token
        self.client = client if client is not None else httpx.Client(timeout=10.0)
        # What was quoted, by the id of the quote and by that of its reservation.
        self._quoted: OrderedDict[str, dict[str, Any]] = OrderedDict()

    def get_capabilities(self) -> dict[str, Any]:
        return self._send("GET", "/v1/capabilities")

    def search_listings(self, opts: SearchOptions) -> dict[str, Any]:
        params: dict[str, str] = {"q": opts.q}
        if opts.k is not None:
            params["k"] = str(opts.k)
        if opts.naics is not None:
            params["naics"] = opts.naics
        if opts.geo is not None:
            params["geo"] = opts.geo
        return self._send("GET", "/v1/search", params=params)

    def request_quote(self, req: dict[str, Any]) -> dict[str, Any]:
        quoted = self._send("POST", "/v1/quote", json=req)
        self._remember("q", quoted.get("quote_id"), quoted)
        return quoted

    def reserve(self, req: dict[str, Any]) -> dict[str, Any]:
        quoted = self._quoted.get(f"q:{req.get('quote_id')}")
        try:
            reservation = self._send("POST", "/v1/reserve", json=req, quoted=quoted)
        except PaymentRequiredError as err:
            self._remember("r", err.body.get("reservation_id"), quoted)
            raise
        _terms_of(reservation, quoted)
        self._remember("r", reservation.get("reservation_id"), quoted)
        return reservation

    def settle(self, req: dict[str, Any]) -> dict[str, Any]:
        quoted = self._quoted.get(f"r:{req.get('reservation_id')}")
        return self._send("POST", "/v1/settle", json=req, quoted=quoted)

    def _remember(self, kind: str, name: Any, quoted: dict[str, Any] | None) -> None:
        if not name or quoted is None:
            return
        self._quoted[f"{kind}:{name}"] = quoted
        while len(self._quoted) > MAX_REMEMBERED:
            self._quoted.popitem(last=False)

    def get_audit_record(self, txn_id: str) -> dict[str, Any]:
        if not txn_id or not isinstance(txn_id, str):
            raise ValueError("txn_id must be a non-empty string")
        return self._send("GET", f"/v1/audit/{quote(txn_id, safe='')}")

    def _send(
        self,
        method: str,
        path: str,
        params: dict[str, Any] | None = None,
        json: Any = None,
        quoted: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        token = self.get_kya_token()
        headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
        url = f"{self.base_url}{path}"
        # The credential was made for this host, and goes to no other.
        res = self.client.request(
            method, url, headers=headers, params=params, json=json, follow_redirects=False
        )

        body: Any
        if "application/json" in res.headers.get("content-type", ""):
            try:
                body = res.json()
            except Exception:
                body = None
        else:
            body = res.text

        if res.status_code == 402:
            required = _terms_of(body, quoted)
            if required:
                raise PaymentRequiredError(required, body)
            raise FacetError("payment required (no x402 instructions in body)", 402, body)

        if not res.is_success:
            message = (
                body.get("error", {}).get("message")
                if isinstance(body, dict)
                else None
            ) or f"{method} {path} failed: {res.status_code}"
            raise FacetError(message, res.status_code, body)

        return body if isinstance(body, dict) else {"data": body}
