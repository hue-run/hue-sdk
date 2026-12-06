"""Where a request to a link a Hue answer named may connect. Mirrors the TypeScript SDK's
``signed-url.ts``."""

from __future__ import annotations

import ipaddress
import socket
from typing import Any, Literal
from urllib.parse import urlsplit, urlunsplit

import requests
from requests.adapters import HTTPAdapter
from requests.utils import get_environ_proxies, select_proxy

ORIGIN: Literal["origin"] = "origin"
"""``link_target``'s answer for a link on the configured Hue origin."""

_NAT64 = ipaddress.ip_network("64:ff9b::/96")
_DEFAULT_PORTS = {"http": 80, "https": 443}


def is_internal_address(address: str) -> bool:
    """Whether an address is this machine, a private network, link-local (cloud metadata),
    shared, multicast or reserved: anything but a public address. An IPv4-mapped IPv6 address is
    checked as its IPv4 address."""
    ip = ipaddress.ip_address(address.split("%", 1)[0])
    if isinstance(ip, ipaddress.IPv6Address):
        if ip.ipv4_mapped is not None:
            ip = ip.ipv4_mapped
        elif ip in _NAT64:
            return True
    return not ip.is_global or ip.is_multicast


def resolve_host(hostname: str) -> list[str]:
    """Every address ``hostname`` resolves to, in the resolver's order; an IP literal is itself."""
    host = hostname.strip("[]")
    try:
        return [str(ipaddress.ip_address(host))]
    except ValueError:
        pass
    infos = socket.getaddrinfo(host, None, type=socket.SOCK_STREAM)
    return list(dict.fromkeys(str(info[4][0]) for info in infos))


def same_origin(url: str, origin: str) -> bool:
    """Whether ``url`` is on ``origin``: the same scheme, host and port. Raises ``ValueError``
    for an invalid port."""
    first, second = urlsplit(url), urlsplit(origin)
    return (first.scheme, first.hostname, first.port or _DEFAULT_PORTS.get(first.scheme)) == (
        second.scheme,
        second.hostname,
        second.port or _DEFAULT_PORTS.get(second.scheme),
    )


def link_target(url: str, origin: str) -> Literal["origin"] | list[str] | None:
    """How a request to ``url``, a link a Hue answer named, may connect: ``ORIGIN`` for the
    configured Hue ``origin``, reached as every other request to it is; for another host, only
    over HTTPS and only when every address its name resolves to is public, answered as those
    addresses, the only ones the request may connect to (``pinned``). A hostile or compromised
    answer can then neither reach this machine or its private network nor move the connection
    with a second DNS answer. ``None`` when the link may not be used; ``OSError``, as a network
    failure, when its host does not resolve."""
    try:
        parts = urlsplit(url)
        if parts.username is not None or parts.password is not None or not parts.hostname:
            return None
        if same_origin(url, origin):
            return ORIGIN
    except ValueError:
        return None
    if parts.scheme != "https":
        return None
    try:
        addresses = resolve_host(parts.hostname)
    except UnicodeError:
        return None
    if not addresses or any(is_internal_address(address) for address in addresses):
        return None
    return addresses


class _NamedTls(HTTPAdapter):
    """Connects to the address the URL names while TLS sends and verifies ``hostname``."""

    def __init__(self, hostname: str) -> None:
        self._tls: dict[str, Any] = {"server_hostname": hostname, "assert_hostname": hostname}
        super().__init__()

    def init_poolmanager(
        self, connections: int, maxsize: int, block: bool = False, **pool_kwargs: Any
    ) -> None:
        super().init_poolmanager(connections, maxsize, block, **pool_kwargs, **self._tls)

    def proxy_manager_for(self, proxy: str, **kwargs: Any) -> Any:
        return super().proxy_manager_for(proxy, **kwargs, **self._tls)


def pinned(
    session: requests.Session, url: str, address: str
) -> tuple[str, dict[str, str], dict[str, Any]]:
    """What to send on ``session`` so a request to ``url`` connects to ``address`` and nowhere
    else: the URL naming that address, the ``Host`` header naming the URL's own, and the proxies
    the environment chose for the URL's own name (``None`` keeps requests from choosing again
    for the address)."""
    parts = urlsplit(url)
    host = f"[{address}]" if ":" in address else address
    netloc = f"{host}:{parts.port}" if parts.port else host
    if parts.scheme == "https":
        session.mount(f"https://{netloc}", _NamedTls(parts.hostname or ""))
    proxies: dict[str, Any] = {"all": None, "http": None, "https": None}
    if session.trust_env:
        proxies[parts.scheme] = select_proxy(url, get_environ_proxies(url))
    return urlunsplit(parts._replace(netloc=netloc)), {"Host": parts.netloc}, proxies
