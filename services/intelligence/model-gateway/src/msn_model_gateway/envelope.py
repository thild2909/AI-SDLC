"""Envelope encryption for provider API keys — the SAME scheme as the platform admin module
(services/control-plane/platform/src/admin/crypto.ts `seal`/`open`), so either side can open the other's envelopes
given the same key-encryption key:

  * a fresh 256-bit data key (DEK) encrypts the secret with AES-256-GCM (96-bit IV, 128-bit tag);
  * the DEK is wrapped by the key-encryption key (KEK) with AES-256-GCM;
  * both layers use the AAD `msn-admin|<tenant>|<purpose>` (purpose here: `model-provider:<provider_id>`), so an
    envelope copied to another tenant or provider does not decrypt;
  * JSON form `{v:1, alg:"A256GCM+A256GCMKW", kid, wrappedDek, dekIv, dekTag, iv, tag, ct}` (base64url, no padding).

KEK from env: `MSN_MODEL_GATEWAY_KEK` (base64, 32 bytes; falls back to `MSN_ADMIN_KEK`), id `…_KEK_ID` (default
`kek-1`), decrypt-only previous keys `…_KEK_PREVIOUS=kid:base64,…` for rotation. Without a KEK, local/dev/test use the
same fixed development key as the platform (`sha256("msn-aisdlc/dev-only-admin-kek/v1")`, kid `dev-kek`); other
environments refuse to start.

AES-GCM uses the `cryptography` package when it is installed. It is NOT in the current lockfile, so a pure-Python
AES-256-GCM (verified against NIST SP 800-38D vectors and node:crypto) is the fallback — correct, but not constant-time;
add `cryptography` to this service's dependencies for production (documented deviation).
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import os
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

DEV_KEK = hashlib.sha256(b"msn-aisdlc/dev-only-admin-kek/v1").digest()
ALG = "A256GCM+A256GCMKW"


class EnvelopeError(Exception):
    pass


# ---------------------------------------------------------------- AES-256 (encrypt direction only; GCM needs no decrypt)
_SBOX = bytes.fromhex(
    "637c777bf26b6fc53001672bfed7ab76ca82c97dfa5947f0add4a2af9ca472c0b7fd9326363ff7cc34a5e5f171d8311504c723c31896059a07"
    "1280e2eb27b27509832c1a1b6e5aa0523bd6b329e32f8453d100ed20fcb15b6acbbe394a4c58cfd0efaafb434d338545f9027f503c9fa851a3"
    "408f929d38f5bcb6da2110fff3d2cd0c13ec5f974417c4a77e3d645d197360814fdc222a908846eeb814de5e0bdbe0323a0a4906245cc2d3ac"
    "629195e479e7c8376d8dd54ea96c56f4ea657aae08ba78252e1ca6b4c6e8dd741f4bbd8b8a703eb5664803f60e613557b986c11d9ee1f8981169"
    "d98e949b1e87e9ce5528df8ca1890dbfe6426841992d0fb054bb16")
_RCON = (0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40)


def _xt(a: int) -> int:
    a <<= 1
    return (a ^ 0x1B) & 0xFF if a & 0x100 else a


def _expand(key: bytes) -> list[list[int]]:
    if len(key) != 32:
        raise EnvelopeError("AES-256 needs a 32-byte key")
    w = [list(key[i:i + 4]) for i in range(0, 32, 4)]
    for i in range(8, 60):
        t = list(w[i - 1])
        if i % 8 == 0:
            t = [_SBOX[t[1]] ^ _RCON[i // 8 - 1], _SBOX[t[2]], _SBOX[t[3]], _SBOX[t[0]]]
        elif i % 8 == 4:
            t = [_SBOX[x] for x in t]
        w.append([a ^ b for a, b in zip(w[i - 8], t, strict=True)])
    return [sum(w[r * 4:r * 4 + 4], []) for r in range(15)]


def _encrypt_block(rk: list[list[int]], block: bytes) -> bytes:
    s = [b ^ k for b, k in zip(block, rk[0], strict=True)]
    for r in range(1, 15):
        s = [_SBOX[x] for x in s]
        s = [s[(i + 4 * (i % 4)) % 16] for i in range(16)]  # ShiftRows (column-major state)
        if r != 14:
            m = []
            for c in range(4):
                a = s[4 * c:4 * c + 4]
                t = a[0] ^ a[1] ^ a[2] ^ a[3]
                m += [a[i] ^ t ^ _xt(a[i] ^ a[(i + 1) % 4]) for i in range(4)]
            s = m
        s = [b ^ k for b, k in zip(s, rk[r], strict=True)]
    return bytes(s)


def _gmul(x: int, y: int) -> int:
    r, R = 0, 0xE1 << 120
    for i in range(127, -1, -1):
        if (y >> i) & 1:
            r ^= x
        x = (x >> 1) ^ R if x & 1 else x >> 1
    return r


def _ghash(h: int, aad: bytes, ct: bytes) -> int:
    y = 0

    def blocks(b: bytes) -> list[int]:
        b = b + b"\0" * (-len(b) % 16)
        return [int.from_bytes(b[i:i + 16], "big") for i in range(0, len(b), 16)]

    for blk in [*blocks(aad), *blocks(ct), (len(aad) * 8 << 64) | (len(ct) * 8)]:
        y = _gmul(y ^ blk, h)
    return y


def _ctr(rk: list[list[int]], j0: bytes, data: bytes) -> bytes:
    out = bytearray()
    ctr = int.from_bytes(j0[12:], "big")
    for i in range(0, len(data), 16):
        ctr = (ctr + 1) & 0xFFFFFFFF
        ks = _encrypt_block(rk, j0[:12] + ctr.to_bytes(4, "big"))
        out += bytes(a ^ b for a, b in zip(data[i:i + 16], ks, strict=False))
    return bytes(out)


def _py_gcm(key: bytes, iv: bytes, data: bytes, aad: bytes, decrypt_tag: bytes | None) -> tuple[bytes, bytes]:
    if len(iv) != 12:
        raise EnvelopeError("GCM IV must be 12 bytes")
    rk = _expand(key)
    h = int.from_bytes(_encrypt_block(rk, b"\0" * 16), "big")
    j0 = iv + b"\0\0\0\1"
    if decrypt_tag is None:
        ct = _ctr(rk, j0, data)
        tag = (_ghash(h, aad, ct) ^ int.from_bytes(_encrypt_block(rk, j0), "big")).to_bytes(16, "big")
        return ct, tag
    want = (_ghash(h, aad, data) ^ int.from_bytes(_encrypt_block(rk, j0), "big")).to_bytes(16, "big")
    if not hmac.compare_digest(want, decrypt_tag):
        raise EnvelopeError("authentication failed")
    return _ctr(rk, j0, data), decrypt_tag


def gcm_encrypt(key: bytes, iv: bytes, plain: bytes, aad: bytes) -> tuple[bytes, bytes]:
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM  # type: ignore[import-not-found]
    except ImportError:
        return _py_gcm(key, iv, plain, aad, None)
    out = AESGCM(key).encrypt(iv, plain, aad)
    return out[:-16], out[-16:]


def gcm_decrypt(key: bytes, iv: bytes, ct: bytes, tag: bytes, aad: bytes) -> bytes:
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM  # type: ignore[import-not-found]
    except ImportError:
        return _py_gcm(key, iv, ct, aad, tag)[0]
    try:
        return AESGCM(key).decrypt(iv, ct + tag, aad)  # type: ignore[no-any-return]
    except Exception as e:  # noqa: BLE001
        raise EnvelopeError("authentication failed") from e


# ---------------------------------------------------------------- envelopes
def _b64u(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def _unb64u(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


@dataclass(frozen=True)
class Keyring:
    active_kid: str
    keys: Mapping[str, bytes]


def load_keyring(env: Mapping[str, str] | None = None, msn_env: str = "local") -> Keyring:
    e = os.environ if env is None else env
    raw = e.get("MSN_MODEL_GATEWAY_KEK") or e.get("MSN_ADMIN_KEK")
    kid = e.get("MSN_MODEL_GATEWAY_KEK_ID") or e.get("MSN_ADMIN_KEK_ID") or "kek-1"
    keys: dict[str, bytes] = {}
    if raw:
        k = base64.b64decode(raw)
        if len(k) != 32:
            raise EnvelopeError("MSN_MODEL_GATEWAY_KEK must be base64 of exactly 32 bytes")
        keys[kid] = k
    else:
        if msn_env not in ("local", "dev", "test"):
            raise EnvelopeError("MSN_MODEL_GATEWAY_KEK (or MSN_ADMIN_KEK) is required outside local/dev/test")
        kid = "dev-kek"
        keys[kid] = DEV_KEK
    prev = e.get("MSN_MODEL_GATEWAY_KEK_PREVIOUS") or e.get("MSN_ADMIN_KEK_PREVIOUS") or ""
    for entry in (x.strip() for x in prev.split(",") if x.strip()):
        pk, _, b = entry.partition(":")
        k = base64.b64decode(b)
        if not pk or len(k) != 32:
            raise EnvelopeError("…_KEK_PREVIOUS entries must be kid:base64(32 bytes)")
        keys[pk] = k
    return Keyring(kid, keys)


def _aad(tenant_id: str, purpose: str) -> bytes:
    return f"msn-admin|{tenant_id}|{purpose}".encode()


def seal(ring: Keyring, tenant_id: str, purpose: str, plaintext: str) -> dict[str, Any]:
    kek = ring.keys[ring.active_kid]
    dek = os.urandom(32)
    ad = _aad(tenant_id, purpose)
    div, iv = os.urandom(12), os.urandom(12)
    wct, wtag = gcm_encrypt(kek, div, dek, ad)
    ct, tag = gcm_encrypt(dek, iv, plaintext.encode(), ad)
    return {"v": 1, "alg": ALG, "kid": ring.active_kid, "wrappedDek": _b64u(wct), "dekIv": _b64u(div), "dekTag": _b64u(wtag),
            "iv": _b64u(iv), "tag": _b64u(tag), "ct": _b64u(ct)}


def open_envelope(ring: Keyring, tenant_id: str, purpose: str, env: Mapping[str, Any]) -> str:
    if env.get("v") != 1 or env.get("alg") != ALG:
        raise EnvelopeError("unsupported envelope")
    kek = ring.keys.get(str(env.get("kid")))
    if kek is None:
        raise EnvelopeError(f"no key-encryption key {env.get('kid')} configured")
    ad = _aad(tenant_id, purpose)
    dek = gcm_decrypt(kek, _unb64u(env["dekIv"]), _unb64u(env["wrappedDek"]), _unb64u(env["dekTag"]), ad)
    return gcm_decrypt(dek, _unb64u(env["iv"]), _unb64u(env["ct"]), _unb64u(env["tag"]), ad).decode()


def mask(secret: str) -> str:
    """Write-only keys: only the last 4 characters are ever shown (`…abcd`)."""
    return f"…{secret[-4:]}" if len(secret) >= 8 else "…"
