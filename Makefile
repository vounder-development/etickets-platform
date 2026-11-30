.DEFAULT_GOAL := help
.NOTPARALLEL:

INFRA_BUILD := $(abspath .build/infra)
export CATALOG_FILE CATALOG_KIND

.PHONY: help check-aws check-release bootstrap install-deps build-web build-api infra-check plan deploy catalog-plan publish-catalog
help:
	@printf '%s\n' 'make infra-check   Check Terraform formatting and modules locally' \
	  'make bootstrap     Create or update the protected Terraform state backend' \
	  'make plan          Build the site and API and save the production Terraform plan' \
	  'make deploy        Apply the production plan and smoke-test the site and API' \
	  'make catalog-plan CATALOG_FILE=path.json      Validate and preview catalog publication' \
	  'make publish-catalog CATALOG_FILE=path.json   Publish validated catalog events' \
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

build-web: install-deps
	EPS_BUILD_ID=$$(git rev-parse HEAD) EPS_DESIGN=electric NEXT_PUBLIC_EPS_ARTBOARD_PREVIEW=0 pnpm build:web
	node infra/scripts/prepare-site.mjs apps/web/out "$(INFRA_BUILD)/site"

build-api: install-deps
	pnpm build:api

infra-check:
	terraform fmt -check -recursive infra
	TF_DATA_DIR="$(INFRA_BUILD)/validate/bootstrap" terraform -chdir=infra/bootstrap init -backend=false -lockfile=readonly -input=false
	TF_DATA_DIR="$(INFRA_BUILD)/validate/bootstrap" terraform -chdir=infra/bootstrap validate
	TF_DATA_DIR="$(INFRA_BUILD)/validate/prod" terraform -chdir=infra/environments/prod init -backend=false -lockfile=readonly -input=false
	TF_DATA_DIR="$(INFRA_BUILD)/validate/prod" terraform -chdir=infra/environments/prod validate

plan: check-aws build-web build-api
	@infra/scripts/production.sh plan "$(INFRA_BUILD)"

deploy: check-release plan
	@infra/scripts/production.sh apply "$(INFRA_BUILD)"

catalog-plan: install-deps
	@infra/scripts/production.sh catalog-plan "$(INFRA_BUILD)" "$${CATALOG_FILE:?Set CATALOG_FILE to the event manifest}"

publish-catalog: check-release install-deps
	@infra/scripts/production.sh publish-catalog "$(INFRA_BUILD)" "$${CATALOG_FILE:?Set CATALOG_FILE to the event manifest}"
