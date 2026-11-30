#!/bin/sh
set -eu

command=$1
build_dir=$2
region=eu-central-1
profile=vounder-prod
export AWS_PROFILE="$profile" AWS_REGION="$region" AWS_DEFAULT_REGION="$region" AWS_PAGER=""
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_SECURITY_TOKEN AWS_DEFAULT_PROFILE
unset AWS_ROLE_ARN AWS_WEB_IDENTITY_TOKEN_FILE AWS_CONTAINER_CREDENTIALS_RELATIVE_URI AWS_CONTAINER_CREDENTIALS_FULL_URI
unset AWS_CONTAINER_AUTHORIZATION_TOKEN AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE

aws_call() {
  aws --profile "$profile" --region "$region" "$@"
}

if ! account=$(aws_call configure get sso_account_id) || ! sso_session=$(aws_call configure get sso_session) ||
  [ -z "$account" ] || [ -z "$sso_session" ]; then
  printf 'Configure the AWS IAM Identity Center profile %s before deploying.\n' "$profile" >&2
  exit 1
fi
if ! authenticated_account=$(aws_call sts get-caller-identity --query Account --output text); then
  printf 'Refresh AWS SSO with aws sso login --profile %s.\n' "$profile" >&2
  exit 1
fi
if [ "$authenticated_account" != "$account" ]; then
  printf 'The AWS identity does not match the account configured in %s.\n' "$profile" >&2
  exit 1
fi

bucket="eps-terraform-$account-$region"
bootstrap_key=bootstrap/terraform.tfstate
bootstrap_dir="$build_dir/bootstrap"
prod_dir=infra/environments/prod
staging_dir=infra/environments/staging

state_key_arn() {
  aws_call kms describe-key --key-id alias/eps-terraform-state --query KeyMetadata.Arn --output text
}

init_environment_backend() {
  if ! aws_call s3api head-object --bucket "$bucket" --key "$bootstrap_key" --expected-bucket-owner "$account" >/dev/null; then
    printf 'The protected Terraform backend must be initialized with make bootstrap.\n' >&2
    return 1
  fi
  kms_key_arn=$(state_key_arn)
  terraform -chdir="$1" init -reconfigure -lockfile=readonly -input=false \
    -backend-config="bucket=$bucket" -backend-config="region=$region" \
    -backend-config="kms_key_id=$kms_key_arn"
}

staging_function_name() {
  function_name=$(terraform -chdir="$staging_dir" output -raw staging_function_name)
  if [ "$function_name" != eps-staging-api ]; then
    printf 'The Terraform output did not identify the staging function.\n' >&2
    return 1
  fi
  printf '%s\n' "$function_name"
}

prepare_bootstrap_backend() {
  cat > "$bootstrap_dir/backend.tf" <<'BACKEND'
terraform {
  backend "s3" {
    key          = "bootstrap/terraform.tfstate"
    encrypt      = true
    use_lockfile = true
  }
}
BACKEND
}

bootstrap_plan_and_apply() {
  terraform -chdir="$bootstrap_dir" validate
  terraform -chdir="$bootstrap_dir" plan -input=false -lock-timeout=5m \
    -var="aws_account_id=$account" -var="aws_region=$region" -out=bootstrap.tfplan
  terraform -chdir="$bootstrap_dir" apply -input=false -lock-timeout=5m bootstrap.tfplan
}

case "$command" in
  check)
    printf 'AWS SSO profile %s verified in %s.\n' "$profile" "$region"
    ;;
  bootstrap)
    umask 077
    mkdir -p "$bootstrap_dir"
    cp infra/bootstrap/main.tf infra/bootstrap/.terraform.lock.hcl "$bootstrap_dir/"
    if check=$(aws_call s3api head-object --bucket "$bucket" --key "$bootstrap_key" --expected-bucket-owner "$account" 2>&1); then
      prepare_bootstrap_backend
      terraform -chdir="$bootstrap_dir" init -reconfigure -lockfile=readonly -input=false \
        -backend-config="bucket=$bucket" -backend-config="region=$region" \
        -backend-config="kms_key_id=$(state_key_arn)"
      bootstrap_plan_and_apply
      exit 0
    fi
    case "$check" in
      *'(404)'*|*'(NoSuchBucket)'*) ;;
      *) printf '%s\n' "$check" >&2; exit 1 ;;
    esac

    if bucket_check=$(aws_call s3api head-bucket --bucket "$bucket" --expected-bucket-owner "$account" 2>&1); then
      if [ ! -s "$bootstrap_dir/terraform.tfstate" ]; then
        printf 'State bucket %s exists without the bootstrap state object or local state.\n' "$bucket" >&2
        exit 1
      fi
    else
      case "$bucket_check" in
        *'(404)'*|*'(NoSuchBucket)'*) ;;
        *) printf '%s\n' "$bucket_check" >&2; exit 1 ;;
      esac
    fi

    rm -f "$bootstrap_dir/backend.tf"
    terraform -chdir="$bootstrap_dir" init -reconfigure -lockfile=readonly -input=false
    bootstrap_plan_and_apply
    kms_key_arn=$(terraform -chdir="$bootstrap_dir" output -raw kms_key_arn)
    prepare_bootstrap_backend
    terraform -chdir="$bootstrap_dir" init -migrate-state -force-copy -lockfile=readonly -input=false \
      -backend-config="bucket=$bucket" -backend-config="region=$region" \
      -backend-config="kms_key_id=$kms_key_arn"
    ;;
  plan)
    umask 077
    case "${EPS_PROTOTYPE_CHECKOUT:-1}" in
      0) checkout_prototype=false ;;
      1) checkout_prototype=true ;;
      *) printf 'EPS_PROTOTYPE_CHECKOUT must be 0 or 1.\n' >&2; exit 1 ;;
    esac
    init_environment_backend "$prod_dir"
    terraform -chdir="$prod_dir" validate
    terraform -chdir="$prod_dir" plan -input=false -lock-timeout=5m \
      -var="aws_account_id=$account" -var="aws_region=$region" \
      -var="web_build_dir=$build_dir/site" -var="api_package_path=$build_dir/api.zip" \
      -var="hold_expiry_package_path=$build_dir/hold-expiry.zip" \
      -var="account_package_path=$build_dir/account.zip" \
      -var="prototype_package_path=$build_dir/prototype.zip" \
      -var="access_mail_package_path=$build_dir/access-mail.zip" \
      -var="checkout_prototype=$checkout_prototype" \
      -out="$build_dir/prod.tfplan"
    ;;
  apply)
    terraform -chdir="$prod_dir" apply -input=false -lock-timeout=5m "$build_dir/prod.tfplan"
    site_url=$(terraform -chdir="$prod_dir" output -raw site_url)
    origin_url=$(terraform -chdir="$prod_dir" output -raw origin_url)
    api_origin_url=$(terraform -chdir="$prod_dir" output -raw catalog_function_url)
    account_origin_url=$(terraform -chdir="$prod_dir" output -raw account_function_url)
    prototype_origin_url=$(terraform -chdir="$prod_dir" output -raw prototype_function_url)
    curl -fSs --max-time 15 --retry 4 --retry-all-errors -o /dev/null "$site_url/"
    curl -fSs --max-time 15 --retry 4 --retry-all-errors -o /dev/null "$site_url/evenimente/"
    missing_status=$(curl -sS --max-time 15 -o /dev/null -w '%{http_code}' "$site_url/__eps-missing-check__/")
    origin_status=$(curl -sS --max-time 15 -o /dev/null -w '%{http_code}' "$origin_url/index.html")
    if [ "$missing_status" != 404 ] || [ "$origin_status" != 403 ]; then
      printf 'Unexpected HTTP status in smoke test. Missing path: %s. Direct S3 origin: %s.\n' "$missing_status" "$origin_status" >&2
      exit 1
    fi
    for catalog_origin in "$api_origin_url" "$prototype_origin_url"; do
      api_origin_status=$(curl -sS --max-time 15 -o /dev/null -w '%{http_code}' "${catalog_origin%/}/v1/events")
      if [ "$api_origin_status" != 403 ]; then
        printf 'Direct catalog or prototype Function URL returned %s.\n' "$api_origin_status" >&2
        exit 1
      fi
    done
    if [ "$(terraform -chdir="$prod_dir" output -raw checkout_prototype)" = true ]; then
      api_origin_url=$prototype_origin_url
      callback_origin=$(terraform -chdir="$prod_dir" output -raw prototype_netopia_callback_origin)
      ipn_status=$(curl -sS --max-time 15 -o /dev/null -w '%{http_code}' \
        -H 'Content-Type: application/json' --data '{}' "$callback_origin/ipn")
      return_result=$(curl -sS --max-time 15 -o /dev/null -w '%{http_code} %{redirect_url}' \
        "$callback_origin/return/eps-deploy-smoke")
      callback_commerce_status=$(curl -sS --max-time 15 -o /dev/null -w '%{http_code}' "$callback_origin/v1/orders")
      expected_location="$site_url/payment-confirmed/?id=eps-deploy-smoke&pspReturn=1"
      if [ "$ipn_status" != 401 ] || [ "$return_result" != "303 $expected_location" ] || [ "$callback_commerce_status" != 404 ]; then
        printf 'Unexpected response from the public NETOPIA Sandbox callbacks.\n' >&2
        exit 1
      fi
      printf 'Verified the NETOPIA Sandbox IPN and browser return routes.\n'
      node infra/scripts/smoke-access.mjs "$site_url"
    fi
    node infra/scripts/smoke-catalog.mjs "$site_url" "$api_origin_url"
    node infra/scripts/smoke-account.mjs "$site_url" "$account_origin_url"
    printf 'Verified %s and its private S3, catalog, prototype and account origins.\n' "$site_url"
    ;;
  catalog-plan|publish-catalog)
    mode=plan
    if [ "$command" = publish-catalog ]; then
      mode=apply
    fi
    table=$(terraform -chdir="$prod_dir" output -raw catalog_table_name)
    actor=$(aws_call sts get-caller-identity --query Arn --output text)
    set -- --mode "$mode" --input "$3" --table "$table" --actor "$actor"
    case "${CATALOG_KIND:-programme}" in
      programme) ;;
      priced)
        inventory_table=$(terraform -chdir="$prod_dir" output -raw commerce_table_name)
        set -- "$@" --kind priced --inventory-table "$inventory_table"
        ;;
      *)
        printf 'CATALOG_KIND trebuie să fie programme sau priced.\n' >&2
        exit 1
        ;;
    esac
    node apps/api/scripts/publish-catalog.ts "$@"
    ;;
  prototype-catalog-plan|publish-prototype-catalog)
    mode=plan
    if [ "$command" = publish-prototype-catalog ]; then mode=apply; fi
    init_environment_backend "$prod_dir"
    table=$(terraform -chdir="$prod_dir" output -raw prototype_catalog_table_name)
    inventory_table=$(terraform -chdir="$prod_dir" output -raw prototype_commerce_table_name)
    actor=$(aws_call sts get-caller-identity --query Arn --output text)
    node apps/api/scripts/publish-prototype-catalog.ts "$mode" "$table" "$inventory_table" "$actor"
    ;;
  backfill-prototype-purchases|backfill-ticket-credentials)
    init_environment_backend "$prod_dir"
    table=$(terraform -chdir="$prod_dir" output -raw prototype_commerce_table_name)
    node "apps/api/scripts/$command.ts" "$table"
    ;;
  ticket-stock-plan|publish-ticket-stock)
    init_environment_backend "$prod_dir"
    table=$(terraform -chdir="$prod_dir" output -raw catalog_table_name)
    inventory_table=$(terraform -chdir="$prod_dir" output -raw commerce_table_name)
    if [ "$table" != eps-prod-catalog ] || [ "$inventory_table" != eps-prod-commerce ]; then
      printf 'The Terraform outputs did not identify the production catalogue and commerce tables.\n' >&2
      exit 1
    fi
    actor=$(aws_call sts get-caller-identity --query Arn --output text)
    mode=plan
    if [ "$command" = publish-ticket-stock ]; then
      mode=apply
    fi
    node apps/api/scripts/configure-ticket-stock.ts --mode "$mode" --table "$table" \
      --inventory-table "$inventory_table" --actor "$actor"
    ;;
  staging-plan)
    umask 077
    init_environment_backend "$staging_dir"
    terraform -chdir="$staging_dir" validate
    set --
    if [ -n "${NETOPIA_SANDBOX_SECRET_ARN:-}" ]; then
      set -- "-var=netopia_sandbox_secret_arn=$NETOPIA_SANDBOX_SECRET_ARN"
    fi
    terraform -chdir="$staging_dir" plan -input=false -lock-timeout=5m \
      -var="aws_account_id=$account" -var="aws_region=$region" \
      -var="staging_package_path=$build_dir/staging.zip" \
      -var="staging_origin=${STAGING_ORIGIN:-http://localhost:3001}" \
      -var="staging_payment_mode=${STAGING_PAYMENT_MODE:-ORDER_PREVIEW}" \
      -out="$build_dir/staging.tfplan" "$@"
    ;;
  staging-apply)
    terraform -chdir="$staging_dir" apply -input=false -lock-timeout=5m "$build_dir/staging.tfplan"
    function_name=$(staging_function_name)
    invocation=$(aws_call lambda invoke --function-name "$function_name" --qualifier live --invocation-type DryRun \
      --query StatusCode --output text /dev/null)
    [ "$invocation" = 204 ]
    printf 'Verified IAM access to %s:live.\n' "$function_name"
    ;;
  staging-seed)
    init_environment_backend "$staging_dir"
    table=$(terraform -chdir="$staging_dir" output -raw catalog_table_name)
    inventory_table=$(terraform -chdir="$staging_dir" output -raw commerce_table_name)
    if [ "$table" != eps-staging-catalog ] || [ "$inventory_table" != eps-staging-commerce ]; then
      printf 'The Terraform outputs did not identify the staging tables.\n' >&2
      exit 1
    fi
    actor=$(aws_call sts get-caller-identity --query Arn --output text)
    node apps/api/scripts/publish-catalog.ts --mode apply --input catalog/staging-fixtures.json \
      --table "$table" --inventory-table "$inventory_table" --kind priced --actor "$actor"
    ;;
  netopia-sandbox-secret)
    init_environment_backend "$staging_dir" < /dev/null
    secret_arn=$(terraform -chdir="$staging_dir" output -raw netopia_sandbox_secret_arn)
    if [ -t 0 ]; then
      terminal_settings=$(stty -g)
      trap 'stty "$terminal_settings"' EXIT
      stty -echo
      printf '%s\n' 'Paste one JSON line with apiKey and posSignature.' >&2
    fi
    node apps/api/scripts/store-netopia-sandbox-secret.ts "$secret_arn"
    ;;
  staging-serve)
    init_environment_backend "$staging_dir"
    EPS_STAGING_FUNCTION_NAME=$(staging_function_name)
    STAGING_ORIGIN=$(terraform -chdir="$staging_dir" output -raw staging_origin)
    export EPS_STAGING_FUNCTION_NAME STAGING_ORIGIN
    export EPS_STAGING_FUNCTION_QUALIFIER=live EPS_STAGING_SITE_DIR="$build_dir/staging-site"
    exec node apps/api/src/staging-proxy.ts
    ;;
  *)
    printf 'Unknown deployment action: %s.\n' "$command" >&2
    exit 1
    ;;
esac
