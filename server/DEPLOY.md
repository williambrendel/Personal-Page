# Deploying the backend to EC2

> **This file is published on the public internet.** The repo is public and
> GitHub Pages serves it from the root, so this page is readable at
> `https://william-brendel.com/server/DEPLOY.md` — verified: `server/config.js`
> already returns 200 there. Keep real identifiers out of it. `<ACCOUNT_ID>`
> below is a placeholder; the real value lives in your `pp` AWS profile, not
> here. Never paste a key, an account number, an instance id or an IP into
> this file.
>
> This rule was broken once, by this file: it carried the instance id and
> the Elastic IP in the table below from 10 Nov until 13 Nov 2026, served
> at 200 the whole time. Anything that needs an identifier looks it up by
> tag, as `scripts/ship.sh` already does.

## It is live

Deployed 2026-11-10; **migrated to us-west-2 (Oregon) on 2026-11-19**.
`https://api.william-brendel.com` serves the corpus over TLS from a t4g.micro
in us-west-2, and `william-brendel.com` talks to it.

| | |
|---|---|
| instance | t4g.micro, us-west-2a, tagged `App=personal-page` |
| address | an Elastic IP; the `api` A record at GoDaddy points at it |
| certificate | Let's Encrypt, auto-renewing, via Caddy |
| memory | 342 MB of 910 MB used; 2 GB swap, untouched |
| disk | 59% of 8 GB |
| boot | engine ready in 2.3s, 61 documents, 384 dimensions |
| starters | 14/14 answered from the corpus, 248 sections indexed |

**Deploy with `npm --prefix server run ship`** — from the Mac, the way the
larger projects on it do. The GitHub workflow is the backup and needs no maintenance to stay
that way.

Reliability, as wired: Nitro auto-recovery (default, on), a
`StatusCheckFailed_System` alarm that recovers, a `StatusCheckFailed_Instance`
alarm that reboots, `systemd Restart=always`, and a timer that curls `/health`
every two minutes and restarts a wedged process — the failure no EC2 status
check can see. All three units are enabled at boot.

**Outstanding:** confirm the SNS email subscription, or the alarms fire into
nothing.

### Reading the query log

One JSON line per question, so a bad answer can be explained afterwards. The
cited `sources` are the useful field: a wrong answer is nearly always a
retrieval miss, and that names the documents it actually drew on.

Found by tag rather than written down, the way `scripts/ship.sh` does it —
this page is public, so the instance id is not printed here.

```bash
aws ssm start-session --profile pp --target "$(aws ec2 describe-instances --profile pp \
  --filters Name=tag:App,Values=personal-page Name=instance-state-name,Values=running \
  --query 'Reservations[].Instances[].InstanceId' --output text)"
```

```bash
sudo tail -f /opt/personal-page/logs/queries.log | jq .
```

The same lines go to the journal (`journalctl -u personal-page -f`), which is
the sink that always exists and already handles rotation. The file is the
copy that can be read without root and kept past what the journal holds; it
rotates itself at 8 MB, one generation. It lives outside
`releases/<sha>` because a deploy replaces that directory.

No IP is recorded. The rate limiter keeps one in memory, which is a
different thing from writing it next to what somebody asked.

### Shipping from this Mac: Colima and disk

The ship builds `node_modules` in a `linux/arm64` container, which is the only
reason Docker is involved at all. Docker here is **Colima**, a Linux VM — not
Docker Desktop. Two things about it have taken this machine down before, both
on 2026-11-10, and `scripts/ship.sh` now handles both. The notes are here so
that if the script is ever rewritten, the reasons survive it.

**Colima holds its memory whether or not you are building.** It sat on ~5 GB
of this Mac's 16 while idle, which is a third of the machine for nothing, and
the result was Claude crashing against a full swap on a *healthy* disk. So:

- `ship.sh` starts Colima only if it is not already running, and stops it on
  exit — via the `cleanup` trap, so a ship that dies at the health check does
  not leave the memory held. A `COLIMA_STARTED` flag means a Colima that
  **someone else** started is left alone. That matters: another project on
  this Mac uses the same Docker, and stopping it under them would
  kill their containers.
- Colima's own ceiling is 4 GB, set in `~/.colima/default/colima.yaml`
  (`memory: 4`). That file is local, not in any repo, and only takes effect on
  the next `colima start`.
- `ps` RSS does not show a VM's real size. Use
  `top -l 1 -o mem -n 10 -stats pid,mem,command` and look for
  `com.apple.Virtualization.VirtualMachine`.

**A build that fills the disk takes the whole Mac with it.** A day of heavy
shipping once drove this machine to 0 bytes free mid-deploy. `ship.sh` now
refuses to start under **12 GB** free and says what to clear. By hand:

```bash
df -h /System/Volumes/Data
docker system df                        # what Docker is actually holding
docker builder prune -f                 # build cache
colima ssh -- sudo fstrim -a            # hand the blocks back to macOS —
                                        # without this the Mac never sees them
```

**Never** remove another project's images, any Docker volume,
or `~/Library/Application Support/Claude/vm_bundles`.

This repo's Docker footprint is small — it pulls `node:24` and runs `npm ci`
in it, with no image build and so no buildx cache. The heavy consumers on this
Mac are other projects, whose own tooling prunes at scale; `scripts/ship.sh`
deliberately prunes nothing, because nothing it creates is worth the risk of
touching someone else's layers.

The battle plan for putting `server/` on AWS. Modelled on a larger
production system of mine, scaled down hard: that one runs containers across
multiple regions, and this is one small box.

What carries over is the *practice*, not the architecture:

| The practice there | Here |
|---|---|
| GitHub reaches AWS by OIDC, **no stored AWS keys** | same |
| Deploy role scoped to one repo + one branch | same |
| Identities created **once, by an admin**, separately from deploys | same |
| Secrets out of the repo, read at boot | same, but SSM Parameter Store (free) not Secrets Manager ($0.40/secret/mo) |
| Models committed so nothing downloads at boot | models come from S3 once at provision, then remote fetch is off |
| `/ready` + `/healthcheck` for the load balancer | `/health` for liveness, `/health/model` for the Claude dependency |
| Rolling deploy, auto rollback | restart one systemd unit, roll back by re-running the previous artifact |

---

## 0. Read this first: what it actually costs

Earlier in this project we were working from "$3–5/month". That number is no
longer right, and the reason is worth knowing before you commit:

**Since 1 February 2024 AWS charges for every public IPv4 address**, whether
it is an Elastic IP or not — $0.005/hour, **$3.65/month**, on top of the
instance. That alone eats the old budget.

us-west-2, on-demand, approximate:

| Item | $/month |
|---|---|
| t4g.micro (2 vCPU ARM, 1 GB) | 6.13 |
| t4g.small (2 vCPU ARM, 2 GB) | 12.26 |
| EBS gp3, 8 GB | 0.64 |
| Public IPv4 | 3.65 |
| Data transfer out | ~0 (first 100 GB/month free) |
| **t4g.micro total** | **≈ $10.40** |
| **t4g.small total** | **≈ $16.55** |

Plus Anthropic usage. Measured today: **$0.00118/query**. `guard.js` caps the
world at 600 queries/day, so the absolute worst case is ~$0.71/day; realistic
traffic on a personal page is pennies.

### Decisions already taken, so they are not relitigated

**EC2, not Lightsail.** Lightsail is ~$5/month for the same workload because
the IP and disk are bundled. It was considered and rejected on reliability:
Lightsail does not expose instance auto-recovery or CloudWatch instance
actions, which EC2 does. (Both are one VM in one AZ — the difference is the
operational tooling, not the hardware.) Will's call, 2026-10-15.

**EC2, not Lambda.** Measured, not assumed: a genuinely cold process — node
start, config, Xenova ONNX load, all 28 bins, embed a query, score 3,787
vectors — takes **0.56–0.75 s** on an M-series Mac. On Lambda's slower vCPU
plus container-image init that becomes a realistic **3–6 s** cold start. The
blocker is not the number, it is the frequency: Lambda goes cold after
~5–15 minutes idle, and on a sparse personal page nearly every visitor is
the first visitor, so a cold start would be the normal case rather than the
exception. `guard.js` also keeps its rate-limit counters in memory, which
does not survive multiple concurrent instances.

**No free tier.** The account dates from 2013-10-14, so the 12-month free
tier is long gone and `freetier get-free-tier-usage` reports nothing active.
Every number here is on-demand.

**The public IPv4 charge is unavoidable.** It looks like it could be dodged
by putting the instance in a private subnet behind CloudFront, but the server
must reach the internet *outbound* to call the Anthropic API. That needs
either a public IP ($3.65/month) or a NAT Gateway (~$32/month). The public IP
is the cheap option.

### Getting it below $10

The only real lever left is commitment, and it should wait:

| | $/month |
|---|---|
| on-demand (start here) | 10.42 |
| 1-year Compute Savings Plan, no upfront (~28% off compute) | ≈ 8.70 |
| 3-year (~50% off compute) | ≈ 6.90 |

Run on-demand for a month first. A Savings Plan is a real commitment and the
discount applies to compute only — the IPv4 and the disk are unaffected
either way. Revisit once there is a month of actual usage to size it against.

**Sizing:** measured RSS of the running engine is **326 MB** on the current
50-document corpus, with the NLI classifier disabled (`CLASSIFIER.thresholds`
at 0, so DeBERTa never loads). It was 134–199 MB at 28 documents on
2026-10-14 — the corpus grew 79% and resident memory grew with it, so treat
this as a number that moves with the corpus rather than a fixed cost.

1 GB is still enough with a swap file, but the margin is now ~600 MB rather
than ~800 MB. Start at **t4g.micro** and watch it: another doubling of the
corpus would make t4g.small the honest choice. Moving up is one
`modify-instance-attribute` and a reboot.

---

## 1. Gaps in the code to close before any of this

These are real and I found them while surveying. None are large.

1. ~~**No graceful shutdown.**~~ **Done.** `app.js` drains on SIGTERM/SIGINT:
   stops accepting connections, lets in-flight queries finish, exits 0, with a
   25s backstop. Verified by sending SIGTERM two seconds into a 6.6s query —
   it still returned HTTP 200 with a complete sourced answer, then exited.
   **systemd's `TimeoutStopSec` must exceed 25s** or it will SIGKILL mid-drain
   and undo this.
2. ~~**`ALLOWED_ORIGIN` is `"*"`.**~~ **Done.** It now defaults by
   environment: `https://william-brendel.com` when `NODE_ENV=production`,
   `"*"` otherwise so `npm run site` and curl keep working. `ALLOWED_ORIGIN`
   overrides either way. This matters more than ordinary CORS hygiene — the
   API spends money per request and `guard.js` limits by the *visitor's* IP,
   so `"*"` would let any site mount this as a free Claude proxy.
3. ~~**`.model_cache` is gitignored.**~~ **Solved.** `npm run push-models`
   syncs the 125 MB cache to `s3://personal-page-artifacts-<ACCOUNT_ID>/model-cache/`
   once; the instance pulls it at provision and then runs with
   `XENOVA_ALLOW_REMOTE_MODELS=false`, so nothing is fetched at boot. Not part
   of the deploy: the weights change only when the model does.
4. **No CI.** Still true — the deploy workflow is the next thing I write.
5. **`server/` is publicly served.** Unchanged and deliberate. GitHub Pages
   publishes from the repo root, so everything under `server/` is readable at
   `https://william-brendel.com/server/...`. Fine for the corpus; it means
   **no secret may ever land there**, and the deploy must not write config
   files into `server/`.

## 2. What you do once, by hand (I should not do these)

These create identities. Giving an automated operator the power to create IAM
roles is the same as giving it admin, so — exactly as the larger system does,
where the identity stack is marked "run ONCE, by an admin" — you run these.

### 2a. Pick a region and set it on your profile

Your `will` profile has no region set.

```bash
aws configure set region us-west-2 --profile will
```

**us-west-2 (Oregon) is the default region for every project here.** It
prices the same as us-east-1 for everything this uses, and it is markedly
less prone to the correlated outages us-east-1 is famous for. Pick it unless
something forces otherwise.

### 2b. Turn on a budget alarm before anything can cost money

In the console: **Billing → Budgets → Create budget → Zero spend budget**, or
a $25/month cost budget with alerts at 50/80/100%. Two budgets are free. Do
this first so nothing can surprise you.

### 2c. Store the Anthropic key in SSM Parameter Store

Not in the repo, not in a `.env` on the box. Standard parameters are free.

```bash
aws ssm put-parameter \
  --name /personal-page/anthropic-api-key \
  --type SecureString \
  --value 'sk-ant-...' \
  --profile will
```

Type the value yourself — I will not handle the key.

### 2d. The token for the private `@williambrendel` packages

The libraries are **private**, published to GitHub Packages, so `npm ci`
needs `read:packages`. One token covers all of them:
**`STACK_PACKAGES_TOKEN`**, a repo secret set for Actions and Dependabot.

It is already set on this repo. To replace or rotate it, the stack owns the
command — run it from a `stack-mono` checkout so every app is set the same
way:

```bash
npm run set-packages-token -- --repo williambrendel/Personal-Page
```

This replaced three per-library secrets — `LLMS_READ_TOKEN`,
`AUTH_READ_TOKEN` and `NATIVE_WRAPPER_READ_TOKEN`. Nothing in this repo
reads them any more; they still exist and can be deleted, which the same
command offers to do. One token rather than one per library is the stack
convention, and it is also what the registry needs: the scope is
`@williambrendel`, not a single repository.

The token is used **only where `node_modules` is built** — the CI runner, or
the arm64 container `ship.sh` runs locally. The EC2 box never sees it, and
it is never written into a committed file: `server/.npmrc` is generated from
`server/.npmrc.example`, which expands `NODE_AUTH_TOKEN` from the
environment. See `server/.gitignore` for why that file is not committed.

### 2e. Run the bootstrap stack (I will write it; you run it)

One CloudFormation stack, `personal-page-bootstrap`, creating:

- the **GitHub OIDC provider** (`token.actions.githubusercontent.com`) — your
  account has none yet, so this creates it
- **`personal-page-deploy`** — the role GitHub assumes, trusted *only* for
  `repo:williambrendel/Personal-Page:ref:refs/heads/main`
- **`personal-page-instance`** — the instance profile the box runs as
- the **artifact S3 bucket**, private, versioned, public access blocked

The template exists now: `server/infra/bootstrap.yml` (validated against
CloudFormation). The repo owner is a **parameter**, not a literal, because the
OIDC subject is matched literally, and this repo has already moved owners once:

```bash
aws cloudformation deploy \
  --template-file server/infra/bootstrap.yml \
  --stack-name personal-page-bootstrap \
  --capabilities CAPABILITY_NAMED_IAM \
  --profile will
```

The repo moved to `williambrendel` on 2026-11-10 and that is now the
parameter's default, so no override is needed. The stack's `TrustedSubject`
output prints the exact string the role trusts — compare it against the workflow's token if a
deploy ever fails to assume the role.

---

## 3. The architecture

```
Browser ──► william-brendel.com          GitHub Pages (unchanged)
   │
   └──────► api.william-brendel.com      A record at GoDaddy → Elastic IP
                      │
                      ▼
            ┌───────────────────────────────┐
            │ EC2 t4g.micro, us-west-2      │
            │                               │
            │  Caddy :443  ── TLS, auto     │  Let's Encrypt, auto-renew
            │     │                         │
            │     └─► node app.js :3002     │  systemd unit, restart on fail
            │           ├─ SSM Parameter    │  Anthropic key at boot
            │           └─ /opt/app/.model_cache
            │                               │
            │  SSM Agent  ◄─── deploys      │  no inbound SSH, no .pem
            └───────────────────────────────┘
```

**No load balancer.** An ALB is ~$16/month and would more than double the
bill to terminate TLS for one box. Caddy does it free, with automatic
Let's Encrypt renewal.

**Security group:** inbound 80 and 443 from anywhere, **nothing else**. No
port 22. Shell access is `aws ssm start-session`, which needs the Session
Manager plugin locally (not installed yet):

```bash
brew install --cask session-manager-plugin
```

**DNS stays at GoDaddy.** One A record `api` → the Elastic IP. No Route 53
needed, saves the hosted-zone fee and a migration.

**Reliability — the reason EC2 was chosen, so it must actually be wired up.**

The two status checks mean different things and take *different* actions.
AWS is explicit: "automatic instance recovery does not operate if only the
instance status check fails" ([Automatic instance
recovery](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-instance-recover.html)).
Pairing `recover` with the instance check — which this doc did until
2026-10-15 — builds an alarm whose action AWS will not apply.

| Layer | Catches | Action |
|---|---|---|
| 1. Simplified auto-recovery (**on by default**) | host hardware/software failure → `StatusCheckFailed_System` | AWS migrates to a healthy host |
| 2. CloudWatch alarm on `StatusCheckFailed_System` | same, but faster and with notification | `recover` + SNS email |
| 3. CloudWatch alarm on `StatusCheckFailed_Instance` | the OS itself is broken/unreachable | **`reboot`** + SNS email |
| 4. `systemd Restart=always`, `RestartSec=5` | the node process crashes or is OOM-killed | restart |
| 5. systemd timer curling `/health` | process alive but wedged — **both status checks still pass** | restart the unit |

Layer 5 matters more than it looks: a hung event loop keeps the instance
healthy as far as EC2 is concerned, so nothing in layers 1–4 notices. That is
the failure mode most likely to actually take this API down.

| 6. `/health/model` — one real Claude call every 5 min | the answer path is dead while the process is perfectly healthy | **alarm a human. Never restart.** |

Layer 6 is the one that was missing, and it cost eleven days. From 2026-11-19
to 2026-12-02 the key in SSM was rejected with HTTP 401, every answer returned
`CONFIG.FALLBACK`, and layers 1-5 all stayed green throughout — because the
process was up, the corpus was loaded and the event loop was fine. Nothing was
wedged. The dependency was simply gone, and nothing in the stack was looking at
it. It was found because William opened his own page.

**The separation between layers 5 and 6 is load-bearing, not tidiness.**
`/usr/local/bin/personal-page-healthcheck` greps `/health` for `"ok":true` and
restarts the unit when two checks in a row miss it. A restart fixes a wedged
event loop and cannot fix a rejected API key — so if `/health` reported the
model, a bad key would restart this service every two minutes, forever. That is
why `/health` returns 200 with `"ok":true` whenever the process is alive, full
stop, and why `/health/model` is a different endpoint that nothing automated
restarts anything over. Do not merge them.

`/health` carries the probe's verdict as a `model` field for anyone reading it
by hand; `/health/model` is the one that returns 503. `?now=1` forces a fresh
check instead of reporting the last scheduled one. Transient failures (429,
5xx, timeout) need two in a row; **401 and 403 alarm on the first**, because
they do not clear by waiting.

A recovery preserves the instance id, the private **and Elastic IP**,
metadata, attached EBS volumes and the AZ. It loses RAM and resets OS uptime
— i.e. it looks like an unplanned reboot, which is why layer 4 must bring the
service back by itself. Simplified recovery is not supported for instances
with instance-store volumes attached at launch; t4g.micro on EBS is fine.

What none of this covers is an **AZ outage** — that needs a second instance in
another AZ behind a load balancer, which more than doubles the bill. Out of
scope for a personal page; recorded so the limit is known rather than
discovered.

---

## 4. Steps I can run, once 2a–2e are done

In order, each verifiable before the next.

| # | Step | How it is checked |
|---|---|---|
| 1 | Add SIGTERM drain, lock `ALLOWED_ORIGIN`, add the deploy workflow | local run + the existing suites |
| 2 | Upload `.model_cache` (125 MB) to the artifact bucket, once | `aws s3 ls` shows the objects |
| 3 | Launch the instance: Amazon Linux 2023 arm64, 8 GB gp3, the instance profile, the security group, a 1 GB swap file | `aws ssm start-session` opens a shell |
| 4 | Provision it: Node 24, Caddy, pull the model cache, install the systemd unit | `curl localhost:3002/health` on the box |
| 5 | Allocate + associate the Elastic IP | `aws ec2 describe-addresses` |
| 6 | **You** add the GoDaddy A record `api` → that IP | `dig api.william-brendel.com` |
| 7 | Caddy gets the certificate on first request | `curl https://api.william-brendel.com/health` from outside |
| 8 | Point `scripts/api.js` at the real host and ship the frontend | the live site answers a question |
| 9 | The five reliability layers: confirm simplified recovery is on, `StatusCheckFailed_System` → `recover`, `StatusCheckFailed_Instance` → `reboot`, both → SNS email, plus the `/health` timer | `aws ec2 describe-instances` shows recovery enabled; kill the unit and watch it come back |

Rollback at any point: previous artifacts stay in the versioned bucket, so a
redeploy is one SSM command with the older key.

---

## 5. The deploy workflow, once it exists

Same shape as the container deploy workflow it is modelled on, minus the
container:

1. `workflow_dispatch`, main only, after the tests pass
2. OIDC into `personal-page-deploy` — no keys anywhere
3. `npm ci` using `STACK_PACKAGES_TOKEN`, tar `server/` + `node_modules`
4. upload to `s3://<bucket>/releases/<sha>.tar.gz`
5. `aws ssm send-command` → the box downloads it, swaps the symlink,
   `systemctl restart personal-page`
6. poll `/health` until it answers, fail the run if it does not

The box needs no GitHub token and no AWS keys: its instance profile lets it
read that one bucket and that one parameter, nothing else.

---

## 6. Permissions I would need to operate this autonomously

**I do not want and should not have `AdministratorAccess`.** Your `William`
user has it; that is the right identity for section 2 and the wrong one for
day-to-day operation.

Create a second profile for me — an IAM user `personal-page-operator` or, better,
a role you let that user assume — with this policy and nothing more.

**Deliberately excluded:** every `iam:Create*`/`iam:Put*`/`iam:Attach*` (that
is privilege escalation), anything in Billing, anything touching your other
accounts, and `ec2:TerminateInstances` (I will ask you to confirm a rebuild
rather than hold the power to delete the box).

**The policy is generated, not pasted.** It lives in
[`server/infra/make-operator-policy.sh`](infra/make-operator-policy.sh), which
fills in this account's ID at run time — the repo is public and GitHub Pages
serves it, so no real identifiers are committed. That script is the source of
truth; a copy inline here drifts, and did.

```bash
bash server/infra/make-operator-policy.sh   # -> /tmp/pp-operator-policy.json
```

What it grants, in shape:

| Sid | why |
|---|---|
| `SeeTheAccount` | read-only `Describe*`/`List*` across EC2, CFN, CloudWatch, SSM, S3 |
| `LaunchOnlySmallArmInstances` | `RunInstances` capped to `t4g.nano/micro/small` — worst case ~$16/month, not hundreds |
| `RunInstancesSupportingResources` | the image, subnet, ENI, volume, SG the launch also touches |
| `ResizeOnlyToSmallArm` | the same cap on `ModifyInstanceAttribute`, so it cannot be resized around |
| `ManageTheInstance` | start/stop/reboot, tags, security-group rules, Elastic IPs |
| `HandTheBoxItsRole` | `iam:PassRole` for `personal-page-instance` only, to EC2 only |
| `DeployAndShell` | `ssm:SendCommand` and Session Manager — how every deploy and shell happens |
| `ArtifactsAndModels` | the one artifacts bucket for this region |
| `ConfirmTheKeyExistsWithoutReadingIt` | `ssm:DescribeParameters` only |
| `Watchdog` | alarms and log groups |
| `AlarmEmail` | the one SNS topic, region-pinned |

Everything but `SeeTheAccount`, `HandTheBoxItsRole` and the two parameter/S3
statements is pinned with `aws:RequestedRegion`, so this identity cannot
quietly stand something up in a region nobody is watching.

**During the Oregon migration the live policy is version 3**, which allows
*both* `us-east-1` and `us-west-2` and names both buckets, so the old box
stays reachable as a rollback. The generator above now emits the
**single-region us-west-2** policy — that is the version to publish once
us-east-1 is torn down, not before.

Notes on that policy:

- ~~`ssm:GetParameter` on `/personal-page/*` includes the Anthropic key.~~
  **Dropped.** The statement is gone; what remains is
  `ConfirmTheKeyExistsWithoutReadingIt`, which grants `ssm:DescribeParameters`
  and nothing else. That confirms the parameter *exists* without exposing a
  value, so the key cannot be read by anything but the box itself, which
  fetches it at boot through the instance profile. Dropping it cost nothing.
- ~~`ec2:RunInstances` is broad enough to launch an expensive instance.~~
  **Fixed 2026-11-10.** Instance type is capped at `t4g.nano/micro/small`, so
  the worst launch this identity can make costs about $16/month rather than
  hundreds, enforced before anything starts rather than reported by a billing
  alert hours later. Note the shape in `make-operator-policy.sh`:
  `RunInstances` authorises against every resource it touches — image, subnet,
  volume, network interface, security group *and* instance — but
  `ec2:InstanceType` exists only in the instance context, so a single
  statement requiring it denies the whole call. The instance resource is split
  from the supporting ones.
- The alarm `recover` and `reboot` actions use `arn:aws:automate:<region>:ec2:*`
  targets, which need no service role — so nothing here requires IAM writes.
  **These are region-local**: an alarm in us-west-2 must name the us-west-2
  ARN, and so must its SNS topic. Alarms do not migrate with the instance;
  they are recreated per region.
- **You will have to click a confirmation link.** An SNS email subscription is
  pending until the address confirms it, and an unconfirmed topic silently
  delivers nothing. Worth testing the alarm once rather than trusting it.
  The us-east-1 subscription is confirmed; the **us-west-2 topic
  `personal-page-alarms` was created on 2026-11-19 and its subscription is
  still pending** until the address confirms it.

Then:

```bash
# The policy is ~3.1 KB, over the 2048-byte inline limit, so attach it as a
# managed policy rather than with put-user-policy:
bash server/infra/make-operator-policy.sh
aws iam create-user --user-name personal-page-operator --profile will
ARN=$(aws iam create-policy --policy-name operate-personal-page \
        --policy-document file:///tmp/pp-operator-policy.json \
        --profile will --query 'Policy.Arn' --output text)
aws iam attach-user-policy --user-name personal-page-operator --policy-arn "$ARN" --profile will

# Then, in your own terminal — this prints a secret:
aws iam create-access-key --user-name personal-page-operator --profile will
aws configure --profile pp        # region us-west-2
```

and every AWS command I run names `--profile pp` explicitly, so it is visible
in the transcript which identity did what, and nothing I do can touch the
`nereus` or `heali` profiles.

---

## 7. Order of play

1. You: 2a–2d (region, budget, key, GitHub token) — 15 minutes
2. Me: write `server/infra/bootstrap.yml`, the SIGTERM fix, the CORS lock, the workflow
3. You: run the bootstrap stack, create the `pp` profile
4. Me: steps 4.1–4.5, stopping at the DNS record
5. You: the GoDaddy A record
6. Me: steps 4.7–4.9, then a live end-to-end check
7. Both: watch the budget for a week before calling it done
