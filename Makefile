.DEFAULT_GOAL := help
.NOTPARALLEL:

INFRA_BUILD := $(abspath .build/infra)
export CATALOG_FILE CATALOG_KIND STAGING_ORIGIN STAGING_PAYMENT_MODE NETOPIA_SANDBOX_SECRET_ARN
export EPS_PROTOTYPE_CHECKOUT

.PHONY: help check-aws check-release bootstrap install-deps export-web build-web build-api infra-check plan deploy catalog-plan publish-catalog ticket-stock-plan publish-ticket-stock prototype-catalog-plan publish-prototype-catalog backfill-prototype-purchases backfill-ticket-credentials staging-plan deploy-staging staging-seed build-staging-web staging-serve purchase-demo queue-demo squad-demo netopia-sandbox-secret
help:
	@printf '%s\n' 'make infra-check   Check Terraform formatting and modules locally' \
	  'make bootstrap     Create or update the protected Terraform state backend' \
	  'make plan          Build the site and API and save the production Terraform plan' \
	  'make deploy        Apply the production plan and smoke-test the site and API' \
	  'EPS_PROTOTYPE_CHECKOUT=0 make deploy  Keep the programme catalog while provisioning the prototype' \
	  'make staging-plan  Build the API and plan the private AWS integration environment' \
	  'make deploy-staging  Apply the private AWS integration environment' \
	  'make staging-seed  Publish the synthetic staging fixtures' \
	  'make netopia-sandbox-secret  Store staging merchant credentials from standard input' \
	  'make build-staging-web  Rebuild the private staging site files' \
	  'make staging-serve  Serve the staging browser experience on loopback' \
	  'make purchase-demo  Try simulated ticket purchases on localhost:3002' \
	  'make queue-demo     Try the waiting room with synthetic visitors on localhost:3003' \
	  'make squad-demo     Try Pulse în Parc with seeded squads and wristbands on localhost:3004' \
	  'make catalog-plan CATALOG_FILE=path.json      Validate and preview catalog publication' \
	  'make publish-catalog CATALOG_FILE=path.json   Publish validated catalog events' \
	  'make ticket-stock-plan                      Preview production ticket category capacity' \
	  'make publish-ticket-stock                   Set production ticket category capacity' \
	  'make prototype-catalog-plan                 Preview changes to the public prototype catalogue' \
	  'make publish-prototype-catalog              Publish the official tariffs to the prototype' \
	  'make backfill-prototype-purchases            Index issued prototype purchases for verified accounts' \
	  'make backfill-ticket-credentials             Index already issued QR codes for gate scans' \
	  'CATALOG_KIND=priced                          Include EPS offers with their stock'

check-aws:
	@infra/scripts/production.sh check "$(INFRA_BUILD)"

check-release:
	@set -eu; \
	  if [ "$$(git branch --show-current)" != main ] || [ -n "$$(git status --porcelain)" ]; then \
	    printf '%s\n' 'Deploy requires a clean main working tree.' >&2; exit 1; \
	  fi; \
	  local_commit=$$(git rev-parse HEAD); \
	  remote_ref=$$(git ls-remote --exit-code origin refs/heads/main); \
	  remote_commit=$$(printf '%s\n' "$$remote_ref" | cut -f1); \
	  if [ "$$local_commit" != "$$remote_commit" ]; then \
	    printf '%s\n' 'Push the current main commit to origin before deploying.' >&2; exit 1; \
	  fi

bootstrap:
	@infra/scripts/production.sh bootstrap "$(INFRA_BUILD)"

install-deps:
	pnpm install --frozen-lockfile

export-web: install-deps
	EPS_BUILD_ID=$$(git rev-parse HEAD) EPS_DESIGN=electric NEXT_PUBLIC_EPS_ARTBOARD_PREVIEW=0 pnpm build:web

build-web: export-web
	node infra/scripts/prepare-site.mjs apps/web/out "$(INFRA_BUILD)/site"

build-api: install-deps
	pnpm build:api

infra-check:
	terraform fmt -check -recursive infra
	TF_DATA_DIR="$(INFRA_BUILD)/validate/bootstrap" terraform -chdir=infra/bootstrap init -backend=false -lockfile=readonly -input=false
	TF_DATA_DIR="$(INFRA_BUILD)/validate/bootstrap" terraform -chdir=infra/bootstrap validate
	TF_DATA_DIR="$(INFRA_BUILD)/validate/prod" terraform -chdir=infra/environments/prod init -backend=false -lockfile=readonly -input=false
	TF_DATA_DIR="$(INFRA_BUILD)/validate/prod" terraform -chdir=infra/environments/prod validate
	TF_DATA_DIR="$(INFRA_BUILD)/validate/staging" terraform -chdir=infra/environments/staging init -backend=false -lockfile=readonly -input=false
	TF_DATA_DIR="$(INFRA_BUILD)/validate/staging" terraform -chdir=infra/environments/staging validate

plan: check-aws build-web build-api
	@infra/scripts/production.sh plan "$(INFRA_BUILD)"

deploy: check-release plan
	@infra/scripts/production.sh apply "$(INFRA_BUILD)"

catalog-plan: install-deps
	@infra/scripts/production.sh catalog-plan "$(INFRA_BUILD)" "$${CATALOG_FILE:?Set CATALOG_FILE to the event manifest}"

publish-catalog: check-release install-deps
	@infra/scripts/production.sh publish-catalog "$(INFRA_BUILD)" "$${CATALOG_FILE:?Set CATALOG_FILE to the event manifest}"

ticket-stock-plan: install-deps
	@infra/scripts/production.sh ticket-stock-plan "$(INFRA_BUILD)"

publish-ticket-stock: check-release install-deps
	@infra/scripts/production.sh publish-ticket-stock "$(INFRA_BUILD)"

prototype-catalog-plan: install-deps
	@infra/scripts/production.sh prototype-catalog-plan "$(INFRA_BUILD)"

publish-prototype-catalog: check-release install-deps
	@infra/scripts/production.sh publish-prototype-catalog "$(INFRA_BUILD)"

backfill-prototype-purchases: check-release install-deps
	@infra/scripts/production.sh backfill-prototype-purchases "$(INFRA_BUILD)"

backfill-ticket-credentials: check-release install-deps
	@infra/scripts/production.sh backfill-ticket-credentials "$(INFRA_BUILD)"

staging-plan: check-aws build-api
	@infra/scripts/production.sh staging-plan "$(INFRA_BUILD)"

deploy-staging: check-release staging-plan
	@infra/scripts/production.sh staging-apply "$(INFRA_BUILD)"

staging-seed: check-release install-deps
	@infra/scripts/production.sh staging-seed "$(INFRA_BUILD)"

netopia-sandbox-secret: check-release install-deps
	@infra/scripts/production.sh netopia-sandbox-secret "$(INFRA_BUILD)"

build-staging-web: export-web
	node infra/scripts/prepare-site.mjs apps/web/out "$(INFRA_BUILD)/staging-site"

staging-serve: check-aws build-staging-web
	@infra/scripts/production.sh staging-serve "$(INFRA_BUILD)"

purchase-demo: export-web
	EPS_PROFILE=local PORT=3002 EPS_LOCAL_PURCHASE_DEMO=1 pnpm start:local

queue-demo: export-web
	EPS_PROFILE=local PORT=3003 EPS_LOCAL_QUEUE_DEMO=1 pnpm start:local

squad-demo: export-web
	EPS_PROFILE=local PORT=3004 EPS_LOCAL_SQUAD_DEMO=1 pnpm start:local
