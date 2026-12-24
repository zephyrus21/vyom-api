// better-auth lists vitest and drizzle-kit as optional peers. pnpm would install them, and with them tsx and
// esbuild, into every production image. The server never imports them, so the peers are dropped here.
function readPackage(pkg) {
  if (pkg.name === 'better-auth') {
    for (const name of ['vitest', 'drizzle-kit']) {
      delete pkg.peerDependencies?.[name];
      delete pkg.peerDependenciesMeta?.[name];
    }
  }
  return pkg;
}

module.exports = { hooks: { readPackage } };
