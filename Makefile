# Local development shortcuts. Each target wraps an npm script from package.json.
#   make dev     all five API services together (Ctrl-C stops them all)
#   make web     customer app   http://localhost:5173
#   make admin   admin app      http://localhost:5174
#   make test    unit tests in every workspace
#   make itest   integration tests against the database in .env.integration
#   make lint    eslint + prettier check
#   make pipe    every CI gate locally, with a summary (SKIP=secrets,sast,... to skip some)
# Services read their settings from the environment / .env (see .env.example).

SHELL := bash
.SHELLFLAGS := -o pipefail -c

SERVICES := booking backoffice inventory reporting partner

.PHONY: help dev web admin test itest lint pipe $(SERVICES)

help:
	@echo "make dev     run all API services (booking :4001, backoffice :4002, inventory :4003, reporting :4004, partner :4005)"
	@echo "make web     run the customer app (:5173)"
	@echo "make admin   run the admin app (:5174)"
	@echo "make <service>   run one service, e.g. make booking"
	@echo "make test    unit tests in every workspace"
	@echo "make itest   integration tests (needs .env.integration)"
	@echo "make lint    eslint + prettier check"
	@echo "make pipe    all CI gates locally: hygiene, files, rebase, docs, lint, secrets, deps,"
	@echo "             sast, tenancy, unit + coverage, frontend, api-drift, integration"
	@echo "             skip some with SKIP=secrets,sast,integration make pipe"

# Runs every service in parallel; each output line is prefixed with the service name.
dev:
	@$(MAKE) --no-print-directory -j $(words $(SERVICES)) $(SERVICES)

$(SERVICES):
	@npm run --silent dev:$@ 2>&1 | sed -u 's/^/[$@] /'

web:
	npm run dev:web

admin:
	npm run dev:admin

test:
	npm test

itest:
	npm run test:integration

lint:
	npm run lint

# Same gates as CI (.github/workflows/ci.yml), run against origin/master; see scripts/pipe.sh.
pipe:
	@bash scripts/pipe.sh
