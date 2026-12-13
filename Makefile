.PHONY: help test build package install install-vscode release release-patch release-minor release-major release-install

ANTIGRAVITY_CLI ?= /Applications/Antigravity IDE.app/Contents/Resources/app/bin/antigravity-ide
VSCODE_CLI ?= code
VERSION ?=

help:
	@echo "AI Gateway Chat - Release & Install Targets"
	@echo ""
	@echo "  make test                         Run typecheck and unit tests"
	@echo "  make build                        Compile extension bundle"
	@echo "  make package                      Run tests and package .vsix"
	@echo "  make install                      Package and install .vsix into Antigravity IDE"
	@echo "  make install-vscode               Package and install .vsix into VS Code"
	@echo "  make release VERSION=0.8.0        Test, bump version, package, commit, tag, and push"
	@echo "  make release-patch                Bump patch version, tag, and push"
	@echo "  make release-minor                Bump minor version, tag, and push"
	@echo "  make release-major                Bump major version, tag, and push"
	@echo "  make release-install VERSION=0.8.0  Release and install into Antigravity IDE"

test:
	npm run typecheck && npm test

build:
	npm run compile

package: test
	npm run package

install: package
	@PKG_NAME=$$(node -p "require('./package.json').name"); \
	PKG_VER=$$(node -p "require('./package.json').version"); \
	"$(ANTIGRAVITY_CLI)" --install-extension "./$$PKG_NAME-$$PKG_VER.vsix" --force

install-vscode: package
	@PKG_NAME=$$(node -p "require('./package.json').name"); \
	PKG_VER=$$(node -p "require('./package.json').version"); \
	"$(VSCODE_CLI)" --install-extension "./$$PKG_NAME-$$PKG_VER.vsix" --force

release:
	@if [ -z "$(VERSION)" ]; then \
		echo "Usage: make release VERSION=<semver|patch|minor|major>"; \
		exit 1; \
	fi
	npm run typecheck && npm test
	npm version "$(VERSION)" --no-git-tag-version --allow-same-version
	@VER=$$(node -p "require('./package.json').version"); \
	TAG="v$$VER"; \
	if git rev-parse -q --verify "refs/tags/$$TAG" >/dev/null; then \
		echo "Error: git tag $$TAG already exists."; \
		exit 1; \
	fi; \
	npm run package; \
	git add package.json package-lock.json; \
	if ! git diff --cached --quiet; then \
		git commit -m "Release $$TAG"; \
	fi; \
	git tag "$$TAG"; \
	git push -u origin HEAD && git push origin "$$TAG"

release-patch:
	$(MAKE) release VERSION=patch

release-minor:
	$(MAKE) release VERSION=minor

release-major:
	$(MAKE) release VERSION=major

release-install:
	$(MAKE) release VERSION=$(VERSION)
	$(MAKE) install
