# Monitoring and backups (mon-1)

| What | How often | Alerts on |
|---|---|---|
| Prometheus: node_exporter on every VM, Patroni, etcd, Postgres, HAProxy, Garage, ARI app, API | 15 s | 56 rules in `infra/ansible/roles/monitoring/files/pbx-alerts.yml` |
| Synthetic call through each edge (`pbx-synthetic-call`) | 1 min | call fails or is slow |
| Codec quality test, every codec, audio checked both ways (`pbx-quality-test`) | 15 min | silent audio, codec changed mid-call |
| Support tickets, DID balance, prepaid top-ups (`pbx-business-metrics`) | 1 min | new or old tickets, low balance |
| pgBackRest full backup to its own Volume, 7 kept, WAL archived | daily 03:00 | backup failed or too old |
| Restore test into a scratch Postgres | Sun 05:00 | restore failed |

- Alerts go to the team's Discord through Alertmanager (`vault_discord_webhook_url`).
- Grafana: 4 dashboards (nodes, calls, API and edges, database). Open it with
  `ssh -N -L 3000:10.0.1.81:3000 -J root@<edge-1> root@10.0.1.81`, then http://localhost:3000.
- Deploy: `site.yml --limit mon`.
- Prometheus listens on 10.0.1.81:9090.
