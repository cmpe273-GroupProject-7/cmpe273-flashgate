# AWS deployment (issues #70–#74)

- **Owner:** Thanzeel
- One EC2 host (m7i-flex.large: 2 vCPU / 8 GB, us-west-2; the account is on the AWS Free plan, which only allows Free Tier types) runs the same compose stack as `npm run up`, plus Caddy for HTTPS.
  Public link: `https://<elastic-ip-with-dashes>.sslip.io` (free Let's Encrypt cert, no domain needed).
  **Live demo: https://54-190-117-8.sslip.io** (stack `flashgate`, instance `i-0f20183f3ad941c96`).
- Grafana (read-only): `https://<host>/grafana/`. Prometheus, Redis, Postgres and Kafka are not exposed.
- Cost: about $2.50/day (m7i-flex.large ~$0.096/h + 30 GB gp3 + public IPv4), drawn from the Free plan credits. Delete the stack after the demo.

```
browser ──https──▶ Caddy :443 ──▶ NGINX proxy :8080 ──▶ ingress ×3 / gateway / query / React app
                     └─/grafana──▶ Grafana
GitHub Actions ──OIDC──▶ S3 (release tarball) + SSM RunCommand ──▶ host runs infra/aws/deploy.sh
```

| File | What it does |
| --- | --- |
| `cloudformation.yaml` | VPC + public subnet, security group (80/443 only, no SSH), EC2 host with Docker/Compose, Elastic IP, deploy bucket, GitHub OIDC deploy role |
| `docker-compose.aws.yml` | Production override: Caddy, no host ports except 80/443, restart policies, Postgres volume, Grafana read-only at `/grafana` |
| `Caddyfile` | TLS + routing (`/grafana*` → Grafana, everything else → NGINX proxy, SSE unbuffered) |
| `deploy.sh` | Runs **on the host**: creates secrets once (`/opt/flashgate/shared/.env`), builds, `up -d`, waits for `/healthz` and `/events` over HTTPS |
| `release.sh` | Runs **from CI or a laptop**: `git archive` → S3 → SSM runs `deploy.sh`, prints its output |
| `../../.github/workflows/deploy.yml` | Deploys `main` after CI passes; also runnable by hand (Actions → Deploy → Run workflow on `main`) |

## One-time setup

Needs AWS CLI v2 configured for account 677913799707 (`aws configure`, region `us-west-2`).

```bash
# 1. Is there already a GitHub OIDC provider in the account? (only one is allowed)
aws iam list-open-id-connect-providers
#    If token.actions.githubusercontent.com is listed, add
#    ParameterKey=ExistingOidcProviderArn,ParameterValue=<its ARN> to the command below.

# 2. Create the stack (~3 minutes)
aws cloudformation deploy --stack-name flashgate --template-file infra/aws/cloudformation.yaml \
  --capabilities CAPABILITY_NAMED_IAM --region us-west-2
aws cloudformation describe-stacks --stack-name flashgate --query 'Stacks[0].Outputs' --region us-west-2

# 3. First deploy (Git Bash on Windows works). Building every image takes ~10 minutes the first time.
bash infra/aws/release.sh
```

After that, every merge to `main` that passes CI deploys itself.

**If the Deploy workflow fails with `Not authorized to perform sts:AssumeRoleWithWebIdentity`:** the role's trust
policy does not match the token's `sub` claim. The workflow's first step prints the claims. GitHub writes the repo with
its ids (`repo:cmpe273-GroupProject-7@325491536/cmpe273-flashgate@1435145709:ref:refs/heads/main`), and the template
accepts that form since #94. To apply a template change, re-run the same `aws cloudformation deploy` as in step 2.
Parameters you don't pass keep their current values, and only the role changes; the host and its data are untouched.

## Day to day

- **Shell on the host:** `aws ssm start-session --target <InstanceId>` (needs the Session Manager plugin), or
  EC2 console → instance → Connect → Session Manager. Then `sudo -i; cd /opt/flashgate/current`.
- **Logs / status:** `docker compose -p flashgate ps`, `docker compose -p flashgate logs -f booking`.
- **Grafana admin password:** `grep GRAFANA /opt/flashgate/shared/.env` on the host.
- **Reset all data:** on the host, `docker compose -p flashgate down -v`, then redeploy.
- **Bigger box for a load test:** stop the instance, change the type (or redeploy the stack with
  `--parameter-overrides InstanceType=m7i-flex.xlarge`). The Elastic IP and URL stay the same.
- **Custom domain:** point an A record at the Elastic IP, add `CUSTOM_DOMAIN=tickets.example.com` to
  `/opt/flashgate/shared/.env`, and redeploy.
- **Admins (create events from the site, #169):** add `ADMIN_EMAILS=you@example.com,other@example.com` to
  `/opt/flashgate/shared/.env`, then redeploy (or `docker compose ... up -d gateway`). Sign in with one of those
  emails and an **Admin** button appears in the header. Real email codes need `SMTP_URL` set too.

## Tear down (after the demo)

```bash
aws s3 rm s3://flashgate-deploy-677913799707-us-west-2 --recursive
aws cloudformation delete-stack --stack-name flashgate --region us-west-2
```
Then delete the IAM access key used for setup.
