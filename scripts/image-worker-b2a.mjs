// Run with: pnpm exec tsx scripts/image-worker-b2a.mjs ...
// A separate entrypoint: the frozen B1 CLI is never involved.
import { main } from '../apps/server/src/image-worker-b2/cli.ts';

main(process.argv.slice(2)).then(code => {
  process.exitCode = code;
}).catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
});
