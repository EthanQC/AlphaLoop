"""Push a card to a Feishu custom-bot webhook. Outbound only: nothing here reads from Feishu.

The webhook URL is a secret (anyone holding it can post to the chat). It is read from the environment,
never logged, and never included in an error message.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import http.client
import json
import re
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from urllib.parse import urlsplit

_ALLOWED_HOSTS = {"open.feishu.cn", "open.larksuite.com"}
_HOOK_PATH = re.compile(r"/open-apis/bot/v2/hook/[A-Za-z0-9_-]+")


class FeishuError(RuntimeError):
    """The webhook is misconfigured or Feishu rejected the message."""


def sign(timestamp: int, secret: str) -> str:
    """Signature for a bot with "signature verification" on: HMAC-SHA256 keyed by "<timestamp>\\n<secret>"."""
    key = f"{timestamp}\n{secret}".encode()
    return base64.b64encode(hmac.new(key, b"", hashlib.sha256).digest()).decode()


def _check_url(webhook_url: str) -> None:
    """Accept only a plain custom-bot webhook. The message never repeats the URL: it is a secret."""
    try:
        parts = urlsplit(webhook_url)
        plain = (
            parts.scheme == "https"
            and parts.netloc in _ALLOWED_HOSTS  # netloc, not hostname: no user info, no port
            and _HOOK_PATH.fullmatch(parts.path) is not None
            and not parts.query
            and not parts.fragment
        )
    except ValueError:
        plain = False
    if not plain:
        raise FeishuError(
            "FEISHU_WEBHOOK_URL is not a Feishu custom-bot webhook "
            "(expected exactly https://open.feishu.cn/open-apis/bot/v2/hook/<id>, nothing after the id)"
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
    except (OSError, http.client.HTTPException, ValueError) as exc:
        # Only the type: the text of these errors can contain the URL.
        raise FeishuError(f"could not reach Feishu: {type(exc).__name__}") from None
    try:
        answer = json.loads(raw)
    except ValueError:
        raise FeishuError("Feishu returned something that is not JSON") from None
    if not isinstance(answer, dict):
        raise FeishuError("Feishu returned something that is not a JSON object")
    code = answer.get("code", answer.get("StatusCode"))
    if code != 0:
        raise FeishuError(
            f"Feishu rejected the card: code {code}, {answer.get('msg') or answer.get('StatusMessage')}"
        )


def _post(request: urllib.request.Request, timeout: float) -> bytes:
    with urllib.request.urlopen(request, timeout=timeout) as response:  # noqa: S310 (host checked above)
        return response.read()
