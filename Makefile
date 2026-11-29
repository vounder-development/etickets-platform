.DEFAULT_GOAL := help
.NOTPARALLEL:

INFRA_BUILD := $(abspath .build/infra)

.PHONY: help check-aws check-release bootstrap build-web infra-check plan deploy
help:
	@printf '%s\n' 'make infra-check   Check Terraform formatting and modules locally' \
	  'make bootstrap     Create or update the protected Terraform state backend' \
	  'make plan          Build the site and save its production Terraform plan' \
	  'make deploy        Apply the freshly generated production plan and smoke-test the site'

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

build-web:
	pnpm install --frozen-lockfile
	EPS_BUILD_ID=$$(git rev-parse HEAD) EPS_DESIGN=electric NEXT_PUBLIC_EPS_ARTBOARD_PREVIEW=0 pnpm build:web
	node infra/scripts/prepare-site.mjs apps/web/out "$(INFRA_BUILD)/site"

infra-check:
	terraform fmt -check -recursive infra
	terraform -chdir=infra/bootstrap init -backend=false -lockfile=readonly -input=false
	terraform -chdir=infra/bootstrap validate
	terraform -chdir=infra/environments/prod init -backend=false -lockfile=readonly -input=false
	terraform -chdir=infra/environments/prod validate

plan: check-aws build-web
	@infra/scripts/production.sh plan "$(INFRA_BUILD)"

deploy: check-release plan
	@infra/scripts/production.sh apply "$(INFRA_BUILD)"
