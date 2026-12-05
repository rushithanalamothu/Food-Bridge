.PHONY: setup api web infra up down migrate contracts check integration worker

setup:
	uv sync --locked
	npm ci

api:
	uv run uvicorn foodbridge.api.main:app --reload --host 127.0.0.1 --port 8000 --no-access-log

web:
	npm run dev

infra:
	docker compose up -d db redis

up:
	docker compose up --build -d

down:
	docker compose down

migrate:
	uv run alembic -c backend/alembic.ini upgrade head

contracts:
	uv run python scripts/export_contracts.py
	npm run contracts:types

check:
	uv run ruff check .
	uv run ruff format --check .
	uv run pytest -m "not integration"
	npm run format:check
	npm run typecheck
	npm test
	npm run build
	uv run python scripts/export_contracts.py --check
	npm run contracts:types -- --check
	uv run python scripts/check_docs.py
	docker compose config --quiet

integration:
	FOODBRIDGE_RUN_INTEGRATION=1 uv run pytest -m integration

# Example: make worker QUEUE=intake
worker:
	uv run celery -A foodbridge.agents.celery_app:celery_app worker -Q $(QUEUE) --loglevel=INFO --concurrency=1

.PHONY: seed-intake-demo intake-relay
seed-intake-demo:
	uv run python scripts/seed_intake_demo.py

intake-relay:
	uv run python -m foodbridge.agents.intake.relay

.PHONY: seed-workflow-demo workflow-runtime smoke-workflow
seed-workflow-demo:
	uv run python scripts/seed_workflow_demo.py

workflow-runtime:
	uv run python -m foodbridge.agents.orchestrator.runtime

smoke-workflow:
	uv run python scripts/smoke_workflow.py

.PHONY: routing-setup routing-up seed-matching-demo smoke-matching
routing-setup:
	bash scripts/setup_local_routing.sh

routing-up:
	docker compose --profile routing up -d routing

seed-matching-demo:
	uv run python -m scripts.seed_matching_demo

smoke-matching:
	uv run python -m scripts.smoke_matching

# Isolated release stack (Keycloak login). Applies every private deploy/runtime/compose.*.yml
# override and mirrors its SMTP account into Keycloak. release-down keeps volumes.
.PHONY: release-up release-down release-status
release-up:
	bash scripts/release_stack.sh up

release-down:
	bash scripts/release_stack.sh down

release-status:
	bash scripts/release_stack.sh status
