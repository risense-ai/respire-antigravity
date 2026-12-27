REPO_ROOT := $(realpath $(dir $(lastword $(MAKEFILE_LIST))))
ifneq ($(realpath $(CURDIR)),$(REPO_ROOT))
$(error Run make from the repository root: $(REPO_ROOT))
endif

.DEFAULT_GOAL := check
.PHONY: setup build test check

setup:
	node --version

build:
	node --check scripts/activity.mjs
	node --check scripts/archive.mjs
	node --check scripts/agy.mjs
	node --check scripts/archive-bridge.mjs
	node --check scripts/mcp-server.mjs
	node --check scripts/openapi.mjs
	node --check scripts/hook.mjs
	node --check scripts/memory.mjs
	node --check scripts/runtime.mjs
	node --check scripts/respire-runtime-client.mjs
	node --check scripts/update.mjs
	node --check scripts/checks/check-all.mjs

test:
	node --test tests/guards.test.mjs tests/runtime.test.mjs tests/archive.test.mjs

check:
	node scripts/checks/check-all.mjs
	$(MAKE) build
