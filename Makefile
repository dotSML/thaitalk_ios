.PHONY: contract-check test-all

contract-check:
	python3 scripts/ci/check_contracts.py
	python3 -m unittest discover -s scripts/ci -p "test_*.py" -v
	bash -n scripts/linux/*.sh
	@if command -v shellcheck >/dev/null 2>&1; then shellcheck -S warning scripts/linux/*.sh; else echo "[INFO] shellcheck not installed locally; enforced in GitHub Actions CI."; fi
	python3 -c 'import glob, yaml; [list(yaml.safe_load_all(open(p, encoding="utf-8"))) for p in ["project.yml"] + sorted(glob.glob(".github/workflows/*.yml"))]; print("YAML validation PASSED.")'

test-all: contract-check
