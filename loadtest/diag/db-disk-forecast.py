#!/usr/bin/env python3
"""Disk headroom + fill forecast for the db nodes (and every other node), from mon-1's Prometheus.

Reads node_exporter history only: no filesystem scans on the db nodes (memory: no heavy scans on
prod). Run it on mon-1 (Prometheus listens on mon-1's private IP):

    wsl.exe -e bash loadtest/diag/remote.sh mon-1 py loadtest/diag/db-disk-forecast.py
    ... py loadtest/diag/db-disk-forecast.py --growth 1.43   # what-if: 43 % more call volume

Per filesystem it prints size, used, free, growth per day over the last 24 h and 7 d, and days until
full at the measured rate and at rate x --growth. For the Garage volume it also prints the steady
state: recordings are deleted after 7 days (API scheduler, 7 d + 1 h), so with replication factor 3
on 3 nodes each node holds ~7.04 days of ALL recordings and the disk stops growing there, IF the
retention job runs. "Fills" means the plateau is above the disk size.
"""
import argparse
import json
import socket
import urllib.parse
import urllib.request

MOUNTS = "/|/var/lib/garage/data2|/var/lib/garage/data|/var/lib/pgbackrest|/var/lib/postgresql.*"
FS = 'fstype!~"tmpfs|ramfs|squashfs|overlay|devtmpfs"'
RETENTION_DAYS = 7 + 1 / 24


def prom(base, q):
    url = base + "/api/v1/query?" + urllib.parse.urlencode({"query": q})
    with urllib.request.urlopen(url, timeout=20) as r:
        data = json.load(r)["data"]["result"]
    return {(m["metric"].get("instance", "?"), m["metric"].get("mountpoint", "?")): float(m["value"][1])
            for m in data}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--prom", default=None, help="Prometheus base URL (default: this host's private IP:9090)")
    ap.add_argument("--growth", type=float, default=1.43,
                    help="what-if multiplier on the write rate (1.43 = 7 -> 10 pbx/media nodes, all used)")
    ap.add_argument("--all", action="store_true", help="every node, not only db-*")
    a = ap.parse_args()
    base = a.prom
    if not base:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("10.0.0.1", 9))
        base = f"http://{s.getsockname()[0]}:9090"
        s.close()

    sel = f'{{{FS},mountpoint=~"{MOUNTS}"}}'
    size = prom(base, f"node_filesystem_size_bytes{sel}")
    avail = prom(base, f"node_filesystem_avail_bytes{sel}")
    # Growth = drop in free space per day (positive = filling). deriv over 24 h / 7 d.
    d1 = prom(base, f"-deriv(node_filesystem_avail_bytes{sel}[1d]) * 86400")
    d7 = prom(base, f"-deriv(node_filesystem_avail_bytes{sel}[7d]) * 86400")
    # Peak 1 h fill rate in the last day (bursts: upload backlogs after an outage).
    pk = prom(base, f"max_over_time((-deriv(node_filesystem_avail_bytes{sel}[1h]) * 86400)[1d:15m])")
    # Caveat: a Volume grown online (resize2fs) inside the window shows as a big negative rate; then
    # trust the 24 h column, or re-run after a day.
    G = 1e9
    print(f"Prometheus {base}; what-if growth x{a.growth}")
    print(f"{'instance':24} {'mount':26} {'size':>7} {'used':>7} {'free':>7} {'GB/d 24h':>9} {'GB/d 7d':>8}"
          f" {'peak/d':>7} {'days':>6} {'days@x':>7} {'plateau':>8}")
    for key in sorted(size):
        inst, mnt = key
        if not a.all and not any(t in inst for t in ("db-", "10.0.1.123", "10.0.0.255", "10.0.0.122")):
            continue
        sz, fr = size[key], avail.get(key, 0)
        r1, r7, rp = d1.get(key, 0), d7.get(key, 0), pk.get(key, 0)
        rate = max(r1, r7)
        days = fr / rate if rate > 0 else float("inf")
        days_x = fr / (rate * a.growth) if rate > 0 else float("inf")
        plateau = ""
        if "garage" in mnt and r7 > 0:
            plat = RETENTION_DAYS * r7 * a.growth
            plateau = f"{plat / G:.0f}G" + (" FILLS" if plat > sz * 0.85 else "")
        print(f"{inst[:24]:24} {mnt[:26]:26} {sz / G:7.0f} {(sz - fr) / G:7.0f} {fr / G:7.0f} {r1 / G:9.1f}"
              f" {r7 / G:8.1f} {rp / G:7.1f} {days:6.1f} {days_x:7.1f} {plateau:>8}")
    # The Garage Volume isn't in node_exporter's filesystems (only / is on the db nodes): Garage's own
    # metrics have it (volume="data" = the data dirs, "metadata" = the LMDB on the root disk).
    gs = prom(base, "garage_local_disk_total")
    for m in ("data", "metadata"):
        for inst in sorted({k[0] for k in gs}):
            q = f'{{instance="{inst}",volume="{m}"}}'
            sz = prom(base, f"garage_local_disk_total{q}")
            if not sz:
                continue
            sz = list(sz.values())[0]
            fr = list(prom(base, f"garage_local_disk_avail{q}").values() or [0])[0]
            r1 = list(prom(base, f"-deriv(garage_local_disk_avail{q}[1d]) * 86400").values() or [0])[0]
            r7 = list(prom(base, f"-deriv(garage_local_disk_avail{q}[7d]) * 86400").values() or [0])[0]
            rate = max(r1, r7)
            days = fr / rate if rate > 0 else float("inf")
            days_x = fr / (rate * a.growth) if rate > 0 else float("inf")
            plateau = ""
            if m == "data" and r1 > 0:
                plat = RETENTION_DAYS * r1 * a.growth
                plateau = f"{plat / G:.0f}G" + (" FILLS" if plat > sz * 0.85 else "")
            print(f"{inst[:24]:24} {'garage ' + m:26} {sz / G:7.0f} {(sz - fr) / G:7.0f} {fr / G:7.0f} {r1 / G:9.1f}"
                  f" {r7 / G:8.1f} {'':>7} {days:6.1f} {days_x:7.1f} {plateau:>8}")
    print("days = free / max(24h, 7d rate); days@x = at rate x growth. Alerts: DiskSpaceLow 70 %,"
          " Critical 85 %, DiskWillFillSoon (1 h trend, 6 h).")


if __name__ == "__main__":
    main()
