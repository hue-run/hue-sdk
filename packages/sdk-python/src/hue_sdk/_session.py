"""The HTTP session every Hue request goes through."""

from __future__ import annotations

import ipaddress
from typing import Any
from urllib.parse import urlsplit

import requests


def no_auth(request: Any) -> Any:
    """Leaves a request as it is: no .netrc credentials are added to it."""
    return request


def loopback(hostname: str) -> bool:
    try:
        return ipaddress.ip_address(hostname).is_loopback
    except ValueError:
        return hostname.lower() == "localhost"


class HueSession(requests.Session):
    """A session whose requests carry only the credentials the SDK sets.

    A .netrc entry, a ``default`` one included, would replace the bearer with basic auth, so it
    is never read. Loopback requests, the only ones sent over plain HTTP, never go through a
    proxy. Elsewhere the environment's proxy and CA settings apply: a proxy carries only the TLS
    tunnel.
    """

    def __init__(self) -> None:
        super().__init__()
        self.auth = no_auth

    def merge_environment_settings(
        self, url: str | bytes | None, proxies: Any, stream: Any, verify: Any, cert: Any
    ) -> Any:
        settings = super().merge_environment_settings(url, proxies, stream, verify, cert)
        hostname = urlsplit(url.decode() if isinstance(url, bytes) else url or "").hostname
        if hostname and loopback(hostname):
            settings["proxies"] = {}
        return settings
