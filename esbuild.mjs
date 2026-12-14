import esbuild from 'esbuild';

async function main() {
  await Promise.all([
    esbuild.build({
      entryPoints: ['src/extension.ts'],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      external: ['vscode'],
      sourcemap: true,
      outfile: 'dist/extension.js'
    }),
    esbuild.build({
      entryPoints: ['src/gatewayClient.ts'],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      sourcemap: true,
      outfile: 'dist/gatewayClient.mjs'
    }),
    esbuild.build({
      entryPoints: ['src/workspaceHelpers.ts'],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      sourcemap: true,
      outfile: 'dist/workspaceHelpers.mjs'
    }),
    esbuild.build({
      entryPoints: ['src/sessionStore.ts'],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      sourcemap: true,
      outfile: 'dist/sessionStore.mjs'
    }),
    esbuild.build({
      entryPoints: ['src/skillLoader.ts'],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      sourcemap: true,
      outfile: 'dist/skillLoader.mjs'
    }),
    esbuild.build({
      entryPoints: ['src/agentRunner.ts'],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      sourcemap: true,
      outfile: 'dist/agentRunner.mjs'
    })
  ]);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
