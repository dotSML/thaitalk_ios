.PHONY: contract-check test-all

contract-check:
	python3 scripts/ci/check_contracts.py
	python3 -m unittest discover -s scripts/ci -p "test_*.py" -v
	bash -n scripts/linux/*.sh

test-all: contract-check
