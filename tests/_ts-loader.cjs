/**
 * Lightweight TypeScript + path-alias loader for Node's built-in test runner.
 * Stubs Next.js's `server-only` marker package during pure Node unit tests.
 */
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');

let installed = false;

function registerTsLoader() {
  if (installed) return;
  installed = true;

  const repoRoot = path.join(__dirname, '..');

  require.extensions['.ts'] = (mod, filename) => {
    const source = fs.readFileSync(filename, 'utf8');
    const compiled = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
      fileName: filename,
    });
    mod._compile(compiled.outputText, filename);
  };

  const originalResolve = Module._resolveFilename;
  Module._resolveFilename = function (request, parent, isMain, options) {
    if (request === 'server-only') {
      return path.join(repoRoot, 'node_modules', 'server-only', 'empty.js');
    }
    if (request.startsWith('@/')) {
      const candidateBase = path.join(repoRoot, request.slice(2));
      for (const candidate of [
        candidateBase,
        `${candidateBase}.ts`,
        `${candidateBase}.tsx`,
        path.join(candidateBase, 'index.ts'),
      ]) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      }
    }
    return originalResolve.call(this, request, parent, isMain, options);
  };
}

module.exports = { registerTsLoader };
