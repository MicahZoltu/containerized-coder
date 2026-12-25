# syntax=docker/dockerfile:1.4

###
# Bun Snapshot Base
###
FROM oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS bun-base
# The snapshot's InRelease files are past Valid-Until by design, so this waiver disables apt's valid-until check.
COPY <<-'EOF' /etc/apt/apt.conf.d/99snapshot
	Acquire::Check-Valid-Until "false";
EOF
# The seds must select the snapshot; the assertions and the checksums below fail if they do not.
RUN <<-'EOF'
	# Point apt at the Debian snapshot and verify its InRelease digests.
	set -eux
	sed -i 's|^URIs:|# URIs:|' /etc/apt/sources.list.d/debian.sources
	sed -i 's|^# http://snapshot|URIs: http://snapshot|' /etc/apt/sources.list.d/debian.sources
	rm -f /etc/apt/sources.list
	test -z "$(grep -riE '^[[:space:]]*(uris:|deb)' /etc/apt/sources.list.d/ | grep -vF '://snapshot.debian.org/')"
	test -n "$(grep -rF 'URIs: http://snapshot.debian.org/' /etc/apt/sources.list.d/)"
	rm -rf /var/lib/apt/lists/*
	apt-get update
	# Supply chain attack protection: Ensure apt-get update yields archive lists that match expected.  Protects all `apt-get install`s against supply chain attacks.
	sha256sum -c <<-'SUMS'
		6594343424d41a49919534585b630ece98cdacf3ce0eb9a9000b77a215401399  /var/lib/apt/lists/snapshot.debian.org_archive_debian-security_20261123T000000Z_dists_trixie-security_InRelease
		076b8950d0c42ed99c37e0c689487eab8d4fc918bbe17a92995568ad2d357469  /var/lib/apt/lists/snapshot.debian.org_archive_debian_20261123T000000Z_dists_trixie-updates_InRelease
		bfacad4ca61899ce20d4a0d439f29339f66541561b67506364efb88e27dee870  /var/lib/apt/lists/snapshot.debian.org_archive_debian_20261123T000000Z_dists_trixie_InRelease
	SUMS
EOF

###
# Stage 1: Extension Builder
###
FROM bun-base AS extension-builder

WORKDIR /build

RUN --mount=type=cache,target=/var/cache/apt/archives,sharing=locked apt-get install -y --no-install-recommends zip

# Cache dependecy layer
COPY vscode-gui-old/package.json vscode-gui-old/bun.lock ./
RUN --mount=type=cache,target=/root/.bun/install/cache bun install --frozen-lockfile

# Copy remaining extension files
COPY vscode-gui-old/tsconfig.json ./
COPY vscode-gui-old/extension-host ./extension-host
COPY vscode-gui-old/script ./script
COPY vscode-gui-old/webview ./webview
COPY vscode-gui-old/README.md ./
RUN bun run package


###
# Stage 2: OpenCode Builder
###
FROM bun-base AS opencode-builder

WORKDIR /build

RUN --mount=type=cache,target=/var/cache/apt/archives,sharing=locked apt-get install -y --no-install-recommends git ca-certificates

RUN git clone --depth 1 --branch v1.18.5 https://github.com/anomalyco/opencode.git .
RUN git fetch --tags
RUN test "$(git rev-parse HEAD)" = "e5cc278dec9294a627a7b05f47ce6a564408c1a2"

# Apply patch: Add focusable={false} to Session component
RUN sed -i '/scrollAcceleration={scrollAcceleration()}/a\                focusable={false}' /build/packages/tui/src/routes/session/index.tsx

# Bun 1.5 applies patches strictly; remove extra indentation from three context lines in the photon patch.
RUN sed -i -e '277,279s/^ //' patches/@silvia-odwyer%2Fphoton-node@0.3.4.patch

RUN --mount=type=cache,target=/root/.bun/install/cache bun install --ignore-scripts --frozen-lockfile
RUN cd packages/opencode && bun run build -- --single --skip-install

# Resolve symlinks in place for images folder
# RUN find /build/sdks/vscode/images -type l -exec sh -c 'cp -L "$1" "$1.tmp" && mv "$1.tmp" "$1"' _ {} \;

RUN --mount=type=cache,target=/root/.bun/install/cache <<-EOF
	# Use the publish script to package only, with bun only (no NPM)
	set -e
	cd sdks/vscode
	sed -i -e '/vsce publish/s/^/# /' -e '/ovsx/s/^/# /' ./script/publish
	sed -i 's/^vsce package/bun x @vscode\/vsce package/' ./script/publish
	sed -i '/"vscode:prepublish":/d' ./package.json
	bun install --frozen-lockfile
	bun run package
	./script/publish
EOF


###
# Stage 3: Final Runtime Image
###
FROM ghcr.io/coder/code-server:4.151.0-trixie@sha256:b38b1610d4571f3d63ef45ee6382ec5737fc333224f3e2e5a10e53bcead028ea AS base
# The snapshot's InRelease files are past Valid-Until by design, so this waiver disables apt's valid-until check.
COPY <<-'EOF' /etc/apt/apt.conf.d/99snapshot
	Acquire::Check-Valid-Until "false";
EOF
# The seds must select the snapshot; the assertions and the checksums below fail if they do not.
RUN <<-'EOF'
	# Point apt at the Debian snapshot and verify its InRelease digests.
	set -eux
	sudo sed -i 's|^URIs:|# URIs:|' /etc/apt/sources.list.d/debian.sources
	sudo sed -i 's|^# http://snapshot|URIs: http://snapshot|' /etc/apt/sources.list.d/debian.sources
	# The code-server image installed newer security packages than its base layer snapshot, so use a matching snapshot.
	sudo sed -i 's|/20261123T000000Z|/20261218T000000Z|g' /etc/apt/sources.list.d/debian.sources
	sudo rm -f /etc/apt/sources.list
	test -z "$(sudo grep -riE '^[[:space:]]*(uris:|deb)' /etc/apt/sources.list.d/ | grep -vF '://snapshot.debian.org/')"
	test -n "$(sudo grep -rF 'URIs: http://snapshot.debian.org/' /etc/apt/sources.list.d/)"
	sudo rm -rf /var/lib/apt/lists/*
	sudo apt-get update
	sudo sha256sum -c <<-'SUMS'
		1b3de5bf429f8d0cb1408dfee43717c288725dcb1c28f223288f822ead80bd5f  /var/lib/apt/lists/snapshot.debian.org_archive_debian-security_20261218T000000Z_dists_trixie-security_InRelease
		4d0ac917d1bc088ab2e6ed2cacb58b87aadb9f19352e3543f80fef76fefa115d  /var/lib/apt/lists/snapshot.debian.org_archive_debian_20261218T000000Z_dists_trixie-updates_InRelease
		bfacad4ca61899ce20d4a0d439f29339f66541561b67506364efb88e27dee870  /var/lib/apt/lists/snapshot.debian.org_archive_debian_20261218T000000Z_dists_trixie_InRelease
	SUMS
EOF

RUN --mount=type=cache,target=/var/cache/apt/archives,sharing=locked sudo apt-get install -y --no-install-recommends jq

# Copy OpenCode binary to /usr/local/bin (on PATH, executable by all users)
COPY --from=opencode-builder /build/packages/opencode/dist/opencode-linux-x64/bin/opencode /usr/local/bin/opencode
RUN sudo chmod +x /usr/local/bin/opencode

RUN <<-EOF
	# Download EditorConfig extension
	set -e
	curl -fsSL -o /tmp/editorconfig.vsix "https://open-vsx.org/api/EditorConfig/EditorConfig/0.17.4/file/EditorConfig.EditorConfig-0.17.4.vsix"
	echo "3183d8852280c60699d148a3c54fb188ee070cf2ed5c6ca684dfb66264debfc3  /tmp/editorconfig.vsix" | sha256sum -c -
EOF

# Install extensions from packaged vsix
COPY --from=extension-builder /build/opencode-gui-0.1.0.vsix /tmp/opencode-gui-0.1.0.vsix
COPY --from=opencode-builder /build/sdks/vscode/dist/opencode.vsix /tmp/opencode.vsix
RUN /usr/bin/code-server --install-extension /tmp/opencode.vsix --install-extension /tmp/opencode-gui-0.1.0.vsix --install-extension /tmp/editorconfig.vsix

# Setup initial configuration of code-server
COPY <<-EOF /home/coder/.local/share/code-server/User/settings.json
{
	"chat.disableAIFeatures": true,
	"workbench.colorTheme": "Default Dark+",
	"workbench.secondarySideBar.defaultVisibility": "hidden",
	"workbench.startupEditor": "none"
}
EOF
ENV PORT=8080
ENV CODE_SERVER_HOST=0.0.0.0
ENV CS_DISABLE_GETTING_STARTED_OVERRIDE=1
ENV CODE_SERVER_APP_NAME=code-server
RUN git config --global --add safe.directory '*'
RUN git config --global core.editor "code-server --wait"

# Create workspace directory
WORKDIR /workspace
VOLUME /workspace
EXPOSE 8080

# Use code-server directly (pre-installed, no download needed)
# Extensions are loaded from ~/.local/share/code-server/extensions by default
# Note: --disable-telemetry and --disable-workspace-trust have no env var equivalents
ENTRYPOINT ["/usr/bin/code-server", "--disable-telemetry", "--disable-workspace-trust", "--disable-update-check", "--auth", "none", "/workspace"]


###
# Bun Version
###
FROM base AS with-bun

RUN --mount=type=cache,target=/var/cache/apt/archives,sharing=locked sudo apt-get install -y --no-install-recommends unzip

RUN <<-EOF
	# install bun
	set -e
	curl -fsSL -o /tmp/bun.zip "https://github.com/oven-sh/bun/releases/download/bun-v1.5.0/bun-linux-x64.zip"
	echo "a88270d43012c3dd0bf41f1977af753851c383b179c889ae1dba822c43533b8e  /tmp/bun.zip" | sha256sum -c -
	unzip /tmp/bun.zip -d /tmp/bun-extract
	sudo mv /tmp/bun-extract/bun-linux-x64/bun /usr/local/bin/bun
	sudo chmod +x /usr/local/bin/bun
	rm -rf /tmp/bun.zip /tmp/bun-extract
EOF


###
# Rust Version
###
FROM base AS with-rust

RUN --mount=type=cache,target=/var/cache/apt/archives,sharing=locked sudo apt-get install -y --no-install-recommends xz-utils gcc libc6-dev gcc-mingw-w64-x86-64-win32

RUN <<-EOF
	# install rust
	set -e
	curl -fsSL -o /tmp/rust.tar.xz https://static.rust-lang.org/dist/rust-1.100.1-x86_64-unknown-linux-gnu.tar.xz
	echo "cf0d1dc00dbccc0bc63ec0bdb3da8bafe3e969cb3fbfa36dc5e6205467a50fea  /tmp/rust.tar.xz" | sha256sum -c -
	mkdir -p /tmp/rust-stage
	tar -xJf /tmp/rust.tar.xz -C /tmp/rust-stage --strip-components=1
	sudo sh /tmp/rust-stage/install.sh --prefix=/usr/local --without=rust-docs,rust-docs-json-preview
	rm -rf /tmp/rust-stage /tmp/rust.tar.xz
EOF

RUN <<-EOF
	# install the rust standard library for the x86_64-pc-windows-gnu cross-compile target.
	set -e
	curl -fsSL -o /tmp/rust-std-windows-gnu.tar.xz https://static.rust-lang.org/dist/rust-std-1.100.1-x86_64-pc-windows-gnu.tar.xz
	echo "3a0f58898d137dd68c8cfc3533989914420d7f4135cde62fbefec2d9a83058d6  /tmp/rust-std-windows-gnu.tar.xz" | sha256sum -c -
	mkdir -p /tmp/rust-std-stage
	tar -xJf /tmp/rust-std-windows-gnu.tar.xz -C /tmp/rust-std-stage --strip-components=1
	sudo sh /tmp/rust-std-stage/install.sh --prefix=/usr/local
	rm -rf /tmp/rust-std-stage /tmp/rust-std-windows-gnu.tar.xz
EOF

RUN <<-EOF
	# install rust-analyzer extension
	set -e
	curl -fsSL -o /tmp/rust-analyzer.vsix "https://open-vsx.org/api/rust-lang/rust-analyzer/0.4.3166/file/rust-lang.rust-analyzer-0.4.3166.vsix"
	echo "05a60e6f91ad850818cb719a62da0f6179d9648e3e22fa8165f0e9626955573d  /tmp/rust-analyzer.vsix" | sha256sum -c -
	/usr/bin/code-server --install-extension /tmp/rust-analyzer.vsix
	rm -f /tmp/rust-analyzer.vsix
EOF

RUN <<-'EOF'
	# Configure code-server to use the system-wide rust-analyzer binary.
	set -e
	settings=/home/coder/.local/share/code-server/User/settings.json
	jq --tab '. + {
		"rust-analyzer.server.path": "/usr/local/bin/rust-analyzer"
	}' "$settings" > /tmp/settings.json
	sudo install -m 0644 /tmp/settings.json "$settings"
	rm -f /tmp/settings.json
EOF


###
# Zig Version
###
FROM base AS with-zig

RUN --mount=type=cache,target=/var/cache/apt/archives,sharing=locked sudo apt-get install -y --no-install-recommends xz-utils

RUN <<-EOF
	# install zig
	set -e
	curl -fsSL --proto '=https' --tlsv1.2 -o /tmp/zig.tar.xz "https://ziglang.org/download/0.17.1/zig-x86_64-linux-0.17.1.tar.xz"
	echo "3581863e3cbcfd0fce0efc682ce7e9e93da96668a977791d356a26d2a7e9b17a  /tmp/zig.tar.xz" | sha256sum -c -
	sudo mkdir -p /usr/local/zig
	sudo tar -xJf /tmp/zig.tar.xz -C /usr/local/zig --strip-components=1
	sudo ln -s /usr/local/zig/zig /usr/local/bin/zig
	rm -f /tmp/zig.tar.xz
EOF

RUN <<-EOF
	# install zls
	set -e
	curl -fsSL --proto '=https' --tlsv1.2 -o /tmp/zls.tar.xz "https://github.com/zigtools/zls/releases/download/0.17.1/zls-x86_64-linux.tar.xz"
	echo "ea33f60cf1dc01bffd8c3894ebbef1979268b4e3377851fa1beb5366d369c183  /tmp/zls.tar.xz" | sha256sum -c -
	mkdir -p /tmp/zls-stage
	tar -xJf /tmp/zls.tar.xz -C /tmp/zls-stage
	sudo install -m 0755 /tmp/zls-stage/zls /usr/local/bin/zls
	rm -rf /tmp/zls-stage /tmp/zls.tar.xz
EOF

RUN <<-EOF
	# install zig extension
	set -e
	curl -fsSL -o /tmp/zig.vsix "https://open-vsx.org/api/ziglang/vscode-zig/0.7.1/file/ziglang.vscode-zig-0.7.1.vsix"
	echo "8812de711a4a06484a7fd9ae73d1ed08f1b12657e25ba8963773aa36904d0493  /tmp/zig.vsix" | sha256sum -c -
	/usr/bin/code-server --install-extension /tmp/zig.vsix
	rm -f /tmp/zig.vsix
EOF

RUN <<-'EOF'
	# Configure code-server to use the system-wide Zig and ZLS binaries.
	set -e
	settings=/home/coder/.local/share/code-server/User/settings.json
	jq --tab '. + {
		"zig.path": "/usr/local/bin/zig",
		"zig.zls.enabled": "on",
		"zig.zls.path": "/usr/local/bin/zls"
	}' "$settings" > /tmp/settings.json
	sudo install -m 0644 /tmp/settings.json "$settings"
	rm -f /tmp/settings.json
EOF
