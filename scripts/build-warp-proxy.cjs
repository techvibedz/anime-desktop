// Builds wireproxy (userspace WireGuard → local SOCKS5) for the automatic
// anime3rb bypass (electron/bypass.ts). Pinned like the WebView2 helper: an
// exact Go release checked against go.dev's SHA-256, and an exact wireproxy
// tag fetched through Go's checksum-verified module proxy. Both targets are
// cross-compiled (CGO off); each installer packages only its own binary.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');

const GO_VERSION = '1.27.4';
const GO_ARCHIVES = {
  win32: { file: `go${GO_VERSION}.windows-amd64.zip`, sha256: '178ab98950ac69ab25069307dc6ade79f3816e414cce95b4da166a115cde1e7e' },
  linux: { file: `go${GO_VERSION}.linux-amd64.tar.gz`, sha256: '7226736c2339719cda28fbf3a54d71aa63bcefe376e98cef00034268dab24840' },
};
const WIREPROXY = 'github.com/windtf/wireproxy@v1.1.3';
const TARGETS = [
  { goos: 'windows', out: 'wireproxy.exe' },
  { goos: 'linux', out: 'wireproxy' },
];

async function main() {
  const out = path.resolve('build/warp-proxy');
  if (TARGETS.every((t) => fs.existsSync(path.join(out, t.out))) && fs.existsSync(path.join(out, 'LICENSE-wireproxy.txt'))) {
    console.log('wireproxy already built');
    return;
  }
  const archive = GO_ARCHIVES[process.platform];
  if (!archive) throw Error(`No pinned Go toolchain for ${process.platform}`);

  const cache = path.join(os.tmpdir(), `pantoufa-go-${GO_VERSION}`);
  fs.mkdirSync(cache, { recursive: true });
  const archivePath = path.join(cache, archive.file);
  if (!fs.existsSync(archivePath)) {
    const response = await fetch(`https://go.dev/dl/${archive.file}`, { signal: AbortSignal.timeout(300000) });
    if (!response.ok) throw Error(`Go download HTTP ${response.status}`);
    fs.writeFileSync(archivePath, Buffer.from(await response.arrayBuffer()));
  }
  if (createHash('sha256').update(fs.readFileSync(archivePath)).digest('hex') !== archive.sha256) {
    fs.rmSync(archivePath, { force: true });
    throw Error('Go toolchain integrity check failed');
  }
  const goRoot = path.join(cache, 'go');
  const goBin = path.join(goRoot, 'bin', process.platform === 'win32' ? 'go.exe' : 'go');
  if (!fs.existsSync(goBin)) {
    if (process.platform === 'win32') {
      const quote = (v) => `'${v.replace(/'/g, "''")}'`;
      execFileSync('powershell.exe', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath ${quote(archivePath)} -DestinationPath ${quote(cache)} -Force`], { windowsHide: true, stdio: 'inherit' });
    } else {
      execFileSync('tar', ['-xzf', archivePath, '-C', cache], { stdio: 'inherit' });
    }
  }

  const env = {
    ...process.env,
    GOROOT: goRoot,
    GOPATH: path.join(cache, 'gopath'),
    GOCACHE: path.join(cache, 'gocache'),
    GOTOOLCHAIN: 'local',
    GOFLAGS: '-modcacherw',
    CGO_ENABLED: '0',
    GOARCH: 'amd64',
  };
  // Module source (verified against sum.golang.org by `go mod download`).
  const info = JSON.parse(execFileSync(goBin, ['mod', 'download', '-json', WIREPROXY], { env, cwd: cache, encoding: 'utf8', windowsHide: true }));
  if (!info.Dir) throw Error(`wireproxy download failed: ${info.Error || 'no Dir'}`);
  const src = path.join(cache, 'wireproxy-src');
  fs.rmSync(src, { recursive: true, force: true });
  fs.cpSync(info.Dir, src, { recursive: true });

  fs.mkdirSync(out, { recursive: true });
  for (const target of TARGETS) {
    execFileSync(goBin, ['build', '-trimpath', '-ldflags=-s -w', '-o', path.join(out, target.out), './cmd/wireproxy'], {
      env: { ...env, GOOS: target.goos },
      cwd: src,
      stdio: 'inherit',
      windowsHide: true,
    });
  }
  fs.copyFileSync(path.join(src, 'LICENSE'), path.join(out, 'LICENSE-wireproxy.txt'));
  console.log(`Built ${WIREPROXY} with Go ${GO_VERSION}: ${TARGETS.map((t) => t.out).join(', ')}`);
}

main().catch((error) => { console.error(error); process.exit(1); });
