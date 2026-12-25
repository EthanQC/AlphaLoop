from __future__ import annotations

import base64
import hashlib
import hmac
import json
import urllib.error

import pytest

from alphaloop_quant.feishu import FeishuError, send

URL = "https://open.feishu.cn/open-apis/bot/v2/hook/00000000-fake-fake-fake-000000000000"


def capture(answer: bytes = b'{"code":0,"msg":"success"}'):
    seen = []

    def post(request, timeout):
        seen.append(request)
        return answer

    return seen, post


def test_plain_send_posts_the_payload_as_json():
    seen, post = capture()
    send({"msg_type": "interactive", "card": {"x": "卡"}}, URL, post=post)
    assert seen[0].full_url == URL and seen[0].get_method() == "POST"
    assert json.loads(seen[0].data) == {"msg_type": "interactive", "card": {"x": "卡"}}


def test_signed_send_adds_timestamp_and_signature_without_touching_the_payload():
    seen, post = capture()
    payload = {"msg_type": "interactive"}
    send(payload, URL, "s3cret", timestamp=1_800_000_000, post=post)
    body = json.loads(seen[0].data)
    expected = base64.b64encode(hmac.new(b"1800000000\ns3cret", b"", hashlib.sha256).digest()).decode()
    assert body["timestamp"] == "1800000000" and body["sign"] == expected
    assert payload == {"msg_type": "interactive"}


@pytest.mark.parametrize(
    "url",
    [
        "http://open.feishu.cn/open-apis/bot/v2/hook/x",
        "https://example.com/open-apis/bot/v2/hook/x",
        "https://open.feishu.cn/other",
        "",
    ],
)
def test_anything_but_a_feishu_bot_webhook_is_refused_before_sending(url):
    seen, post = capture()
    with pytest.raises(FeishuError):
        send({}, url, post=post)
    assert seen == []


def test_rejections_and_network_errors_raise_without_leaking_the_url():
    _, rejected = capture(b'{"code":19021,"msg":"sign match fail"}')
    with pytest.raises(FeishuError, match="19021") as info:
        send({}, URL, post=rejected)
    assert "hook" not in str(info.value)

    def http_error(request, timeout):
        raise urllib.error.HTTPError(URL, 500, "boom", {}, None)

    def offline(request, timeout):
        raise TimeoutError(URL)

    for post in (http_error, offline, capture(b"<html>")[1]):
        with pytest.raises(FeishuError) as info:
            send({}, URL, post=post)
        assert "hook" not in str(info.value) and info.value.__cause__ is None


@pytest.mark.parametrize("suffix", [" # my bot", "?x=1", "#frag", "/extra"])
def test_a_url_with_anything_after_the_id_is_refused_without_repeating_it(suffix):
    url = "https://open.feishu.cn/open-apis/bot/v2/hook/00000000-fake-fake-fake-000000000000" + suffix
    with pytest.raises(FeishuError) as raised:
        send({"msg_type": "text"}, url, post=lambda request, timeout: b"{}")
    assert "00000000-fake" not in str(raised.value)


def test_user_info_and_ports_are_refused():
    for url in (
        "https://open.feishu.cn@example.com/open-apis/bot/v2/hook/abc",
        "https://open.feishu.cn:8443/open-apis/bot/v2/hook/abc",
    ):
        with pytest.raises(FeishuError):
            send({"msg_type": "text"}, url, post=lambda request, timeout: b"{}")
