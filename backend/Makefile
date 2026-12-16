.PHONY: lint test build contract-check docker-build test-all

lint:
	npm run lint

test:
	npm test

build:
	VITE_WALKIE_BACKEND=server npm run build

contract-check:
	python3 scripts/ci/check_contracts.py
	python3 -m unittest discover -s scripts/ci -p "test_*.py" -v

docker-build:
	docker build -t khuu:local .

test-all: lint test build contract-check
