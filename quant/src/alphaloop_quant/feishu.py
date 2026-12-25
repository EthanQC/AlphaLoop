"""Push a card to a Feishu custom-bot webhook. Outbound only: nothing here reads from Feishu.

The webhook URL is a secret (anyone holding it can post to the chat). It is read from the environment,
never logged, and never included in an error message.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from urllib.parse import urlsplit

_ALLOWED_HOSTS = {"open.feishu.cn", "open.larksuite.com"}
_HOOK_PATH = "/open-apis/bot/v2/hook/"


class FeishuError(RuntimeError):
    """The webhook is misconfigured or Feishu rejected the message."""


def sign(timestamp: int, secret: str) -> str:
    """Signature for a bot with "signature verification" on: HMAC-SHA256 keyed by "<timestamp>\\n<secret>"."""
    key = f"{timestamp}\n{secret}".encode()
    return base64.b64encode(hmac.new(key, b"", hashlib.sha256).digest()).decode()


def _check_url(webhook_url: str) -> None:
    parts = urlsplit(webhook_url)
    if (
        parts.scheme != "https"
        or parts.hostname not in _ALLOWED_HOSTS
        or not parts.path.startswith(_HOOK_PATH)
    ):
        raise FeishuError(
            "FEISHU_WEBHOOK_URL is not a Feishu custom-bot webhook "
            "(expected https://open.feishu.cn/open-apis/bot/v2/hook/<id>)"
        )


def send(
    payload: dict,
    webhook_url: str,
    secret: str | None = None,
    *,
    timestamp: int | None = None,
    post: Callable[[urllib.request.Request, float], bytes] | None = None,
    timeout: float = 20.0,
) -> None:
    _check_url(webhook_url)
    body = dict(payload)
    if secret:
        stamp = int(time.time()) if timestamp is None else timestamp
        body["timestamp"] = str(stamp)
        body["sign"] = sign(stamp, secret)
    request = urllib.request.Request(
        webhook_url,
        data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
        headers={"Content-Type": "application/json; charset=utf-8"},
        method="POST",
    )
    try:
        raw = post(request, timeout) if post else _post(request, timeout)
    except urllib.error.HTTPError as exc:
        raise FeishuError(f"Feishu answered HTTP {exc.code}") from None
    except OSError as exc:
        raise FeishuError(f"could not reach Feishu: {type(exc).__name__}") from None
    try:
        answer = json.loads(raw)
    except json.JSONDecodeError:
        raise FeishuError("Feishu returned something that is not JSON") from None
    code = answer.get("code", answer.get("StatusCode"))
    if code != 0:
        raise FeishuError(
            f"Feishu rejected the card: code {code}, {answer.get('msg') or answer.get('StatusMessage')}"
        )


def _post(request: urllib.request.Request, timeout: float) -> bytes:
    with urllib.request.urlopen(request, timeout=timeout) as response:  # noqa: S310 (host checked above)
        return response.read()
