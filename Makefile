# Cloud Run + Neon. Every gcloud call uses the GCLOUD_CONFIG configuration for that one
# command, so the active (work) configuration is never switched. See deploy/README.md.
GCLOUD_CONFIG ?= personal
GCP_PROJECT   ?= vyom-api-519212
GCP_REGION    ?= asia-southeast1
SERVICE       ?= vyom-api
# 0 costs nothing while idle, but the first request then waits for a start. 1 keeps the API warm.
MIN_INSTANCES ?= 0
GCLOUD = CLOUDSDK_ACTIVE_CONFIG_NAME=$(GCLOUD_CONFIG) gcloud --project $(GCP_PROJECT)
URL = $$($(GCLOUD) run services describe $(SERVICE) --region $(GCP_REGION) --format='value(status.url)')

.PHONY: gcp-setup deploy deploy-url deploy-health deploy-logs close migrate-prod

# One time per project: enable the APIs and let the default compute service account build from source.
gcp-setup:
	$(GCLOUD) services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com
	$(GCLOUD) projects add-iam-policy-binding $(GCP_PROJECT) --condition=None --role=roles/run.builder \
		--member=serviceAccount:$$($(GCLOUD) projects describe $(GCP_PROJECT) --format='value(projectNumber)')-compute@developer.gserviceaccount.com

# Settings come from .env.production (gitignored). The owner's database URL is replaced, because the server never uses it.
# One instance at most: the login limits and each shop's share of the pool are counted in memory.
deploy:
	@test -f .env.production || { echo ".env.production missing: see deploy/README.md"; exit 1; }
	@set -e; vars=$$(mktemp); trap 'rm -f "$$vars"' EXIT; \
	node -p 'const e = util.parseEnv(fs.readFileSync(".env.production", "utf8")); delete e.PORT; e.MIGRATION_DATABASE_URL = "postgres://not-set.invalid/none"; JSON.stringify(e)' > "$$vars"; \
	$(GCLOUD) run deploy $(SERVICE) --source . --region $(GCP_REGION) --quiet \
		--allow-unauthenticated --ingress all --env-vars-file "$$vars" \
		--min-instances $(MIN_INSTANCES) --max-instances 1 --memory 512Mi

deploy-url:
	@echo "$(URL)"

deploy-health:
	@curl -fsS "$(URL)/health"; echo

deploy-logs:
	@$(GCLOUD) logging read 'resource.type="cloud_run_revision" AND resource.labels.service_name="$(SERVICE)"' \
		--freshness 1d --limit 50 --format='value(timestamp,severity,textPayload,jsonPayload.level,jsonPayload.msg,jsonPayload.req.url,jsonPayload.res.statusCode,httpRequest.status)'

# Refuse all outside requests, before a backup and a migration. `make deploy` opens the API again.
close:
	$(GCLOUD) run services update $(SERVICE) --region $(GCP_REGION) --ingress internal

# Apply pending migrations to the production database, as the owner role.
migrate-prod:
	node --env-file=.env.production scripts/migrate.ts
