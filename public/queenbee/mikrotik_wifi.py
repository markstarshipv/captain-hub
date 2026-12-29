#!/usr/bin/env python3
"""Queen Bee MikroTik WiFi manager.

Talks to the boat's MikroTik router (192.168.33.1) over the RouterOS
API (port 8728), implemented here with nothing but the Python standard
library. The Pi reaches the router over the boat LAN, so changing the
wireless uplink does not cut off this tool's own connection.

Subcommands:

  scan [pattern]  List access points the station radio can hear
                  (SSID, BSSID, frequency, signal), strongest first.
                  A scan takes the station off its current link for a
                  few seconds; the boat's internet pauses meanwhile.
  status          Show the current uplink: SSID, security profile,
                  connected BSSID, signal, DHCP address, and whether
                  the gateway and the internet answer a ping.
  apply           Interactively pick an access point from a scan, set
                  its WPA2 password in a security profile named
                  "marina-uplink", point the station interface at it,
                  and lock the station to that AP's BSSID through the
                  connect list. The new setup is then verified for up
                  to 60 seconds (registered to the chosen BSSID,
                  interface running, DHCP bound, internet ping). If
                  verification fails, the previous configuration is
                  restored automatically.

Passwords (router login and the marina WiFi password) are prompted at
runtime and are never printed, logged, or written to any file.
"""

import argparse
import getpass
import hashlib
import re
import socket
import sys
import time

DEFAULT_HOST = "192.168.33.1"
DEFAULT_PORT = 8728
DEFAULT_USER = "admin"
PROFILE_NAME = "marina-uplink"
SCAN_SECONDS = 5
VERIFY_SECONDS = 60

STATION_MODES = frozenset([
    "station",
    "station-wds",
    "station-bridge",
    "station-pseudobridge",
    "station-pseudobridge-clone",
])

# Attributes copied when a connect-list entry is recorded for rollback
# and re-created afterwards.
CONNECT_LIST_ATTRS = (
    "interface",
    "mac-address",
    "ssid",
    "security-profile-name",
    "signal-strength-range",
    "disabled",
)

# Security-profile attributes recorded for rollback.
PROFILE_ATTRS = (
    "mode",
    "authentication-types",
    "unicast-ciphers",
    "group-ciphers",
    "wpa-pre-shared-key",
    "wpa2-pre-shared-key",
)


class ApiError(Exception):
    """Any RouterOS API level failure."""


class ApiTrap(ApiError):
    """The router answered !trap (for example, bad credentials)."""

    def __init__(self, message, attrs=None):
        super().__init__(message)
        self.attrs = attrs or {}


class ApiFatal(ApiError):
    """The router answered !fatal and closed the connection."""


class UserError(Exception):
    """A plain-language problem to show the user, no traceback."""


# ---------------------------------------------------------------------------
# RouterOS API wire protocol: length-encoded words, sentences end with a
# zero-length word.
# ---------------------------------------------------------------------------

def encode_length(length):
    if length < 0x80:
        return bytes([length])
    if length < 0x4000:
        return bytes([((length >> 8) & 0xFF) | 0x80, length & 0xFF])
    if length < 0x200000:
        return bytes([
            ((length >> 16) & 0xFF) | 0xC0,
            (length >> 8) & 0xFF,
            length & 0xFF,
        ])
    if length < 0x10000000:
        return bytes([
            ((length >> 24) & 0xFF) | 0xE0,
            (length >> 16) & 0xFF,
            (length >> 8) & 0xFF,
            length & 0xFF,
        ])
    return b"\xf0" + length.to_bytes(4, "big")


def encode_word(word):
    data = word.encode("utf-8") if isinstance(word, str) else bytes(word)
    return encode_length(len(data)) + data


def legacy_response(password, challenge_hex):
    """Legacy (pre-6.43) login response for an MD5 challenge."""
    challenge = bytes.fromhex(challenge_hex)
    digest = hashlib.md5(
        b"\x00" + password.encode("utf-8") + challenge
    ).hexdigest()
    return "00" + digest


def _parse_sentence(words):
    tag = words[0] if words else "!empty"
    attrs = {}
    for word in words[1:]:
        if word.startswith("="):
            body = word[1:]
            if "=" in body:
                key, value = body.split("=", 1)
            else:
                key, value = body, ""
            attrs[key] = value
    return tag, attrs


class Api:
    """A minimal RouterOS API client over a TCP socket."""

    def __init__(self, host=DEFAULT_HOST, port=DEFAULT_PORT, timeout=20,
                 debug=False):
        self.host = host
        self.port = port
        self.timeout = timeout
        self.debug = debug
        self.sock = None

    # -- connection ----------------------------------------------------

    def connect(self):
        try:
            self.sock = socket.create_connection(
                (self.host, self.port), timeout=self.timeout)
        except ConnectionRefusedError:
            raise UserError(
                "The router at %s:%d refused the API connection. "
                "Check the Pi is on the boat network and the RouterOS "
                "API service (port 8728) is enabled on the MikroTik."
                % (self.host, self.port))
        except socket.timeout:
            raise UserError(
                "Timed out reaching the router at %s:%d. Check the Pi "
                "is on the boat network." % (self.host, self.port))
        except OSError as exc:
            raise UserError(
                "Could not reach the router at %s:%d (%s)."
                % (self.host, self.port, exc.strerror or exc))
        self.sock.settimeout(self.timeout)
        return self

    def close(self):
        if self.sock is not None:
            try:
                self.sock.close()
            finally:
                self.sock = None

    # -- word / sentence IO ---------------------------------------------

    def _send_sentence(self, words):
        if self.debug:
            print(">>> " + " ".join(
                w if not w.startswith("=wpa") else "=wpa...=<hidden>"
                for w in words), file=sys.stderr)
        payload = b"".join(encode_word(w) for w in words) + b"\x00"
        self.sock.sendall(payload)

    def _recv_exact(self, count):
        chunks = []
        remaining = count
        while remaining > 0:
            chunk = self.sock.recv(remaining)
            if not chunk:
                raise ApiError("The router closed the connection.")
            chunks.append(chunk)
            remaining -= len(chunk)
        return b"".join(chunks)

    def _read_word(self):
        first = self._recv_exact(1)[0]
        if first & 0x80 == 0:
            length = first
        elif first & 0xC0 == 0x80:
            length = ((first & 0x3F) << 8) | self._recv_exact(1)[0]
        elif first & 0xE0 == 0xC0:
            rest = self._recv_exact(2)
            length = ((first & 0x1F) << 16) | (rest[0] << 8) | rest[1]
        elif first & 0xF0 == 0xE0:
            rest = self._recv_exact(3)
            length = ((first & 0x0F) << 24) | (rest[0] << 16) \
                | (rest[1] << 8) | rest[2]
        elif first == 0xF0:
            length = int.from_bytes(self._recv_exact(4), "big")
        else:
            raise ApiError("Bad length byte from router: 0x%02x" % first)
        if length == 0:
            return ""
        return self._recv_exact(length).decode("utf-8", "replace")

    def _read_sentence(self):
        words = []
        while True:
            word = self._read_word()
            if word == "":
                break
            words.append(word)
        tag, attrs = _parse_sentence(words)
        if self.debug:
            print("<<< " + tag + " " + repr(attrs), file=sys.stderr)
        return tag, attrs

    # -- login -----------------------------------------------------------

    def login(self, username, password):
        """Log in, supporting both the current (6.43+) login and the
        legacy MD5 challenge-response login for older RouterOS."""
        self._send_sentence([
            "/login",
            "=name=" + username,
            "=password=" + password,
        ])
        tag, attrs = self._read_sentence()
        if tag == "!trap":
            raise ApiTrap(attrs.get("message")
                          or "invalid user name or password", attrs)
        if tag == "!fatal":
            raise ApiFatal(attrs.get("message")
                           or "router closed the connection", attrs)
        if tag != "!done":
            raise ApiError("Unexpected login reply from router: " + tag)
        challenge = attrs.get("ret")
        if challenge:
            # Legacy RouterOS: answer the MD5 challenge.
            self._send_sentence([
                "/login",
                "=name=" + username,
                "=response=" + legacy_response(password, challenge),
            ])
            tag, attrs = self._read_sentence()
            if tag == "!trap":
                raise ApiTrap(attrs.get("message")
                              or "invalid user name or password", attrs)
            if tag != "!done":
                raise ApiError(
                    "Unexpected login reply from router: " + tag)
        return self

    # -- commands ---------------------------------------------------------

    def talk(self, words, timeout=None):
        """Run one command sentence; return (rows, done_attrs).

        rows is the list of attribute dicts from !re replies."""
        if timeout is not None:
            self.sock.settimeout(timeout)
        try:
            self._send_sentence(words)
            rows = []
            while True:
                tag, attrs = self._read_sentence()
                if tag == "!re":
                    rows.append(attrs)
                elif tag == "!done":
                    return rows, attrs
                elif tag == "!trap":
                    raise ApiTrap(attrs.get("message")
                                  or "the router returned an error", attrs)
                elif tag == "!fatal":
                    raise ApiFatal(attrs.get("message")
                                   or "router closed the connection", attrs)
                else:
                    raise ApiError(
                        "Unexpected reply from router: " + tag)
        finally:
            if timeout is not None:
                self.sock.settimeout(self.timeout)

    def print_rows(self, path):
        rows, _ = self.talk([path])
        return rows


# ---------------------------------------------------------------------------
# Command builders (pure functions; the tests pin their exact output).
# ---------------------------------------------------------------------------

def build_login_sentence(username, password):
    return ["/login", "=name=" + username, "=password=" + password]


def build_legacy_login_sentence(username, password, challenge_hex):
    return [
        "/login",
        "=name=" + username,
        "=response=" + legacy_response(password, challenge_hex),
    ]


def build_scan_command(interface, duration=SCAN_SECONDS):
    return [
        "/interface/wireless/scan",
        "=interface=" + interface,
        "=duration=%ds" % duration,
    ]


def build_ping_command(address, count=3):
    return ["/ping", "=address=" + address, "=count=%d" % count]


def build_security_profile_add(password):
    return [
        "/interface/wireless/security-profiles/add",
        "=name=" + PROFILE_NAME,
        "=mode=dynamic-keys",
        "=authentication-types=wpa2-psk",
        "=unicast-ciphers=aes-ccm",
        "=group-ciphers=aes-ccm",
        "=wpa2-pre-shared-key=" + password,
    ]


def build_security_profile_set(profile_id, password):
    return [
        "/interface/wireless/security-profiles/set",
        "=numbers=" + profile_id,
    ] + build_security_profile_add(password)[1:]


def build_interface_set(interface_id, ssid, profile_name):
    return [
        "/interface/wireless/set",
        "=numbers=" + interface_id,
        "=ssid=" + ssid,
        "=security-profile=" + profile_name,
    ]


def build_connect_list_add(interface, bssid, ssid):
    return [
        "/interface/wireless/connect-list/add",
        "=interface=" + interface,
        "=mac-address=" + bssid,
        "=ssid=" + ssid,
        "=security-profile-name=" + PROFILE_NAME,
    ]


def build_remove_command(path, row_id):
    return [path + "/remove", "=numbers=" + row_id]


# ---------------------------------------------------------------------------
# Parsing helpers.
# ---------------------------------------------------------------------------

def parse_signal(value):
    """'-52', '-52dBm', '-49/-51' -> -52; anything else -> None."""
    if not value:
        return None
    match = re.match(r"\s*(-?\d+)", value)
    return int(match.group(1)) if match else None


def is_station_mode(mode):
    return (mode or "").strip().lower() in STATION_MODES


def find_station_interfaces(rows):
    return [r for r in rows if is_station_mode(r.get("mode"))]


def parse_scan_rows(rows):
    """Normalize scan results into AP dicts, strongest signal first."""
    aps = []
    for row in rows:
        aps.append({
            "ssid": row.get("ssid", ""),
            "bssid": row.get("address", ""),
            "freq": row.get("freq") or row.get("channel") or "",
            "signal": parse_signal(
                row.get("sig") or row.get("signal")
                or row.get("signal-strength")),
        })
    aps.sort(key=lambda ap: (
        ap["signal"] is None,
        -(ap["signal"] if ap["signal"] is not None else 0),
    ))
    return aps


def filter_aps(aps, pattern):
    if not pattern:
        return aps
    needle = pattern.lower()
    return [ap for ap in aps if needle in ap["ssid"].lower()]


def format_scan_table(aps):
    lines = [
        " %2s  %-28s %-17s %-10s %s" % ("#", "SSID", "BSSID", "Freq",
                                        "Signal"),
    ]
    for idx, ap in enumerate(aps, 1):
        signal = "%d dBm" % ap["signal"] if ap["signal"] is not None \
            else "?"
        lines.append(" %2d  %-28s %-17s %-10s %s" % (
            idx, ap["ssid"] or "(hidden)", ap["bssid"], ap["freq"],
            signal))
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# Shared queries.
# ---------------------------------------------------------------------------

def get_interfaces(api):
    return api.print_rows("/interface/wireless/print")


def pick_station_interface(api, out=print, ask=None):
    """Return the station interface row; prompt if there are several."""
    if ask is None:
        ask = input
    stations = find_station_interfaces(get_interfaces(api))
    if not stations:
        raise UserError(
            "No wireless interface on the router is in a station "
            "mode, so there is no marina uplink to manage.")
    if len(stations) == 1:
        return stations[0]
    out("More than one wireless interface is in station mode:")
    for idx, row in enumerate(stations, 1):
        out("  %d) %s (ssid: %s)" % (
            idx, row.get("name", "?"), row.get("ssid", "") or "-"))
    while True:
        choice = ask("Which interface is the marina uplink? "
                     "[1-%d]: " % len(stations)).strip()
        if choice.isdigit() and 1 <= int(choice) <= len(stations):
            return stations[int(choice) - 1]
        out("Please enter a number from the list.")


def scan_aps(api, interface_name, duration=SCAN_SECONDS):
    rows, _ = api.talk(build_scan_command(interface_name, duration),
                       timeout=duration + 30)
    return parse_scan_rows(rows)


def ping_ok(api, address, count=3):
    rows, _ = api.talk(build_ping_command(address, count), timeout=30)
    best = 0
    for row in rows:
        try:
            best = max(best, int(row.get("received", "0")))
        except (TypeError, ValueError):
            continue
    return best >= 1


def _rows_for_interface(api, path, interface_name):
    return [r for r in api.print_rows(path)
            if r.get("interface") == interface_name]


def _default_gateway(api, interface_name, dhcp_row):
    if dhcp_row and dhcp_row.get("gateway"):
        return dhcp_row["gateway"].split("%")[0]
    for row in api.print_rows("/ip/route/print"):
        if row.get("dst-address") == "0.0.0.0/0" and row.get("gateway"):
            return row["gateway"].split("%")[0]
    return None


# ---------------------------------------------------------------------------
# status
# ---------------------------------------------------------------------------

def gather_status(api, iface_row):
    name = iface_row.get("name", "")
    reg_rows = _rows_for_interface(
        api, "/interface/wireless/registration-table/print", name)
    reg = reg_rows[0] if reg_rows else None
    dhcp_rows = _rows_for_interface(api, "/ip/dhcp-client/print", name)
    dhcp = dhcp_rows[0] if dhcp_rows else None
    gateway = _default_gateway(api, name, dhcp)
    return {
        "interface": name,
        "mode": iface_row.get("mode", ""),
        "ssid": iface_row.get("ssid", ""),
        "security_profile": iface_row.get("security-profile", ""),
        "connected_bssid": reg.get("mac-address") if reg else None,
        "signal": parse_signal(reg.get("signal-strength")) if reg
        else None,
        "dhcp_status": dhcp.get("status") if dhcp else None,
        "address": dhcp.get("address") if dhcp else None,
        "gateway": gateway,
        "gateway_ping": ping_ok(api, gateway) if gateway else None,
        "internet_ping": ping_ok(api, "8.8.8.8"),
    }


def format_status(status):
    lines = []
    lines.append("Interface:  %s (%s)" % (
        status["interface"], status["mode"] or "mode unknown"))
    lines.append("SSID:       %s" % (status["ssid"] or "(none set)"))
    lines.append("Security:   %s" % (
        status["security_profile"] or "(none)"))
    if status["connected_bssid"]:
        signal = status["signal"]
        lines.append("Connected:  yes, to %s%s" % (
            status["connected_bssid"],
            " at %d dBm" % signal if signal is not None else ""))
    else:
        lines.append("Connected:  no")
    if status["address"]:
        lines.append("Address:    %s (DHCP, %s)" % (
            status["address"], status["dhcp_status"] or "?"))
    else:
        lines.append("Address:    none (DHCP %s)"
                     % (status["dhcp_status"] or "not found"))
    if status["gateway"]:
        lines.append("Gateway:    %s (ping %s)" % (
            status["gateway"],
            "ok" if status["gateway_ping"] else "FAILED"))
    else:
        lines.append("Gateway:    unknown")
    lines.append("Internet:   8.8.8.8 ping %s"
                 % ("ok" if status["internet_ping"] else "FAILED"))
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# apply: record -> change -> verify, with automatic rollback.
# ---------------------------------------------------------------------------

class ConfigSnapshot:
    """The pre-apply configuration needed to roll back exactly."""

    def __init__(self, iface_row):
        self.interface_id = iface_row.get(".id", "")
        self.interface_name = iface_row.get("name", "")
        self.ssid = iface_row.get("ssid", "")
        self.security_profile = iface_row.get("security-profile", "")
        self.profile_existed = False
        self.profile_id = ""
        self.profile_old_attrs = {}
        self.connect_entries = []


def record_config(api, iface_row):
    snap = ConfigSnapshot(iface_row)
    profiles = api.print_rows("/interface/wireless/security-profiles/print")
    for row in profiles:
        if row.get("name") == PROFILE_NAME:
            snap.profile_existed = True
            snap.profile_id = row.get(".id", "")
            snap.profile_old_attrs = {
                key: row[key] for key in PROFILE_ATTRS if key in row
            }
            break
    entries = api.print_rows("/interface/wireless/connect-list/print")
    snap.connect_entries = [
        row for row in entries
        if row.get("interface") == snap.interface_name
    ]
    return snap


def ensure_security_profile(api, snap, password):
    if snap.profile_existed:
        api.talk(build_security_profile_set(snap.profile_id, password))
    else:
        api.talk(build_security_profile_add(password))


def replace_connect_list(api, snap, ap):
    current = api.print_rows("/interface/wireless/connect-list/print")
    for row in current:
        if row.get("interface") == snap.interface_name:
            api.talk(build_remove_command(
                "/interface/wireless/connect-list", row.get(".id", "")))
    api.talk(build_connect_list_add(
        snap.interface_name, ap["bssid"], ap["ssid"]))


def apply_changes(api, snap, ap, password):
    ensure_security_profile(api, snap, password)
    api.talk(build_interface_set(
        snap.interface_id, ap["ssid"], PROFILE_NAME))
    replace_connect_list(api, snap, ap)


def rollback(api, snap):
    """Best-effort restore of the recorded configuration.

    Returns a list of problem strings (empty when fully restored)."""
    problems = []
    try:
        api.talk(build_interface_set(
            snap.interface_id, snap.ssid, snap.security_profile))
    except (ApiError, OSError) as exc:
        problems.append("interface restore failed: %s" % exc)
    try:
        current = api.print_rows("/interface/wireless/connect-list/print")
        for row in current:
            if row.get("interface") == snap.interface_name:
                api.talk(build_remove_command(
                    "/interface/wireless/connect-list",
                    row.get(".id", "")))
        for entry in snap.connect_entries:
            words = ["/interface/wireless/connect-list/add"]
            words += ["=%s=%s" % (key, entry[key])
                      for key in CONNECT_LIST_ATTRS if key in entry]
            api.talk(words)
    except (ApiError, OSError) as exc:
        problems.append("connect list restore failed: %s" % exc)
    try:
        if snap.profile_existed:
            words = [
                "/interface/wireless/security-profiles/set",
                "=numbers=" + snap.profile_id,
            ]
            words += ["=%s=%s" % (key, value)
                      for key, value in snap.profile_old_attrs.items()]
            api.talk(words)
        else:
            profiles = api.print_rows(
                "/interface/wireless/security-profiles/print")
            for row in profiles:
                if row.get("name") == PROFILE_NAME:
                    api.talk(build_remove_command(
                        "/interface/wireless/security-profiles",
                        row.get(".id", "")))
    except (ApiError, OSError) as exc:
        problems.append("security profile restore failed: %s" % exc)
    return problems


def verify_connection(api, interface_name, bssid, timeout=VERIFY_SECONDS,
                      interval=3, sleep=time.sleep,
                      clock=time.monotonic):
    """Poll until the station is registered to bssid, running, DHCP
    bound, and able to ping the internet. Returns (ok, reason, info)."""
    deadline = clock() + timeout
    info = {}
    reason = "no registration seen yet"
    while True:
        try:
            reg_rows = _rows_for_interface(
                api, "/interface/wireless/registration-table/print",
                interface_name)
            match = None
            for row in reg_rows:
                if row.get("mac-address", "").upper() == bssid.upper():
                    match = row
                    break
            if match is None:
                reason = ("registered, but not to the chosen access "
                          "point" if reg_rows else
                          "not registered to any access point")
            else:
                info["signal"] = parse_signal(
                    match.get("signal-strength"))
                interfaces = api.print_rows("/interface/print")
                running = any(
                    row.get("name") == interface_name
                    and row.get("running") == "true"
                    for row in interfaces)
                dhcp_rows = _rows_for_interface(
                    api, "/ip/dhcp-client/print", interface_name)
                bound = None
                for row in dhcp_rows:
                    if row.get("status") == "bound" \
                            and row.get("address"):
                        bound = row
                        break
                if not running:
                    reason = "interface is not running"
                elif bound is None:
                    reason = "DHCP has not bound an address yet"
                elif not ping_ok(api, "8.8.8.8"):
                    reason = ("registered with an address, but the "
                              "internet does not answer a ping")
                else:
                    info["address"] = bound["address"]
                    info["bssid"] = bssid
                    return True, "", info
        except (ApiError, OSError) as exc:
            reason = "check failed: %s" % exc
        if clock() >= deadline:
            return False, reason, info
        sleep(interval)


def apply_flow(api, iface_row, ap, password,
               verify_timeout=VERIFY_SECONDS, verify_interval=3,
               sleep=time.sleep, out=print):
    """Non-interactive core of `apply`. Returns 0 on PASS, 1 after a
    rollback. The password is used only inside API sentences."""
    snap = record_config(api, iface_row)
    try:
        apply_changes(api, snap, ap, password)
        out("New settings applied; verifying the connection "
            "(up to %d seconds)..." % verify_timeout)
        ok, reason, info = verify_connection(
            api, snap.interface_name, ap["bssid"],
            timeout=verify_timeout, interval=verify_interval,
            sleep=sleep)
        if not ok:
            raise ApiError("verification failed: " + reason)
    except (ApiError, OSError) as exc:
        reason = str(exc) or exc.__class__.__name__
        out("That did not work (%s)." % reason)
        out("Restoring the previous WiFi configuration...")
        problems = rollback(api, snap)
        if problems:
            out("Rollback finished with problems:")
            for problem in problems:
                out("  - " + problem)
            out("Check the router by hand; the previous SSID was "
                "\"%s\"." % snap.ssid)
        else:
            out("Rolled back: the previous WiFi configuration "
                "(SSID \"%s\") is restored." % snap.ssid)
        return 1
    out("")
    out("PASS: the uplink is connected.")
    out("  Interface:  %s" % snap.interface_name)
    out("  SSID:       %s" % ap["ssid"])
    out("  Locked to:  %s (BSSID)" % ap["bssid"])
    if info.get("signal") is not None:
        out("  Signal:     %d dBm" % info["signal"])
    out("  Address:    %s (DHCP)" % info.get("address", "?"))
    out("  Internet:   ping ok")
    return 0


# ---------------------------------------------------------------------------
# CLI.
# ---------------------------------------------------------------------------

def connect_and_login(host, port, debug=False, ask_user=None,
                      ask_password=None):
    if ask_user is None:
        ask_user = input
    if ask_password is None:
        ask_password = getpass.getpass
    username = ask_user(
        "Router username [%s]: " % DEFAULT_USER).strip() \
        or DEFAULT_USER
    password = ask_password("Router password: ")
    api = Api(host, port, debug=debug).connect()
    try:
        api.login(username, password)
    except ApiTrap:
        api.close()
        raise UserError(
            "The router rejected that username or password. Nothing "
            "was changed.")
    except ApiFatal:
        api.close()
        raise UserError(
            "The router closed the connection during login. Nothing "
            "was changed.")
    return api


def cmd_scan(api, pattern):
    iface = pick_station_interface(api)
    print("Note: scanning takes %s off its current link for a few "
          "seconds; the boat's internet (and the hub mirror) will "
          "pause and come back." % iface.get("name", "the station"))
    aps = filter_aps(scan_aps(api, iface.get("name", "")), pattern)
    if not aps:
        print("No access points found"
              + (" matching \"%s\"." % pattern if pattern else "."))
        return 0
    print(format_scan_table(aps))
    return 0


def cmd_status(api):
    iface = pick_station_interface(api)
    print(format_status(gather_status(api, iface)))
    return 0


def cmd_apply(api, ask=None, ask_password=None):
    if ask is None:
        ask = input
    if ask_password is None:
        ask_password = getpass.getpass
    iface = pick_station_interface(api, ask=ask)
    print("Note: scanning takes %s off its current link for a few "
          "seconds; the boat's internet (and the hub mirror) will "
          "pause and come back." % iface.get("name", "the station"))
    aps = scan_aps(api, iface.get("name", ""))
    if not aps:
        print("No access points found; nothing was changed.")
        return 1
    print(format_scan_table(aps))
    while True:
        choice = ask("Pick the marina access point by number "
                     "[1-%d]: " % len(aps)).strip()
        if choice.isdigit() and 1 <= int(choice) <= len(aps):
            ap = aps[int(choice) - 1]
            break
        print("Please enter a number from the list.")
    print("Chosen: %s (%s)" % (ap["ssid"] or "(hidden)", ap["bssid"]))
    while True:
        first = ask_password("Marina WiFi password: ")
        second = ask_password("Again to confirm: ")
        if first == second:
            break
        print("Those did not match; try again.")
    if not first:
        print("Empty password; nothing was changed.")
        return 1
    print("Applying the new settings now. If verification fails, the "
          "previous configuration is restored automatically.")
    return apply_flow(api, iface, ap, first)


def build_parser():
    parser = argparse.ArgumentParser(
        prog="mikrotik_wifi.py",
        description="Manage Queen Bee's MikroTik marina WiFi uplink.")
    parser.add_argument("--host", default=DEFAULT_HOST,
                        help="router address (default %s)"
                        % DEFAULT_HOST)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT,
                        help="RouterOS API port (default %d)"
                        % DEFAULT_PORT)
    parser.add_argument("--debug", action="store_true",
                        help="show API traffic and tracebacks")
    sub = parser.add_subparsers(dest="command", required=True)
    scan = sub.add_parser(
        "scan", help="list access points the station can hear")
    scan.add_argument("pattern", nargs="?", default=None,
                      help="only show SSIDs containing this text")
    sub.add_parser("status", help="show the current uplink state")
    sub.add_parser("apply",
                   help="pick an AP, set its password, lock to its "
                        "BSSID, verify, roll back on failure")
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    api = None
    try:
        api = connect_and_login(args.host, args.port, debug=args.debug)
        if args.command == "scan":
            return cmd_scan(api, args.pattern)
        if args.command == "status":
            return cmd_status(api)
        if args.command == "apply":
            return cmd_apply(api)
        return 2
    except UserError as exc:
        if args.debug:
            raise
        print("Error: %s" % exc, file=sys.stderr)
        return 1
    except ApiTrap as exc:
        if args.debug:
            raise
        print("Error: the router returned an error: %s" % exc,
              file=sys.stderr)
        return 1
    except (ApiError, OSError) as exc:
        if args.debug:
            raise
        print("Error: could not complete the request (%s). "
              "Nothing further was changed." % exc, file=sys.stderr)
        return 1
    except (KeyboardInterrupt, EOFError):
        print("\nCancelled; no further changes were made.",
              file=sys.stderr)
        return 130
    finally:
        if api is not None:
            api.close()


if __name__ == "__main__":
    sys.exit(main())
