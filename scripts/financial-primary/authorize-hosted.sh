#!/usr/bin/env bash
# Run as the project administrator in Google Cloud Shell, once for this rehearsal.
set -euo pipefail
project=gen-lang-client-0220403581
number=651001972004
pool=vp-pr78-hosted
sa="vp-pr78-sandbox@$project.iam.gserviceaccount.com"
revision="${1:?Expected the reviewed rehearsal commit}"
[[ "$revision" =~ ^[0-9a-f]{40}$ ]] || exit 2
[[ "$(gcloud projects describe "$project" --format='value(projectNumber)')" == "$number" ]] || { echo 'Project mismatch'; exit 1; }
[[ "$(gcloud iam service-accounts describe "$sa" --project="$project" --format='value(displayName)')" == 'Vacation Portal PR78 sandbox only' ]] || { echo 'Account mismatch'; exit 1; }
ref=refs/heads/feature/financial-primary-isolated-preview
workflow="RetributionAmiss/Vacation-Portal/.github/workflows/pr78-delivery.yml@$ref"
condition="assertion.repository_owner_id=='159307372' && assertion.repository_id=='1336212446' && assertion.ref=='$ref' && assertion.event_name=='push' && assertion.workflow_ref=='$workflow' && assertion.sha=='$revision' && assertion.workflow_sha=='$revision' && assertion.runner_environment=='github-hosted'"
args=(--project="$project" --location=global)

# Stop on any existing pool rather than giving a preexisting provider access.
gcloud iam workload-identity-pools create "$pool" "${args[@]}" --display-name='VP PR78 hosted'
gcloud iam workload-identity-pools providers create-oidc github "${args[@]}" \
  --workload-identity-pool="$pool" --issuer-uri=https://token.actions.githubusercontent.com \
  --attribute-mapping='google.subject=assertion.sha' --attribute-condition="$condition"
expiry=$(date -u -d '+2 hours' +%Y-%m-%dT%H:%M:%SZ)
gcloud iam service-accounts add-iam-policy-binding "$sa" --project="$project" \
  --role=roles/iam.workloadIdentityUser \
  --member="principal://iam.googleapis.com/projects/$number/locations/global/workloadIdentityPools/$pool/subject/$revision" \
  --condition="expression=request.time < timestamp(\"$expiry\"),title=PR78HostedDelivery" >/dev/null
echo "PR78 sandbox workflow authorized until $expiry"
