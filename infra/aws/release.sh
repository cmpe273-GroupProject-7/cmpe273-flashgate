#!/usr/bin/env bash
# Ships one commit to the AWS host: git archive -> S3 -> SSM runs infra/aws/deploy.sh on the host.
# Used by .github/workflows/deploy.yml and by hand (Git Bash / macOS / Linux with AWS CLI v2 configured):
#   infra/aws/release.sh            # deploys HEAD
#   infra/aws/release.sh <commit>
set -euo pipefail

REF=${1:-HEAD}
REGION=${AWS_REGION:-us-west-2}
export AWS_REGION=$REGION AWS_PAGER=""
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
BUCKET=${DEPLOY_BUCKET:-flashgate-deploy-$ACCOUNT-$REGION}
SHA=$(git rev-parse --short=12 "$REF")
# A temp dir the AWS CLI can open: on Git Bash /tmp is not a path aws.exe understands, so use a Windows path there.
TMP=$(mktemp -d)
command -v cygpath >/dev/null && TMP=$(cygpath -m "$TMP")
trap 'rm -rf "$TMP"' EXIT

echo "== uploading $SHA to s3://$BUCKET/releases/"
# autocrlf=false: Git for Windows would otherwise ship CRLF scripts the Linux host cannot run.
git -c core.autocrlf=false archive --format=tar.gz -o "$TMP/$SHA.tgz" "$SHA"
aws s3 cp --only-show-errors "$TMP/$SHA.tgz" "s3://$BUCKET/releases/$SHA.tgz"

INSTANCE=$(aws ec2 describe-instances \
  --filters Name=tag:Name,Values=flashgate Name=instance-state-name,Values=running \
  --query 'Reservations[0].Instances[0].InstanceId' --output text)
[ "$INSTANCE" != "None" ] || { echo "no running instance tagged Name=flashgate in $REGION" >&2; exit 1; }

R=/opt/flashgate/releases/$SHA
cat > "$TMP/params.json" <<EOF
{
  "executionTimeout": ["2400"],
  "commands": [
    "set -euo pipefail",
    "until [ -f /opt/flashgate/.bootstrapped ]; do echo waiting for bootstrap; sleep 10; done",
    "mkdir -p $R",
    "aws s3 cp --only-show-errors --region $REGION s3://$BUCKET/releases/$SHA.tgz /tmp/$SHA.tgz",
    "tar -xzf /tmp/$SHA.tgz -C $R && rm -f /tmp/$SHA.tgz",
    "bash $R/infra/aws/deploy.sh 2>&1"
  ]
}
EOF

echo "== deploying on $INSTANCE"
CMD=$(aws ssm send-command --instance-ids "$INSTANCE" --document-name AWS-RunShellScript \
  --comment "flashgate $SHA" --timeout-seconds 600 --parameters "file://$TMP/params.json" \
  --query Command.CommandId --output text)

status=Pending
while [[ $status == Pending || $status == InProgress || $status == Delayed ]]; do
  sleep 15
  status=$(aws ssm get-command-invocation --command-id "$CMD" --instance-id "$INSTANCE" \
    --query Status --output text 2>/dev/null || echo Pending)
  echo "   $status"
done

aws ssm get-command-invocation --command-id "$CMD" --instance-id "$INSTANCE" \
  --query '[StandardOutputContent, StandardErrorContent]' --output text
[ "$status" = Success ] || { echo "deploy $status" >&2; exit 1; }
