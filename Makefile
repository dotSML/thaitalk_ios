.PHONY: contract-check swift-parse khuucore-test preflight test-all

contract-check:
	python3 scripts/ci/check_contracts.py
	python3 -m unittest discover -s scripts/ci -p "test_*.py" -v
	python3 backend/scripts/ci/check_contracts.py
	python3 -m unittest discover -s backend/scripts/ci -p "test_*.py" -v
	bash -n scripts/linux/*.sh .agents/skills/build-and-download-ipa/scripts/build_and_download_ipa.sh backend/scripts/ci/smoke_container.sh
	@if command -v shellcheck >/dev/null 2>&1; then shellcheck -S warning scripts/linux/*.sh .agents/skills/build-and-download-ipa/scripts/build_and_download_ipa.sh backend/scripts/ci/smoke_container.sh; else echo "[INFO] shellcheck not installed locally; enforced in GitHub Actions CI."; fi
	python3 -c 'import glob, yaml; [list(yaml.safe_load_all(open(p, encoding="utf-8"))) for p in ["project.yml"] + sorted(glob.glob(".github/workflows/*.yml")) + sorted(glob.glob("backend/infra/k8s/*.yaml"))]; print("YAML validation PASSED.")'

swift-parse:
	@if command -v swiftc >/dev/null 2>&1; then \
		find Khuu KhuuTests KhuuWidgets Packages/KhuuCore/Sources Packages/KhuuCore/Tests -name '*.swift' -print0 | xargs -0 swiftc -parse && \
		echo "Swift parse check PASSED."; \
	else \
		echo "[INFO] swiftc not installed locally; iOS CI will compile and test Swift."; \
	fi

khuucore-test:
	@if command -v swift >/dev/null 2>&1; then \
		swift test --package-path Packages/KhuuCore; \
	else \
		echo "[INFO] swift not installed locally; KhuuCore tests run in iOS CI."; \
	fi

preflight: contract-check swift-parse

test-all: preflight khuucore-test
