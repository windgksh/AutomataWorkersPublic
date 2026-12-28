# Sources and acknowledgements

The application and measurements are our work. Each external component retains its own terms. The files below identify the sources used in the demo and the reviewed changes.

## Project fixtures

- [npm/abbrev-js](https://github.com/npm/abbrev-js) · [ISC or MIT](examples/node/abbrev/LICENSE.txt). The guided change is from Qwen. The [correction](results/fix.patch) includes context from the cited project. We wrote the edit and the additional checks for this experiment.
- [fastify/fastify-error](https://github.com/fastify/fastify-error) · [MIT](examples/node/fastify-error-LICENSE.txt).
- [fastify/process-warning](https://github.com/fastify/process-warning) · [MIT](examples/node/process-warning-LICENSE.txt).
- [wooorm/trim-lines](https://github.com/wooorm/trim-lines) · [MIT](examples/node/trim-lines/LICENSE.txt). The additional edit and extended checks were prepared with Codex.

- [pinojs/pino-std-serializers](https://github.com/pinojs/pino-std-serializers) supplies the upstream serialization fix in the [Pino manifest](examples/node/pino.json). The [scratch-file test](examples/node/scratch.test.mjs) is a controlled probe written for this project.
- The [dependency manifests](examples/node/dependencies.json) specify the Git revisions, versions, archive integrity values and selected paths. The operator retrieves those packages from the [npm registry](https://registry.npmjs.org/). The benchmark contains no upstream npm tarballs or copied dependency trees.

The [suite list](examples/node/suites.json), [historical cases](examples/node/patches.json) and [guided cases](examples/node/agents.json) identify the other repositories and Git revisions. The operator fetches the selected files from their original repositories at run time. Check each repository's terms before redistributing any of those files or patches.

## Runtime and interface

- The optional [MCP adapter](mcp/package.json) uses the [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) and [Zod](https://github.com/colinhacks/zod). Both are MIT licensed. The [adapter lockfile](mcp/package-lock.json) pins its dependencies. No installed packages are bundled.

- [Virtax](https://github.com/boxd-sh/virtax) supplies the runtime and JavaScript SDK. The host installation is separate. See [Virtax licensing](https://docs.virtax.dev/setup/licenses).
- [Node.js](https://nodejs.org/) provides the test runner. The worker pins the guest image in [node-projects.mjs](app/worker/node-projects.mjs). The other runtimes use Python and a project-specific Rust executable. No guest image is distributed here.
- [PostgreSQL](https://www.postgresql.org/) and [Redis](https://redis.io/) provide durable state and queue delivery in the two-host deployment.
- [Manrope](https://github.com/googlefonts/manrope) and [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono) use the SIL Open Font License. [Lucide](https://lucide.dev/) includes icons under the ISC and MIT licenses. The console serves the installed notices at `/manrope.txt`, `/jetbrains-mono.txt` and `/lucide.txt`. Read the bundled notices for [Manrope](licenses/manrope.txt), [JetBrains Mono](licenses/jetbrains-mono.txt) and [Lucide](licenses/lucide.txt) offline.
- The [lockfile](package-lock.json) pins npm packages, including [tar 8.2.2](https://www.npmjs.com/package/tar/v/8.2.2) for reading archives and [semver 7.8.6](https://www.npmjs.com/package/semver/v/7.8.6) for checking version ranges. Their license files accompany the installed dependencies.

## Models and demonstration

[Qwen2.5-Coder](https://huggingface.co/Qwen) ran locally via [llama.cpp](https://github.com/ggml-org/llama.cpp). The recorded 7B experiment used a separate temporary service. The default two-host setup uses 1.5B. The one-host proof does not use a model.

We used OpenAI Codex for development, tests, analysis and follow-up edits. The English demonstration uses the ElevenLabs stock voice Brian. The dashboard animation replays recorded results. Availability of upstream projects in a benchmark does not imply endorsement by their authors.
